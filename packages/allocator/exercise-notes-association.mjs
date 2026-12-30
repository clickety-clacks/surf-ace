// specs/notes.md: preserve original drawings and retry identities across upgrade.
// Called only after the existing journal retention/consumer journey has finished.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function exerciseNotesAssociation({ service, display, reader, expect, legacy, db }) {
  const call = async (peer, type, fields, response) => expect(await peer.ask(type, fields), response);
  const write = async (peer, type, fields) => (await call(peer, type, fields, 'notes.committed')).receipt;
  const get = async noteId => {
    const { id, ...payload } = await call(reader, 'notes.get', { noteId }, 'notes.got');
    return payload;
  };
  const list = filter => call(reader, 'notes.list', { filter }, 'notes.listed');
  const sameReceipt = (actual, original) => {
    assert.equal(actual.duplicate, true);
    for (const key of ['operation', 'entityId', 'committedAt', 'sequence']) {
      assert.deepEqual(actual[key], original[key]);
    }
  };
  const writer = await display(service, legacy.welcome);
  const old = await get(legacy.noteId);
  const original = old.revisions.find(r => r.revisionId === legacy.noteId);
  assert(original?.legacy);
  // This is the real old-format record, not a synthetic v1 capture with guessed
  // geometry or marked pixels. It has already survived receipt loss and restart.
  assert.deepEqual(original.views, []);
  const source = {
    installationId: legacy.welcome.installationId,
    sourceEpoch: legacy.frame.sourceEpoch, sourceEventId: legacy.frame.sourceEventId, viewId: null,
  };
  const append = (peer, notesRevision) => call(peer, 'annotation.append', {
    record: { ...legacy.frame, frame: { ...legacy.frame.frame,
      image: { ...peer.offer(legacy.png), mediaType: 'image/png' } } },
    ...(notesRevision === undefined ? {} : { notesRevision }),
  }, 'annotation.appended');
  const oldReceipt = await append(writer.peer);
  const requestId = randomUUID();
  await write(reader, 'notes.send', { requestId, noteId: legacy.noteId,
    revisionId: original.revisionId, viewId: null });
  const responderId = randomUUID();
  await write(reader, 'notes.accept', { requestId, responderId });
  const reply = { requestId, responderId, replyId: randomUUID(), text: 'Answer to the pre-upgrade drawing' };
  const replyReceipt = await write(reader, 'notes.reply', reply);
  const pendingId = randomUUID();
  const acceptedId = randomUUID();
  for (const id of [pendingId, acceptedId]) await write(reader, 'notes.send', {
    requestId: id, noteId: legacy.noteId, revisionId: original.revisionId, viewId: null,
  });
  const claim = { requestId: acceptedId, responderId: randomUUID(),
    acceptanceId: randomUUID(), acceptingConversationRef: 'alias-accepting-conversation' };
  await write(reader, 'notes.accept', claim);
  const oldHistory = await get(legacy.noteId);
  // Closing an old member before linking must not implicitly close a separately
  // open UUID note. No new restriction on the explicit Close action is added.
  await write(reader, 'notes.close', { operationId: randomUUID(), noteId: legacy.noteId });

  // Original queued Notes saves without association must first retry unchanged.
  // The later linked replay associates the same source event, never a new one.
  const revision = { ...original, noteId: randomUUID(), revisionId: randomUUID() };
  const queuedSave = { revision };
  const saved = await write(writer.peer, 'notes.save', queuedSave);
  writer.peer.socket.terminate();
  await writer.peer.closed;
  const reconnected = await display(service, legacy.welcome);
  sameReceipt(await write(reconnected.peer, 'notes.save', queuedSave), saved);
  const edited = { ...revision, revisionId: randomUUID(),
    parentRevisionId: revision.revisionId, text: 'Independent open work before linking' };
  await write(reconnected.peer, 'notes.save', { revision: edited });
  const uuidRequest = { requestId: randomUUID(), noteId: revision.noteId,
    revisionId: edited.revisionId, viewId: null };
  await write(reconnected.peer, 'notes.send', uuidRequest);
  const uuidClaim = { requestId: uuidRequest.requestId, responderId: randomUUID(),
    acceptanceId: randomUUID(), acceptingConversationRef: 'uuid-original-acceptor' };
  await write(reader, 'notes.accept', uuidClaim);
  const uuidHistory = await get(revision.noteId);
  const beforeLink = await call(reader, 'notes.changes', { after: '0' }, 'notes.changed');
  const link = { noteId: revision.noteId, revisionId: revision.revisionId, viewId: null };
  const linked = await append(reconnected.peer, link);
  assert.equal(linked.duplicate, true);
  assert.equal(linked.noteId, revision.noteId);
  assert.equal(linked.revisionId, revision.revisionId);
  for (const key of ['cursor', 'sourceId', 'committedAt']) assert.deepEqual(linked[key], oldReceipt[key]);
  const linklessRetry = await append(reconnected.peer);
  assert.equal(linklessRetry.noteId, revision.noteId);
  assert.equal(linklessRetry.revisionId, revision.revisionId);
  for (const key of ['cursor', 'sourceId', 'committedAt']) assert.deepEqual(linklessRetry[key], oldReceipt[key]);

  let family = await get(revision.noteId);
  const alias = await get(legacy.noteId);
  assert.equal(family.note.canonicalNoteId, revision.noteId);
  assert.equal(alias.note.noteId, legacy.noteId);
  assert.equal(alias.note.canonicalNoteId, revision.noteId);
  assert(family.note.aliases.includes(legacy.noteId));
  for (const got of [family, alias]) {
    assert.deepEqual(got.revisions.find(r => r.revisionId === original.revisionId), original);
    assert.deepEqual(got.revisions.find(r => r.revisionId === revision.revisionId), revision);
    assert.deepEqual(got.revisions.find(r => r.revisionId === edited.revisionId), edited);
    for (const expected of [...oldHistory.requests, ...uuidHistory.requests]) {
      assert.deepEqual(got.requests.find(r => r.requestId === expected.requestId), expected);
    }
    assert.equal(got.requests.length, oldHistory.requests.length + uuidHistory.requests.length);
    assert.deepEqual(got.replies, oldHistory.replies);
    assert.equal(got.family.state, 'open');
  }
  assert.equal(family.note.state, 'open');
  assert.equal(alias.note.state, 'closed');
  assert.equal(family.members.find(n => n.noteId === legacy.noteId).state, 'closed');
  assert.equal(family.members.find(n => n.noteId === revision.noteId).state, 'open');
  assert.equal(family.family.summaryMemberId, revision.noteId);
  assert.equal(family.family.latestRevisionId, edited.revisionId);
  assert.equal(family.family.closedAt, null);
  // Advance the closed member alone beyond retention; the open member protects
  // all original history. This is time simulation, never a direct deletion.
  await db.query(`UPDATE notes SET closed_at=floor(extract(epoch FROM clock_timestamp() - interval '31 days')*1000)
    WHERE note_id=$1`, [legacy.noteId]);
  await list();
  family = await get(revision.noteId);

  // MG1: coalescing note rows must retain request projections and wait results
  // with their ORIGINAL IDs, including work already accepted before linking.
  for (const [status, id] of [['pending', pendingId], ['outstanding', acceptedId]]) {
    const filter = { status, unassigned: true };
    const projected = await list(filter);
    const available = await call(reader, 'notes.wait', { filter }, 'notes.available');
    const expected = oldHistory.requests.find(r => r.requestId === id);
    assert.deepEqual(projected.requests.find(r => r.requestId === id), expected);
    assert.deepEqual(available.requests.find(r => r.requestId === id), expected);
    assert(projected.notes.some(n => n.noteId === revision.noteId));
    assert(!projected.notes.some(n => n.noteId === legacy.noteId));
  }
  for (const expected of [...oldHistory.acceptances, ...uuidHistory.acceptances]) {
    assert.deepEqual(family.acceptances.find(a => a.acceptanceId === expected.acceptanceId), expected);
  }
  assert.equal(family.note.latestRevisionId, edited.revisionId);
  sameReceipt(await write(reader, 'notes.reply', reply), replyReceipt);
  const matching = (await list({ legacyFrameId: legacy.frame.frame.frameId })).notes;
  assert.equal(matching.filter(n => n.noteId === revision.noteId).length, 1);
  assert(!matching.some(n => n.noteId === legacy.noteId));
  const feed = await call(reader, 'notes.changes', { after: beforeLink.sequence }, 'notes.changed');
  // Merging formerly distinct projected notes requires a reset to remove alias.
  assert.equal(feed.reset, true);
  assert(feed.notes.some(n => n.noteId === revision.noteId));
  assert(!feed.notes.some(n => n.noteId === legacy.noteId));
  const retainedOriginal = family.journalRecords.find(material =>
    material.record.sourceEventId === legacy.frame.sourceEventId &&
    material.record.sourceEpoch === legacy.frame.sourceEpoch);
  assert(retainedOriginal);
  assert.deepEqual(retainedOriginal.record, original.legacy.record);
  assert.deepEqual(retainedOriginal.cleanImage, original.legacy.cleanImage);
  const asset = await call(reader, 'notes.asset.get', { asset: original.legacy.cleanImage }, 'notes.asset');
  assert.deepEqual(await reader.take(asset.asset), legacy.png);

  // A save-side source binding is atomic too. An incompatible second permanent
  // note must not steal the already-associated event or overwrite its history.
  const conflicting = { ...revision, noteId: randomUUID(), revisionId: randomUUID() };
  expect(await reconnected.peer.ask('notes.save', { revision: conflicting, journalSource: source }), 'error');
  expect(await reader.ask('notes.get', { noteId: conflicting.noteId }), 'error');
  assert.deepEqual(await get(revision.noteId), family);

  // MG4: even a durable alternative with identical pixels cannot replace the
  // first event association. The source receipt and full family stay intact.
  await write(reconnected.peer, 'notes.save', { revision: conflicting });
  const conflictingLink = { noteId: conflicting.noteId, revisionId: conflicting.revisionId, viewId: null };
  const conflict = await reconnected.peer.ask('annotation.append', {
    record: { ...legacy.frame, frame: { ...legacy.frame.frame,
      image: { ...reconnected.peer.offer(legacy.png), mediaType: 'image/png' } } },
    notesRevision: conflictingLink,
  });
  assert.equal(expect(conflict, 'error').code, 'notes_conflict');
  assert.deepEqual(await get(revision.noteId), family);
  const retained = await append(reconnected.peer);
  assert.equal(retained.noteId, revision.noteId);
  assert.equal(retained.revisionId, revision.revisionId);
  assert.deepEqual(retained.cursor, oldReceipt.cursor);

  // A newly queued original uses save-first association. A distinct source
  // epoch starts at sequence 1; no fabricated service DB migration is needed.
  const freshRecord = structuredClone(original.legacy.record);
  freshRecord.sourceEpoch = randomUUID().replaceAll('-', '');
  freshRecord.sourceEventId = randomUUID();
  freshRecord.sourceSequence = '1';
  freshRecord.frame.frameId = randomUUID();
  const fresh = { ...original, noteId: randomUUID(), revisionId: randomUUID(),
    legacy: { ...original.legacy, record: freshRecord } };
  delete fresh.legacy.sourceId;
  delete fresh.legacy.committedAt;
  const journalSource = { installationId: source.installationId,
    sourceEpoch: freshRecord.sourceEpoch, sourceEventId: freshRecord.sourceEventId, viewId: null };
  const freshSave = { revision: fresh, journalSource };
  const freshLink = { noteId: fresh.noteId, revisionId: fresh.revisionId, viewId: null };
  const freshAppend = async notesRevision => call(reconnected.peer, 'annotation.append', {
    record: { ...freshRecord, frame: { ...freshRecord.frame,
      image: { ...reconnected.peer.offer(legacy.png), mediaType: 'image/png' } } },
    ...(notesRevision === undefined ? {} : { notesRevision }),
  }, 'annotation.appended');
  // MG3: the unready link must leave the exact original retryable. The code
  // is explicitly retryable: keep the original source identity, never a gap.
  const unready = expect(await reconnected.peer.ask('annotation.append', {
    record: { ...freshRecord, frame: { ...freshRecord.frame,
      image: { ...reconnected.peer.offer(legacy.png), mediaType: 'image/png' } } },
    notesRevision: freshLink,
  }), 'error');
  assert.equal(unready.code, 'notes_link_pending');
  const freshReceipt = await write(reconnected.peer, 'notes.save', freshSave);
  sameReceipt(await write(reconnected.peer, 'notes.save', freshSave), freshReceipt);
  const freshJournal = await freshAppend(freshLink);
  assert.equal(freshJournal.duplicate, false);
  assert.equal(freshJournal.noteId, fresh.noteId);
  const freshRetry = await freshAppend();
  assert.equal(freshRetry.duplicate, true);
  assert.equal(freshRetry.noteId, fresh.noteId);
  for (const key of ['cursor', 'sourceId', 'committedAt']) assert.deepEqual(freshRetry[key], freshJournal[key]);
  const freshRead = await get(fresh.noteId);
  assert.deepEqual(freshRead.revisions, [fresh]);
  const freshOriginal = freshRead.journalRecords.find(material =>
    material.record.sourceEventId === freshRecord.sourceEventId);
  assert(freshOriginal);
  assert.deepEqual(freshOriginal.record, freshRecord);
  assert.equal(freshOriginal.record.sourceSequence, '1');
  const freshProjection = (await list({ legacyFrameId: freshRecord.frame.frameId })).notes;
  assert.deepEqual(freshProjection.map(n => n.noteId), [fresh.noteId]);

  // L2: expiry is permitted only after explicit closure. Advance only this
  // fixture's closure clock on the isolated journey database, then let the
  // public read trigger the ordinary retention path (no direct row deletion).
  await write(reader, 'notes.close', { operationId: randomUUID(), noteId: fresh.noteId });
  await db.query(`UPDATE notes SET closed_at=floor(extract(epoch FROM clock_timestamp() - interval '31 days')*1000)
    WHERE note_id=$1`, [fresh.noteId]);
  assert(!(await list()).notes.some(n => n.noteId === fresh.noteId));
  expect(await reader.ask('notes.get', { noteId: fresh.noteId }), 'error');
  const afterExpiry = await call(reader, 'notes.changes', { after: '0' }, 'notes.changed');
  // Unlike identity-only replay, this carries the MATCHING explicit link even
  // though its immutable revision has expired. Metadata must suffice to retry.
  const expiredRetry = await freshAppend(freshLink);
  assert.equal(expiredRetry.duplicate, true);
  for (const key of ['cursor', 'sourceId', 'committedAt', 'noteId', 'revisionId']) {
    assert.deepEqual(expiredRetry[key], freshJournal[key]);
  }
  const afterExpiredRetry = await call(reader, 'notes.changes', { after: afterExpiry.sequence }, 'notes.changed');
  assert.equal(afterExpiredRetry.sequence, afterExpiry.sequence);
  assert(!afterExpiredRetry.notes.some(n => n.noteId === fresh.noteId));
  expect(await reader.ask('notes.get', { noteId: fresh.noteId }), 'error');
  assert.equal((await db.query('SELECT 1 FROM notes_revisions WHERE note_id=$1', [fresh.noteId])).rowCount, 0);

  // An expired HISTORICAL import has no explicit UUID binding. Its archived
  // closure must not close a distinct newly saved permanent Notes identity.
  const historicalRecord = structuredClone(freshRecord);
  historicalRecord.sourceEpoch = randomUUID().replaceAll('-', '');
  historicalRecord.sourceEventId = randomUUID();
  historicalRecord.frame.frameId = randomUUID();
  const historicalAppend = async notesRevision => call(reconnected.peer, 'annotation.append', {
    record: { ...historicalRecord, frame: { ...historicalRecord.frame,
      image: { ...reconnected.peer.offer(legacy.png), mediaType: 'image/png' } } },
    ...(notesRevision === undefined ? {} : { notesRevision }),
  }, 'annotation.appended');
  const historicalReceipt = await historicalAppend();
  const historical = await get(historicalReceipt.noteId);
  const historicalRevision = historical.revisions[0];
  await write(reader, 'notes.close', { operationId: randomUUID(), noteId: historical.note.noteId });
  await db.query(`UPDATE notes SET closed_at=floor(extract(epoch FROM clock_timestamp() - interval '31 days')*1000)
    WHERE note_id=$1`, [historical.note.noteId]);
  await list(); // ordinary retention maintenance, not direct deletion
  expect(await reader.ask('notes.get', { noteId: historical.note.noteId }), 'error');
  // Retrying the same expired save returns its receipt without resurrecting it.
  sameReceipt(await write(reconnected.peer, 'notes.save', freshSave), freshReceipt);
  expect(await reader.ask('notes.get', { noteId: fresh.noteId }), 'error');
  const recovered = { ...historicalRevision, noteId: randomUUID(), revisionId: randomUUID() };
  const recoverySource = { installationId: source.installationId,
    sourceEpoch: historicalRecord.sourceEpoch, sourceEventId: historicalRecord.sourceEventId, viewId: null };
  await write(reconnected.peer, 'notes.save', { revision: recovered, journalSource: recoverySource });
  const recoveryLink = { noteId: recovered.noteId, revisionId: recovered.revisionId, viewId: null };
  const recoveryReceipt = await historicalAppend(recoveryLink);
  for (const key of ['cursor', 'sourceId', 'committedAt']) {
    assert.deepEqual(recoveryReceipt[key], historicalReceipt[key]);
  }
  // Another public write invokes prune and must leave this new open work intact.
  await write(reconnected.peer, 'notes.save', { revision: {
    noteId: randomUUID(), revisionId: randomUUID(), parentRevisionId: null,
    savedAt: Date.now(), text: 'Prune-triggering independent save', views: [],
  } });
  const recovery = await get(recovered.noteId);
  assert.equal(recovery.note.state, 'open');
  assert.deepEqual(recovery.revisions, [recovered]);
  const recoveryAsset = await call(reader, 'notes.asset.get', {
    asset: recovered.legacy.cleanImage,
  }, 'notes.asset');
  assert.deepEqual(await reader.take(recoveryAsset.asset), legacy.png);
  // The first family's closed alias must likewise not prune its separate open
  // canonical edits, requests or old history during these maintenance writes.
  const stillOpen = await get(revision.noteId);
  assert.equal(stillOpen.note.state, 'open');
  assert.deepEqual(stillOpen.revisions, family.revisions);
  assert.deepEqual(stillOpen.requests, family.requests);
  assert.deepEqual(stillOpen.replies, family.replies);

  // Local legacy originals may genuinely lack service provenance. Preserve
  // those absent fields, original geometry and assets rather than inventing IDs.
  const local = structuredClone(original);
  local.noteId = randomUUID();
  local.revisionId = randomUUID();
  for (const key of ['installationId', 'sourceId', 'committedAt']) delete local.legacy[key];
  await write(reconnected.peer, 'notes.save', { revision: local });
  assert.deepEqual((await get(local.noteId)).revisions, [local]);

  // Close scope: build linked families whose originals are BOTH still
  // open, using the same historical-import then explicit-link upgrade path.
  const openFamily = async label => {
    const record = structuredClone(freshRecord);
    record.sourceEpoch = randomUUID().replaceAll('-', '');
    record.sourceEventId = randomUUID();
    record.frame.frameId = randomUUID();
    const appendRecord = notesRevision => call(reconnected.peer, 'annotation.append', {
      record: { ...record, frame: { ...record.frame,
        image: { ...reconnected.peer.offer(legacy.png), mediaType: 'image/png' } } },
      ...(notesRevision === undefined ? {} : { notesRevision }),
    }, 'annotation.appended');
    const imported = await get((await appendRecord()).noteId);
    const older = imported.note.noteId;
    const olderRevision = imported.revisions[0];
    const listed = { ...olderRevision, noteId: randomUUID(), revisionId: randomUUID() };
    await write(reconnected.peer, 'notes.save', { revision: listed });
    const listedEdit = { ...listed, revisionId: randomUUID(), parentRevisionId: listed.revisionId, text: label };
    await write(reconnected.peer, 'notes.save', { revision: listedEdit });
    await appendRecord({ noteId: listed.noteId, revisionId: listed.revisionId, viewId: null });
    // An older revision is sent with its ORIGINAL noteId. Pairing the listed
    // canonical noteId with the older revisionId is not found and records nothing.
    const mixedPair = { requestId: randomUUID(), noteId: listed.noteId, revisionId: olderRevision.revisionId, viewId: null };
    assert.equal(expect(await reader.ask('notes.send', mixedPair), 'error').code, 'notes_not_found');
    const afterMixed = await get(listed.noteId);
    assert(!afterMixed.requests.some(r => r.requestId === mixedPair.requestId));
    assert.deepEqual(afterMixed.revisions.find(r => r.revisionId === olderRevision.revisionId), olderRevision);
    // No receipt was kept: the same requestId with the original pair is new.
    const corrected = await write(reader, 'notes.send', { ...mixedPair, noteId: older });
    assert.notEqual(corrected.duplicate, true);
    // Work on both originals before Close: an answered-later accepted request
    // on the older drawing, a pending one on the listed edit.
    const olderRequest = { requestId: randomUUID(), noteId: older, revisionId: olderRevision.revisionId, viewId: null };
    await write(reader, 'notes.send', olderRequest);
    const olderClaim = { requestId: olderRequest.requestId, responderId: randomUUID() };
    await write(reader, 'notes.accept', olderClaim);
    const listedRequest = { requestId: randomUUID(), noteId: listed.noteId, revisionId: listedEdit.revisionId, viewId: null };
    await write(reader, 'notes.send', listedRequest);
    const linkedRead = await get(listed.noteId);
    assert.equal(linkedRead.note.canonicalNoteId, listed.noteId);
    assert(linkedRead.note.aliases.includes(older));
    for (const id of [older, listed.noteId]) {
      assert.equal(linkedRead.members.find(n => n.noteId === id).state, 'open');
    }
    // Linking itself closes nothing.
    assert.equal(linkedRead.family.state, 'open');
    return { older, listed: listed.noteId, olderClaim, listedRequest, linkedRead };
  };

  // Close on the listed (canonical) item closes every still-open original at
  // that operation's time and keeps history immutable and requests answerable.
  const both = await openFamily('Listed item closed with both originals open');
  const listedClose = { operationId: randomUUID(), noteId: both.listed };
  const listedCloseReceipt = await write(reader, 'notes.close', listedClose);
  sameReceipt(await write(reader, 'notes.close', listedClose), listedCloseReceipt);
  const closedTogether = await get(both.listed);
  const closedOlder = closedTogether.members.find(n => n.noteId === both.older);
  const closedListed = closedTogether.members.find(n => n.noteId === both.listed);
  assert.equal(closedOlder.state, 'closed');
  assert.equal(closedListed.state, 'closed');
  assert.equal(closedOlder.closedAt, closedListed.closedAt);
  assert.equal(closedTogether.family.state, 'closed');
  assert.equal(closedTogether.family.closedAt, closedListed.closedAt);
  assert.equal((await get(both.older)).note.state, 'closed');
  assert.deepEqual(closedTogether.revisions, both.linkedRead.revisions);
  assert.deepEqual(closedTogether.requests, both.linkedRead.requests);
  assert((await list({ state: 'closed' })).notes.some(n => n.noteId === both.listed));
  // Closed is not a gate: the older drawing's accepted request is answered and
  // the listed edit's pending request is accepted and answered after Close.
  await write(reader, 'notes.reply', { ...both.olderClaim, replyId: randomUUID(), text: 'Answered after listed Close' });
  const lateClaim = { requestId: both.listedRequest.requestId, responderId: randomUUID() };
  await write(reader, 'notes.accept', lateClaim);
  await write(reader, 'notes.reply', { ...lateClaim, replyId: randomUUID(), text: 'Accepted after listed Close' });
  const answered = await get(both.listed);
  for (const id of [both.olderClaim.requestId, both.listedRequest.requestId]) {
    assert.equal(answered.requests.find(r => r.requestId === id).status, 'answered');
  }
  assert.deepEqual(answered.members.find(n => n.noteId === both.older).closedAt, closedOlder.closedAt);

  // A Close addressed separately to the older original after linking closes
  // only that original; the listed canonical note stays open and listed open.
  const split = await openFamily('Older original closed separately');
  await write(reader, 'notes.close', { operationId: randomUUID(), noteId: split.older });
  const olderOnly = await get(split.listed);
  assert.equal(olderOnly.members.find(n => n.noteId === split.older).state, 'closed');
  assert.equal(olderOnly.members.find(n => n.noteId === split.listed).state, 'open');
  assert.equal(olderOnly.note.state, 'open');
  assert.equal(olderOnly.family.state, 'open');
  assert.equal(olderOnly.family.closedAt, null);
  assert((await list({ state: 'open' })).notes.some(n => n.noteId === split.listed));
  assert.deepEqual(olderOnly.revisions, split.linkedRead.revisions);
  // A later listed Close preserves the older original's earlier close time and
  // starts the family's retention clock from this last close.
  const splitOlderClosedAt = olderOnly.members.find(n => n.noteId === split.older).closedAt;
  await write(reader, 'notes.close', { operationId: randomUUID(), noteId: split.listed });
  const splitClosed = await get(split.listed);
  assert.equal(splitClosed.members.find(n => n.noteId === split.older).closedAt, splitOlderClosedAt);
  assert.equal(splitClosed.family.state, 'closed');
  assert(splitClosed.family.closedAt > splitOlderClosedAt);
  assert.deepEqual(splitClosed.requests, olderOnly.requests);

  // Explicit Close of the listed item closes its remaining open member and
  // preserves the earlier alias close. Only now may the 30-day clock start.
  const oldMemberClosure = (await get(legacy.noteId)).note.closedAt;
  await write(reader, 'notes.close', { operationId: randomUUID(), noteId: revision.noteId });
  const allClosed = await get(revision.noteId);
  assert.equal(allClosed.family.state, 'closed');
  assert.equal(allClosed.members.find(n => n.noteId === legacy.noteId).closedAt, oldMemberClosure);
  assert(allClosed.family.closedAt > oldMemberClosure);
  assert((await list()).notes.some(n => n.noteId === revision.noteId));
  assert.deepEqual(allClosed.revisions, family.revisions);
  assert.deepEqual(allClosed.requests, family.requests);
  await db.query(`UPDATE notes SET closed_at=floor(extract(epoch FROM clock_timestamp() - interval '31 days')*1000)
    WHERE note_id=$1`, [revision.noteId]);
  assert(!(await list()).notes.some(n => n.noteId === revision.noteId));
  for (const noteId of [revision.noteId, legacy.noteId]) {
    assert.equal(expect(await reader.ask('notes.get', { noteId }), 'error').code, 'notes_not_found');
  }
  const expiredFamilyFeed = await call(reader, 'notes.changes', { after: '0' }, 'notes.changed');
  const expiredFamilyReplay = await append(reconnected.peer, link);
  for (const key of ['cursor', 'sourceId', 'committedAt', 'noteId', 'revisionId']) {
    assert.deepEqual(expiredFamilyReplay[key], linked[key]);
  }
  assert.equal(expiredFamilyReplay.duplicate, true);
  assert.equal((await call(reader, 'notes.changes', {
    after: expiredFamilyFeed.sequence,
  }, 'notes.changed')).sequence, expiredFamilyFeed.sequence);
  console.log(JSON.stringify({ type: 'notesAssociationJourneyVerified',
    originalRetryIdentity: true, immutableAliasHistory: true }));
}
