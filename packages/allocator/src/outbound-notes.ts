import wireSchema from '@surf-ace/protocol/outbound.schema.json' with { type: 'json' };
import type { NotesAsset, NotesFilter, NotesJournalSource, NotesRevision } from '@surf-ace/protocol/outbound';
import { NotesStore, type NotesUpload } from './notes-store.js';
import type { FleetStore } from './outbound-store.js';
import type { JournalPeer, JournalTransport } from './outbound-server.js';
import { blob, type Transfers } from './outbound-transfer.js';
import { decimal, FleetError, record, type Envelope, type Fields } from './outbound-wire.js';

type Schema = { $ref?: string; const?: unknown; enum?: unknown[]; oneOf?: Schema[]; type?: string;
  required?: string[]; dependentRequired?: Record<string, string[]>; properties?: Record<string, Schema>; additionalProperties?: boolean | Schema;
  items?: Schema; minLength?: number; pattern?: string };

// Validate the wire contract from its source, including nested revision geometry.
// Context/provenance objects intentionally permit their original extra fields.
function conforms(value: unknown, node: Schema, definitions: Record<string, Schema>): boolean {
  if (node.$ref) return conforms(value, definitions[node.$ref.slice('#/$defs/'.length)], definitions);
  if ('const' in node) return value === node.const;
  if (node.enum) return node.enum.includes(value);
  if (node.oneOf) return node.oneOf.filter(option => conforms(value, option, definitions)).length === 1;
  if (node.type === 'null') return value === null;
  if (node.type === 'string') return typeof value === 'string' && value.length >= (node.minLength ?? 0) && (!node.pattern || new RegExp(node.pattern).test(value));
  if (node.type === 'boolean') return typeof value === 'boolean';
  if (node.type === 'number' || node.type === 'integer') return typeof value === 'number' && Number.isFinite(value) && (node.type !== 'integer' || Number.isInteger(value));
  if (node.type === 'array') return Array.isArray(value) && value.every(item => conforms(item, node.items!, definitions));
  if (node.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const fields = value as Fields;
    return (node.required ?? []).every(key => Object.hasOwn(fields, key)) &&
      Object.entries(node.dependentRequired ?? {}).every(([key, required]) => !Object.hasOwn(fields, key) || required.every(field => Object.hasOwn(fields, field))) && Object.entries(fields).every(([key, item]) => {
      const property = node.properties?.[key];
      return property ? conforms(item, property, definitions) : node.additionalProperties !== false &&
        (typeof node.additionalProperties !== 'object' || conforms(item, node.additionalProperties, definitions));
    });
  }
  return true;
}

type Waiter = { socket: JournalPeer; message: Envelope; dirty: boolean; running: boolean; online: boolean };

