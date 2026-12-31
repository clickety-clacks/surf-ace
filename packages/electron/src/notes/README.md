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

## Composer and private drafts

The pane's New note button (or A outside a typing control) opens a separate
Notes composer on a clean capture, with empty text and ink. The pane continues
receiving content and accepting ordinary input. A changed pane offers Note new
view separately; the original draft remains on its original capture. Blank
sheet and Recent notes are also available from the Notes application menu,
including after the source pane or window closes.

Text changes, completed ink strokes, undo and Erase ink are written to the
installation's private `noteDrafts` state. Park and window close keep that draft;
Recent notes lists private drafts for resume after relaunch. Cancel discards
only that draft, including edits to an existing note. Neither private draft
writes nor parking enter the fleet outbox or create a request. A failed local
write stays visible in the composer and leaves its contents available for retry.

Done writes an immutable revision and its clean image, marked preview, text,
ink and original source context into the existing Notes outbox in the same
transaction that removes the private draft. Send additionally assigns the
existing durable request identity. Edit creates a private draft from an exact
saved revision and saves a child revision, retaining earlier revisions, requests
and replies. Merely opening a saved view never accepts a request. The pane's
Notes marker and Recent notes reopen saved captures and replies independently
of the current pane pixels; Retry sync uses the existing delivery driver.

Legacy drawing records and pending journal order/identities remain unchanged.
Recent notes reads their retained clean capture, ink and original context even
when the service has not yet recovered a portable revision. A legacy record
without a portable view remains readable and retryable while its existing
migration recovers the exact store revision; it is never rendered into a new
historical format just to enable editing. Feed retention is unchanged.

Composer edits retain historical source context without linking a new revision
to the original legacy journal event. That event's existing immutable store
association stays with its original saved material.

Editing preserves the original view ID, clean image, context and origin; only
the edited ink/preview and note text change in the child revision. For a note
with multiple saved views, Edit saved view edits the selected capture and Send
pins that selected view once when its durable request is created. Older queued
requests retain their existing first-view default and original payload.

The renderer waits for the current draft's image to decode and paint, and for a
blank sheet's clean image to commit locally, before allowing text/ink or
Done/Send. Those actions await that specific render, so an older canvas cannot
supply a new draft's marked preview. Failed decode or clean-image persistence
keeps the private original and offers Retry; it never writes a stale preview.
Note new view first preserves current edits without parking the active draft.
A replacement capture/save failure leaves that original active in both the
controller and renderer, with its private edits and recoverable error intact.

Pane and application-menu opens also ask the current renderer to flush its
actual text/ink before replacing the active draft or browser. Input stays on
that buffer until the flush succeeds; a failed flush aborts navigation and
restores the current editor. Successful flush holds input during the switch,
so later typing cannot slip between preservation and replacement. Private-draft
Resume and saved-note navigation likewise park the current renderer payload
first. The internal Note new view path reuses its completed flush rather than
asking the renderer to flush recursively through its own in-flight command.

If a transitional in-pane legacy drawing is already active, its pane Done
control finishes that drawing through the original save path. The same pane
entry control opens a new Notes composer when no legacy drawing is active.

External navigation, private-draft/sidebar navigation and Retry also await
in-flight renderer commands, including Done/Send and autosaves. A pending
write's rejection aborts the waiting transition before ownership changes; the
existing save handler restores the original buffer. External opens serialize
in the controller, so a second request cannot bypass a first pending flush
because input is temporarily unavailable. Requests already queued behind a
failed external transition share its failure; a later explicit retry can proceed.
