import { randomBytes } from "node:crypto";
import type { QueryResultRow } from "pg";
import { canonicalJson, type NotesRevisionLink } from "@surf-ace/protocol/outbound";
import { retainPrefix, saveUsage, type JournalHead as Head } from "./retention.js";
import {
  canonicalRecord, digest, JournalError, recordForDelivery, sequence,
  type AnnotationOrigin, type AnnotationRecord, type Cursor, type DeliveredRecord, type HistoricalOrigin, type StoredRecord,
} from "./records.js";

export type { AnnotationOrigin, AnnotationRecord, Cursor, DeliveredRecord, HistoricalOrigin } from "./records.js";
export { JournalError } from "./records.js";

export interface AnnotationQuery {
  query<Row extends QueryResultRow>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>;
}

export interface AnnotationJournalStore {
  read<T>(work: (db: AnnotationQuery) => Promise<T>): Promise<T>;
  write<T>(work: (db: AnnotationQuery) => Promise<T>): Promise<T>;
  resolveOrigin(db: AnnotationQuery, producer: Producer, origin: AnnotationOrigin): Promise<HistoricalOrigin>;
  preserve?(db: AnnotationQuery, producer: Producer, sourceId: string, record: StoredRecord, image: Buffer | undefined, origin: HistoricalOrigin, committedAt: number, association?: NotesRevisionLink): Promise<boolean>;
}

export type Producer = { fleetId: string; installationId: string };
type Consumer = { fleetId: string; consumerId: string };
export type Lease = Consumer & { leaseId: string };
type ConsumerRow = {
  initial_epoch: string; initial_sequence: string; ack_sequence: string | null; lease_connected: boolean;
  lease_id: string | null; last_gap_id: string | null; retirement: Retirement | null;
};
export type HistoryGap = {
  gapId: string; requestedCursor: Cursor; availableFromCursor: Cursor | null;
  throughCursor: Cursor; headCursor: Cursor | null; reason: "cursor_expired" | "epoch_changed";
};
export type Delivery = { byteLength: number; cursor: Cursor; installationId: string; record: DeliveredRecord; image: Buffer | null; committedAt: string };
type Retirement = {
  consumerId: string; expectedAckCursor: Cursor | null;
  discardedFromCursor: Cursor | null; discardedThroughCursor: Cursor | null;
};

function cursor(epoch: string, value: string | bigint): Cursor {
  return { epoch, sequence: String(value) };
}

function headCursor(head: Head): Cursor | null {
  return head.head === "0" ? null : cursor(head.epoch, head.head);
}

function availableCursor(head: Head): Cursor | null {
  return BigInt(head.first_retained) > BigInt(head.head) ? null : cursor(head.epoch, head.first_retained);
}

function sameCursor(a: Cursor | null, b: Cursor | null): boolean {
  return a?.epoch === b?.epoch && a?.sequence === b?.sequence;
}

function token(): string { return randomBytes(16).toString("hex"); }

async function headFor(db: AnnotationQuery, fleetId: string, write = false): Promise<Head> {
  if (write) {
    await db.query("INSERT INTO annotation_heads(fleet_id,epoch) VALUES($1,$2) ON CONFLICT DO NOTHING", [fleetId, token()]);
  }
  const result = await db.query<Head>(
    `SELECT * FROM annotation_heads WHERE fleet_id=$1 ${write ? "FOR UPDATE" : ""}`, [fleetId]);
  const head = result.rows[0];
  if (!head) throw new JournalError("annotation_journal_unavailable");
  return head;
}

async function consumerFor(db: AnnotationQuery, key: Consumer): Promise<ConsumerRow | undefined> {
  const result = await db.query<ConsumerRow>(
    "SELECT * FROM annotation_consumers WHERE fleet_id=$1 AND consumer_id=$2", [key.fleetId, key.consumerId]);
  return result.rows[0];
}

async function leasedConsumer(db: AnnotationQuery, key: Lease): Promise<ConsumerRow> {
  const consumer = await consumerFor(db, key);
  if (!consumer || consumer.lease_id !== key.leaseId || consumer.retirement) {
    throw new JournalError("annotation_consumer_lease_stale");
  }
  return consumer;
}

