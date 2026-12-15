import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { decimal, FleetError, record, text, type Fields } from './outbound-wire.js';

import { decodeTransferPart, encodeTransferPart, TRANSFER_CHUNK_BYTES, type Blob } from '@surf-ace/protocol/outbound';

type BlobDescriptor = Blob;

export type TransferEndpoint = {
  send(fields: Fields): Promise<void>;
  sendBinary(bytes: Buffer): Promise<void>;
};

type Transfer = {
  binary?(offset: bigint, bytes: Buffer): Promise<void>;
  control(message: Fields): Promise<void>;
  disconnected(): void;
};

const quantum = TRANSFER_CHUNK_BYTES;

function uuid(value: unknown): string {
  const spelling = text(value);
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(spelling)) {
    throw new FleetError('invalid_transfer', 'Expected a canonical transfer UUID');
  }
  return spelling;
}

export function blob(value: unknown): BlobDescriptor {
  const fields = record(value);
  const sha256 = text(fields.sha256);
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new FleetError('invalid_transfer', 'Expected a lowercase SHA-256 digest');
  return {
    transferId: uuid(fields.transferId),
    byteLength: decimal(fields.byteLength),
    mediaType: text(fields.mediaType),
    sha256,
    ...(fields.name === undefined ? {} : { name: text(fields.name) }),
  };
}

function frame(transferId: string, offset: bigint, payload: Buffer): Buffer {
  return Buffer.from(encodeTransferPart({ transferId, offset, payload }));
}

function interrupted(): FleetError {
  return new FleetError('transfer_interrupted', 'Connection ended before the complete file');
}

function abort(endpoint: TransferEndpoint, transferId: string, error: FleetError): void {
  void endpoint.send({ type: 'transfer.abort', transferId, code: error.code, message: error.message }).catch(() => {});
}

function range(message: Fields, consumed: bigint, length: bigint): bigint {
  const start = BigInt(decimal(message.nextOffset));
  if (start > consumed || start > length) throw new FleetError('invalid_transfer', 'Credit starts beyond received data');
  const end = start + BigInt(decimal(message.bytes));
  return end > length ? length : end;
}

export class Transfers {
  private readonly sockets = new Map<TransferEndpoint, Map<string, Transfer>>();

  private add(socket: TransferEndpoint, id: string, route: Transfer): void {
    let transfers = this.sockets.get(socket);
    if (!transfers) {
      transfers = new Map();
      this.sockets.set(socket, transfers);
    }
    if (transfers.has(id)) throw new FleetError('invalid_transfer', 'Transfer already exists on this connection');
    transfers.set(id, route);
  }

  private delete(socket: TransferEndpoint, id: string): void {
    this.sockets.get(socket)?.delete(id);
  }

  private get(socket: TransferEndpoint, id: string): Transfer {
    const transfer = this.sockets.get(socket)?.get(id);
    if (!transfer) throw new FleetError('invalid_transfer', 'Unknown transfer on this connection');
    return transfer;
  }

  async control(socket: TransferEndpoint, message: Fields): Promise<void> {
    const id = uuid(message.transferId);
    try {
      await this.get(socket, id).control(message);
    } catch (error) {
      if (!(error instanceof FleetError)) throw error;
      this.sockets.get(socket)?.get(id)?.disconnected();
      abort(socket, id, error);
    }
  }

  async binary(socket: TransferEndpoint, data: Buffer): Promise<void> {
    let part;
    try {
      part = decodeTransferPart(data);
    } catch {
      throw new FleetError('invalid_transfer', 'Incomplete or invalid transfer part');
    }
    const id = part.transferId;
    try {
      const transfer = this.get(socket, id);
      if (!transfer.binary) throw new FleetError('invalid_transfer', 'Binary part sent in the wrong direction');
      await transfer.binary(part.offset, Buffer.from(part.payload.buffer, part.payload.byteOffset, part.payload.byteLength));
    } catch (error) {
      if (!(error instanceof FleetError)) throw error;
      this.sockets.get(socket)?.get(id)?.disconnected();
      abort(socket, id, error);
    }
  }

