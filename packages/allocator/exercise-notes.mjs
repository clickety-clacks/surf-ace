// specs/notes.md: extend the real fleet journey, using public outbound calls.
// Local display queues and bridge wake delivery have separate client journeys.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

export async function exerciseNotes({ service, display, agent, expect, db, restart, legacy }) {
  // Mint while disconnected; these are write identities, never envelope IDs.
  const revision = {
    noteId: randomUUID(), revisionId: randomUUID(), parentRevisionId: null,
    savedAt: Date.now(), text: 'Saved quietly before Send', views: [],
  };
  const requestId = randomUUID();
  const writer = await display(service);
  let reader = await agent(service, 'notes-reader');
  const call = async (peer, type, fields, response) => expect(await peer.ask(type, fields), response);
  const write = async (peer, type, fields) =>
    (await call(peer, type, fields, 'notes.committed')).receipt;
  const get = () => call(reader, 'notes.get', { noteId: revision.noteId }, 'notes.got');
  const list = filter => call(reader, 'notes.list', { filter }, 'notes.listed');
  const receipt = await write(writer.peer, 'notes.save', { revision });
  const saved = await get();
  assert.deepEqual(saved.revisions, [revision]);
  assert.equal(saved.note.state, 'open');
  assert.deepEqual(saved.requests, []);
  assert(!(await list({ status: 'outstanding' })).requests.some(r => r.noteId === revision.noteId));

  // Drop the session after commit, then retry the retained original on a new
  // connection/envelope. A receipt must not manufacture another revision.
  writer.peer.socket.terminate();
  await writer.peer.closed;
  const reconnected = await display(service, writer.welcome);
  const retry = await write(reconnected.peer, 'notes.save', { revision });
  assert.equal(retry.duplicate, true);
  for (const key of ['operation', 'entityId', 'committedAt', 'sequence']) {
    assert.deepEqual(retry[key], receipt[key]);
  }
  assert.equal((await get()).revisions.length, 1);
  assert.equal(expect(await reconnected.peer.ask('notes.save', {
    revision: { ...revision, text: 'Changed content under the same identity' },
  }), 'error').code, 'notes_conflict');

  const sent = { requestId, noteId: revision.noteId, revisionId: revision.revisionId, viewId: null };
  const hintPeer = await agent(service, 'notes-wait-before-send');
  const pendingHint = hintPeer.ask('notes.wait', { filter: { unassigned: true } });
  // Barrier: the waiting call is registered before Send, with no quiet-save hint.
  let hinted = false;
  const durableHint = pendingHint.then(async hint => {
    hinted = true;
    assert.equal((await db.query('SELECT request_id FROM notes_requests WHERE request_id=$1', [requestId])).rowCount, 1);
    return hint;
  });
  await call(hintPeer, 'list', {}, 'directory');
  assert.equal(hinted, false);
  await write(reconnected.peer, 'notes.send', sent);
  const hint = expect(await durableHint, 'notes.available');
  assert(hint.requests.some(r => r.requestId === requestId));

  // A late consumer has missed every notification. Query and wait must still
  // discover the durable request, without a feed read/ack or acceptance.
  const late = await agent(service, 'notes-late-reader');
  const available = await call(late, 'notes.wait', { filter: { unassigned: true } }, 'notes.available');
  const request = available.requests.find(r => r.requestId === requestId);
  assert(request);
  assert.equal(request.unassigned, true);
  assert.equal(request.conversationRef, null);
  assert.equal(request.status, 'pending');
  assert.equal(request.revisionId, revision.revisionId);
  const sendRetry = await write(reconnected.peer, 'notes.send', sent);
  assert.equal(sendRetry.duplicate, true);
  assert.equal((await get()).requests.filter(r => r.requestId === requestId).length, 1);
  const feed = await call(reader, 'notes.changes', { after: '0' }, 'notes.changed');
  assert.equal((await get()).requests[0].status, 'pending');

  // A later save cannot replace the view of the revision that was sent.
  const edited = { ...revision, revisionId: randomUUID(), parentRevisionId: revision.revisionId,
    savedAt: Date.now(), text: 'Later edit, not the sent text' };
  // A new revision for an existing note must name its saved parent. Rejection
  // leaves the original intact; the identical operation can then use its parent.
  assert.equal(expect(await reconnected.peer.ask('notes.save', {
    revision: { ...edited, parentRevisionId: null },
  }), 'error').code, 'notes_parent_required');
  assert.deepEqual((await get()).revisions, [revision]);
  const editReceipt = await write(reconnected.peer, 'notes.save', { revision: edited });
  const editRetry = await write(reconnected.peer, 'notes.save', { revision: edited });
  assert.equal(editRetry.duplicate, true);
  for (const key of ['operation', 'entityId', 'committedAt', 'sequence']) {
    assert.deepEqual(editRetry[key], editReceipt[key]);
  }
  assert.equal((await get()).revisions.filter(r => r.revisionId === edited.revisionId).length, 1);
  const exact = await call(reader, 'notes.get', {
    noteId: revision.noteId, revisionId: revision.revisionId,
  }, 'notes.got');
  assert.deepEqual(exact.revisions, [revision]);

  // A second change coalesces the prior note summary with no reader ACK.
  const anotherEdit = { ...edited, revisionId: randomUUID(), parentRevisionId: edited.revisionId };
  await write(reconnected.peer, 'notes.save', { revision: anotherEdit });
  const gap = await call(reader, 'notes.changes', { after: feed.sequence }, 'notes.changed');
  assert.equal(gap.reset, true);
  assert(gap.notes.some(n => n.noteId === revision.noteId));
  assert((await list({ status: 'outstanding' })).requests.some(r => r.requestId === requestId));

  const candidates = ['notes-responder-a', 'notes-responder-b'];
  const claims = await Promise.all(candidates.map(responderId => reader.ask('notes.accept', { requestId, responderId })));
  assert.equal(claims.filter(r => r.type === 'notes.committed').length, 1);
  assert.equal(claims.filter(r => r.type === 'error').length, 1);
  const winner = candidates[claims.findIndex(r => r.type === 'notes.committed')];
  assert.equal((await write(reader, 'notes.accept', { requestId, responderId: winner })).duplicate, true);
  const reply = { replyId: randomUUID(), requestId, responderId: winner, text: 'Answer to the original revision' };
  await write(reader, 'notes.reply', reply);
  assert.equal((await write(reader, 'notes.reply', reply)).duplicate, true);
  const answered = await get();
  assert.equal(answered.replies.length, 1);
  assert.equal(answered.replies[0].revisionId, revision.revisionId);
  assert.equal(answered.replies[0].responderId, winner);
  assert.equal(answered.requests[0].status, 'answered');
  assert.equal(answered.note.state, 'open');
  assert.equal(answered.note.latestRevisionId, anotherEdit.revisionId);
  assert(!(await list({ status: 'outstanding' })).requests.some(r => r.requestId === requestId));
  // Captured context and both assets survive independently of live pane state.
  const clean = legacy.png;
  const marked = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=', 'base64');
  const asset = bytes => ({ sha256: createHash('sha256').update(bytes).digest('hex'),
    byteLength: String(bytes.length), mediaType: 'image/png' });
  const captured = {
    ...revision, noteId: randomUUID(), revisionId: randomUUID(),
    views: [{ viewId: randomUUID(), formatVersion: 1, coordinateSpace: 'viewport-points',
      viewport: { x: 0, y: 0, width: 12, height: 8, scale: 2, scrollOffset: { x: 0, y: 3 } },
      presentationRevision: 7, cleanImage: asset(clean), markedPreview: asset(marked), strokes: [],
      origin: { installationId: reconnected.welcome.installationId, paneId: 'original-pane', entryId: 'original-entry' },
      context: { url: 'https://example.org/original', selection: 'captured selection', page: 3 },
      conversationRef: 'conversation-original' }],
  };
  assert.equal(expect(await reconnected.peer.ask('notes.save', { revision: captured }), 'error').code, 'notes_asset_missing');
  expect(await reader.ask('notes.get', { noteId: captured.noteId }), 'error');
  await write(reconnected.peer, 'notes.save', { revision: captured,
    uploads: [clean, marked].map(bytes => ({ ...reconnected.peer.offer(bytes), mediaType: 'image/png' })) });
  const routedId = randomUUID();
  await write(reconnected.peer, 'notes.send', { requestId: routedId, noteId: captured.noteId,
    revisionId: captured.revisionId, viewId: captured.views[0].viewId });
  const routed = (await list({ conversationRef: 'conversation-original' })).requests.find(r => r.requestId === routedId);
  assert.equal(routed.conversationRef, 'conversation-original');
  assert.equal(routed.unassigned, false);
  await write(reader, 'notes.unassign', { requestId: routedId });
  const retired = (await list({ unassigned: true, status: 'outstanding' })).requests.find(r => r.requestId === routedId);
  assert.equal(retired.conversationRef, 'conversation-original');
  assert.equal(retired.unassigned, true);

  // Restart the actual service before reading the immutable records and assets.
  service = await restart();
  reader = await agent(service, 'notes-after-restart');
  const recovered = await call(reader, 'notes.get', { noteId: captured.noteId }, 'notes.got');
  assert.deepEqual(recovered.revisions, [captured]);
  for (const bytes of [clean, marked]) {
    const download = await call(reader, 'notes.asset.get', { asset: asset(bytes) }, 'notes.asset');
    assert.deepEqual(await reader.take(download.asset), bytes);
  }
  const pendingAfterRestart = await call(reader, 'notes.wait', { filter: { status: 'outstanding', unassigned: true } }, 'notes.available');
  assert(pendingAfterRestart.requests.some(r => r.requestId === routedId));
  const afterRestart = await get();
  assert.equal(afterRestart.replies[0].revisionId, revision.revisionId);
  const restartedWriter = await display(service, reconnected.welcome);
  assert.equal((await write(restartedWriter.peer, 'notes.save', { revision })).duplicate, true);

  // Old journal work must be independently readable without changing the
  // existing journal retention/ACK journey. Preserve its identity and bytes.
  const old = await call(reader, 'notes.get', { noteId: legacy.noteId }, 'notes.got');
  const original = old.revisions[0].legacy;
  assert.equal(original.record.sourceEventId, legacy.frame.sourceEventId);
  assert.equal(original.record.sourceEpoch, legacy.frame.sourceEpoch);
  assert.equal(original.record.entryId, legacy.frame.entryId);
  assert.deepEqual(original.record.frame.strokes, legacy.frame.frame.strokes);
  const oldAsset = await call(reader, 'notes.asset.get', { asset: original.cleanImage }, 'notes.asset');
  assert.deepEqual(await reader.take(oldAsset.asset), legacy.png);
  assert.equal((await db.query('SELECT revision_id FROM notes_revisions WHERE note_id=$1', [legacy.noteId])).rowCount, 1);

  console.log(JSON.stringify({ type: 'notesStoreJourneyVerified', retry: true, exclusiveResponder: true,
    sentRevisionPreserved: true, missedNotificationRecovered: true }));
}

