import { type NotesRevisionLink } from '@surf-ace/protocol/outbound';
import { NotesStore } from './notes-store.js';
import { randomUUID } from 'node:crypto';
import {
  AnnotationJournal, AnnotationSubscription, JournalError,
  type AnnotationRecord, type Cursor,
} from './annotations/index.js';
import type { JournalPeer, JournalTransport } from './outbound-server.js';
import type { FleetStore } from './outbound-store.js';
import { blob, type Transfers } from './outbound-transfer.js';
import { decimal, FleetError, record, text, type Envelope, type Fields } from './outbound-wire.js';

type Consumer = { fleetId: string; consumerId: string };
type Reader = {
  socket: JournalPeer;
  subscription: AnnotationSubscription;
  online: boolean;
  needsDisconnect: boolean;
  cancelTransfer?: () => void;
};

function cursor(value: unknown): Cursor {
  const fields = record(value);
  return { epoch: text(fields.epoch), sequence: decimal(fields.sequence) };
}

export async function journalTransport(
  store: FleetStore, transfers: Transfers, log: (event: Fields) => void,
): Promise<JournalTransport> {
  const notes = new NotesStore(store);
  await notes.backfillLegacy();
  const journal = new AnnotationJournal({
    preserve: (db, producer, sourceId, record, image, origin, committedAt, association) => notes.preserveLegacy(db, producer.installationId, sourceId, record, image, origin, committedAt, association),
    read: work => store.read(work),
    write: work => store.write(work),
    resolveOrigin: (db, producer, source) => store.resolveAnnotationSource(db, producer.installationId, source),
  });
  await journal.fenceLeases(store.fleetId);
  await journal.compact(store.fleetId);
  const readers = new Map<string, Reader>();

  function maintenanceError(error: unknown): void {
    if (error instanceof FleetError && error.code === 'service_unavailable') return;
    log({ type: 'journalMaintenanceError', message: error instanceof Error ? error.message : String(error) });
  }

  function disconnect(reader: Reader): void {
    reader.online = false;
    reader.subscription.close();
    reader.cancelTransfer?.();
    reader.needsDisconnect = true;
    flushDisconnect(reader);
  }

  function flushDisconnect(reader: Reader): void {
    if (!store.available || !reader.needsDisconnect) return;
    reader.needsDisconnect = false;
    void journal.disconnect(reader.subscription.lease).catch(error => {
      reader.needsDisconnect = true;
      maintenanceError(error);
    });
  }

  function compact(): void {
    void journal.compact(store.fleetId).catch(maintenanceError);
  }

  function wakeReaders(): void {
    for (const reader of readers.values()) if (reader.online) reader.subscription.wake();
  }

  function endReader(consumerId: string, type: string): void {
    const reader = readers.get(consumerId);
    if (!reader) return;
    reader.subscription.close();
    reader.cancelTransfer?.();
    readers.delete(consumerId);
    if (!reader.online) return;
    const { leaseId } = reader.subscription.lease;
    void reader.socket.send({ type, consumerId, leaseId, eventId: randomUUID() }).catch(() => {});
  }

  async function append(socket: JournalPeer, message: Envelope): Promise<void> {
    if (socket.role !== 'display' || !socket.installation || !socket.capabilities?.annotations.includes('append')) {
      throw new FleetError('invalid_message', 'A joined annotation producer is required');
    }
    if (!store.available) throw new FleetError('service_unavailable', 'Fleet storage is temporarily unavailable');
    const content = record(message.record) as unknown as AnnotationRecord;
    const image = content.kind === 'frame_commit' ? await transfers.receive(socket, blob(content.frame.image)) : undefined;
    const linked = message.notesRevision === undefined ? undefined : record(message.notesRevision);
    if (linked && content.kind !== 'frame_commit') throw new FleetError('invalid_message', 'A Notes revision link belongs to a completed frame');
    const association: NotesRevisionLink | undefined = linked === undefined ? undefined : {
      noteId: text(linked.noteId), revisionId: text(linked.revisionId), viewId: linked.viewId === null ? null : text(linked.viewId),
    };
    const { notesChanged, ...accepted } = await journal.append({ fleetId: store.fleetId, installationId: socket.installation }, content, image, association);
    wakeReaders();
    if (notesChanged) store.notifyNotesChanged();
    const note = content.kind === 'frame_commit' ? await notes.journalIdentity(socket.installation, content.sourceEpoch, content.sourceEventId) : undefined;
    await socket.send({ type: 'annotation.appended', id: message.id, ...accepted,
      ...(note === undefined ? {} : { noteId: note.noteId, revisionId: note.revisionId }) });
  }

  async function watch(socket: JournalPeer, message: Envelope, key: Consumer): Promise<void> {
    const opened = message.type === 'annotation.watch'
      ? await journal.watch(key, message.fromCursor === undefined ? undefined : cursor(message.fromCursor))
      : await journal.resume(key);
    const { replacedLeaseId, ...reply } = opened;
    if (replacedLeaseId) endReader(key.consumerId, 'annotation.lease_replaced');
    const lease = { ...key, leaseId: reply.leaseId };
    let reader: Reader;
    const subscription = new AnnotationSubscription(
      lease, journal,
      async (event, image) => {
        if (event.record.kind !== 'frame_commit' || !image) {
          await socket.send(event);
          return;
        }
        const { transferId, ...metadata } = event.record.frame.image;
        const offered = transfers.offer(socket, image, metadata);
        reader.cancelTransfer = offered.cancel;
        try {
          await socket.send({ ...event, record: { ...event.record, frame: { ...event.record.frame, image: offered.descriptor } } });
          await offered.completion;
        } finally {
          reader.cancelTransfer = undefined;
          offered.cancel();
        }
      },
      event => socket.send(event),
      error => {
        if (error instanceof JournalError && error.code === 'annotation_consumer_lease_stale') return;
        if (error instanceof FleetError && error.code === 'service_unavailable') return;
        log({ type: 'journalDeliveryError', consumerId: key.consumerId, message: error instanceof Error ? error.message : String(error) });
      },
    );
    reader = { socket, subscription, online: true, needsDisconnect: false };
    readers.set(key.consumerId, reader);
    try {
      await socket.send({ type: 'annotation.watching', id: message.id, ...reply });
    } catch (error) {
      disconnect(reader);
      throw error;
    }
    subscription.wake();
  }

  async function consume(socket: JournalPeer, message: Envelope): Promise<void> {
    if (socket.role !== 'agent' || !socket.capabilities?.annotations.includes('consume')) {
      throw new FleetError('invalid_message', 'A joined annotation consumer is required');
    }
    const key = { fleetId: store.fleetId, consumerId: text(message.consumerId) };
    switch (message.type) {
      case 'annotation.watch':
      case 'annotation.resume':
        await watch(socket, message, key);
        return;
      case 'annotation.ack':
      case 'annotation.gap.ack': {
        const leaseId = text(message.leaseId);
        const subscription = readers.get(key.consumerId)?.subscription;
        if (!subscription || subscription.lease.leaseId !== leaseId) {
          throw new FleetError('annotation_consumer_lease_stale', 'The annotation consumer lease is no longer current');
        }
        if (message.type === 'annotation.ack') {
          const result = await subscription.ack(cursor(message.throughCursor));
          try {
            await socket.send({ type: 'annotation.acked', id: message.id, ...result });
          } finally {
            compact();
          }
          return;
        }
        const gapId = text(message.gapId);
        const result = await subscription.ackGap(gapId);
        try {
          await socket.send({ type: 'annotation.acked', id: message.id, ...result });
        } finally {
          subscription.resumeAfterGapAck(gapId);
          compact();
        }
        return;
      }
      case 'annotation.retire': {
        if (message.discardUnacknowledged !== true) {
          throw new FleetError('invalid_message', 'Retire requires confirmation to discard unread records');
        }
        const expected = message.expectedAckCursor === null ? null : cursor(message.expectedAckCursor);
        const retired = await journal.retire(key, expected);
        const { replacedLeaseId, ...reply } = retired as typeof retired & { replacedLeaseId?: string };
        if (replacedLeaseId) endReader(key.consumerId, 'annotation.consumer_retired');
        await socket.send({ type: 'annotation.retired', id: message.id, ...reply });
        compact();
        return;
      }
      default:
        throw new FleetError('invalid_message', 'Unknown annotation operation');
    }
  }

  return {
    async receive(socket, message) {
      try {
        if (message.type === 'annotation.append') await append(socket, message);
        else await consume(socket, message);
      } catch (error) {
        if (error instanceof JournalError) throw new FleetError(error.code, error.message, error.detail);
        throw error;
      }
    },
    closed(socket) {
      for (const reader of readers.values()) {
        if (reader.socket === socket && reader.online) disconnect(reader);
      }
    },
    restored() {
      for (const reader of readers.values()) flushDisconnect(reader);
      wakeReaders();
    },
  };
}
