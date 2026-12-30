# Outbound display product

Mike approved the full build on 14 December 2026 after reviewing the
demonstration. This contract applies to the released clients, fleet service,
CLI, skill and appliance integration. The first release starts fresh. There
is no legacy wire mode, database conversion, label import or migration of
old installs. From the first new build onward, preserve the new identities,
layout, work, history and outstanding deliveries across relaunch and upgrade.

## Notes approval and scope

The product owner explicitly approved [Surf Ace Notes](notes.md) in Harklight
on December 29, 2026 (PST). That short specification now governs Notes storage,
reading, notification, retention and composer locking, superseding only the
conflicting annotation rules in this contract. Unrelated outbound connection,
identity, control, presentation, recovery and lifecycle requirements stay in
force. [The implementation order](notes.md#migration-and-implementation-order)
retains the existing Step 1 journal and compatibility during migration.

## A display joins once

The fleet service advertises via Bonjour. A runtime service location works
across networks without multicast. Clients and the standalone CLI find the
same service. The display restores its own content first, then opens one
outbound WebSocket. All display control travels over that session. No display
control listener, agent-to-device fallback, device address baked into a build
or independent annotation destination exists in this design. Local viewer
assets use local loads or loopback HTTP where necessary. Appliance compositor
IPC stays on a local Unix-domain socket.

Only the active service publishes the directory and routes commands.
Rejoining replaces the old session route. Closing an old socket cannot
erase its successor. Bind each dispatch to the resolved fleet, owner,
window and pane IDs and their assignment generations. The service forwards
uploaded content and capture bytes over the same path as commands. The display owns its windows,
pane tree, content, history, presentation and the order of local and agent
edits. Two agents can both add to the same history. The service cannot
acknowledge an edit on behalf of a display. A command receipt, navigation
and a visible frame are different observations.

## One fleet allocator

One PostgreSQL-backed authority issues permanent installation, window and
pane IDs. Window and pane IDs share one durable increasing sequence.
No window or pane ID is ever issued to a second object in the
fleet. IDs need no host or window qualifier. Each canonical window token and
each pane number has at most one current owner across all installations,
including offline and pending reservations. In bg114, bg identifies one
window and 114 one pane. Both must agree on placement.

A display commits each new object with a private creation reference before
announcing its inventory. That reference survives retries and never appears
as an address. Offline creation is usable but unnamed. Enroll the installation
before claiming objects. Serialize claims and explicit releases per fleet.
Commit IDs, current assignments, generations, creation mappings and inventory
revision together, enforcing their uniqueness in storage. Repeated enrollment
replies cannot replace a saved identity. Repeated claims return the same
mapping or its terminal outcome. Time and random draws do not allocate IDs.

Save assignments locally before showing badges and confirming the current
inventory. Only confirmed names appear as addresses in the directory.
Listing, reconnecting and capturing cannot create or rename an object.
Disconnection, suspension, quit, restart, upgrade and missing inventory
entries never release names. Recover a committed reservation after a lost
reply. A stale session, snapshot or confirmation cannot undo a close.

Final close commits removal and release intent together. Withdraw the badge
from the presentation before sending release. Apply exact releases before
later claims. Reuse the shortest available window token in alphabetic order
and the lowest available positive pane number with fresh generations.
A delayed command or release cannot follow a reused label. Preserve reservations
when the outcome is unknown. Replacing the service keeps its authoritative
allocation history. Two addresses do not confer two writers. Independent
fleets have separate namespaces and cannot be combined by label.

## Use and recovery

Agents use one CLI by pane number or full address. Carry the resolved
assignment through dispatch. Persist request correlation and reconcile
interrupted operations with the original owner before repeating work.
A service outage interrupts remote control. Local viewing and interaction
continue. Report impairment and recover automatically with protocol
heartbeats, capped exponential backoff and jitter. A slow write or paint
does not declare the connection dead. Keep unrelated displays responsive
during file transfers. Do not queue edits for future occupants.

Open ordinary websites by top-level navigation in the pane’s own browser
with a normal browser canvas and the site’s protections intact. Never frame
the site. Render a real PDF. Return a capture of the requested presentation
with its identity and geometry, or report the specific failure.

## Finding the fleet and resuming work

Restore the committed screen before network work. A display that is asleep
or off does not hold up that work. While the app is running, it joins or
rejoins the fleet and accepts content once its saved state is loaded, without
waiting for a paint, and shows the current entry when the display wakes.
Search a runtime hint,
last successful location and current Bonjour answers in that order, removing
duplicates. Only the fleet service advertises. Choose the first valid fleet
on first use. Bind both the display and the CLI context to that fleet
across addresses. A missing response, different advertisement or storage
outage cannot move either. If only a different fleet answers, report the
mismatch. Never look up even a bare number there without deliberate selection
of that fleet. Resolve pending requests only in their original fleet.
When moving a display, withdraw old badges first, retain content and
creation references, enroll at the destination and get new assignments.
Outstanding releases and journal records stay with the original fleet.
On a fresh device without a service, show local work and discovery status.

Use versioned WebSocket messages with role, build, capabilities, fleet and
session identity. One publisher sends committed inventory on creation,
topology change, release or rejoin. Ordinary content, history and stroke
edits do not republish unchanged inventory. Keep network work outside the
edit. Reconcile outstanding claims,
confirmations and final releases by creation reference and revision. Close
during allocation must retire a possible reservation before it can reappear.
A final window close includes its children. Quit and system destruction of
a window do not imply final close. Rejoin unchanged confirmed objects
without allocating again or requiring a fresh client write.

One installation-local enrollment survives restarts separately from
transferable documents. Serialize enrollment across windows. Use a durable
increasing creation counter across that installation. Reconcile rollback
against the highest known reference. Restore content from a detected copy
without painting uncertain names. Enroll a distinct installation separately.
Assume one running installation per enrolled identity. An indistinguishable
offline clone cannot establish independent ownership.

Keep durable continuity evidence independent of a restorable allocation
snapshot. Only the active writer with continuous history may publish and
route. Never resume allocation from a stale backup or combine independent
stores claiming one fleet. With ownership established, keep routing confirmed
in-memory assignments during a store outage. Hold changes to names and
journal delivery pending. With uncertain ownership or a cold start without
storage, wait for authority to return. Preserve reservations throughout.

## Commands, transfers and recovery

The standalone Rust CLI and shipped skill are the one agent path. No paired
controller, agent daemon, endpoint map or controller-owned layout is required.
Resolve a number or full address once. Persist the controller, request and
exact target before sending. Order local and remote edits per window.
Every committed show stays in history even if its render is superseded
before display. Destructive topology edits identify affected
panes and the observed revision. Report current state for a stale edit.
Save the entry, provenance, revision and receipt atomically on the display.

Report handoff or failure without blocking on a slow save or render. Give
the caller a handle and the strongest known result. Status reconciles with
the original display in edit order even after label reuse. Loss before a
definite answer leaves the outcome unknown. Repeat only a confirmed
uncommitted request against its original object with the same request ID.
Reattach to an uncertain external action where possible. Never launch twice.

Stream files and captures as interleavable binary parts on the session. Keep
socket reads, writes, correlated heartbeats and unrelated displays responsive
during storage, rendering and transfers. Use protocol liveness and platform
failure signals. Reconnect with capped exponential backoff and full jitter,
reset on successful join and respond to network and foreground changes.
No arbitrary deadlines, retry-count stops or fixed wait to change fleets.
Keep disconnected work usable, including drawing, history and browsing.
If local storage stalls, preserve useful interactions and show what is
unsaved. Reconcile uncertain writes before acknowledging or repeating.
Quit must complete without a remote reply.

## Presentation, input and annotations

Use Chromium on Electron and WKWebView on Apple for ordinary top-level
navigation on an opaque browser canvas. Preserve site framing protections,
interaction, selection and per-pane Back and Forward. Keep authored HTML
distinct. Retain PDF, image, Markdown, terminal and other supported viewers.
Report the failing stage and actual diagnostic on PDF failure. Recover a
lost renderer from the current entry. Keep the last useful view and retry
affected presentation when its dependency returns. Reconnecting alone
must not reload a healthy page.

Distinguish committed, loading, loaded, displayed, failed and superseded
observations for the correct entry and presentation revision. Reconcile
actual viewport and frame when hidden content is revealed, resized or
rotated. Use the same geometry for capture, mouse, touch, Pencil and strokes.
A delay or navigation callback alone cannot prove paint.

[Notes](notes.md) governs the target behavior: Save/Done saves quietly and
never wakes anyone; Send creates a durable request to an exact saved revision.
The composer holds the captured view, and new pane content keeps the original
draft intact. The store is authoritative; its derived feed cannot make saving
depend on unread entries or reader acknowledgements. Closed notes retain their
views and request history for 30 days after closure; open notes are never
automatically deleted. Follow the canonical specification for all of these
rules rather than the historical annotation-buffer/read model.

The retained [journal wire, consumer and retention contract](../DESIGN.md#410-durable-registry-annotation-journal-and-any-agent-subscription-post-v025)
is transitional normative text for that in-service journal, not a quota or
consumer-driven retention rule for the Notes store.

**Step 1 transition, retained until its replacement is ready:** Done exits
drawing mode and durably saves the frame, pane, entry, coordinate space and
delivery intent locally, including offline and when staging is full or gapped.
This local commit makes the frame eligible for journal append without a direct
flush or commit-event exchange. Restore and retry that same frame. Distinguish
local save from deferred delivery and fleet receipt. Retry the same source
window, sequence and record identity until acknowledged through the fleet
session; append once. Preserve saved work after final pane/window close,
explicit gaps, independent consumer acknowledgements and resume positions.
Retain the transitional pane drawing lock while that drawing path is in use;
it is not the Notes composer lock. Do not trim the journal independently of
readers until its existing saved drawings and undelivered material are durably
accessible independently of the feed. Preserve old saved records and pending
retry identities across each upgrade.

On Linux appliances apply one acknowledged presentation revision for pane
geometry, stacking, overlays, hit testing and composed capture. The device
owns focus. Only the focused pane's accessories are visible. Allow overlap,
keep underlying content visible and restore surviving accessories in place.
Temporary geometry loss preserves ownership. Actual owner loss cancels its
grabs, records why and returns input to Surf Ace. Reconcile status and
presentation automatically after compositor recovery. Preserve fail-open
native launch and redaction before ingestion into the persistent systemd
user journal with retention of 14 days or 200 MB, whichever comes first.

## Shipped behavior and proof

Ship matching CLI, help and skill. Start the guide with list, show URL,
show authored content, status, capture and reading annotations. Keep split,
resize, rename, close, history, clear, read, native targets and journal
watch, resume and acknowledgement during migration. Add the Notes agent path
under the approved staged specification. Handle IDs and revisions inside the CLI
and provide structured results.

Retain the [demonstration scenarios](outbound-display-demo.md#demonstration-evidence)
as end-to-end evidence on the new product. Check ordered allocations, actual
badge transitions and captures across simultaneous installs, edits, close,
reuse and recovery. Exercise the shipped agent instructions, interrupted
commands, store loss, responsive control during transfers, covered and
resized views, renderer loss, offline Done, duplicate delivery and independent
readers. List and launch native content through the shipped CLI. For the same pane
verify the applied native host and overlay regions with visible rendering.
Check native focus, overlap, owner loss, input and composed pixels.
Direct compositor calls or mocked status alone cannot prove this path.
Exercise background and foreground, rotation, network change and physical
input on applicable devices. Identify simulator and device evidence separately.

Exercise packaged clients from a clean install and in-place across two new
builds. Verify preserved names and work, actual listener bindings, resource
use, quit and recovery. Match the released artifacts, CLI and skill to the
source commit and its Xcode Cloud iPad TestFlight build. Xcode Cloud alone
produces iPad test releases. Install the Mac app in `/Applications/Surf Ace.app`.
Run routine checks on Linux or local machines, reserve macOS CI for relevant
work and release candidates, and cancel superseded runs. Publication and
subsequent soak acceptance are separate outcomes. Run soak acceptance in
isolated VMs for the full 24 hours with the existing acceptance criteria. Arrange
guest-only allocation through shared E2E Ops; do not reserve or lock out the live
fleet. The existing dedicated Linux appliance compositor lane remains eligible
through Ops.
