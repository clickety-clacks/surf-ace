# Notes service contract (store-v1)

Implementation contract for [the normative Notes spec](../../specs/notes.md).
Messages use the existing outbound WebSocket session and `v: 1` envelope. The
schema is `outbound.schema.json`; generated TypeScript types are exported from
`@surf-ace/protocol/outbound`. The service advertises `notes: ["store-v1"]`.
Old peers may omit that capability and retain their existing behavior.

## Records and writes

The display mints permanent `noteId`, `revisionId` and `requestId` values
offline (UUIDs are suitable). The replying agent or CLI mints its permanent
`replyId` and reuses it for retries. Envelope `id` only correlates a wire call;
it is not the write identity. Retain the original write until `notes.committed`.
A reconnect may change envelope IDs and transfer IDs, but must reuse the
permanent IDs and original content. Reusing an ID with different content is a
conflict; an identical retry returns its original receipt with `duplicate: true`.
Timestamps in records and receipts are milliseconds since the Unix epoch.

`notes.save {revision, uploads?: Blob[]}` saves a complete `NotesRevision`.
`parentRevisionId` is null for the first save and identifies the saved parent
for an edit. Concurrent children are both retained; the latest committed save
is the list summary, without changing any sent revision. `savedAt` is the
original display timestamp. Optional `text` and `views` are the complete revision,
not deltas. Saving never creates a request or wakes an agent.

Each `NotesView` has a permanent `viewId`, `formatVersion: 1`,
`coordinateSpace: "viewport-points"`, `presentationRevision`, `viewport`, and
`strokes`. Points start at the captured viewport's top left; `viewport.scale`
is image pixels per logical point for both images. `cleanImage` and
`markedPreview` reference the original clean and ready-to-view marked images.
`origin` retains original installation/window/pane/entry IDs and available
provenance; `context` retains available URL, page, scroll and selection data.
These objects preserve additional context fields rather than discarding them.
`conversationRef` is the optional, harness-independent value captured from show.
It must describe the captured entry, never the pane's current entry.

`NotesAsset {sha256, byteLength, mediaType}` identifies bytes without a
connection-local transfer ID. `uploads` supplies descriptors for the existing
binary transfer protocol. Upload referenced assets that are not yet in the
store; supplying them again is safe. All images and revision data commit
atomically. A transfer completion is not a durable Notes receipt.
`notes.asset.get {asset}` returns `notes.asset {asset: Blob}` and offers those
bytes through the same verified binary transfer protocol.

Other writes:

| Call | Durable meaning / retry identity |
| --- | --- |
| `notes.send {requestId,noteId,revisionId,viewId}` | Creates a request tied to that exact saved revision and captured view; `viewId: null` is for a revision with no captured view. Identity: requestId. |
| `notes.accept {requestId,responderId}` | Records one responder. Same responder retries return the same receipt; a different responder receives a conflict. |
| `notes.reply {replyId,requestId,responderId,text}` | Adds an immutable reply, attributed to the request's exact revision and accepted responder. Identity: replyId. The request becomes answered; the note stays open. |
| `notes.close {operationId,noteId}` | Explicitly closes the canonical listed item and its open linked originals; an older original addressed separately closes only itself. Retention follows the last close. Identity: operationId. |
| `notes.unassign {requestId}` | A bridge records that a captured conversation has retired. Preserves the captured reference and puts outstanding work in the unassigned queue. Identity: requestId. |

Every write returns `notes.committed {receipt}`. The receipt identifies the
operation and entity, original commit time and store sequence. `operation` is
the bare name: `save`, `send`, `accept`, `reply`, `close`, or `unassign`. Receipts follow
the fleet's durable transaction and continuity acceptance. Notifications are
subsequent hints. A failure leaves the display's pending original available for
retry; no journal cursor or unread consumer can block a Notes save.

## Reading and consuming

`notes.list {filter?}` returns `notes.listed {notes,requests}`. Filters support
note `state`, request `status` (including `outstanding`), `unassigned`,
`conversationRef`, and `responderId`. Without filters it lists saved notes and
all requests. An absent captured reference makes a request unassigned.

