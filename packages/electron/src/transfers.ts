import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { decodeTransferPart, encodeTransferPart, TRANSFER_CHUNK_BYTES } from "@surf-ace/protocol/outbound";
import type { Blob as BlobDescriptor } from "@surf-ace/protocol/outbound";

export type { BlobDescriptor };
export type BlobInfo = Omit<BlobDescriptor, "transferId">;
type TransferMessage = {
  type: "transfer.ready" | "transfer.complete" | "transfer.abort";
  transferId: string;
  nextOffset?: string;
  bytes?: string;
  message?: string;
};
type Accept = {
  descriptor: BlobDescriptor;
  file: FileHandle;
  path: string;
  offset: bigint;
  credit: bigint;
  length: bigint;
  hash: ReturnType<typeof createHash>;
  writes: Promise<void>;
  resolve: (path: string) => void;
  reject: (error: Error) => void;
};
type Supply = { source: string | Buffer; length: bigint; offset: bigint; credit: bigint; writing: boolean };

const quantum = TRANSFER_CHUNK_BYTES;

function number(text?: string) {
  if (!text || !/^(0|[1-9][0-9]*)$/.test(text)) throw new Error("Invalid transfer byte count");
  return BigInt(text);
}

export class Transfers {
  private incoming = new Map<string, Accept>();
  private outgoing = new Map<string, Supply>();
  private closed = false;

  constructor(
    private root: string,
    private send: (data: object | Buffer) => Promise<void>,
  ) {}

  offer(source: string | Buffer, info: BlobInfo): BlobDescriptor {
    const transferId = randomUUID();
    this.outgoing.set(transferId, { source, length: number(info.byteLength), offset: 0n, credit: 0n, writing: false });
    return { ...info, transferId };
  }

  forgetOffer(transferId: string) {
    this.outgoing.delete(transferId);
  }

