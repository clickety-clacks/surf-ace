// specs/notes.md: extend the real fleet journey, using public outbound calls.
// Local display queues and bridge wake delivery have separate client journeys.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from 'pg';

export async function exerciseNotes({ service, display, agent, expect, restart, legacy }) {
  // The fleet exercise deliberately interrupted the primary before this phase.
  // Its original fixture client is closed; retain the durability assertion on
  // a fresh connection scoped to the Notes phase and close it on every exit.
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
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

    // Retirement is about the exact accepting conversation, not the capture
    // route or a stable responder ID shared by successive conversations.
    const claim = { requestId: routedId, responderId: 'retirement-responder',
      acceptanceId: randomUUID(), acceptingConversationRef: 'accepting-conversation-old' };
    const claimReceipt = await write(reader, 'notes.accept', claim);
    const capturedGet = () => call(reader, 'notes.get', { noteId: captured.noteId }, 'notes.got');
    const current = async () => (await capturedGet()).requests.find(r => r.requestId === routedId);
    const retirement = { retirementId: randomUUID(), ...claim, retired: true };
    const assertRetry = (actual, original) => {
      assert.equal(actual.duplicate, true);
      for (const key of ['operation', 'entityId', 'committedAt', 'sequence', 'applied']) {
        assert.deepEqual(actual[key], original[key]);
      }
    };
    const beforeWrong = await capturedGet();
    const wrongFeed = await call(reader, 'notes.changes', { after: '0' }, 'notes.changed');
    const wrongRetirement = { ...retirement, retirementId: randomUUID(),
      acceptingConversationRef: captured.views[0].conversationRef };
    assert.equal((await write(reader, 'notes.requeue', wrongRetirement)).applied, false);
    assert.deepEqual(await capturedGet(), beforeWrong);
    assert.equal((await call(reader, 'notes.changes', { after: wrongFeed.sequence }, 'notes.changed')).sequence,
      wrongFeed.sequence);
    // Retiring only the captured route must also leave the acceptor untouched.
    await write(reader, 'notes.unassign', { requestId: routedId });
    assert.equal((await current()).acceptanceId, claim.acceptanceId);
    assert.equal((await current()).acceptingConversationRef, claim.acceptingConversationRef);

    const released = await write(reader, 'notes.requeue', retirement);
    assert.equal(released.operation, 'requeue');
    assert.equal(released.entityId, retirement.retirementId);
    assert.equal(released.applied, true);
    const pending = await current();
    assert.equal(pending.status, 'pending');
    assert.equal(pending.unassigned, true);
    assert.equal(pending.acceptanceId, null);
    assert.equal(pending.responderId, null);
    assert.equal(pending.noteId, captured.noteId);
    assert.equal(pending.revisionId, captured.revisionId);
    assert.equal(pending.conversationRef, captured.views[0].conversationRef);
    const history = (await capturedGet()).acceptances.find(a => a.acceptanceId === claim.acceptanceId);
    assert.equal(history.acceptingConversationRef, claim.acceptingConversationRef);
    assert.equal(history.revisionId, captured.revisionId);
    assert.equal(typeof history.retiredAt, 'number');
    assertRetry(await write(reader, 'notes.accept', claim), claimReceipt);
    assert.equal((await current()).status, 'pending');

    const replacement = { ...claim, acceptanceId: randomUUID(),
      acceptingConversationRef: 'accepting-conversation-new' };
    await write(reader, 'notes.accept', replacement);
    const replacementState = await capturedGet();
    assertRetry(await write(reader, 'notes.requeue', retirement), released);
    assert.equal((await write(reader, 'notes.requeue', { ...retirement, retirementId: randomUUID() })).applied, false);
    assertRetry(await write(reader, 'notes.accept', claim), claimReceipt);
    assert.deepEqual(await capturedGet(), replacementState);
    assert.equal(expect(await reader.ask('notes.reply', { requestId: routedId,
      responderId: claim.responderId, acceptanceId: claim.acceptanceId,
      replyId: randomUUID(), text: 'Stale conversation answer' }), 'error').code, 'notes_not_accepted');
    assert.equal(expect(await reader.ask('notes.reply', { requestId: routedId,
      responderId: replacement.responderId, replyId: randomUUID(), text: 'Missing explicit claim' }), 'error').code,
    'notes_not_accepted');
    const replacementRetirement = { ...retirement, ...replacement, retirementId: randomUUID() };
    const replacementRelease = await write(reader, 'notes.requeue', replacementRetirement);
    assert.equal(replacementRelease.applied, true);

    // Two independent peers race reply against retirement. Exactly one result
    // can win: a durable answer, or release followed by stale-claim rejection.
    const raceId = randomUUID();
    await write(reconnected.peer, 'notes.send', { requestId: raceId, noteId: captured.noteId,
      revisionId: captured.revisionId, viewId: captured.views[0].viewId });
    const raceClaim = { ...claim, requestId: raceId, acceptanceId: randomUUID() };
    await write(reader, 'notes.accept', raceClaim);
    const raceRetirement = { ...retirement, ...raceClaim, retirementId: randomUUID() };
    const raceReply = { requestId: raceId, responderId: raceClaim.responderId,
      acceptanceId: raceClaim.acceptanceId, replyId: randomUUID(), text: 'Answer racing retirement' };
    const racer = await agent(service, 'notes-retirement-racer');
    const [replyResult, requeueResult] = await Promise.all([
      reader.ask('notes.reply', raceReply), racer.ask('notes.requeue', raceRetirement),
    ]);
    const raceReceipt = expect(requeueResult, 'notes.committed').receipt;
    const raceState = await capturedGet();
    const raceRequest = raceState.requests.find(r => r.requestId === raceId);
    const raceReplies = raceState.replies.filter(r => r.requestId === raceId);
    if (raceReceipt.applied) {
      assert.equal(expect(replyResult, 'error').code, 'notes_not_accepted');
      assert.equal(raceRequest.status, 'pending');
      assert.equal(raceRequest.unassigned, true);
      assert.deepEqual(raceReplies, []);
    } else {
      expect(replyResult, 'notes.committed');
      assert.equal(raceRequest.status, 'answered');
      assert.equal(raceReplies.length, 1);
      assert.equal(raceReplies[0].acceptanceId, raceClaim.acceptanceId);
      assert.equal(raceReplies[0].revisionId, captured.revisionId);
      assertRetry(await write(reader, 'notes.reply', raceReply), replyResult.receipt);
    }
    // Establish an answered explicit claim regardless of the race ordering,
    // then confirm retirement of that exact claim preserves its reply.
    let answeredClaim = raceClaim;
    if (raceReceipt.applied) {
      answeredClaim = { ...raceClaim, acceptanceId: randomUUID() };
      await write(reader, 'notes.accept', answeredClaim);
      await write(reader, 'notes.reply', { ...raceReply, acceptanceId: answeredClaim.acceptanceId,
        replyId: randomUUID() });
    }
    const answeredRace = await capturedGet();
    const answeredFeed = await call(reader, 'notes.changes', { after: '0' }, 'notes.changed');
    assert.equal((await write(reader, 'notes.requeue', { ...raceRetirement, ...answeredClaim,
      retirementId: randomUUID() })).applied, false);
    assert.deepEqual(await capturedGet(), answeredRace);
    assert.equal((await call(reader, 'notes.changes', { after: answeredFeed.sequence }, 'notes.changed')).sequence,
      answeredFeed.sequence);
    // The earlier legacy answered request cannot be released either.
    const answeredBefore = await get();
    assert.equal((await write(reader, 'notes.requeue', { retirementId: randomUUID(), requestId,
      responderId: winner, acceptanceId: null, acceptingConversationRef: 'unrelated-conversation', retired: true })).applied, false);
    assert.deepEqual(await get(), answeredBefore);
    const retirementBeforeRestart = await capturedGet();

    // Restart the actual service before reading the immutable records and assets.
    service = await restart();
    reader = await agent(service, 'notes-after-restart');
    const recovered = await call(reader, 'notes.get', { noteId: captured.noteId }, 'notes.got');
    assert.deepEqual(recovered.revisions, [captured]);
    assert.deepEqual(recovered, retirementBeforeRestart);
    assertRetry(await write(reader, 'notes.requeue', retirement), released);
    assertRetry(await write(reader, 'notes.requeue', replacementRetirement), replacementRelease);
    assertRetry(await write(reader, 'notes.requeue', raceRetirement), raceReceipt);
    assertRetry(await write(reader, 'notes.accept', claim), claimReceipt);
    assert.deepEqual(await capturedGet(), retirementBeforeRestart);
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
  } finally {
    await db.end();
  }
}

// A legacy journal append must itself wake independent Notes feed readers.
// Read-only calls after arming cannot rescue a missed change notification.
export async function watchLegacyNote({ peer, expect, db, noteId }) {
  const baseline = expect(await peer.ask('notes.changes', { after: '0' }), 'notes.changed');
  let notified = false;
  const pending = peer.ask('notes.changes', { after: baseline.sequence, wait: true }).then(async message => {
    notified = true;
    const changed = expect(message, 'notes.changed');
    assert(changed.notes.some(note => note.noteId === noteId));
    assert.equal((await db.query('SELECT revision_id FROM notes_revisions WHERE note_id=$1', [noteId])).rowCount, 1);
    return expect(await peer.ask('notes.get', { noteId }), 'notes.got');
  });
  await peer.ask('list'); // ordered barrier: wait is registered before append
  assert.equal(notified, false);
  return () => pending;
}
