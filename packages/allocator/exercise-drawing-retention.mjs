// Notes authoritative-store promise: only independently preserved drawing bodies
// yield to pressure. Called by the fleet WebSocket journey on fresh databases.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { legacyNoteId } from '@surf-ace/protocol/outbound';

export async function exerciseDrawingRetention({ service, display, agent, expect, until, frame, png, databaseURL }) {
  const db = new Client({ connectionString: databaseURL });
  await db.connect();
  try {
    const writer = await display(service);
    const reader = await agent(service, 'retention-notes');
    const fleet = writer.welcome.fleetId;
    const call = async (peer, type, fields, response) => expect(await peer.ask(type, fields), response);
    // The retained drawing predates assignments. Reconcile its released local
    // refs through the same public handshake as the original drawing journey;
    // hello alone leaves a fresh fleet with no source identity to resolve.
    const retirement = await call(writer.peer, 'announce', {
      revision: 1, windows: [], releases: [{ ref: '1', assignment: null }, { ref: '2', assignment: null }],
    }, 'assign');
    assert.deepEqual(retirement.released, [{ ref: '1' }, { ref: '2' }]);
    assert.deepEqual(retirement.windows, []);
    await call(writer.peer, 'confirm', { revision: 1 }, 'confirmed');
    const released = await db.query(`SELECT object_id, window_label, pane_label, retired
      FROM outbound_objects WHERE installation_id=$1 ORDER BY ref`, [writer.welcome.installationId]);
    const tombstone = { object_id: null, window_label: null, pane_label: null, retired: true };
    assert.deepEqual(released.rows, [tombstone, tombstone]);
    const record = n => ({ ...frame, sourceEpoch: 'fedcba9876543210fedcba9876543210', sourceSequence: String(n),
      sourceEventId: `retention-${n}`, entryId: `retention-entry-${n}`,
      frame: { ...frame.frame, frameId: `retention-frame-${n}`, contextKey: `retention-context-${n}` } });
    const append = n => call(writer.peer, 'annotation.append', { record: { ...record(n),
      frame: { ...record(n).frame, image: { ...writer.peer.offer(png), mediaType: 'image/png' } } } }, 'annotation.appended');
    const get = async noteId => {
      const { id, ...value } = await call(reader, 'notes.get', { noteId }, 'notes.got');
      return value;
    };
    const noteId = n => legacyNoteId(writer.welcome.installationId, record(n).sourceEpoch, record(n).sourceEventId);
    const first = await append(1);
    await append(2);
    const requestId = randomUUID(), responderId = randomUUID();
    for (const [type, fields] of [
      ['notes.send', { requestId, noteId: noteId(1), revisionId: noteId(1), viewId: null }],
      ['notes.accept', { requestId, responderId }],
      ['notes.reply', { requestId, responderId, replyId: randomUUID(), text: 'Retained original answer' }],
    ]) await call(reader, type, fields, 'notes.committed');
    const history = await get(noteId(1));
    assert.equal(history.note.state, 'open');
    // Register an unread consumer before pressure; disconnect without any ACK.
    const consumerId = 'retention-unread';
    const unread = await agent(service, 'retention-unread');
    let unreadDelivered = 0;
    unread.onDispatch = async event => {
      if (event.type === 'annotation.record') {
        await unread.take(event.record.frame.image);
        unreadDelivered += 1;
      }
    };
    await call(unread, 'annotation.watch', { consumerId, fromCursor: first.cursor }, 'annotation.watching');
    await until(() => unreadDelivered === 2);
    unread.socket.terminate();
    await unread.closed;
    const accounting = async boundary => {
      const h = (await db.query('SELECT * FROM annotation_heads WHERE fleet_id=$1', [fleet])).rows[0];
      const p = (await db.query(`SELECT count(*)::text AS n,
        coalesce(sum(r.canonical_length+coalesce(octet_length(p.image),0)),0)::text AS bytes
        FROM annotation_payloads p JOIN annotation_receipts r USING(fleet_id,sequence) WHERE p.fleet_id=$1`, [fleet])).rows[0];
      const receipts = (await db.query(`SELECT r.* FROM annotation_receipts r LEFT JOIN annotation_payloads p
        USING(fleet_id,sequence) WHERE r.fleet_id=$1 AND p.sequence IS NULL`, [fleet])).rows;
      const sources = (await db.query('SELECT * FROM annotation_sources WHERE fleet_id=$1', [fleet])).rows;
      const sourceBytes = sources.reduce((sum, r) => sum + Buffer.byteLength(JSON.stringify({ v: 1,
        source: { fleetId: fleet, installationId: writer.welcome.installationId }, sourceEpoch: r.source_epoch,
        windowRef: r.window_ref, sourceId: r.source_id, acceptedThrough: r.accepted_through })), 0);
      assert.equal(h.first_retained, String(boundary));
      assert.equal(h.record_count, p.n); assert.equal(h.record_bytes, p.bytes);
      assert.equal(BigInt(h.metadata_rows), BigInt(sources.length + receipts.length));
      assert.equal(BigInt(h.metadata_bytes), BigInt(sourceBytes + receipts.reduce((s, r) => s + r.receipt_bytes, 0)));
      assert.equal(h.epoch, first.cursor.epoch);
      return h;
    };
    await db.query('UPDATE annotation_heads SET max_journal_records=2 WHERE fleet_id=$1', [fleet]);
    // Deliberate fixture damage: an original without its independent clean pin
    // cannot authorize trimming, even though later drawings are preserved.
    const pins = (await db.query('DELETE FROM notes_revision_blobs WHERE fleet_id=$1 AND revision_id=$2 RETURNING *', [fleet, noteId(1)])).rows;
    assert(pins.length > 0);
    const before = await accounting(1);
    const blocked = expect(await writer.peer.ask('annotation.append', { record: { ...record(3),
      frame: { ...record(3).frame, image: { ...writer.peer.offer(png), mediaType: 'image/png' } } } }), 'error');
    assert.equal(blocked.code, 'annotation_ingest_capacity');
    assert.deepEqual(await accounting(1), before);
    for (const pin of pins) await db.query('INSERT INTO notes_revision_blobs(fleet_id,revision_id,sha256) VALUES($1,$2,$3)', [fleet, pin.revision_id, pin.sha256]);
    await append(3);
    const trimmed = await accounting(2);
    assert.equal(trimmed.head, '3');
    assert.equal((await db.query('SELECT ack_sequence FROM annotation_consumers WHERE fleet_id=$1 AND consumer_id=$2', [fleet, consumerId])).rows[0].ack_sequence, null);
    const resumed = await agent(service, 'retention-resumed');
    let gap;
    const delivered = [];
    resumed.onDispatch = async event => {
      if (event.type === 'annotation.history_gap') gap = event;
      else { expect(event, 'annotation.record'); if (event.record.kind === 'frame_commit') await resumed.take(event.record.frame.image); delivered.push(event.cursor.sequence); }
    };
    const lease = await call(resumed, 'annotation.resume', { consumerId }, 'annotation.watching');
    await until(() => gap);
    assert.equal(gap.throughCursor.sequence, '1');
    assert.equal(gap.availableFromCursor.sequence, '2');
    await call(resumed, 'list', {}, 'directory');
    assert.deepEqual(delivered, []);
    await call(resumed, 'annotation.gap.ack', { consumerId, leaseId: lease.leaseId, gapId: gap.gapId }, 'annotation.acked');
    await until(() => delivered.includes('2'));
    const retry = await append(1);
    assert.equal(retry.duplicate, true);
    for (const key of ['cursor', 'sourceId', 'committedAt']) assert.deepEqual(retry[key], first[key]);
    assert.deepEqual(await get(noteId(1)), history);
    const asset = await call(reader, 'notes.asset.get', { asset: history.revisions[0].legacy.cleanImage }, 'notes.asset');
    assert.deepEqual(await reader.take(asset.asset), png);
    // A non-drawing prefix keeps the existing reader barrier. Preserved drawings
    // after it cannot create sparse holes or release an unacknowledged delta.
    const live = { ...record(4), kind: 'live_delta', frameId: 'live-barrier',
      viewport: frame.frame.viewport, strokes: [], sourceTimestamp: '1' };
    delete live.frame;
    await call(writer.peer, 'annotation.append', { record: live }, 'annotation.appended');
    await append(5);
    await accounting(4);
    const denied = expect(await writer.peer.ask('annotation.append', { record: { ...record(6),
      frame: { ...record(6).frame, image: { ...writer.peer.offer(png), mediaType: 'image/png' } } } }), 'error');
    assert.equal(denied.code, 'annotation_ingest_capacity');
    await accounting(4);
    assert.deepEqual(await get(noteId(1)), history);
    console.log(JSON.stringify({ type: 'preservedDrawingRetentionVerified', firstRetained: '4',
      unreadGapAcknowledged: true, originalRetry: true, notesHistoryAndAsset: true,
      unpreservedBarrier: true, nonDrawingBarrier: true, counters: true }));
  } finally { await db.end(); }
}