  async accept(descriptor: BlobDescriptor) {
    const { transferId } = descriptor;
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(transferId)) throw new Error("Invalid transfer ID");
    const length = number(descriptor.byteLength);
    if (!/^[0-9a-f]{64}$/.test(descriptor.sha256) || this.incoming.has(transferId)) throw new Error("Invalid file descriptor");
    await mkdir(this.root, { recursive: true });
    const path = join(this.root, randomUUID());
    const file = await open(path, "wx");
    if (this.closed) {
      await file.close();
      await unlink(path);
      throw new Error("Connection ended before the complete file");
    }
    return new Promise<string>((resolve, reject) => {
      const transfer: Accept = {
        descriptor, file, path, offset: 0n, credit: 0n, length,
        hash: createHash("sha256"), writes: Promise.resolve(), resolve, reject,
      };
      this.incoming.set(transferId, transfer);
      transfer.writes = this.receiveCredit(transfer).catch((error: Error) => this.reject(transfer, error));
    });
  }

  private async receiveCredit(transfer: Accept) {
    const { transferId, byteLength, sha256 } = transfer.descriptor;
    if (transfer.offset === transfer.length) {
      if (transfer.hash.digest("hex") !== sha256) throw new Error("File digest does not match its descriptor");
      await transfer.file.sync();
      await transfer.file.close();
      if (this.closed) throw new Error("Connection ended before the complete file");
      await this.send({ v: 1, type: "transfer.complete", transferId, byteLength });
      this.incoming.delete(transferId);
      transfer.resolve(transfer.path);
      return;
    }
    transfer.credit = transfer.length - transfer.offset;
    if (transfer.credit > BigInt(quantum)) transfer.credit = BigInt(quantum);
    await this.send({
      v: 1, type: "transfer.ready", transferId,
      nextOffset: String(transfer.offset), bytes: String(transfer.credit),
    });
  }

  part(bytes: Buffer) {
    let part;
    try {
      part = decodeTransferPart(bytes);
    } catch {
      return;
    }
    const { transferId, offset, payload: data } = part;
    const transfer = this.incoming.get(transferId);
    if (!transfer) return;
    if (offset !== transfer.offset || !data.length || BigInt(data.length) > transfer.credit) {
      transfer.writes = transfer.writes.then(() => this.reject(transfer, new Error("File parts do not match the granted offset and credit")));
      return;
    }
    transfer.credit -= BigInt(data.length);
    transfer.offset += BigInt(data.length);
    const requestCredit = transfer.credit === 0n;
    transfer.writes = transfer.writes.then(async () => {
      if (!this.incoming.has(transfer.descriptor.transferId)) return;
      await transfer.file.writeFile(data);
      transfer.hash.update(data);
      if (requestCredit) await this.receiveCredit(transfer);
    }).catch((error: Error) => this.reject(transfer, error));
  }

  control(message: TransferMessage) {
    const { transferId } = message;
    if (message.type === "transfer.abort") {
      this.outgoing.delete(transferId);
      const receiving = this.incoming.get(transferId);
      if (receiving) {
        receiving.writes = receiving.writes.then(() => this.reject(receiving, new Error(message.message), false));
      }
      return;
    }
    const supply = this.outgoing.get(transferId);
    if (!supply) return;
    if (message.type === "transfer.complete") {
      this.outgoing.delete(transferId);
      return;
    }
    try {
      const offset = number(message.nextOffset);
      const credit = number(message.bytes);
      if (offset !== supply.offset || offset + credit > supply.length || supply.credit !== 0n) {
        throw new Error("Unexpected transfer credit");
      }
      supply.credit = credit;
      if (!supply.writing && credit) void this.write(transferId, supply);
    } catch (error) {
      this.outgoing.delete(transferId);
      void this.abort(transferId, String(error));
    }
  }

  private async write(transferId: string, supply: Supply) {
    supply.writing = true;
    let file: FileHandle | undefined;
    try {
      if (typeof supply.source === "string") file = await open(supply.source, "r");
      while (!this.closed && this.outgoing.get(transferId) === supply && supply.credit) {
        const size = supply.credit < BigInt(quantum) ? Number(supply.credit) : quantum;
        let payload: Buffer;
        if (file) {
          payload = Buffer.allocUnsafe(size);
          const { bytesRead } = await file.read({ buffer: payload, offset: 0, length: size, position: supply.offset });
          if (bytesRead !== size) throw new Error("Saved transfer bytes are incomplete");
        } else if (Buffer.isBuffer(supply.source)) {
          const start = Number(supply.offset);
          payload = supply.source.subarray(start, start + size);
        } else {
          throw new Error("Saved transfer bytes are unavailable");
        }
        const part = encodeTransferPart({ transferId, offset: supply.offset, payload });
        supply.offset += BigInt(size);
        supply.credit -= BigInt(size);
        await this.send(Buffer.from(part.buffer, part.byteOffset, part.byteLength));
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    } catch (error) {
      this.outgoing.delete(transferId);
      await this.abort(transferId, String(error));
    } finally {
      supply.writing = false;
      await file?.close();
    }
  }

  private async abort(transferId: string, message: string) {
    if (!this.closed) await this.send({ v: 1, type: "transfer.abort", transferId, code: "transfer_interrupted", message }).catch(() => {});
  }

  private async reject(transfer: Accept, error: Error, notify = true) {
    const { transferId } = transfer.descriptor;
    if (!this.incoming.delete(transferId)) return;
    await transfer.file.close().catch(() => {});
    await unlink(transfer.path).catch(() => {});
    if (notify) await this.abort(transferId, error.message);
    transfer.reject(error);
  }

  close() {
    this.closed = true;
    this.outgoing.clear();
    for (const transfer of this.incoming.values()) {
      transfer.writes = transfer.writes.then(() => this.reject(transfer, new Error("Connection ended before the complete file"), false));
    }
  }
}
