import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool } from "pg";
import {
  AnnotationJournal, AnnotationSubscription, type AnnotationJournalStore, type AnnotationRecord,
} from "../src/annotations/index.js";
import {
  bindFirstFleet, deliveryState, emptyAnnotationOutbox, finalizeWindow, nextPending, reconcileAssignments, reconcileReleases,
  recordAcceptance, sealGaps, stageDone, stageLiveDelta, type AnnotationOutboxState,
} from "../../electron/src/annotations/outbox.js";
import { AnnotationDelivery, AnnotationRecordRejected } from "../../electron/src/annotations/delivery.js";

const database = process.env.SURF_ACE_ANNOTATION_TEST_DATABASE_URL;
const png = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63507048f80f00030401c0802870da0000000049454e44ae426082",
  "hex",
);

test("offline Done survives restart and retirement, append reply loss, and independent consumer resume", { timeout: 30_000 }, async () => {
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
    const unnamedSource = {
      fleetId: null, windowRef: "9", paneRef: "10", windowAssignment: null, paneAssignment: null,
    };
    const eventId = stageDone(outbox, original, unnamedSource);
    const saved = JSON.stringify(outbox);
    outbox = JSON.parse(saved) as AnnotationOutboxState;
    assert.deepEqual(deliveryState(outbox, eventId), { phase: "saved", deferred: false });
    assert.equal(nextPending(outbox, "fleet"), undefined);
    bindFirstFleet(outbox, "fleet");
    reconcileReleases(outbox, "other-fleet", ["9", "10"]);
    assert.equal(nextPending(outbox, "fleet"), undefined);
    reconcileReleases(outbox, "fleet", ["unrelated"]);
    assert.equal(nextPending(outbox, "fleet"), undefined);
    reconcileReleases(outbox, "fleet", ["9", "10"]);
    assert.equal(nextPending(outbox, "independent-fleet"), undefined);
    const first = nextPending(outbox, "fleet")!;

    if (first.record.kind !== "frame_commit") throw new Error("Expected a frame");
    assert.deepEqual(first.record.source, {
      windowRef: "9", windowAssignment: null, paneRef: "10", paneAssignment: null,
    });

    reconcileAssignments(outbox, [{
      fleetId: "fleet", windowRef: "9", windowAssignment: { id: "unrelated-window", generation: 1 },
      panes: [{ ref: "10", assignment: { id: "unrelated-pane", generation: 2 } }],
    }]);
    assert.deepEqual(nextPending(outbox, "fleet")?.record.source, first.record.source);

    // Commit through the production adapter and intentionally discard its reply.
    await journal.append(producer, first.record, first.bytes);
    assert.deepEqual(deliveryState(outbox, eventId), { phase: "saved", deferred: false });
    const committed = await journal.read({ ...a, leaseId: watchA.leaseId });
    assert.ok(committed.record);
    await pool.end();
    pool = new Pool({ connectionString: database });
    journal = new AnnotationJournal(store);
    outbox = JSON.parse(JSON.stringify(outbox)) as AnnotationOutboxState;
    const retry = nextPending(outbox, "fleet")!;
    if (retry.record.kind !== "frame_commit") throw new Error("Expected a replayed frame");
    assert.notEqual(retry.record.frame.image.transferId, first.record.frame.image.transferId);
    const receipt = await journal.append(producer, retry.record, retry.bytes);
    assert.equal(receipt.duplicate, true);
    assert.deepEqual(receipt.cursor, committed.record.cursor);
    assert.equal(receipt.committedAt, committed.record.committedAt);
    assert.equal(receipt.sourceId, committed.record.record.source.sourceId);
    assert.equal((await pool.query("SELECT count(*) FROM annotation_receipts")).rows[0].count, "1");
    recordAcceptance(outbox, "fleet", eventId, receipt.cursor);
    assert.equal(outbox.windows.length, 0);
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
      { code: "annotation_consumer_lease_stale" });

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

    // Explicit null from a live unnamed inventory must wait for its first real assignment.
    const live = { fleetId: "live-claim", installationId: "display" };
    const liveDraft = emptyAnnotationOutbox();
    const liveEvent = stageDone(liveDraft, original, unnamedSource);
    const liveState: AnnotationOutboxState = JSON.parse(JSON.stringify(liveDraft));
    bindFirstFleet(liveState, live.fleetId);
    assert.equal(nextPending(liveState, live.fleetId), undefined);
    const claim = {
      fleetId: live.fleetId, windowRef: "9", windowAssignment: { id: "w13", generation: 13 },
      panes: [{ ref: "10", assignment: { id: "p14", generation: 14 } }],
    };
    reconcileAssignments(liveState, [{ ...claim, panes: [] }]);
    assert.equal(nextPending(liveState, live.fleetId), undefined);
    reconcileAssignments(liveState, [claim]);
    const liveAppend = nextPending(liveState, live.fleetId)!;
    assert.equal(liveAppend.record.sourceEventId, liveEvent);
    assert.deepEqual(liveAppend.record.source, {
      windowRef: "9", paneRef: "10", windowAssignment: { id: "w13", generation: 13 },
      paneAssignment: { id: "p14", generation: 14 },
    });
    claim.windowAssignment.id = "changed-in-caller";
    claim.panes[0]!.assignment.id = "changed-in-caller";
    reconcileAssignments(liveState, [claim]);
    reconcileReleases(liveState, live.fleetId, ["9", "10"]);
    assert.deepEqual(nextPending(liveState, live.fleetId)?.record.source, liveAppend.record.source);
    await pool.query("INSERT INTO historical_origins VALUES ('live-claim','display','9','10','w13','p14')");
    const liveReceipt = await journal.append(live, liveAppend.record, liveAppend.bytes);
    const liveReader = { fleetId: live.fleetId, consumerId: "observe" };
    const liveWatch = await journal.watch(liveReader);
    const deliveredLive = await journal.read({ ...liveReader, leaseId: liveWatch.leaseId });
    assert.deepEqual(deliveredLive.record?.record.source, { sourceId: liveReceipt.sourceId, windowId: "w13", paneId: "p14" });

    // Existing drawing flushes share the restored FIFO with Done. An explicit final close
    // preserves the journal work until its last ACK, then removes the drained partition.
    const deltaProducer = { fleetId: "delta", installationId: "display" };
    await pool.query("INSERT INTO historical_origins VALUES ('delta','display','9','10','w13','p14')");
    const deltaDraft = emptyAnnotationOutbox();
    const incremental = {
      entryId: original.entryId, frameId: original.frameId, viewport: original.viewport,
      strokes: original.strokes, sourceTimestamp: "2026-12-14T20:00:00.000Z",
    };
    const deltaId = stageLiveDelta(deltaDraft, incremental, unnamedSource);
    const doneId = stageDone(deltaDraft, original, unnamedSource);
    finalizeWindow(deltaDraft, "9");
    const deltaState: AnnotationOutboxState = JSON.parse(JSON.stringify(deltaDraft));
    bindFirstFleet(deltaState, deltaProducer.fleetId);
    reconcileAssignments(deltaState, [{
      fleetId: deltaProducer.fleetId, windowRef: "9", windowAssignment: { id: "w13", generation: 13 },
      panes: [{ ref: "10", assignment: { id: "p14", generation: 14 } }],
    }]);
    const incrementalAppend = nextPending(deltaState, deltaProducer.fleetId)!;
    assert.equal(incrementalAppend.record.sourceEventId, deltaId);
    assert.equal(incrementalAppend.record.kind, "live_delta");
    assert.equal(incrementalAppend.record.sourceSequence, "1");
    assert.equal(incrementalAppend.bytes, undefined);
    const deltaAck = await journal.append(deltaProducer, incrementalAppend.record);
    recordAcceptance(deltaState, deltaProducer.fleetId, deltaId, deltaAck.cursor);
    assert.equal(deltaState.windows.length, 1);
    const completedAppend = nextPending(deltaState, deltaProducer.fleetId)!;
    assert.equal(completedAppend.record.sourceEventId, doneId);
    assert.equal(completedAppend.record.kind, "frame_commit");
    assert.equal(completedAppend.record.sourceSequence, "2");
    assert.deepEqual(completedAppend.bytes, png);
    const doneAck = await journal.append(deltaProducer, completedAppend.record, completedAppend.bytes);
    assert.equal(doneAck.sourceId, deltaAck.sourceId);
    recordAcceptance(deltaState, deltaProducer.fleetId, doneId, doneAck.cursor);
    assert.equal(deltaState.windows.length, 0);
    const reader = { fleetId: deltaProducer.fleetId, consumerId: "delta-reader" };
    const deltaLease = { ...reader, leaseId: (await journal.watch(reader)).leaseId };
    const deliveredDelta = await journal.read(deltaLease);
    assert.ok(deliveredDelta.record);
    assert.equal(deliveredDelta.record.record.kind, "live_delta");
    assert.deepEqual(deliveredDelta.record.record.strokes, incremental.strokes);
    assert.deepEqual(deliveredDelta.record.record.viewport, incremental.viewport);
    assert.equal(deliveredDelta.record.record.sourceTimestamp, incremental.sourceTimestamp);

    // A candidate which barely fits before allocation must be charged for the persisted assignments.
    const nearLimit = emptyAnnotationOutbox();
    const probe = emptyAnnotationOutbox();
    for (let i = 0; i < 5; i++) stageDone(probe, { ...original, image: "" }, unnamedSource);
    const baseBytes = Buffer.byteLength(JSON.stringify(probe.windows[0]));
    const image = "A".repeat(13_500_000);
    for (let i = 0; i < 4; i++) stageDone(nearLimit, { ...original, image }, unnamedSource);
    const lastImageBytes = 67_108_864 - 16_384 - baseBytes - 4 * image.length - 8;
    const lastEvent = stageDone(nearLimit, { ...original, image: "A".repeat(lastImageBytes - lastImageBytes % 4) }, unnamedSource);
    assert.equal(deliveryState(nearLimit, lastEvent)?.phase, "unavailable");
    const largeId = "w9223372036854775807";
    bindFirstFleet(nearLimit, "10000000-0000-0000-0000-000000000000");
    reconcileAssignments(nearLimit, [{
      fleetId: "10000000-0000-0000-0000-000000000000", windowRef: "9",
      windowAssignment: { id: largeId, generation: Number(9_223_372_036_854_775_807n) },
      panes: [{ ref: "10", assignment: { id: "p9223372036854775807", generation: Number(9_223_372_036_854_775_807n) } }],
    }]);
    assert.ok(Buffer.byteLength(JSON.stringify(nearLimit.windows[0])) <= 67_108_864);
    assert.equal(nextPending(nearLimit, "10000000-0000-0000-0000-000000000000")?.record.source.windowAssignment?.id, largeId);

    // A rejected frame becomes a sealed singleton gap. Its successor can still deliver.
    const rejectionProducer = { fleetId: "rejection", installationId: "display" };
    await pool.query("INSERT INTO historical_origins VALUES ('rejection','display','9','10','w9','p10')");
    const named = {
      fleetId: rejectionProducer.fleetId, windowRef: "9", paneRef: "10",
      windowAssignment: { id: "w9", generation: 9 }, paneAssignment: { id: "p10", generation: 10 },
    };
    let rejectedState = emptyAnnotationOutbox();
    const invalid = stageDone(rejectedState, { ...original, image: Buffer.from("invalid PNG").toString("base64") }, named);
    const retainedFrame = stageDone(rejectedState, original, named);
    let report!: () => void;
    const interrupted = new Promise<void>(resolve => { report = resolve; });
    let finished!: () => void;
    const delivered = new Promise<void>(resolve => { finished = resolve; });
    const offers: string[] = [];
    let disconnect = true;
    const pump = new AnnotationDelivery(
      () => rejectedState,
      async edit => {
        const draft = JSON.parse(JSON.stringify(rejectedState)) as AnnotationOutboxState;
        edit(draft);
        rejectedState = draft;
        if (deliveryState(rejectedState, retainedFrame)?.phase === "delivered") finished();
      },
      error => {
        if (!(error instanceof AnnotationRecordRejected)) report();
      },
    );
    pump.setSession({
      fleetId: named.fleetId,
      async appendAnnotation({ record, bytes }) {
        offers.push(record.kind);
        if (disconnect) {
          disconnect = false;
          throw new Error("lost transport before outcome");
        }
        try {
          return await journal.append(rejectionProducer, record, bytes);
        } catch (error) {
          if (error instanceof Error && error.message === "annotation_context_image_invalid") {
            throw new AnnotationRecordRejected("annotation_context_image_invalid");
          }
          throw error;
        }
      },
    });
    await interrupted;
    assert.equal(deliveryState(rejectedState, invalid)?.phase, "saved");
    assert.equal(nextPending(rejectedState, named.fleetId)?.record.sourceEventId, invalid);
    pump.wake();
    await delivered;
    assert.deepEqual(offers, ["frame_commit", "frame_commit", "source_gap", "frame_commit"]);
    const diagnostic = deliveryState(rejectedState, invalid);
    assert.equal(diagnostic?.phase, "unavailable");
    assert.ok(diagnostic && "errorCode" in diagnostic);
    assert.equal(diagnostic.errorCode, "annotation_context_image_invalid");
    const rejectedRows = await pool.query("SELECT record FROM annotation_payloads WHERE fleet_id='rejection' ORDER BY sequence");
    assert.deepEqual(rejectedRows.rows.map(item => [item.record.kind, item.record.sourceSequence]),
      [["source_gap", "1"], ["frame_commit", "2"]]);

    // An ACK on another request arrives before the final-send completion callback.
    const racing = { fleetId: named.fleetId, consumerId: "cross-socket" };
    const racingLease = { ...racing, leaseId: (await journal.watch(racing)).leaseId };
    let finalPart!: (sequence: string) => void;
    let releaseSend!: () => void;
    const sendCallback = new Promise<void>(resolve => { releaseSend = resolve; });
    let seen = new Promise<string>(resolve => { finalPart = resolve; });
    let failDelivery!: (error: unknown) => void;
    const failed = new Promise<never>((_, reject) => { failDelivery = reject; });
    const racingSubscription = new AnnotationSubscription(racingLease, journal, async event => {
      finalPart(event.cursor.sequence);
      if (event.cursor.sequence === "1") await sendCallback;
    }, async () => { throw new Error("unexpected history gap"); }, failDelivery);
    try {
      racingSubscription.wake();
      assert.equal(await Promise.race([seen, failed]), "1");
      const cursorOne = (await journal.read(racingLease)).record!.cursor;
      let ackSettled = false;
      const racingAck = racingSubscription.ack(cursorOne).then(result => { ackSettled = true; return result; });
      await setImmediate();
      assert.equal(ackSettled, false);
      seen = new Promise<string>(resolve => { finalPart = resolve; });
      releaseSend();
      assert.deepEqual((await racingAck).ackCursor, cursorOne);
      assert.equal(await Promise.race([seen, failed]), "2");
      const cursorTwo = { ...cursorOne, sequence: "2" };
      assert.deepEqual((await racingSubscription.ack(cursorTwo)).ackCursor, cursorTwo);
      assert.deepEqual((await racingSubscription.ack(cursorTwo)).ackCursor, cursorTwo);
      await assert.rejects(racingSubscription.ack(cursorOne), { code: "annotation_cursor_invalid" });
    } finally {
      racingSubscription.close();
    }

    // A complete backlog already exists before watch. ACK alone must release record-window credit.
    const backlogProducer = { fleetId: "backlog", installationId: "I1" };
    await pool.query("INSERT INTO historical_origins VALUES ('backlog','I1','9','10',NULL,NULL)");
    for (let index = 1; index <= 33; index++) {
      await journal.append(backlogProducer, {
        ...vectors[0]!.record, sourceSequence: String(index), sourceEventId: `backlog-${index}`,
      }, png);
    }
    const backlogReader = { fleetId: "backlog", consumerId: "credit-reader" };
    const backlogLease = { ...backlogReader, leaseId: (await journal.watch(backlogReader)).leaseId };
    let batchComplete!: () => void;
    const firstBatch = new Promise<void>(resolve => { batchComplete = resolve; });
    let lastDelivered!: () => void;
    const finalRecord = new Promise<void>(resolve => { lastDelivered = resolve; });
    let reportBacklogFailure!: (error: unknown) => void;
    const backlogFailure = new Promise<never>((_, reject) => { reportBacklogFailure = reject; });
    const observed: string[] = [];
    const backlogSubscription = new AnnotationSubscription(backlogLease, journal, async event => {
      observed.push(event.cursor.sequence);
      if (event.cursor.sequence === "32") batchComplete();
      if (event.cursor.sequence === "33") lastDelivered();
    }, async () => { throw new Error("unexpected backlog history gap"); }, reportBacklogFailure);
    try {
      backlogSubscription.wake();
      await Promise.race([firstBatch, backlogFailure]);
      await setImmediate();
      assert.deepEqual(observed, Array.from({ length: 32 }, (_, index) => String(index + 1)));
      const first = (await journal.read(backlogLease)).record!.cursor;
      const outcome = await backlogSubscription.ack({ ...first, sequence: "32" });
      assert.equal(outcome.ackCursor.sequence, "32");
      await Promise.race([finalRecord, backlogFailure]);
      assert.equal(observed.length, 33);
      assert.equal(observed.at(-1), "33");
    } finally {
      backlogSubscription.close();
    }

    // Existing publisher record bound reserves a slot for a sticky, independently sealed gap.
    // Upgrade after the legacy server committed but its receipt was lost.
    // Construct the old wire representation independently of the current exporter.
    const legacyProducer = { fleetId: "legacy-upgrade", installationId: "display" };
    await pool.query("INSERT INTO historical_origins VALUES ('legacy-upgrade','display','9','10',NULL,NULL)");
    const legacySource = { ...unnamedSource, fleetId: legacyProducer.fleetId };
    let legacyQueue = emptyAnnotationOutbox();
    const legacyId = stageDone(legacyQueue, original, legacySource);
    const beforeUpgrade = nextPending(legacyQueue, legacyProducer.fleetId)!;
    if (beforeUpgrade.record.kind !== "frame_commit") throw new Error("Expected legacy frame");
    const { presentationRevision: ignoredRevision, ...oldFrame } = beforeUpgrade.record.frame;
    const legacyRecord = { ...beforeUpgrade.record, frame: oldFrame };
    const lost = await journal.append(legacyProducer, legacyRecord, beforeUpgrade.bytes);
    legacyQueue = JSON.parse(JSON.stringify(legacyQueue));
    const followingId = stageDone(legacyQueue, { ...original, frameId: "following-upgrade" }, legacySource);
    const upgradedRetry = nextPending(legacyQueue, legacyProducer.fleetId)!;
    const recovered = await journal.append(legacyProducer, upgradedRetry.record, upgradedRetry.bytes);
    assert.equal(recovered.duplicate, true);
    assert.deepEqual(recovered.cursor, lost.cursor);
    recordAcceptance(legacyQueue, legacyProducer.fleetId, legacyId, recovered.cursor);
    const following = nextPending(legacyQueue, legacyProducer.fleetId)!;
    assert.equal(following.record.sourceEventId, followingId, "Upgrade retry unblocks the following drawing");
    await journal.append(legacyProducer, following.record, following.bytes);

    // Done saves offline even behind exhausted staging and gaps (product contract §Drawing).
    const deferredProducer = { fleetId: "offline-completed", installationId: "display" };
    await pool.query("INSERT INTO historical_origins VALUES ('offline-completed','display','9','10',NULL,NULL)");
    const deferredSource = { ...named, fleetId: deferredProducer.fleetId };
    let full = emptyAnnotationOutbox();
    const modern = { ...original, formatVersion: 1 as const, coordinateSpace: "viewport-points" as const,
      markedPreview: png.toString("base64") };
    const prefix = Array.from({ length: 255 }, (_, index) =>
      stageDone(full, { ...modern, frameId: `full-${index}` }, deferredSource));
    const earlierGap = stageDone(full, original, deferredSource);
    const waiting = { ...modern, frameId: "completed-offline" };
    const completedId = stageDone(full, waiting, deferredSource);
    const laterGap = stageDone(full, original, deferredSource);
    const followingCompleted = stageDone(full, { ...modern, frameId: "following-offline" }, deferredSource);
    assert.notEqual(earlierGap, laterGap, "Losses on either side of Done must remain separate");
    assert.equal(deliveryState(full, completedId)?.phase, "saved");
    full = JSON.parse(JSON.stringify(full)); // installation restart before connection
    finalizeWindow(full, deferredSource.windowRef);
    full = JSON.parse(JSON.stringify(full)); // final close must retain completed delivery intent
    const expectedIds = [...prefix, earlierGap, completedId, laterGap, followingCompleted];
    const seen: string[] = [];
    for (const id of expectedIds) {
      const pending = nextPending(full, deferredProducer.fleetId)!;
      assert.equal(pending.record.sourceEventId, id);
      if (id === earlierGap || id === laterGap) {
        assert.equal(pending.record.kind, "source_gap");
        const sequence = id === earlierGap ? "256" : "258";
        assert.equal(pending.record.lostFromSequence, sequence);
        assert.equal(pending.record.lostThroughSequence, sequence);
      }
      if (id === completedId) {
        assert.equal(pending.record.kind, "frame_commit");
        if (pending.record.kind !== "frame_commit") throw new Error("Expected completed frame");
        assert.deepEqual(pending.record.frame.strokes, waiting.strokes);
        assert.deepEqual(pending.record.frame.viewport, waiting.viewport);
        assert.equal(pending.record.entryId, waiting.entryId);
        assert.equal(pending.record.source.paneRef, deferredSource.paneRef);
        assert.equal(pending.bytes!.toString("base64"), waiting.image);
      }
      const accepted = await journal.append(deferredProducer, pending.record, pending.bytes);
      if (id === completedId) {
        // Server committed, but no receipt reached the display before another restart.
        full = JSON.parse(JSON.stringify(full));
        const retry = nextPending(full, deferredProducer.fleetId)!;
        assert.equal(retry.record.sourceEventId, completedId);
        assert.equal(retry.record.sourceSequence, pending.record.sourceSequence);
        const recovered = await journal.append(deferredProducer, retry.record, retry.bytes);
        assert.equal(recovered.duplicate, true);
        assert.deepEqual(recovered.cursor, accepted.cursor);
      }
      seen.push(id);
      recordAcceptance(full, deferredProducer.fleetId, id, accepted.cursor);
    }
    assert.deepEqual(seen, expectedIds);
    assert(!nextPending(full, deferredProducer.fleetId));
    assert.equal((await pool.query("SELECT count(*) FROM annotation_payloads WHERE fleet_id='offline-completed'")).rows[0].count,
      String(expectedIds.length), "Lost receipt must not append a second completed drawing");

    const overflow = emptyAnnotationOutbox();
    const firstOverflow = Array.from({ length: 256 }, () => stageDone(overflow, original, named)).at(-1)!;
    assert.equal(stageDone(overflow, original, named), firstOverflow);
    assert.equal(deliveryState(overflow, firstOverflow)?.phase, "unavailable");
    sealGaps(overflow, named.fleetId);
    const secondOverflow = stageDone(overflow, original, named);
    assert.notEqual(secondOverflow, firstOverflow);
    for (let index = 0; index < 255; index++) {
      const next = nextPending(overflow, named.fleetId)!;
      assert.equal(next.record.kind, "frame_commit");
      recordAcceptance(overflow, named.fleetId, next.record.sourceEventId, receipt.cursor);
    }
    const sealed = nextPending(overflow, named.fleetId)!.record;
    assert.equal(sealed.kind, "source_gap");
    assert.equal(sealed.lostFromSequence, "256");
    assert.equal(sealed.lostThroughSequence, "257");

    // Set the existing configurable journal count to one to expose pressure without 100,000 writes.
    const pressure = { fleetId: "pressure", installationId: "I1" };
    const holder = { fleetId: "pressure", consumerId: "holder" };
    const hold = { ...holder, leaseId: (await journal.watch(holder)).leaseId };
    await pool.query("INSERT INTO historical_origins VALUES ('pressure','I1','9','10',NULL,NULL)");
    await pool.query("UPDATE annotation_heads SET max_journal_records=1 WHERE fleet_id='pressure'");
    const initial = await journal.append(pressure, vectors[0]!.record, png);
    const third = { ...vectors[0]!.record, sourceSequence: "2", sourceEventId: "pressure-next" };
    await assert.rejects(journal.append(pressure, third, png), { code: "annotation_ingest_capacity" });
    assert.equal((await pool.query("SELECT count(*) FROM annotation_payloads WHERE fleet_id='pressure'")).rows[0].count, "1");
    await journal.ack(hold, initial.cursor, initial.cursor);
    await pool.query("UPDATE annotation_heads SET max_source_metadata_rows=1 WHERE fleet_id='pressure'");
    await assert.rejects(journal.append(pressure, third, png), { code: "annotation_ingest_capacity" });
    await pool.query("UPDATE annotation_heads SET max_source_metadata_rows=2 WHERE fleet_id='pressure'");
    const nextWithinCapacity = await journal.append(pressure, third, png);
    assert.equal(nextWithinCapacity.cursor.sequence, "2");
    assert.equal((await pool.query("SELECT sequence FROM annotation_payloads WHERE fleet_id='pressure'")).rows[0].sequence, "2");
    assert.deepEqual(await journal.append(pressure, vectors[1]!.record, png), { ...initial, duplicate: true });

    const bytePressure = { ...pressure, fleetId: "byte-pressure" };
    const byteHolder = { ...holder, fleetId: bytePressure.fleetId };
    const byteLease = { ...byteHolder, leaseId: (await journal.watch(byteHolder)).leaseId };
    await pool.query("INSERT INTO historical_origins VALUES ('byte-pressure','I1','9','10',NULL,NULL)");
    const byteFirst = await journal.append(bytePressure, vectors[0]!.record, png);
    // The limit allows one retained payload and a compacted receipt, but not two retained payloads.
    await pool.query(`UPDATE annotation_heads h SET max_journal_and_metadata_bytes=
      h.record_bytes+h.metadata_bytes+r.receipt_bytes FROM annotation_receipts r
      WHERE h.fleet_id='byte-pressure' AND h.fleet_id=r.fleet_id`);
    await assert.rejects(journal.append(bytePressure, third, png), { code: "annotation_ingest_capacity" });
    await journal.ack(byteLease, byteFirst.cursor, byteFirst.cursor);
    const byteSecond = await journal.append(bytePressure, third, png);
    assert.equal(byteSecond.cursor.sequence, "2");
    assert.equal((await pool.query("SELECT count(*) FROM annotation_payloads WHERE fleet_id='byte-pressure'")).rows[0].count, "1");
    assert.deepEqual(await journal.append(bytePressure, vectors[1]!.record, png), { ...byteFirst, duplicate: true });

    // A small gap's receipt can cost more than its payload. The eligible two-record prefix
    // still frees bytes because it includes a larger frame. Preserve the gap's exact range.
    const net = { fleetId: "net-prefix", installationId: "I1" };
    const netReader = { fleetId: net.fleetId, consumerId: "net-reader" };
    const netLease = { ...netReader, leaseId: (await journal.watch(netReader)).leaseId };
    await pool.query("INSERT INTO historical_origins VALUES ('net-prefix','I1','9','10',NULL,NULL)");
    const netGap = { ...sourceLoss, sourceEpoch: vectors[0]!.record.sourceEpoch, lostFromSequence: "1" };
    const gapReceipt = await journal.append(net, netGap);
    const frame = structuredClone(vectors[0]!.record);
    if (frame.kind !== "frame_commit") throw new Error("Expected a frame for net-prefix proof");
    frame.sourceSequence = "4";
    frame.sourceEventId = "large-context";
    frame.frame.strokes[0]!.points = Array.from({ length: 200 }, (_, x) => ({ x, y: x }));
    const frameReceipt = await journal.append(net, frame, png);
    const gapBytes = await pool.query("SELECT receipt_bytes,canonical_length FROM annotation_receipts WHERE fleet_id=$1 AND sequence=1", [net.fleetId]);
    assert.ok(gapBytes.rows[0].receipt_bytes > gapBytes.rows[0].canonical_length);
    await pool.query(`UPDATE annotation_heads SET max_journal_and_metadata_bytes=record_bytes+metadata_bytes
      WHERE fleet_id=$1`, [net.fleetId]);
    await journal.ack(netLease, frameReceipt.cursor, frameReceipt.cursor);
    const nextFrame = { ...vectors[0]!.record, sourceSequence: "5", sourceEventId: "small-context" };
    const nextNet = await journal.append(net, nextFrame, png);
    assert.equal(nextNet.cursor.sequence, "3");
    assert.deepEqual((await pool.query("SELECT sequence FROM annotation_payloads WHERE fleet_id=$1", [net.fleetId])).rows,
      [{ sequence: "3" }]);
    assert.deepEqual((await pool.query(`SELECT lost_from_sequence,source_sequence FROM annotation_receipts
      WHERE fleet_id=$1 AND sequence=1`, [net.fleetId])).rows, [{ lost_from_sequence: "1", source_sequence: "3" }]);
    assert.deepEqual(await journal.append(net, netGap), { ...gapReceipt, duplicate: true });
  } finally {
    await pool.end();
  }
});