`notes.get {noteId,revisionId?}` returns `notes.got
{note,revisions,requests,replies}`. Omit revisionId for all revisions; supply it
to retrieve the exact sent revision. Context, ink and image asset references
are in the returned revision. Request and reply history remains attached to
its original revision. Reading never accepts or answers a request.

`notes.wait {filter?}` blocks until matching outstanding requests exist, then
returns `notes.available {requests}`. Its default request status is `pending`;
use `status: "outstanding"` to include accepted requests. Accept after waking;
concurrent waiters may see the same work, but only one responder can accept it.
Disconnect cancels the wait. Reissue it after reconnect; lost notifications
cannot lose work because the store is queried again.

`notes.changes {after,wait?}` returns `notes.changed {sequence,reset,notes}`.
Use `after: "0"` for an initial snapshot. This is a derived, coalesced feed of
changed note summaries, not request authority. If older changes were coalesced,
`reset: true` returns the current snapshot; otherwise it returns changes since
after. `wait: true` waits if there is no change. Re-query get/list to recover
history or outstanding requests. No read acknowledgement retains feed entries.

## Optional conversation bridge

The bridge is a consumer, not part of the store. It can keep `notes.wait` open
for routed pending requests (`unassigned: false`) or a captured conversation
reference. After the store returns a request, resolve that captured reference
in the harness. If the destination has retired, call `notes.unassign`; otherwise
wake the idle destination directly, using requestId as the notification's
idempotency key and naming noteId/revisionId. Wake delivery does not accept the
request. Save, Done, pauses, receipts, and feed changes never invoke this hook.
A restarted bridge recovers pending requests with list/wait. A duplicate wake
is only a hint to retrieve the same durable request, never a second request.

## Migration and retention

New Notes use the authoritative store immediately. Closed notes, original
assets and request/reply history remain for 30 days after closure; open notes
are never automatically deleted. The derived Notes feed is independent of
readers from its creation. The existing annotation journal and legacy surfaces
keep their existing dedupe, gap, retention and consumer rules during migration.
They must not be trimmed independently until existing saved drawings and all
pending local work are durably readable through the store, with original retry
identities preserved. Service-side journal preservation and display-side local
migration must both be established before that transition. Neither a receipt
nor a feed acknowledgement proves completion of that migration.

## Component order

The service/shared schema lands first. Display and CLI/bridge consumers may
branch from the exact contract commit and own their separate presentation and
local-queue changes. They must not edit allocator/service or shared schema
files concurrently; route needed contract corrections to the service owner.
Integrate the finished service before consumers, then join migration evidence
before changing legacy feed retention. Step 3 composer work is separate.

### Legacy frame representation

The service backfills retained completed journal frames before compaction and
preserves new completed frames in the journal's own transaction. Once the
witnessed append returns, a shared change hook refreshes `notes.changes`
waiters, including retry-created imports. This feed refresh creates no Send
request or agent wake. Their stable
note/revision ID is `legacyNoteId(installationId, sourceEpoch, sourceEventId)`,
exported from the shared protocol. Completed-frame `annotation.appended` replies
include optional `noteId` and `revisionId` so consumers can reconcile without
reimplementing ID encoding. This keeps old-source receipt-loss retries
and display migration on the same identity. `NotesRevision.legacy` retains the
original canonical record, historical source/pane identity, commit time and
clean image asset. Original v1 captures also populate ordinary `views`; older
captures retain their original geometry in `legacy.record` without inventing
units or a missing marked image. For a legacy revision with no ordinary view,
Send uses `viewId: null` and the original captured conversation when present.

A display migrating a saved local legacy record must retain its original
pending journal operation and sequence until that operation is receipted; it
must not replace that event with a new journal event. Reconcile its store note
by the exported legacy identity after source receipt. If a saved local record
has no remaining journal operation, first query/reconcile its existing store
revision. Preserve locally held material that is absent from the store through
`notes.save`, retaining original fields and any known original event identity. Imported authoritative Notes do not
relax the legacy journal's consumer/retention rules in this service chunk;
local preservation evidence and the consumer transition still belong to the
coordinated migration before those rules can change.