function startAt(consumer: ConsumerRow, head: Head): Cursor {
  return consumer.ack_sequence === null
    ? cursor(consumer.initial_epoch, consumer.initial_sequence)
    : cursor(head.epoch, BigInt(consumer.ack_sequence) + 1n);
}

function gapFor(head: Head, requested: Cursor): HistoryGap | null {
  if (requested.epoch === head.epoch && BigInt(requested.sequence) >= BigInt(head.first_retained)) return null;
  const available = availableCursor(head);
  const through = cursor(head.epoch, available ? BigInt(available.sequence) - 1n : head.head);
  return {
    gapId: digest(JSON.stringify([requested, through])),
    requestedCursor: requested,
    availableFromCursor: available,
    throughCursor: through,
    headCursor: headCursor(head),
    reason: requested.epoch === head.epoch ? "cursor_expired" : "epoch_changed",
  };
}

export class AnnotationJournal {
  constructor(private readonly store: AnnotationJournalStore) {}

  async append(source: Producer, record: AnnotationRecord, image?: Buffer, association?: NotesRevisionLink) {
    const through = sequence(record.sourceSequence);
    const from = record.kind === "source_gap" ? sequence(record.lostFromSequence) : through;
    if (from > through || (record.kind === "source_gap" && record.lostThroughSequence !== record.sourceSequence)) {
      throw new JournalError("annotation_source_sequence_invalid");
    }
    const { stored, canonical, canonicalDigest, canonicalLength } = canonicalRecord(record, image);
    return this.store.write(async db => {
      const head = await headFor(db, source.fleetId, true);
      const sourceKey = [source.fleetId, source.installationId, record.sourceEpoch, record.source.windowRef];
      const prior = await db.query<{
        sequence: string; source_id: string; canonical_digest: string; canonical_length: number; committed_at: Date; record: StoredRecord | null; window_id: string | null; pane_id: string | null;
      }>(`SELECT r.sequence,r.source_id,r.canonical_digest,r.canonical_length,r.committed_at,p.record,p.window_id,p.pane_id
           FROM annotation_receipts r LEFT JOIN annotation_payloads p USING(fleet_id,sequence)
           WHERE r.fleet_id=$1 AND r.installation_id=$2 AND r.source_epoch=$3
           AND ((r.window_ref=$4 AND r.source_sequence=$5) OR r.source_event_id=$6)`,
        [...sourceKey, record.sourceSequence, record.sourceEventId]);
      if (prior.rows.length) {
        const receipt = prior.rows[0]!;
        const exact = receipt.record === null
          ? receipt.canonical_digest === canonicalDigest && receipt.canonical_length === canonicalLength
          : canonicalJson(receipt.record as Parameters<typeof canonicalJson>[0]) === canonical;
        if (prior.rows.length !== 1 || !exact) throw new JournalError("annotation_source_event_conflict");
        const notesChanged = await this.store.preserve?.(db, source, receipt.source_id, stored, image,
          receipt.record === null ? await this.store.resolveOrigin(db, source, record.source) :
            { windowId: receipt.window_id, paneId: receipt.pane_id }, receipt.committed_at.getTime(), association) ?? false;
        return { sourceId: receipt.source_id, cursor: cursor(head.epoch, receipt.sequence), duplicate: true, committedAt: receipt.committed_at.toISOString(), ...(this.store.preserve ? { notesChanged } : {}) };
      }
      const historical = await this.store.resolveOrigin(db, source, record.source);
      const sourceHead = await db.query<{ accepted_through: string; source_id: string }>(
        `SELECT accepted_through,source_id FROM annotation_sources
         WHERE fleet_id=$1 AND installation_id=$2 AND source_epoch=$3 AND window_ref=$4`, sourceKey);
      if (from !== BigInt(sourceHead.rows[0]?.accepted_through ?? "0") + 1n) {
        throw new JournalError("annotation_source_sequence_invalid");
      }
      const sourceId = sourceHead.rows[0]?.source_id ?? token();
      const next = String(BigInt(head.head) + 1n);
      const previousSource = sourceHead.rows[0];
      const sourceBytes = (acceptedThrough: string) => Buffer.byteLength(JSON.stringify({
        v: 1, source, sourceEpoch: record.sourceEpoch, windowRef: record.source.windowRef, sourceId, acceptedThrough,
      }));
      const metadataBytes = sourceBytes(record.sourceSequence) - (previousSource ? sourceBytes(previousSource.accepted_through) : 0);
      const metadataRows = previousSource ? 0 : 1;
      const bytes = canonicalLength + (image?.length ?? 0);
      const usage = await retainPrefix(db, source.fleetId, head, { bytes, sourceRows: metadataRows, sourceBytes: metadataBytes }, this.store.preserve !== undefined);
      const committedAt = (await db.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now.toISOString();
      const notesChanged = await this.store.preserve?.(db, source, sourceId, stored, image, historical, new Date(committedAt).getTime(), association) ?? false;
      const receiptBytes = Buffer.byteLength(JSON.stringify({
        v: 1, source, sourceEpoch: record.sourceEpoch, windowRef: record.source.windowRef,
        sourceId, sourceSequence: record.sourceSequence, sourceEventId: record.sourceEventId,
        lostFromSequence: record.kind === "source_gap" ? record.lostFromSequence : null,
        canonicalDigest, canonicalLength, cursor: cursor(head.epoch, next), committedAt,
      }));
      await db.query(
        `INSERT INTO annotation_receipts(fleet_id,installation_id,source_epoch,window_ref,
              source_sequence,source_event_id,source_id,sequence,canonical_digest,canonical_length,receipt_bytes,committed_at,lost_from_sequence)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [...sourceKey, record.sourceSequence, record.sourceEventId, sourceId, next, canonicalDigest,
          canonicalLength, receiptBytes, committedAt, record.kind === "source_gap" ? record.lostFromSequence : null]);
      await db.query("INSERT INTO annotation_payloads(fleet_id,sequence,record,image,window_id,pane_id) VALUES($1,$2,$3,$4,$5,$6)",
        [source.fleetId, next, stored, image ?? null, historical.windowId,
          record.kind === "source_gap" ? null : historical.paneId]);
      await db.query(`INSERT INTO annotation_sources(fleet_id,installation_id,source_epoch,window_ref,source_id,accepted_through)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(fleet_id,installation_id,source_epoch,window_ref)
        DO UPDATE SET accepted_through=EXCLUDED.accepted_through`, [...sourceKey, sourceId, record.sourceSequence]);
      await db.query("UPDATE annotation_heads SET head=$2 WHERE fleet_id=$1", [source.fleetId, next]);
      await saveUsage(db, source.fleetId, {
        records: usage.records + 1n, recordsBytes: usage.recordsBytes + BigInt(bytes),
        metadataRows: usage.metadataRows + BigInt(metadataRows), metadataBytes: usage.metadataBytes + BigInt(metadataBytes),
      });
      return { sourceId, cursor: cursor(head.epoch, next), duplicate: false, committedAt, ...(this.store.preserve ? { notesChanged } : {}) };
    });
  }

  watch(key: Consumer, from?: Cursor) { return this.open(key, "watch", from); }
  resume(key: Consumer) { return this.open(key, "resume"); }

  private open(key: Consumer, mode: "watch" | "resume", from?: Cursor) {
    return this.store.write(async db => {
      const head = await headFor(db, key.fleetId, true);
      if (mode === "watch") {
        await db.query(`DELETE FROM annotation_consumers
          WHERE fleet_id=$1 AND retired_at < clock_timestamp() - interval '30 days'`, [key.fleetId]);
      }
      const previous = await consumerFor(db, key);
      const counts = await db.query<{ slots: string; active: string }>(`
        SELECT count(*) AS slots,
          count(*) FILTER (WHERE lease_connected AND consumer_id <> $2) AS active
        FROM annotation_consumers WHERE fleet_id=$1`, [key.fleetId, key.consumerId]);
      const { slots, active } = counts.rows[0]!;
      if ((mode === "watch" && !previous && Number(slots) >= 64) || Number(active) >= 32) {
        throw new JournalError("annotation_consumer_capacity", { slots, active });
      }
      const leaseId = token();
      if (mode === "watch") {
        if (previous) throw new JournalError("annotation_consumer_exists");
        from ??= cursor(head.epoch, head.first_retained);
        if (from.epoch === head.epoch && sequence(from.sequence) > BigInt(head.head) + 1n) {
          throw new JournalError("annotation_cursor_invalid");
        }
        await db.query(`INSERT INTO annotation_consumers
          (fleet_id,consumer_id,initial_epoch,initial_sequence,lease_id,lease_connected) VALUES($1,$2,$3,$4,$5,true)`,
          [key.fleetId, key.consumerId, from.epoch, String(sequence(from.sequence)), leaseId]);
      } else {
        if (!previous || previous.retirement) throw new JournalError("annotation_consumer_not_found");
        from = cursor(previous.initial_epoch, previous.initial_sequence);
        await db.query("UPDATE annotation_consumers SET lease_id=$3,lease_connected=true WHERE fleet_id=$1 AND consumer_id=$2",
          [key.fleetId, key.consumerId, leaseId]);
      }
      return {
        consumerId: key.consumerId, leaseId, replacedLeaseId: previous?.lease_id,
        ackCursor: previous?.ack_sequence == null ? null : cursor(head.epoch, previous.ack_sequence),
        initialFromCursor: from!,
        availableFromCursor: availableCursor(head),
        headCursor: headCursor(head),
        historyCompleteSinceStart: head.first_retained === "1" && from!.epoch === head.epoch,
      };
    });
  }

  /** Read one record for bounded scheduling. The service advances only after sending its binary parts. */
  read(key: Lease, next?: Cursor): Promise<{ record?: Delivery; gap?: HistoryGap }> {
    return this.store.read(async db => {
      const consumer = await leasedConsumer(db, key);
      const head = await headFor(db, key.fleetId);
      const start = startAt(consumer, head);
      const gap = gapFor(head, start);
      if (gap) return { gap };
      const position = next ?? start;
      if (position.epoch !== head.epoch || sequence(position.sequence) < BigInt(start.sequence)) {
        throw new JournalError("annotation_cursor_invalid");
      }
      const result = await db.query<{
        installation_id: string; source_id: string; window_id: string | null; pane_id: string | null; canonical_length: number; record: StoredRecord; image: Buffer | null; committed_at: Date;
      }>(`SELECT r.installation_id,r.source_id,r.committed_at,r.canonical_length,p.record,p.image,p.window_id,p.pane_id FROM annotation_payloads p
           JOIN annotation_receipts r USING (fleet_id,sequence) WHERE p.fleet_id=$1 AND p.sequence=$2`,
        [key.fleetId, position.sequence]);
      const row = result.rows[0];
      if (!row) return {};
      return { record: {
        byteLength: row.canonical_length + (row.image?.length ?? 0),
        cursor: position, installationId: row.installation_id, record: recordForDelivery(row.record, { sourceId: row.source_id, windowId: row.window_id, paneId: row.pane_id }),
        image: row.image, committedAt: row.committed_at.toISOString(),
      } };
    });
  }

  /** The joined service supplies the highest completed delivery for this lease, not a value supplied by the CLI. */
  ack(key: Lease, through: Cursor, deliveredThrough: Cursor | null) {
    return this.store.write(async db => {
      const head = await headFor(db, key.fleetId, true);
      const consumer = await leasedConsumer(db, key);
      const throughSequence = sequence(through.sequence);
      const acknowledged = BigInt(consumer.ack_sequence ?? "0");
      if (through.epoch !== head.epoch) throw new JournalError("annotation_cursor_invalid");
      if (throughSequence < acknowledged) throw new JournalError("annotation_cursor_invalid");
      if (throughSequence === acknowledged) return { consumerId: key.consumerId, ackCursor: cursor(head.epoch, acknowledged) };
      if (!deliveredThrough || deliveredThrough.epoch !== head.epoch ||
          throughSequence > sequence(deliveredThrough.sequence) ||
          throughSequence < BigInt(startAt(consumer, head).sequence) || gapFor(head, startAt(consumer, head))) {
        throw new JournalError("annotation_cursor_invalid");
      }
      await this.saveAck(db, key, through);
      return { consumerId: key.consumerId, ackCursor: through };
    });
  }

  ackGap(key: Lease, gapId: string, deliveredGap: HistoryGap | null) {
    return this.store.write(async db => {
      const head = await headFor(db, key.fleetId, true);
      const consumer = await leasedConsumer(db, key);
      if (consumer.last_gap_id === gapId && consumer.ack_sequence !== null) {
        return { consumerId: key.consumerId, ackCursor: cursor(head.epoch, consumer.ack_sequence), gapId };
      }
      if (!deliveredGap || deliveredGap.gapId !== gapId ||
          !sameCursor(deliveredGap.requestedCursor, startAt(consumer, head)) ||
          deliveredGap.throughCursor.epoch !== head.epoch) {
        throw new JournalError("annotation_gap_mismatch");
      }
      await db.query(`UPDATE annotation_consumers SET ack_sequence=$3,last_gap_id=$4
        WHERE fleet_id=$1 AND consumer_id=$2`,
      [key.fleetId, key.consumerId, deliveredGap.throughCursor.sequence, gapId]);
      return { consumerId: key.consumerId, ackCursor: deliveredGap.throughCursor, gapId };
    });
  }

  private async saveAck(db: AnnotationQuery, key: Lease, acknowledged: Cursor) {
    await db.query("UPDATE annotation_consumers SET ack_sequence=$3 WHERE fleet_id=$1 AND consumer_id=$2",
      [key.fleetId, key.consumerId, acknowledged.sequence]);
  }

  retire(key: Consumer, expected: Cursor | null) {
    return this.store.write(async db => {
      const head = await headFor(db, key.fleetId, true);
      const consumer = await consumerFor(db, key);
      if (!consumer) throw new JournalError("annotation_consumer_not_found");
      const ack = consumer.ack_sequence === null ? null : cursor(head.epoch, consumer.ack_sequence);
      if (!sameCursor(expected, ack)) throw new JournalError("annotation_ack_cursor_mismatch");
      if (consumer.retirement) return consumer.retirement;
      const start = startAt(consumer, head);
      const hasUnread = head.head !== "0" && (start.epoch !== head.epoch || BigInt(start.sequence) <= BigInt(head.head));
      const outcome = {
        consumerId: key.consumerId, expectedAckCursor: expected,
        discardedFromCursor: hasUnread ? start : null,
        discardedThroughCursor: hasUnread ? headCursor(head) : null,
      };
      await db.query("UPDATE annotation_consumers SET retirement=$3,lease_id=NULL,lease_connected=false,retired_at=clock_timestamp() WHERE fleet_id=$1 AND consumer_id=$2",
        [key.fleetId, key.consumerId, outcome]);
      return { ...outcome, replacedLeaseId: consumer.lease_id };
    });
  }

  disconnect(key: Lease) {
    return this.store.write(async db => {
      await db.query(`UPDATE annotation_consumers SET lease_connected=false
        WHERE fleet_id=$1 AND consumer_id=$2 AND lease_id=$3 AND lease_connected`,
      [key.fleetId, key.consumerId, key.leaseId]);
    });
  }

  /** Invoke once during verified service startup before accepting joined sessions. */
  fenceLeases(fleetId: string) {
    return this.store.write(async db => {
      await db.query(`UPDATE annotation_consumers SET lease_id=NULL,lease_connected=false
        WHERE fleet_id=$1 AND lease_id IS NOT NULL`, [fleetId]);
    });
  }

  /** Prefix maintenance keeps permanent idempotency receipts and recoverable Notes originals. */
  compact(fleetId: string) {
    return this.store.write(async db => {
      const head = await headFor(db, fleetId, true);
      await retainPrefix(db, fleetId, head, undefined, this.store.preserve !== undefined);
    });
  }
}

export { AnnotationSubscription } from "./subscription.js";