// Regression for Notes refresh after a journal Done, including a retained
// source receipt from before the Notes store existed. The second case uses an
// explicit disposable backing-store fixture, not a claim of a real upgrade.
export async function exerciseLegacyNotesNotifier({ service, agent, producer, append, frame, db, expect, within }) {
  const consumer = await agent(service, 'legacy-notes-changes');
  const captured = { ...frame, sourceEpoch: randomUUID().replaceAll('-', ''),
    sourceEventId: randomUUID(), sourceSequence: '1' };
  const arm = async () => {
    const snapshot = expect(await consumer.ask('notes.changes', { after: '0' }), 'notes.changed');
    let changed;
    let failure;
    consumer.ask('notes.changes', { after: snapshot.sequence, wait: true })
      .then(value => { changed = expect(value, 'notes.changed'); }, error => { failure = error; });
    // Same-socket barrier ensures the waiter is registered before the append.
    expect(await consumer.ask('list'), 'directory');
    assert.equal(changed, undefined);
    return async noteId => {
      await within(10, 'legacy journal commit did not refresh blocked Notes changes', () => changed || failure);
      if (failure) throw failure;
      assert(changed.notes.some(note => note.noteId === noteId));
      const stored = expect(await consumer.ask('notes.get', { noteId }), 'notes.got');
      assert.deepEqual(stored.requests, []); // Done imports quietly, never Send.
      assert.equal(stored.revisions[0].legacy.record.sourceEventId, captured.sourceEventId);
      assert.equal((await db.query('SELECT note_id FROM notes WHERE note_id=$1', [noteId])).rowCount, 1);
    };
  };
  const normalChange = await arm();
  const committed = expect(await append(producer.peer, captured), 'annotation.appended');
  assert.equal(committed.duplicate, false);
  assert(committed.noteId);
  await normalChange(committed.noteId);

  // Seed the pre-Notes compacted-source condition: a source receipt remains,
  // but neither journal payload nor independent imported note exists. Touch
  // only this test's fresh event, preserving all existing journal proof data.
  let removedPayload;
  await db.query('BEGIN');
  try {
    await db.query('DELETE FROM notes WHERE note_id=$1', [committed.noteId]);
    await db.query("DELETE FROM notes_receipts WHERE operation='save' AND entity_id=$1", [committed.noteId]);
    removedPayload = (await db.query(`DELETE FROM annotation_payloads p USING annotation_receipts r
      WHERE p.fleet_id=r.fleet_id AND p.sequence=r.sequence AND r.source_event_id=$1 RETURNING p.*`, [captured.sourceEventId])).rows[0];
    assert(removedPayload);
    const old = await db.query(`SELECT r.sequence,p.record FROM annotation_receipts r
      LEFT JOIN annotation_payloads p USING(fleet_id,sequence) WHERE r.source_event_id=$1`, [captured.sourceEventId]);
    assert.equal(old.rowCount, 1);
    assert.equal(old.rows[0].record, null);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
  const retryChange = await arm();
  const retried = expect(await append(producer.peer, captured), 'annotation.appended');
  assert.equal(retried.duplicate, true);
  for (const key of ['cursor', 'sourceId', 'committedAt', 'noteId', 'revisionId']) {
    assert.deepEqual(retried[key], committed[key]);
  }
  await retryChange(retried.noteId);
  // Restore the synthetic payload omission before the rest of the fleet
  // journey, keeping its existing journal usage accounting and data intact.
  await db.query(`INSERT INTO annotation_payloads(fleet_id,sequence,record,image,window_id,pane_id)
    VALUES($1,$2,$3,$4,$5,$6)`, [removedPayload.fleet_id, removedPayload.sequence,
    removedPayload.record, removedPayload.image, removedPayload.window_id, removedPayload.pane_id]);
  console.log(JSON.stringify({ type: 'legacyNotesChangesRefreshed', normalDone: true, compactedReceiptRetry: true }));
}