## Accepted-responder retirement

Capture routing and acceptance ownership are separate. New acceptors mint a
permanent `acceptanceId` for each ownership claim and retain it across retries:

```
notes.accept {requestId, responderId, acceptanceId?, acceptingConversationRef?}
notes.reply {replyId, requestId, responderId, acceptanceId?, text}
```

`acceptingConversationRef` is the exact optional harness-independent conversation
that accepted the work. It is never inferred from the captured view's reference
or the CLI's stable responder UUID. Legacy acceptors may omit the new fields. Declaring an accepting conversation
requires a non-null permanent acceptanceId. A legacy claim without that identity
never qualifies for retirement release; an unknown conversation is not retirement
evidence.
Requests expose the current `acceptanceId` and `acceptingConversationRef` (null
when absent). `notes.get` also returns acceptance history, including retirement
timestamps. Replies identify their acceptance when it has an explicit ID.

A bridge that has positively confirmed retirement of that exact accepting
conversation submits:

```
notes.requeue {retirementId, requestId, acceptanceId, responderId,
               acceptingConversationRef, retired: true}
```

`retirementId` is a permanent operation ID minted by the detecting consumer and
retained across retries. `acceptanceId` is the required non-null permanent ID of the current claim. The service atomically compares the full current
acceptance tuple and requires the request still to be unanswered. A matching
retirement clears only current ownership, retains the captured route and exact
sent revision, marks the request pending/unassigned, and preserves acceptance,
receipt and reply history. One responder can then acquire it with a distinct fresh
acceptanceId. ID-less new claims after a release are rejected. New explicit acceptances require that same ID on reply, so a stale
reply cannot attach to a later claim by the same responder.

The durable receipt has `operation: "requeue"`, `entityId: retirementId` and
`applied: true` if it released the matching acceptance. A mismatched acceptance,
an already answered request, or an expired request returns `applied: false`
without changing request state or advancing the derived feed. Repeating the
same operation returns its original outcome and cannot release a replacement
responder. A stale accept retry returns its original acceptance receipt and
never reinstalls that ownership. Explicit accept receipts use
`entityId: acceptanceId`; legacy ID-less receipts keep `entityId: requestId`. Existing accept receipts are never deleted.

A reply that commits first prevents retirement release; a release that commits
first prevents the old claim from adding a reply. Both use the ordinary
serialized witnessed writer. Active acceptors and existing replies are untouched.
Lifecycle observation belongs to the optional bridge: observe the accepting
conversation even when the Notes feed is quiet, distinguish lookup failure from
confirmed retirement, and call requeue only for the latter. Retiring a captured
route alone still uses notes.unassign and does not revoke another acceptor.

## Explicit journal association and migration aliases

New dual-delivered captures save the Notes revision first, using optional
`notes.save.journalSource {installationId,sourceEpoch,sourceEventId,viewId}`.
The immutable revision still contains the display-minted permanent UUIDs. The
source tuple is the original completed frame event, and viewId identifies that
revision's captured view (null only for an original legacy representation).
The save and source binding commit atomically. Reuse the exact save payload on
retry, including its optional association; do not retrofit fields onto an
already queued original save operation.

The subsequent `annotation.append` may carry optional
`notesRevision {noteId,revisionId,viewId}` alongside `record`. This explicit link
is outside the original canonical record and source sequence. The service
requires the revision already to be durable, verifies the original capture,
and remembers one revision link per original source event. The journal retains
its canonical fields, dedupe and receipt identity. A retry may omit the new
link and still receives the remembered note/revision IDs. The service imports
an independent legacy note only when no explicit binding exists.

If an older peer has already receipted the journal event, retain the original
source event and local captured bytes until the Notes association is durable.
After upgrade, save the UUID revision and replay that same original journal
event with its link. An original Notes save queued without journalSource must
first be retried unchanged; its linked journal retry then establishes the
association. An already-backfilled legacy ID remains a readable alias, with
its original immutable revisions, sent request identities and replies intact.
It is not a second item in list/feed projections. `NotesSummary.canonicalNoteId`
and `aliases` expose this equivalence; get accepts every retained ID, keeps the
requested noteId and that original member's own state in `note`, and returns the
family's original revisions and histories without rewriting their IDs. `members`
exposes each retained original's own summary; `family` is the coalesced list/feed
summary. A legacy alias that never had its own stored history resolves to the
member named by its original source binding. A link never substitutes current
pane pixels or context for original saved data.

