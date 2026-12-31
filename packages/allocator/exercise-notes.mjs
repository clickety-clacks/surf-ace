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
    // Each WebSocket exchange has a new envelope ID. Snapshot comparisons
    // retain the checked message type, version and every durable payload field.
    const withoutExchangeId = ({ id, ...state }) => state;
    const changes = after => call(reader, 'notes.changes', { after }, 'notes.changed');
    const sameReceipt = (retry, original) => {
      assert.equal(retry.duplicate, true);
      for (const key of ['operation', 'entityId', 'committedAt', 'sequence', 'applied']) {
        assert.deepEqual(retry[key], original[key]);
      }
    };
    // Published contract: unassigning still-pending work applies, keeps the
    // captured route and advances the feed; its retry replays applied:true.
    const routeBaseline = await changes('0');
    const routedReceipt = await write(reader, 'notes.unassign', { requestId: routedId });
    assert.equal(routedReceipt.operation, 'unassign');
    assert.equal(routedReceipt.entityId, routedId);
    assert.equal(routedReceipt.applied, true);
    assert.notEqual((await changes(routeBaseline.sequence)).sequence, routeBaseline.sequence);
    const retired = (await list({ unassigned: true, status: 'outstanding' })).requests.find(r => r.requestId === routedId);
    assert.equal(retired.conversationRef, 'conversation-original');
    assert.equal(retired.unassigned, true);
    assert.equal(retired.status, 'pending');
    sameReceipt(await write(reader, 'notes.unassign', { requestId: routedId }), routedReceipt);

    // Acceptance is final (Mike's ruling; merged spec #349). The accepting
    // conversation is provenance only: ending it before a reply never reclaims,
    // requeues or reassigns the work, and the original acceptor may still reply.
    const finalRevision = { ...captured, noteId: randomUUID(), revisionId: randomUUID() };
    await write(reconnected.peer, 'notes.save', { revision: finalRevision });
    const finalId = randomUUID();
    const sendFinal = requestId => write(reconnected.peer, 'notes.send', { requestId,
      noteId: finalRevision.noteId, revisionId: finalRevision.revisionId, viewId: finalRevision.views[0].viewId });
    await sendFinal(finalId);
    const routedGet = async () => withoutExchangeId(
      await call(reader, 'notes.get', { noteId: finalRevision.noteId }, 'notes.got'));
    const requestOf = async requestId => (await routedGet()).requests.find(r => r.requestId === requestId);
    let acceptor = await agent(service, 'notes-final-acceptor');
    const claim = { requestId: finalId, responderId: randomUUID(),
      acceptanceId: randomUUID(), acceptingConversationRef: 'conversation-accepting' };
    // A known accepting conversation must carry its permanent claim identity.
    const { acceptanceId: omittedId, ...idlessClaim } = claim;
    expect(await acceptor.ask('notes.accept', idlessClaim), 'error');
    assert.equal((await requestOf(finalId)).status, 'pending');
    const acceptedReceipt = await write(acceptor, 'notes.accept', claim);
    assert.equal(acceptedReceipt.entityId, claim.acceptanceId);
    // Later edits never move the request off the revision that was sent.
    await write(reconnected.peer, 'notes.save', { revision: { ...finalRevision, revisionId: randomUUID(),
      parentRevisionId: finalRevision.revisionId, savedAt: Date.now(), text: 'Edited after acceptance', views: [] } });
    const accepted = await routedGet();
    const acceptedRequest = accepted.requests.find(r => r.requestId === finalId);
    assert.equal(acceptedRequest.status, 'accepted');
    assert.equal(acceptedRequest.unassigned, false);
    assert.equal(acceptedRequest.responderId, claim.responderId);
    assert.equal(acceptedRequest.acceptanceId, claim.acceptanceId);
    assert.equal(acceptedRequest.acceptingConversationRef, claim.acceptingConversationRef);
    assert.equal(acceptedRequest.conversationRef, 'conversation-original');
    assert.equal(acceptedRequest.revisionId, finalRevision.revisionId);
    assert.deepEqual(accepted.revisions.find(r => r.revisionId === finalRevision.revisionId), finalRevision);
    const acceptance = accepted.acceptances.find(a => a.acceptanceId === claim.acceptanceId);
    assert.equal(acceptance.responderId, claim.responderId);
    assert.equal(acceptance.acceptingConversationRef, claim.acceptingConversationRef);
    assert.equal(acceptance.retiredAt, null);

    // The accepting conversation ends before replying. A bridge that observed
    // the request while pending then routes it: a durable applied:false no-op
    // that changes no request, acceptance, route, reply or feed sequence.
    acceptor.socket.terminate();
    await acceptor.closed;
    const endedBaseline = await changes('0');
    const lateUnassign = await write(reader, 'notes.unassign', { requestId: finalId });
    assert.equal(lateUnassign.operation, 'unassign');
    assert.equal(lateUnassign.entityId, finalId);
    assert.equal(lateUnassign.applied, false);
    assert.deepEqual(await routedGet(), accepted);
    assert.equal((await changes(endedBaseline.sequence)).sequence, endedBaseline.sequence);
    sameReceipt(await write(reader, 'notes.unassign', { requestId: finalId }), lateUnassign);
    // The draft-only requeue message is unsupported and changes nothing.
    assert.equal(expect(await reader.ask('notes.requeue', { retirementId: randomUUID(), ...claim,
      retired: true }), 'error').code, 'invalid_message');
    assert.deepEqual(await routedGet(), accepted);
    assert.equal((await changes(endedBaseline.sequence)).sequence, endedBaseline.sequence);
    // Nothing is offered to other agents, and nobody can reacquire it: not
    // another responder, nor the original responder under a replacement claim.
    const offered = await call(reader, 'notes.wait', { filter: { unassigned: true } }, 'notes.available');
    assert(!offered.requests.some(r => r.requestId === finalId));
    assert(!(await list({ status: 'pending' })).requests.some(r => r.requestId === finalId));
    for (const attempt of [
      { requestId: finalId, responderId: randomUUID() },
      { requestId: finalId, responderId: randomUUID(), acceptanceId: randomUUID(),
        acceptingConversationRef: 'conversation-replacement' },
      { ...claim, acceptanceId: randomUUID(), acceptingConversationRef: 'conversation-replacement' },
      { requestId: finalId, responderId: claim.responderId },
    ]) {
      expect(await reader.ask('notes.accept', attempt), 'error');
    }
    sameReceipt(await write(reader, 'notes.accept', claim), acceptedReceipt);
    expect(await reader.ask('notes.reply', { replyId: randomUUID(), requestId: finalId,
      responderId: claim.responderId, text: 'Missing explicit claim' }), 'error');
    expect(await reader.ask('notes.reply', { replyId: randomUUID(), requestId: finalId,
      responderId: randomUUID(), acceptanceId: claim.acceptanceId, text: 'Not the acceptor' }), 'error');
    assert.deepEqual(await routedGet(), accepted);
    assert.equal((await changes(endedBaseline.sequence)).sequence, endedBaseline.sequence);

    // The accepting agent resumes on a new connection and remains authorized.
    acceptor = await agent(service, 'notes-final-acceptor-resumed');
    const finalReply = { replyId: randomUUID(), requestId: finalId, responderId: claim.responderId,
      acceptanceId: claim.acceptanceId, text: 'Answer after the accepting conversation ended' };
    const finalReplyReceipt = await write(acceptor, 'notes.reply', finalReply);
    sameReceipt(await write(acceptor, 'notes.reply', finalReply), finalReplyReceipt);
    const finalAnswer = await routedGet();
    const answeredRequest = finalAnswer.requests.find(r => r.requestId === finalId);
    assert.deepEqual(answeredRequest, { ...acceptedRequest, status: 'answered' });
    assert.equal(finalAnswer.replies.length, 1);
    assert.equal(finalAnswer.replies[0].revisionId, finalRevision.revisionId);
    assert.equal(finalAnswer.replies[0].responderId, claim.responderId);
    assert.equal(finalAnswer.replies[0].acceptanceId, claim.acceptanceId);
    assert.equal(finalAnswer.replies[0].text, finalReply.text);
    assert.deepEqual(finalAnswer.revisions, accepted.revisions);
    assert.deepEqual(finalAnswer.acceptances, accepted.acceptances);
    sameReceipt(await write(reader, 'notes.unassign', { requestId: finalId }), lateUnassign);
    sameReceipt(await write(reader, 'notes.accept', claim), acceptedReceipt);
    assert.deepEqual(await routedGet(), finalAnswer);

    // Independent clients race a reply against unassignment of accepted work:
    // the reply always commits; unassign is applied:false and moves nothing.
    const bridge = await agent(service, 'notes-routing-bridge');
    const racer = await agent(service, 'notes-acceptance-racer');
    const answeredId = randomUUID();
    await sendFinal(answeredId);
    const answeredClaim = { requestId: answeredId, responderId: randomUUID(),
      acceptanceId: randomUUID(), acceptingConversationRef: 'conversation-answering' };
    const answeredAccept = await write(racer, 'notes.accept', answeredClaim);
    const answeredReply = { replyId: randomUUID(), requestId: answeredId, responderId: answeredClaim.responderId,
      acceptanceId: answeredClaim.acceptanceId, text: 'Answer racing a pending-only unassign' };
    const [answeredReplyResult, answeredUnassignResult] = await Promise.all([
      racer.ask('notes.reply', answeredReply), bridge.ask('notes.unassign', { requestId: answeredId }),
    ]);
    const answeredReplyReceipt = expect(answeredReplyResult, 'notes.committed').receipt;
    const answeredUnassign = expect(answeredUnassignResult, 'notes.committed').receipt;
    assert.equal(answeredUnassign.applied, false);
    const answeredState = await requestOf(answeredId);
    assert.equal(answeredState.status, 'answered');
    assert.equal(answeredState.unassigned, false);
    assert.equal(answeredState.acceptanceId, answeredClaim.acceptanceId);
    assert.equal(answeredState.acceptingConversationRef, answeredClaim.acceptingConversationRef);
    sameReceipt(await write(reader, 'notes.unassign', { requestId: answeredId }), answeredUnassign);
    sameReceipt(await write(reader, 'notes.reply', answeredReply), answeredReplyReceipt);

    // Pending-unassign race across clients. Acceptance always commits and is
    // final. applied:true (unassign won) only updated pending routing before
    // the claim; applied:false (accept won) records the accept's sequence and
    // leaves routing untouched. Either way each replay preserves its outcome.
    const races = [];
    for (let round = 0; round < 3; round += 1) {
      const raceId = randomUUID();
      await sendFinal(raceId);
      const raceClaim = { requestId: raceId, responderId: randomUUID(),
        acceptanceId: randomUUID(), acceptingConversationRef: `conversation-race-${round}` };
      const [unassignResult, acceptResult] = await Promise.all([
        bridge.ask('notes.unassign', { requestId: raceId }), racer.ask('notes.accept', raceClaim),
      ]);
      const unassignReceipt = expect(unassignResult, 'notes.committed').receipt;
      const acceptReceipt = expect(acceptResult, 'notes.committed').receipt;
      assert.equal(typeof unassignReceipt.applied, 'boolean');
      if (unassignReceipt.applied) {
        assert(BigInt(unassignReceipt.sequence) < BigInt(acceptReceipt.sequence));
      } else {
        assert.equal(unassignReceipt.sequence, acceptReceipt.sequence);
      }
      const raceRequest = await requestOf(raceId);
      assert.equal(raceRequest.status, 'accepted');
      assert.equal(raceRequest.unassigned, unassignReceipt.applied);
      assert.equal(raceRequest.responderId, raceClaim.responderId);
      assert.equal(raceRequest.acceptanceId, raceClaim.acceptanceId);
      assert.equal(raceRequest.acceptingConversationRef, raceClaim.acceptingConversationRef);
      assert.equal(raceRequest.conversationRef, 'conversation-original');
      assert.equal(raceRequest.revisionId, finalRevision.revisionId);
      // A third client sees the same ownership; replays from any client keep
      // the original outcome and make no state change.
      const raceBaseline = await changes('0');
      sameReceipt(await write(reader, 'notes.unassign', { requestId: raceId }), unassignReceipt);
      sameReceipt(await write(bridge, 'notes.accept', raceClaim), acceptReceipt);
      assert.deepEqual(await requestOf(raceId), raceRequest);
      assert.equal((await changes(raceBaseline.sequence)).sequence, raceBaseline.sequence);
      expect(await bridge.ask('notes.accept', { requestId: raceId, responderId: randomUUID() }), 'error');
      const raceReply = { replyId: randomUUID(), requestId: raceId, responderId: raceClaim.responderId,
        acceptanceId: raceClaim.acceptanceId, text: `Race ${round} answered by its acceptor` };
      const raceReplyReceipt = await write(racer, 'notes.reply', raceReply);
      assert.deepEqual(await requestOf(raceId), { ...raceRequest, status: 'answered' });
      sameReceipt(await write(reader, 'notes.unassign', { requestId: raceId }), unassignReceipt);
      races.push({ raceId, raceClaim, unassignReceipt, acceptReceipt, raceReply, raceReplyReceipt });
    }
    const retirementBeforeRestart = await routedGet();
    const raceReplies = retirementBeforeRestart.replies.filter(r => races.some(race => race.raceId === r.requestId));
    assert.equal(raceReplies.length, races.length);
    assert(raceReplies.every(r => r.revisionId === finalRevision.revisionId));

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
    // Legacy acceptance is equally final: routing it is an applied:false
    // no-op and the unsupported requeue message changes nothing.
    const legacyUnassign = await write(reader, 'notes.unassign', { requestId: legacyRequest });
    assert.equal(legacyUnassign.applied, false);
    assert.equal(expect(await reader.ask('notes.requeue', { ...legacyClaim,
      retirementId: randomUUID(), acceptanceId: null,
      acceptingConversationRef: legacyClaim.responderId, retired: true }), 'error').code, 'invalid_message');
    assert.deepEqual(await legacyGet(), legacyBefore);
    expect(await reader.ask('notes.accept', { requestId: legacyRequest, responderId: randomUUID() }), 'error');
    const legacyReply = { ...legacyClaim, replyId: randomUUID(), text: 'Legacy answer' };
    const legacyReplyReceipt = await write(reader, 'notes.reply', legacyReply);
    const legacyAnswered = await legacyGet();
    assert.deepEqual(legacyAnswered.requests[0], { ...legacyBefore.requests[0], status: 'answered' });

    // Restart the actual service before reading the immutable records and assets.
    service = await restart();
    reader = await agent(service, 'notes-after-restart');
    const recovered = await call(reader, 'notes.get', { noteId: captured.noteId }, 'notes.got');
    assert.deepEqual(recovered.revisions, [captured]);
    assert.deepEqual(await routedGet(), retirementBeforeRestart);
    // Every durable receipt, including each unassign's applied outcome, replays
    // unchanged after restart from fresh clients; ownership is never reclaimed.
    sameReceipt(await write(reader, 'notes.accept', claim), acceptedReceipt);
    sameReceipt(await write(reader, 'notes.unassign', { requestId: finalId }), lateUnassign);
    sameReceipt(await write(reader, 'notes.reply', finalReply), finalReplyReceipt);
    sameReceipt(await write(reader, 'notes.unassign', { requestId: answeredId }), answeredUnassign);
    sameReceipt(await write(reader, 'notes.accept', answeredClaim), answeredAccept);
    sameReceipt(await write(reader, 'notes.unassign', { requestId: routedId }), routedReceipt);
    for (const race of races) {
      sameReceipt(await write(reader, 'notes.unassign', { requestId: race.raceId }), race.unassignReceipt);
      sameReceipt(await write(reader, 'notes.accept', race.raceClaim), race.acceptReceipt);
      sameReceipt(await write(reader, 'notes.reply', race.raceReply), race.raceReplyReceipt);
    }
    sameReceipt(await write(reader, 'notes.unassign', { requestId: legacyRequest }), legacyUnassign);
    sameReceipt(await write(reader, 'notes.reply', legacyReply), legacyReplyReceipt);
    assert.deepEqual(await legacyGet(), legacyAnswered);
    assert.equal(expect(await reader.ask('notes.requeue', { retirementId: randomUUID(), ...claim,
      retired: true }), 'error').code, 'invalid_message');
    assert.deepEqual(await routedGet(), retirementBeforeRestart);
    assert(retirementBeforeRestart.acceptances.every(a => a.retiredAt === null));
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
      sentRevisionPreserved: true, missedNotificationRecovered: true, acceptanceFinal: true,
      pendingOnlyUnassign: true, unassignRaces: races.map(race => race.unassignReceipt.applied) }));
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