export async function notesTransport(fleet: FleetStore, transfers: Transfers, log: (event: Fields) => void): Promise<JournalTransport> {
  const schema = wireSchema as unknown as { $defs: Record<string, Schema> };
  const commands = new Map(Object.values(schema.$defs).filter(node => typeof node.properties?.type?.const === 'string' &&
    String(node.properties.type.const).startsWith('notes.')).map(node => [node.properties!.type.const as string, node]));
  const notes = new NotesStore(fleet);
  const waiters = new Set<Waiter>();

  function error(socket: JournalPeer, id: string, cause: unknown): Promise<void> {
    const failure = cause instanceof FleetError ? cause : new FleetError('service_error', 'The Notes operation failed; retain the original for retry');
    if (!(cause instanceof FleetError)) log({ type: 'notesError', message: cause instanceof Error ? cause.message : String(cause) });
    return socket.send({ type: 'error', id, code: failure.code, message: failure.message });
  }
  async function poll(waiter: Waiter): Promise<void> {
    waiter.dirty = true;
    if (waiter.running || !waiter.online) return;
    waiter.running = true;
    try {
      while (waiter.dirty && waiter.online && fleet.available) {
        waiter.dirty = false;
        const message = waiter.message;
        if (message.type === 'notes.wait') {
          const filter = record(message.filter ?? {}) as NotesFilter;
          const { requests } = await notes.list({ ...filter, status: filter.status ?? 'pending' });
          if (requests.length && waiter.online) {
            waiters.delete(waiter);
            waiter.online = false;
            await waiter.socket.send({ type: 'notes.available', id: message.id, requests });
          }
        } else {
          const changes = await notes.changes(decimal(message.after));
          if ((changes.sequence !== message.after || changes.reset || message.wait !== true) && waiter.online) {
            waiters.delete(waiter);
            waiter.online = false;
            await waiter.socket.send({ type: 'notes.changed', id: message.id, ...changes });
          }
        }
      }
    } catch (cause) {
      if (!(cause instanceof FleetError && cause.code === 'service_unavailable')) {
        waiters.delete(waiter);
        if (waiter.online) await error(waiter.socket, waiter.message.id, cause).catch(() => {});
        waiter.online = false;
      }
    } finally {
      waiter.running = false;
    }
  }
  function changed(): void {
    for (const waiter of waiters) void poll(waiter);
  }
  await notes.prune();
  fleet.onNotesChanged(changed);

  return {
    async receive(socket, message) {
      const contract = commands.get(message.type);
      if (!contract || !conforms(message, contract, schema.$defs)) throw new FleetError('invalid_message', 'Expected the Notes store-v1 message shape');
      if (!fleet.available) throw new FleetError('service_unavailable', 'Fleet storage is temporarily unavailable');
      if (await notes.prune()) fleet.notifyNotesChanged();
      const send = (type: string, fields: Fields) => socket.send({ type, id: message.id, ...fields });
      let receipt;
      switch (message.type) {
        case 'notes.save': {
          const uploads: NotesUpload[] = await Promise.all(((message.uploads ?? []) as unknown[]).map(async value => {
            const descriptor = blob(value);
            const bytes = await transfers.receive(socket, descriptor);
            const { transferId: _hop, name: _name, ...asset } = descriptor;
            return { asset, bytes };
          }));
          receipt = await notes.save(message.revision as NotesRevision, uploads, message.journalSource as NotesJournalSource | undefined);
          break;
        }
        case 'notes.send':
          receipt = await notes.send({ requestId: message.requestId as string, noteId: message.noteId as string, revisionId: message.revisionId as string, viewId: message.viewId as string | null });
          break;
        case 'notes.accept': receipt = await notes.accept(message.requestId as string, message.responderId as string, message.acceptanceId as string | undefined, message.acceptingConversationRef as string | undefined); break;
        case 'notes.requeue': receipt = await notes.requeue({ retirementId: message.retirementId as string, requestId: message.requestId as string, responderId: message.responderId as string, acceptanceId: message.acceptanceId as string, acceptingConversationRef: message.acceptingConversationRef as string, retired: true }); break;
        case 'notes.reply': receipt = await notes.reply({ replyId: message.replyId as string, requestId: message.requestId as string, responderId: message.responderId as string, ...(message.acceptanceId === undefined ? {} : { acceptanceId: message.acceptanceId as string }), text: message.text as string }); break;
        case 'notes.close': receipt = await notes.close(message.operationId as string, message.noteId as string); break;
        case 'notes.unassign': receipt = await notes.unassign(message.requestId as string); break;
        case 'notes.list': await send('notes.listed', await notes.list(message.filter as NotesFilter | undefined)); return;
        case 'notes.get': await send('notes.got', await notes.get(message.noteId as string, message.revisionId as string | undefined)); return;
        case 'notes.asset.get': {
          const asset = message.asset as NotesAsset;
          const offered = transfers.offer(socket, await notes.asset(asset), asset);
          try {
            await send('notes.asset', { asset: offered.descriptor });
            await offered.completion;
          } finally { offered.cancel(); }
          return;
        }
        case 'notes.wait':
        case 'notes.changes': {
          const waiter = { socket, message, dirty: false, running: false, online: true };
          // Register before querying: a commit racing the first read marks dirty
          // and gets another pass, even if its wake arrives during the read.
          waiters.add(waiter);
          await poll(waiter);
          return;
        }
        default: throw new FleetError('invalid_message', 'This Notes message is a service response');
      }
      // The witnessed write has returned before any receipt or consumer hint.
      // Reply failure cannot erase a committed write or suppress other readers.
      try { await send('notes.committed', { receipt }); }
      finally { if (receipt.applied !== false) fleet.notifyNotesChanged(); }
    },
    closed(socket) {
      for (const waiter of waiters) if (waiter.socket === socket) {
        waiter.online = false;
        waiters.delete(waiter);
      }
    },
    restored: changed,
  };
}
