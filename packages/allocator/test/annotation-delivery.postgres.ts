import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool } from "pg";
import {
  AnnotationJournal, AnnotationSubscription, type AnnotationJournalStore, type AnnotationRecord,
} from "../src/annotations/index.js";
import {
  bindFirstFleet, deliveryState, emptyAnnotationOutbox, nextPending, reconcileReleases,
  recordAcceptance, stageDone, type AnnotationOutboxState,
} from "../../electron/src/annotations/outbox.js";

const database = process.env.SURF_ACE_ANNOTATION_TEST_DATABASE_URL;
const png = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63507048f80f00030401c0802870da0000000049454e44ae426082",
  "hex",
);

test("offline Done survives restart and retirement, append reply loss, and independent consumer resume", async () => {
  if (!database) throw new Error("Set SURF_ACE_ANNOTATION_TEST_DATABASE_URL to an empty disposable PostgreSQL database");
  let pool = new Pool({ connectionString: database });
  const store: AnnotationJournalStore = {
    read: async work => {
      const client = await pool.connect();
      try { return await work(client); } finally { client.release(); }
    },
    write: async work => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await work(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
    resolveOrigin: async (db, producer, origin) => {
      const result = await db.query<{ window_id: string | null; pane_id: string | null }>(
        `SELECT window_id,pane_id FROM historical_origins WHERE fleet_id=$1 AND installation_id=$2
          AND window_ref=$3 AND ($4::text IS NULL OR pane_ref=$4)`,
        [producer.fleetId, producer.installationId, origin.windowRef, origin.paneRef ?? null]);
      assert.equal(result.rows.length, 1);
      return { windowId: result.rows[0]!.window_id, paneId: result.rows[0]!.pane_id };
    },
  };
  try {
    await pool.query(await readFile(new URL("../sql/annotation-journal.sql", import.meta.url), "utf8"));
    await pool.query(`CREATE TABLE historical_origins(fleet_id text, installation_id text, window_ref text, pane_ref text,
      window_id text, pane_id text);
      INSERT INTO historical_origins VALUES ('fleet','display','9','10',NULL,NULL), ('vector','I1','9','10',NULL,NULL)`);
    const producer = { fleetId: "fleet", installationId: "display" };
    const a = { fleetId: "fleet", consumerId: "a" };
    const b = { fleetId: "fleet", consumerId: "b" };
    let journal = new AnnotationJournal(store);
    const watchA = await journal.watch(a);
    const watchB = await journal.watch(b);
    assert.equal(watchA.ackCursor, null);
    assert.equal(watchB.ackCursor, null);

    let outbox = emptyAnnotationOutbox();
    const original = {
      entryId: "entry", presentationRevision: 4, frameId: "frame", contextKey: "context", openedAt: 10, updatedAt: 12,
      viewport: { x: 9, y: 17, width: 120, height: 100, scale: 2, scrollOffset: { x: 4, y: 67 } },
      strokes: [{
        strokeId: "ink", points: [{ x: 15.75, y: 25.125, pressure: 0.7 }],
        bbox: { x: 15.75, y: 25.125, width: 0, height: 0 }, startedAt: 11, endedAt: 12,
      }],
      image: png.toString("base64"),
    };
    const eventId = stageDone(outbox, original, { fleetId: null, windowRef: "9", paneRef: "10" });
    const saved = JSON.stringify(outbox);
    outbox = JSON.parse(saved) as AnnotationOutboxState;
    assert.deepEqual(deliveryState(outbox, eventId), { phase: "saved" });
    assert.equal(nextPending(outbox, "fleet"), undefined);
    bindFirstFleet(outbox, "fleet");
    reconcileReleases(outbox, "other-fleet", ["9", "10"]);
    assert.equal(nextPending(outbox, "fleet"), undefined);
    reconcileReleases(outbox, "fleet", ["9", "10"]);
    assert.equal(nextPending(outbox, "independent-fleet"), undefined);
    const first = nextPending(outbox, "fleet")!;

    assert.deepEqual(first.record.source, {
      windowRef: "9", windowAssignment: null, paneRef: "10", paneAssignment: null,
    });

    // Commit through the production adapter and intentionally discard its reply.
    await journal.append(producer, first.record, first.bytes);
    assert.deepEqual(deliveryState(outbox, eventId), { phase: "saved" });
    const committed = await journal.read({ ...a, leaseId: watchA.leaseId });
    assert.ok(committed.record);
    await pool.end();
    pool = new Pool({ connectionString: database });
    journal = new AnnotationJournal(store);
    outbox = JSON.parse(JSON.stringify(outbox)) as AnnotationOutboxState;
    const retry = nextPending(outbox, "fleet")!;
    assert.notEqual(retry.record.frame.image.transferId, first.record.frame.image.transferId);
    const receipt = await journal.append(producer, retry.record, retry.bytes);
    assert.equal(receipt.duplicate, true);
    assert.deepEqual(receipt.cursor, committed.record.cursor);
    assert.equal(receipt.committedAt, committed.record.committedAt);
    assert.equal(receipt.sourceId, committed.record.record.source.sourceId);
    assert.equal((await pool.query("SELECT count(*) FROM annotation_receipts")).rows[0].count, "1");
    recordAcceptance(outbox, "fleet", eventId, receipt.cursor);
    assert.deepEqual(deliveryState(outbox, eventId), { phase: "delivered", cursor: receipt.cursor });
    assert.equal(nextPending(outbox, "fleet"), undefined);

    // A's explicit acknowledgement commits. Its response is not used to resume.
    await journal.ack({ ...a, leaseId: watchA.leaseId }, receipt.cursor, committed.record.cursor);
    const resumedA = await journal.resume(a);
    const resumedB = await journal.resume(b);
    assert.deepEqual(resumedA.ackCursor, receipt.cursor);
    assert.equal(resumedB.ackCursor, null);
    assert.deepEqual(await journal.read({ ...a, leaseId: resumedA.leaseId }), {});
    const retained = await journal.read({ ...b, leaseId: resumedB.leaseId });
    assert.ok(retained.record);
    assert.deepEqual(retained.record.cursor, receipt.cursor);
    assert.deepEqual(retained.record.image, png);
    assert.equal(retained.record.record.kind, "frame_commit");
    const frameRecord = retained.record.record;
    assert.deepEqual(frameRecord.source, { sourceId: receipt.sourceId, windowId: null, paneId: null });
    assert.equal(frameRecord.entryId, original.entryId);
    assert.deepEqual(frameRecord.frame.strokes, original.strokes);
    assert.deepEqual(frameRecord.frame.viewport, original.viewport);
    await assert.rejects(journal.ack({ ...b, leaseId: watchB.leaseId }, receipt.cursor, receipt.cursor),
      { code: "annotation_lease_replaced" });

    // A history gap is explicit and separate from source gaps in the ordered log.
    const old = { fleetId: "fleet", consumerId: "previous-epoch" };
    const oldLease = await journal.watch(old, { epoch: "0".repeat(32), sequence: "4" });
    const lease = { ...old, leaseId: oldLease.leaseId };
    const missing = await journal.read(lease);
    assert.ok(missing.gap);
    assert.equal(missing.gap.reason, "epoch_changed");
    assert.deepEqual(missing.gap.throughCursor, { epoch: receipt.cursor.epoch, sequence: "0" });
    await journal.ackGap(lease, missing.gap.gapId, missing.gap);
    const afterGap = await journal.read(lease);
    assert.deepEqual(afterGap.record?.cursor, receipt.cursor);

    // Compaction only removes a fully acknowledged prefix and keeps the original receipt.
    await pool.query("UPDATE annotation_receipts SET committed_at='2000-01-01Z'");
    await journal.compact("fleet");
    assert.equal((await pool.query("SELECT count(*) FROM annotation_payloads")).rows[0].count, "1");
    await journal.ack({ ...b, leaseId: resumedB.leaseId }, receipt.cursor, retained.record.cursor);
    await journal.ack(lease, receipt.cursor, receipt.cursor);
    await journal.compact("fleet");
    assert.equal((await pool.query("SELECT count(*) FROM annotation_payloads")).rows[0].count, "0");
    const afterCompaction = await journal.append(producer, retry.record, retry.bytes);
    assert.equal(afterCompaction.duplicate, true);
    assert.deepEqual(afterCompaction.cursor, receipt.cursor);
    const sourceLoss = {
      kind: "source_gap" as const,
      sourceEpoch: retry.record.sourceEpoch,
      source: { windowRef: retry.record.source.windowRef, windowAssignment: null },
      sourceSequence: "3",
      sourceEventId: "explicit-source-loss",
      lostFromSequence: "2",
      lostThroughSequence: "3",
      reason: "source_record_rejected" as const,
    };
    const publisherGap = await journal.append(producer, sourceLoss);
    assert.equal(publisherGap.cursor.sequence, "2");
    const origin = { fleetId: "fleet", consumerId: "history-from-start" };
    const fromStart = await journal.watch(origin, receipt.cursor);
    let receiveGap!: (gapId: string) => void;
    const emittedGap = new Promise<string>(resolve => { receiveGap = resolve; });
    let receiveRecord!: (record: unknown) => void;
    let fail!: (reason: unknown) => void;
    const emittedRecord = new Promise<unknown>((resolve, reject) => { receiveRecord = resolve; fail = reject; });
    const subscription = new AnnotationSubscription(
      { ...origin, leaseId: fromStart.leaseId }, journal,
      async event => { receiveRecord(event.record); },
      async event => {
        assert.equal(event.reason, "cursor_expired");
        assert.deepEqual(event.availableFromCursor, publisherGap.cursor);
        receiveGap(event.gapId);
      },
      fail,
    );
    try {
      subscription.wake();
      const gapId = await Promise.race([emittedGap, emittedRecord.then(() => { throw new Error("record sent before gap ACK"); })]);
      const gapAck = await subscription.ackGap(gapId);
      assert.deepEqual(gapAck.ackCursor, receipt.cursor);
      subscription.resumeAfterGapAck(gapId);
      assert.deepEqual(await emittedRecord, {
        ...sourceLoss, source: { sourceId: receipt.sourceId, windowId: null, paneId: null },
      });
    } finally {
      subscription.close();
    }


    // Frozen append and replay vectors from the outbound annotation contract.
    const vectorPath = new URL("./fixtures/annotation-append-replay.json", import.meta.url);
    const vectors = JSON.parse(await readFile(vectorPath, "utf8")) as { record: AnnotationRecord }[];
    const vectorSource = { fleetId: "vector", installationId: "I1" };
    const originalReceipt = await journal.append(vectorSource, vectors[0]!.record, png);
    await pool.end();
    pool = new Pool({ connectionString: database });
    journal = new AnnotationJournal(store);
    const recoveredReceipt = await journal.append(vectorSource, vectors[1]!.record, png);
    assert.deepEqual(recoveredReceipt, { ...originalReceipt, duplicate: true });
    const altered = structuredClone(vectors[1]!.record);
    if (altered.kind !== "frame_commit") throw new Error("Expected frame commit replay vector");
    altered.frame.image.name = "changed.png";
    await assert.rejects(journal.append(vectorSource, altered, png), { code: "annotation_source_event_conflict" });
    const alteredSource = structuredClone(vectors[1]!.record);
    alteredSource.source.windowAssignment = { id: "new-object", generation: 7 };
    await assert.rejects(journal.append(vectorSource, alteredSource, png), { code: "annotation_source_event_conflict" });
  } finally {
    await pool.end();
  }
});
