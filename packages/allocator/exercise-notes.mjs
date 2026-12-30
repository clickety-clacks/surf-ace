// specs/notes.md: extend the real fleet journey, using public outbound calls.
// Local display queues and bridge wake delivery have separate client journeys.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { exerciseNotesAssociation } from './exercise-notes-association.mjs';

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

    // Accepted-responder retirement (approved Notes ruling): the accepting
    // conversation is independent of both capture routing and responder identity.
    const retiringRevision = { ...captured, noteId: randomUUID(), revisionId: randomUUID() };
    await write(reconnected.peer, 'notes.save', { revision: retiringRevision });
    const retiringId = randomUUID();
    await write(reconnected.peer, 'notes.send', { requestId: retiringId,
      noteId: retiringRevision.noteId, revisionId: retiringRevision.revisionId,
      viewId: retiringRevision.views[0].viewId });
    // Each WebSocket exchange has a new envelope ID. Snapshot comparisons
    // retain the checked message type, version and every durable payload field.
    const withoutExchangeId = ({ id, ...state }) => state;
    const routedGet = async () => withoutExchangeId(
      await call(reader, 'notes.get', { noteId: retiringRevision.noteId }, 'notes.got'));
    const current = async () => (await routedGet()).requests.find(r => r.requestId === retiringId);
    const changes = after => call(reader, 'notes.changes', { after }, 'notes.changed');
    const sameReceipt = (retry, original) => {
      assert.equal(retry.duplicate, true);
      for (const key of ['operation', 'entityId', 'committedAt', 'sequence', 'applied']) {
        assert.deepEqual(retry[key], original[key]);
      }
    };
    const claim = { requestId: retiringId, responderId: randomUUID(),
      acceptanceId: randomUUID(), acceptingConversationRef: 'conversation-accepting' };
    // A known accepting conversation must carry its permanent claim identity.
    const { acceptanceId: omittedId, ...idlessClaim } = claim;
    expect(await reader.ask('notes.accept', idlessClaim), 'error');
    assert.equal((await current()).status, 'pending');
    const acceptedReceipt = await write(reader, 'notes.accept', claim);
    assert.equal((await current()).acceptingConversationRef, claim.acceptingConversationRef);
    assert.equal((await current()).conversationRef, 'conversation-original');
    assert.equal((await current()).acceptanceId, claim.acceptanceId);
    const release = { retirementId: randomUUID(), ...claim, retired: true };
    const beforeNullRelease = await routedGet();
    expect(await reader.ask('notes.requeue', { ...release,
      retirementId: randomUUID(), acceptanceId: null }), 'error');
    assert.deepEqual(await routedGet(), beforeNullRelease);
    // Every component of the tuple matters; a capture route or stable responder
    // identifier alone is never evidence that this acceptance has retired.
    for (const mismatch of [
      { acceptingConversationRef: 'conversation-original' },
      { acceptingConversationRef: claim.responderId },
      { acceptanceId: randomUUID() },
      { responderId: randomUUID() },
    ]) {
      const before = await routedGet();
      const baseline = await changes('0');
      const ignored = await write(reader, 'notes.requeue', {
        ...release, ...mismatch, retirementId: randomUUID(),
      });
      assert.equal(ignored.applied, false);
      assert.deepEqual(await routedGet(), before);
      assert.equal((await changes(baseline.sequence)).sequence, baseline.sequence);
    }
    const beforeRelease = await routedGet();
    assert.equal(beforeRelease.requests[0].unassigned, false);
    const baseline = await changes('0');
    const releasedReceipt = await write(reader, 'notes.requeue', release);
    assert.equal(releasedReceipt.operation, 'requeue');
    assert.equal(releasedReceipt.entityId, release.retirementId);
    assert.equal(releasedReceipt.applied, true);
    assert.notEqual((await changes(baseline.sequence)).sequence, baseline.sequence);
    const released = await current();
    assert.equal(released.status, 'pending');
    assert.equal(released.unassigned, true);
    assert.equal(released.responderId, null);
    assert.equal(released.acceptanceId, null);
    for (const key of ['requestId', 'noteId', 'revisionId', 'viewId', 'conversationRef', 'createdAt']) {
      assert.deepEqual(released[key], beforeRelease.requests[0][key]);
    }
    assert.deepEqual((await routedGet()).revisions, beforeRelease.revisions);
    assert.deepEqual((await routedGet()).replies, beforeRelease.replies);
    const oldAcceptance = (await routedGet()).acceptances.find(a => a.acceptanceId === claim.acceptanceId);
    assert.equal(oldAcceptance.acceptingConversationRef, claim.acceptingConversationRef);
    assert.equal(typeof oldAcceptance.retiredAt, 'number');
    const visible = await call(reader, 'notes.wait', {
      filter: { status: 'pending', unassigned: true },
    }, 'notes.available');
    assert(visible.requests.some(r => r.requestId === retiringId && r.revisionId === retiringRevision.revisionId));

    sameReceipt(await write(reader, 'notes.accept', claim), acceptedReceipt);
    assert.equal((await current()).status, 'pending');
    assert.equal((await current()).responderId, null);

    // Reuse the stable responder with a fresh conversation/claim. An old reply
    // must still fail; checking responderId alone would attach it to this claim.
    expect(await reader.ask('notes.accept', { requestId: retiringId,
      responderId: claim.responderId }), 'error');
    expect(await reader.ask('notes.reply', { replyId: randomUUID(), requestId: retiringId,
      responderId: claim.responderId, text: 'ID-less answer after release' }), 'error');
    assert.equal((await current()).status, 'pending');
    const replacement = { ...claim, acceptanceId: randomUUID(),
      acceptingConversationRef: 'conversation-replacement' };
    await write(reader, 'notes.accept', replacement);
    expect(await reader.ask('notes.accept', { ...replacement,
      responderId: randomUUID(), acceptanceId: randomUUID() }), 'error');
    const replacementState = await routedGet();
    const retryBaseline = await changes('0');
    sameReceipt(await write(reader, 'notes.accept', claim), acceptedReceipt);
    sameReceipt(await write(reader, 'notes.requeue', release), releasedReceipt);
    const staleRelease = { ...release, retirementId: randomUUID() };
    const staleReceipt = await write(reader, 'notes.requeue', staleRelease);
    assert.equal(staleReceipt.applied, false);
    sameReceipt(await write(reader, 'notes.requeue', staleRelease), staleReceipt);
    expect(await reader.ask('notes.reply', { replyId: randomUUID(),
      requestId: retiringId, responderId: claim.responderId,
      acceptanceId: claim.acceptanceId, text: 'Stale answer' }), 'error');
    expect(await reader.ask('notes.reply', { replyId: randomUUID(),
      requestId: retiringId, responderId: replacement.responderId,
      text: 'Missing explicit claim' }), 'error');
    assert.deepEqual(await routedGet(), replacementState);
    assert.equal((await changes(retryBaseline.sequence)).sequence, retryBaseline.sequence);
    const replacementReply = { replyId: randomUUID(), requestId: retiringId,
      responderId: replacement.responderId, acceptanceId: replacement.acceptanceId,
      text: 'Replacement answer to the original capture' };
    const replacementReceipt = await write(reader, 'notes.reply', replacementReply);
    sameReceipt(await write(reader, 'notes.reply', replacementReply), replacementReceipt);
    const finalAnswer = await routedGet();
    assert.equal(finalAnswer.replies.length, 1);
    assert.equal(finalAnswer.replies[0].revisionId, retiringRevision.revisionId);
    assert.equal(finalAnswer.replies[0].acceptanceId, replacement.acceptanceId);
    assert.equal(finalAnswer.requests[0].status, 'answered');
    const answeredBaseline = await changes('0');
    const answeredRelease = await write(reader, 'notes.requeue', {
      ...replacement, retirementId: randomUUID(), retired: true,
    });
    assert.equal(answeredRelease.applied, false);
    assert.deepEqual(await routedGet(), finalAnswer);
    assert.equal((await changes(answeredBaseline.sequence)).sequence, answeredBaseline.sequence);

    // Retiring only a capture route must leave its active acceptance intact.
    // Independent peers then race answering that claim against its retirement.
    const raceId = randomUUID();
    await write(reconnected.peer, 'notes.send', { requestId: raceId,
      noteId: retiringRevision.noteId, revisionId: retiringRevision.revisionId,
      viewId: retiringRevision.views[0].viewId });
    const raceClaim = { ...claim, requestId: raceId, acceptanceId: randomUUID() };
    await write(reader, 'notes.accept', raceClaim);
    await write(reader, 'notes.unassign', { requestId: raceId });
    const routeRetired = (await routedGet()).requests.find(r => r.requestId === raceId);
    assert.equal(routeRetired.status, 'accepted');
    assert.equal(routeRetired.acceptanceId, raceClaim.acceptanceId);
    assert.equal(routeRetired.acceptingConversationRef, raceClaim.acceptingConversationRef);
    const raceRelease = { ...raceClaim, retirementId: randomUUID(), retired: true };
    const raceReply = { requestId: raceId, responderId: raceClaim.responderId,
      acceptanceId: raceClaim.acceptanceId, replyId: randomUUID(), text: 'Answer racing retirement' };
    const racer = await agent(service, 'notes-retirement-racer');
    const [replyResult, releaseResult] = await Promise.all([
      reader.ask('notes.reply', raceReply), racer.ask('notes.requeue', raceRelease),
    ]);
    const raceReceipt = expect(releaseResult, 'notes.committed').receipt;
    const raceState = await routedGet();
    const raceRequest = raceState.requests.find(r => r.requestId === raceId);
    const raceReplies = raceState.replies.filter(r => r.requestId === raceId);
    if (raceReceipt.applied) {
      expect(replyResult, 'error');
      assert.equal(raceRequest.status, 'pending');
      assert.equal(raceRequest.responderId, null);
      assert.equal(raceRequest.unassigned, true);
      assert.deepEqual(raceReplies, []);
    } else {
      expect(replyResult, 'notes.committed');
      assert.equal(raceRequest.status, 'answered');
      assert.equal(raceReplies.length, 1);
      assert.equal(raceReplies[0].acceptanceId, raceClaim.acceptanceId);
      assert.equal(raceReplies[0].revisionId, retiringRevision.revisionId);
      sameReceipt(await write(reader, 'notes.reply', raceReply), replyResult.receipt);
    }
    const retirementBeforeRestart = await routedGet();

    // Legacy clients still retry accept/reply without explicit acceptance IDs.
    // Their unknown accepting conversation must not be guessed from a route.
    const legacyRevision = { ...revision, noteId: randomUUID(), revisionId: randomUUID() };
    await write(reconnected.peer, 'notes.save', { revision: legacyRevision });
    const legacyRequest = randomUUID();
    await write(reconnected.peer, 'notes.send', { requestId: legacyRequest,
      noteId: legacyRevision.noteId, revisionId: legacyRevision.revisionId, viewId: null });
    const legacyClaim = { requestId: legacyRequest, responderId: randomUUID() };
    const legacyReceipt = await write(reader, 'notes.accept', legacyClaim);
    sameReceipt(await write(reader, 'notes.accept', legacyClaim), legacyReceipt);
    const legacyGet = async () => withoutExchangeId(
      await call(reader, 'notes.get', { noteId: legacyRevision.noteId }, 'notes.got'));
    const legacyBefore = await legacyGet();
    assert.equal(legacyBefore.requests[0].acceptingConversationRef, null);
    expect(await reader.ask('notes.requeue', { ...legacyClaim,
      retirementId: randomUUID(), acceptanceId: null,
      acceptingConversationRef: legacyClaim.responderId, retired: true }), 'error');
    assert.deepEqual(await legacyGet(), legacyBefore);
    await write(reader, 'notes.reply', { ...legacyClaim, replyId: randomUUID(), text: 'Legacy answer' });

    // Restart the actual service before reading the immutable records and assets.
    service = await restart();
    reader = await agent(service, 'notes-after-restart');
    const recovered = await call(reader, 'notes.get', { noteId: captured.noteId }, 'notes.got');
    assert.deepEqual(recovered.revisions, [captured]);
    assert.deepEqual(await routedGet(), retirementBeforeRestart);
    sameReceipt(await write(reader, 'notes.accept', claim), acceptedReceipt);
    sameReceipt(await write(reader, 'notes.requeue', release), releasedReceipt);
    sameReceipt(await write(reader, 'notes.requeue', raceRelease), raceReceipt);
    assert.deepEqual(await routedGet(), retirementBeforeRestart);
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

    await exerciseNotesAssociation({ service, display, reader, expect, legacy, db });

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