  relay(from: TransferEndpoint, to: TransferEndpoint, descriptor: BlobDescriptor) {
    const sourceId = descriptor.transferId;
    const recipientId = randomUUID();
    const length = BigInt(descriptor.byteLength);
    let sent = 0n;
    let credit = 0n;
    let active = true;
    const forget = () => {
      active = false;
      this.delete(from, sourceId);
      this.delete(to, recipientId);
    };
    const forwardAbort = async (toPeer: TransferEndpoint, id: string, message: Fields) => {
      forget();
      await toPeer.send({ ...message, transferId: id });
    };
    this.add(from, sourceId, {
      binary: async (offset, data) => {
        const end = sent + BigInt(data.length);
        if (offset !== sent || end > credit || end > length) {
          throw new FleetError('invalid_transfer', 'Binary part exceeds the granted contiguous range');
        }
        sent = end;
        await to.sendBinary(frame(recipientId, offset, data));
      },
      control: async message => {
        if (message.type !== 'transfer.abort') throw new FleetError('invalid_transfer', 'Unexpected producer control');
        await forwardAbort(to, recipientId, message);
      },
      disconnected: () => {
        forget();
        abort(to, recipientId, interrupted());
      },
    });
    this.add(to, recipientId, {
      control: async message => {
        switch (message.type) {
          case 'transfer.ready': {
            const through = range(message, sent, length);
            if (through > credit) credit = through;
            await from.send({ ...message, transferId: sourceId });
            return;
          }
          case 'transfer.complete':
            if (sent !== length || decimal(message.byteLength) !== descriptor.byteLength) {
              throw new FleetError('invalid_transfer', 'Recipient completed a partial transfer');
            }
            break;
          case 'transfer.abort':
            break;
          default:
            throw new FleetError('invalid_transfer', 'Unexpected recipient control');
        }
        forget();
        await from.send({ ...message, transferId: sourceId });
      },
      disconnected: () => {
        forget();
        abort(from, sourceId, interrupted());
      },
    });
    return {
      descriptor: { ...descriptor, transferId: recipientId },
      refuse(error: FleetError) {
        if (!active) return;
        forget();
        abort(from, sourceId, error);
      },
    };
  }

  async receive(socket: TransferEndpoint, descriptor: BlobDescriptor): Promise<Buffer> {
    const id = descriptor.transferId;
    const length = BigInt(descriptor.byteLength);
    const hash = createHash('sha256');
    const parts: Buffer[] = [];
    let offset = 0n;
    let through = 0n;
    const received = new Promise<Buffer>((resolve, reject) => {
      const credit = async () => {
        const remaining = length - offset;
        const bytes = remaining < BigInt(quantum) ? remaining : BigInt(quantum);
        through = offset + bytes;
        await socket.send({ type: 'transfer.ready', transferId: id, nextOffset: String(offset), bytes: String(bytes) });
      };
      const finish = async () => {
        if (hash.digest('hex') !== descriptor.sha256) {
          const error = new FleetError('invalid_transfer', 'Transfer digest does not match the declared bytes');
          this.delete(socket, id);
          abort(socket, id, error);
          reject(error);
          return;
        }
        this.delete(socket, id);
        await socket.send({ type: 'transfer.complete', transferId: id, byteLength: descriptor.byteLength });
        resolve(Buffer.concat(parts));
      };
      this.add(socket, id, {
        binary: async (partOffset, data) => {
          const end = offset + BigInt(data.length);
          if (partOffset !== offset || end > through) {
            const error = new FleetError('invalid_transfer', 'Binary part exceeds the granted contiguous range');
            this.delete(socket, id);
            reject(error);
            throw error;
          }
          hash.update(data);
          parts.push(data);
          offset = end;
          if (offset === length) await finish().catch(reject);
          else if (offset === through) await credit().catch(reject);
        },
        control: async message => {
          if (message.type !== 'transfer.abort') throw new FleetError('invalid_transfer', 'Unexpected producer control');
          this.delete(socket, id);
          reject(interrupted());
        },
        disconnected: () => {
          this.delete(socket, id);
          reject(interrupted());
        },
      });
      void credit().then(() => {
        if (length === 0n) return finish();
      }).catch(reject);
    });
    return received.finally(() => this.delete(socket, id));
  }

  offer(socket: TransferEndpoint, data: Buffer, metadata: Omit<BlobDescriptor, 'transferId'>) {
    const transferId = randomUUID();
    const length = BigInt(data.length);
    let sent = 0n;
    let through = 0n;
    let sending = false;
    let done = false;
    let cancel = () => {};
    const completion = new Promise<void>((resolve, reject) => {
      const forget = () => {
        done = true;
        this.delete(socket, transferId);
      };
      const pump = async () => {
        if (sending) return;
        sending = true;
        try {
          while (!done && sent < through) {
            const end = sent + BigInt(quantum) < through ? sent + BigInt(quantum) : through;
            const part = frame(transferId, sent, data.subarray(Number(sent), Number(end)));
            sent = end;
            await socket.sendBinary(part);
            await yieldTurn();
          }
        } finally {
          sending = false;
        }
      };
      this.add(socket, transferId, {
        control: async message => {
          if (message.type === 'transfer.ready') {
            const credit = range(message, sent, length);
            if (credit > through) through = credit;
            void pump().catch(error => { forget(); reject(error); });
            return;
          }
          if (message.type === 'transfer.complete' && sent === length && decimal(message.byteLength) === String(length)) {
            forget();
            resolve();
            return;
          }
          forget();
          reject(interrupted());
        },
        disconnected: () => { forget(); reject(interrupted()); },
      });
      cancel = () => {
        if (done) return;
        forget();
        abort(socket, transferId, interrupted());
        reject(interrupted());
      };
    });
    void completion.catch(() => {});
    return { descriptor: { ...metadata, transferId }, completion, cancel };
  }

  close(socket: TransferEndpoint): void {
    const transfers = this.sockets.get(socket);
    this.sockets.delete(socket);
    for (const transfer of transfers?.values() ?? []) transfer.disconnected();
  }
}