`notes.list {filter:{legacyFrameId}}` supports saved-local reconciliation when
an old frame's original service/source-event metadata is unavailable. It finds
candidates by original frame identity; retrieve and compare their original
capture/context before importing. An ID or URL alone does not prove pixel
identity. Unknown `NotesLegacy.installationId`, `sourceId` and `committedAt` may
be omitted or null. Never invent a service identity, receipt time or geometry.
Keep raw original bytes and fields, and retain an ambiguous or failed local
record for retry instead of silently discarding or merging it.

Aliasing coalesces note-level list/feed rows only. Requests remain in every
applicable list/wait/get projection under their original noteId, revisionId and
requestId, including pending and accepted alias work. Acceptances and replies
keep those original identities. Editing or sending against a retained original
ID uses that member's own revision history. If get returns an older member's
revision, Send must use that revision's original `noteId` and `revisionId`, not
combine the canonical summary's noteId with the older revisionId. For example,
a revision returned as `{noteId: L, revisionId: R}` is sent with
`notes.send {requestId: Q, noteId: L, revisionId: R, viewId: V}` even when list
projects it under canonical U. Combining U with R returns `notes_not_found`
without creating a request or receipt; the original revision and its ID remain
readable. Edits likewise identify a parent in the addressed member's history.

Explicit Close addressed to the canonical item shown in list/feed closes every
still-open retained member at that operation's time, preserving every previous
close time. Close addressed separately to an older original affects only that
original. Both keep ordinary requests answerable and add no close eligibility
gate. Linking itself never closes any member.

A family list/feed summary is open while any retained member is open. It uses
the canonical member's latest revision; `summaryMemberId` names that member.
If only another member remains, choose the most recently updated retained
member, breaking ties by noteId. The summary's createdAt is the earliest member
creation and updatedAt is the latest member update. closedAt is null while any
member is open, otherwise the latest member closure. All retained member data,
including original assets and request/reply history, remains until 30 days after
the last member closes. Linking preserves each member's own closure state; an
already-closed or expired historical alias never closes a distinct open note.
Open notes are never automatically deleted.

Links and alias identity metadata survive history expiry so old delivery retries
cannot create another legacy copy. An explicit linked retry matching that
remembered tuple returns the original journal receipt even after the revision
expires; omitting the link also returns the remembered IDs. The first durable
binding wins. A different note/revision/view tuple returns `notes_conflict`
without mutation or another journal record. Retain the original work and surface
this permanent association conflict for reconciliation, rather than replacing it
with a source gap.

An append whose target revision is not durable returns `notes_link_pending`.
This is retryable: retain the unchanged original append ID, record, source event
and sequence, then retry after Notes save succeeds. It is never a record-specific
rejection or a reason to emit a source gap. New dual-delivered captures therefore
save Notes before the linked append; pre-upgrade pending journal deliveries keep
their original append-first migration path. Alias projection changes produce a
feed reset when needed. Existing journal reader/retention policy remains
unchanged until the separate preservation transition is established.

`notes.get.journalRecords` returns original source projections and provenance for
linked captures as well as legacy revisions. Records are readable independently
of the journal feed, keep their original fields/geometry and point to verified
clean assets. They are attached to authoritative Notes and expire with those
notes; they are not a permanent per-frame archive. Material already present in
an immutable legacy revision is reused rather than copied again. Source receipt
identity metadata alone remains after expiry for safe old-source retries.

Startup backfill reuses original retained journal records. If an older Notes
projection has a different derived shape, a still-retained body must match its
original record and clean asset. If the body has already expired, retain the
original save receipt and add only missing source identity metadata; never
reconstruct or reopen that expired original merely to compare a derived digest.
