# Display Notes outbox

Done saves quietly. Send adds a permanent request ID in the same local
transaction as the immutable revision and original clean and marked bytes.
Delivery commits the revision before sending that request. Each retry reuses
these identities and bytes; wire call and transfer IDs may change. Local
records live in installation custody outside pane/window history, including
when their original pane closes. Fleet binding is committed before a wire
attempt and prevents an uncertain write from following a fleet move.

The service must advertise `notes: ["store-v1"]`. Without it, Notes work stays
local and the existing drawing journal continues normally. Receipt, acceptance
and answer are separate states. A coalesced change-feed notification causes a
store query; replies come from the store, never from the notification itself.
The status control retries sync without minting another request.

Local migration copies saved frames and pending journal frames in original
order, preserving source event, epoch and sequence where available. It never
acknowledges or retires legacy delivery. Original records remain available
until service and display migration evidence have been joined. Neither these
local copies nor an individual receipt authorizes changing legacy retention.

Send remains available after Done and queues a request for that saved view.
A retried local save reuses its revision when the captured content is unchanged;
changed ink creates a child revision and cannot mutate an earlier request.
Captured selection, scroll, provenance and available page context belong to
that original revision. Replies are displayed separately from transport status.
Raw local migration input is archived durably before conversion or legacy
queue removal, so a failed preview conversion can be retried after relaunch.

New captures persist an exact Notes save payload with its optional original
journal source association before attempting the wire write. A Notes-capable
journal append waits for that revision's receipt and carries `notesRevision`
outside the unchanged canonical record. After an older peer's receipt, retained
original journal captures can be replayed with that explicit link. Previously
queued saves without the association remain byte-identical on retry.

Legacy migration first waits for the original journal receipt, then retrieves
the store revision. Saved records with no pending event use the original tuple
or `legacyFrameId` candidate lookup and compare clean-image hash, geometry, ink
and context. Missing originals import through `NotesRevision.legacy`, retaining
unknown historical metadata as unknown. Historical captures are never rendered
or relabeled during migration. Each failed record remains retryable without
preventing unrelated notes from saving or sending.

`notes_link_pending` is a retryable linked-append outcome: keep the original
event, sequence and capture and retry with backoff. It is never mapped to the
legacy record-rejection/source-gap path. Source-link conflict remains a visible
failure with the original repairable payload retained.
