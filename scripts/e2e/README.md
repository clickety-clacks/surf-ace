# Product journeys

Run `node scripts/e2e/run.mjs TARGET EVIDENCE_DIRECTORY` in a disposable runner.
It records revision, command, timing, exit status and logs. Missing dependencies
or failed assertions fail the run; scaffolding alone is not a product pass.

| Target | Observable behavior | Resource |
| --- | --- | --- |
| fleet | Allocation, durable receipts, annotation delivery and recovery (DESIGN §3) | Linux, fresh PostgreSQL primary and witness |
| cli | Real executable commands and binary transport against scripted peers | Linux, Rust, Python websockets |
| desktop | Real fleet and CLI drive Chromium, captures, history, restart and input (DESIGN §§2, 3, 15) | Linux, PostgreSQL, Xvfb, Electron |
| appliance | Pinned compositor pixels, native input, window disposal and bridge recovery | Linux, software EGL/Wayland, Xvfb, Rust |
| iphone / ipad / visionos | Mounted WebKit pixels, sibling pane preservation and receipt replay | macOS, Xcode and OS 27 simulators |

The Product journeys workflow builds the Linux harness on pushes and pull
requests. Each job uses a non-root container without host networking, display,
service ports or user profiles. Superseded runs are cancelled and owned
containers removed. On an allocated disposable Linux resource:

```sh
docker build -f scripts/e2e/Dockerfile -t surf-ace-e2e .
docker run --rm --init --shm-size 1g surf-ace-e2e cli
```

Mount a job-owned writable directory at `/evidence` and pass `/evidence/TARGET`
as the second argument to retain results. Native adapters assume a disposable
environment. They create and clean their own databases, profiles and displays.

Apple checks run for relevant pull requests or explicit dispatch, under the
shared Mac resource helper. Each target creates and deletes its own simulator
and DerivedData. visionOS is advisory under DESIGN; tvOS is excluded. Nothing
here starts Xcode Cloud. See [apple.md](apple.md).

## Shared Ops execution

Normal workspace installation runs `scripts/e2e/setup.mjs`. When
`ORG_E2E_RUNNER` is set or `org-e2e` is on PATH, it invokes the shared initializer for this repository
and the allocator, Electron, CLI, appliance and Apple project roots. Repeating
setup preserves existing runner and journey files. When neither is available, public installs need no private tooling.
An explicit `ORG_E2E_RUNNER` takes precedence over PATH discovery. `pnpm e2e:setup` invokes the
same hook explicitly. Generated subproject entries are local ignored files. Each package's
`org-e2e/run PLATFORM` delegates to the committed root dispatcher with its mapped
product target; the Apple entry selects iPhone, iPad and visionOS. Custom runner
and journey files are preserved. The root dispatcher stages the selected journey
and committed source for the shared launcher. Scaffolding alone is not a product
pass; actual adapter results supply the evidence.

Set `ORG_E2E_RUNNER` to the shared launcher or install `org-e2e` on PATH; run `org-e2e/run linux`
or `org-e2e/run macos`. The wrapper packages the committed revision and delegates
allocation, reset and final cleanup to Ops. It does not copy the organization
rail or resource policy. Both platforms use the same adapters as CI. Provision
Linux prerequisites from Dockerfile in the disposable guest first; the shared
base may lack appliance libraries. Guest receipts and logs are printed to the
retained shared output. CI also retains screenshots and result bundles; the
shared guest currently retains stdout rather than arbitrary files.

CLI peer tests establish command/transport behavior, not rendered pixels.
Nested appliance proofs do not establish physical DRM/seat restart behavior.
Simulators do not establish physical-device or live-user acceptance.

## Soak qualification

Run the existing soak acceptance workload in isolated VMs for the full 24 hours
with the existing acceptance criteria. Request guest-only allocation through
shared E2E Ops against the candidate revision, guest topology and resource needs;
do not reserve or lock out the live fleet. The existing dedicated Linux appliance
compositor lane remains eligible. Keep host placement
in the private Ops register. Record full-duration soak evidence separately from
routine journey receipts, following the [product qualification contract](../../specs/outbound-display-product.md).

The desktop journey's portable drawing section covers Step 1 of the approved
Notes redesign through pointer input, `show`, `capture`, and CLI annotation watch:
point geometry and image scale, marked versus clean pixels, captured presentation
and conversation, show/clear/history refusal with visible feedback while drawing,
independent subsequent drawings, empty
Done, and preservation of earlier frames. It extends the existing offline Done,
relaunch/retry and rejected-delivery capture journey. `portable-drawings.json`
contains the two records read through the CLI. The optional local save-failure
branch separately exercises a failed stroke flush followed by Done.

The desktop exporter also consumes the shared center, origin, crop, resize and
rotation expected-pixel vectors and checks oversized clean/marked alignment. The
fleet journal journey commits an independently constructed legacy payload, loses
its receipt, restores the queue, retries, and delivers the following drawing; it
also checks offline versioned Done behind exhausted staging, with separate earlier
and later gaps, restart and final-close retention, ordered delivery and a lost
receipt retry with the same source ID and one journal append. The desktop final
close journey closes while a new draft is active and preserves the earlier
completed frame. Its new window's chrome page may be selected before it has
registered the pane, so each Draw first waits (bounded) for that registration,
awaits the toggle's outcome and waits (bounded) for the canvas, taking the stroke
position from that probe. These requests use their own CDP IDs and listeners, so
a late reply cannot answer a later request; failures report the selected
renderer, toggle result and canvas state. Apple outbox assertions cover versioned Done between gaps over
restart and final close; the existing runtime offline-Done journey checks exit
from drawing mode, and the HTML navigation assertion checks drawing-refusal
feedback. These Apple assertions are authored coverage, not compiled or executed
device evidence.

These assertions do not establish Apple export equivalence or visible save-error
and retry controls on a device. Those still need the Apple device journey,
including the versioned `drawing-capture-v1.json` expected-pixel cases (center,
origin, crop, resize and rotation), oversized-image capture, resize/restore, and an
upgrade with pre-versioned saved and pending drawings. A same-revision restart
in the desktop journey establishes retry preservation, not legacy migration.
Full isolated journey execution is a release check; writing coverage does not
claim that the journey has passed.

Step 2 extends that same desktop journey with quiet Done (no request), a
preservation restart that keeps saved Notes originals and pending IDs, offline Send and visible retry with stable request identity, fleet receipt,
agent acceptance, and answered/reply text in the pane controls. The responder
uses the public Notes protocol against the disposable fleet; it does not test
the optional notification bridge. The Apple rotation/offline journey adds
distinct Done/Send controls, Send-pending feedback, retry and relaunch retention.
These are authored assertions; syntax checks do not establish a journey pass.
The preservation restart retains every Notes record, drawing and queue item.
It does not manufacture an upgrade by erasing saved material or claim an older
binary was installed. Apple receipt,
acceptance and reply display still require isolated runtime qualification.

The repaired display journey sends after Done without reopening Draw, asserting
the original capture/revision is sent. Answer status and reply panel text are
checked separately. A stopped-profile archive fixture changes historical captured context for an
already-known source event and verifies migration idempotency: no additional
revision, unchanged sent original and source identity, stable request identity,
and intact request/reply history across restart and retry. That restart is
offline, so the pane's controls are titled "Pending name"; the retry control is
selected by the pane's stable view ID. One 30-second deadline covers discovering
those controls and pressing a visible, nonempty Retry Notes sync control; on
failure it reports the pane ID, the available controls and the last observed
control state. Startup migration
cannot manufacture an explicit edit. The active-draft child recovery path
requires a Done transaction that committed locally but returned an uncertain
failure, followed by added ink and another Done. The existing filesystem-failure
fixture blocks stroke staging before commit and cannot establish that precise
postcommit condition; child recovery remains unqualified. Step 2 has no ordinary
edit-after-Done surface, and this journey adds no edit UI or test hook. The Apple
journey also sends the saved view after Done and background/foreground recovery.

The display repair follow-up also drops Notes save receipts and asserts that the linked frame cannot append
until its Notes receipt arrives. Because the dropped reply leaves the original
request waiting on a live socket, it then disconnects the display once (waiting
for an online listing at a later directory revision than before the disconnect,
not the still-online old connection), keeping the receipt drop armed until the old
sockets are gone so a second in-flight save cannot complete there, so the next connection replays the same persisted save and receives the receipt for
that commit; a bounded wait reports the delivery, pending and Notes-write state
if the original is not delivered. Within that wait, an `offline` reply from
`read` is accepted only while the deliberately dropped journal receipt has
disconnected the display and before any read issued after that drop succeeds;
any other CLI
failure fails the journey. It then drops a journal receipt and checks
replay of the identical original frame, epoch and sequence with an explicit
revision link, then restarts offline. It asserts unchanged revision
identity and captured content, raw migration input custody including original
source event/epoch/sequence, and reuse of that revision on retry. The reply
assertion checks the separate reply surface within its viewport after resizing
and restoring the window. These extend the existing journey; no runtime pass is
claimed by the static syntax check.

Association repair coverage is written against display revision
`915820844e362f40c3deee961fb8b6577c94c9c1`, consuming association contract
`d7d9a0499b37c186a6648becbf5a5975e87691b7`. These assertions require the real
compatible service implementation; a scripted receipt or contract alone does
not establish service support. Existing drawing and final-close assertions
remain in place. Apple offline coverage repeats Send on the retained saved
view after relaunch and requires visible pending/error state and retry controls.
Static syntax/whitespace checks establish neither Apple compilation nor a
product journey pass. Full journeys run only for release qualification using
the isolated Ops allocation and cleanup procedure above.

The association readback assertions also consume `notes.get.journalRecords` on
source revision `8daed44f075278a9dc1bab4c77cc0aad6d5f6e74`: the display's original
linked frame must remain queryable with the same epoch/event/sequence, geometry,
ink, context and clean-image identity. Its raw record must equal the display's
original append (only the transfer lease removed), and its source, window and pane
IDs must equal the public journal event's projected source. This covers material produced through the
display journey; it does not substitute for historical raw-import or old-peer
upgrade coverage. The compatible service/display pair remains pending until
the service's distinct linked-revision-not-durable response matches the consumer.

The association follow-up extends the same desktop journey with independently
failed Notes transfer/retry while another display-created note sends, pending
original preservation, and exact original replay after a bare old-peer receipt
and offline relaunch. Its proxy masks Notes advertisement/optional receipt IDs
on a real fleet, so it checks the display compatibility branch rather than
qualifying an actual older service binary. An additive historical archive fixture
keeps all existing records, adds an unreadable original followed by a raw
pre-versioned capture, checks independent failure retention and original bytes/
geometry, forbids fabricated previews or coordinate units, and observes store
lookup before missing-original import. These are authored fixtures, not passes.

Apple `testOutboundOfflineSendPriorDeliveredSavedView` requires the isolated
qualification profile to contain a saved view delivered before upgrade, with
the service stopped afterward. Preserve that profile when installing the
candidate; do not reseed it by deleting Notes or drawing a replacement. It sends
the prior saved view without entering Draw and requires retained Send-pending or
visible recoverable-error status, including after relaunch. This separate
seeded case is not selected by the basic three-journey Apple adapter and remains
uncompiled/unexecuted until release qualification explicitly selects it using
the existing UI-test procedure in `packages/ios/README.md`.

`testOutboundRotationBackgroundAndOfflineDone` also keeps pane Sketch ink on
its captured view. It counts the pane pen's orange pixels on screen: the stroke must appear on the frozen view,
and after quiet Done, with Send pending, and after relaunch the live pane must
show no more orange than before Sketch, both before and after dragging the page
down and back up. The pane's Notes marker then reopens the saved capture, whose
image must still show the ink. Stage a page taller than the screen so the drag
actually scrolls.

Step 3 of the Notes redesign extends two existing Apple Resize UI journeys
through the pane's Notes marker and composer sheet. After its Step 1/2 offline
Send and relaunch assertions, `testOutboundRotationBackgroundAndOfflineDone`
checks that recent notes still list the earlier saved drawing, then exercises a
Blank sheet with ink and Cancel, and a new note on the view with ink, stroke
erase, Erase ink, Undo and typed text. Ink is checked by counting composer-ink
pixels in the canvas. Park and Cancel add no saved revision; the parked draft
resumes after relaunch with its text and ink. Each step from relaunch to the
quiet Done save has a named 60s limit, latched before evidence is gathered, that
reports the desktop's DevTools targets, private drafts on disk and the composer's
own state within a further 10s; the steps from the retried Done to the saved
view's repaint are bounded the same way. The resumed draft's picture is checked
only once that same draft is ready (each read bounded by the remaining deadline
with its own request ID, reporting the last read and composer state), and must
be the draft's original clean image at its own size; the saved view's image is
checked only once that saved view is ready. Draft and Recent notes entries are
pressed once, and a click must reach the intended list position for the intended
entry within 2s of that press's real release by the composer's own clock;
the composer records every press, release and click it receives, tagged with
that press and its actual recipient, and a missing release, a missing,
misplaced or outside-list click fails with the intended entry and those
recipients, because those lists are rebuilt on every composer update. The
bounded reads that retrieve that record are separate from the 2s window. Before parking, the journey closes
the sheet, reopens the draft at once, adds text and a second stroke, then closes
and reopens again: the newest text and ink must be shown, survive Park and
relaunch, and no second draft may appear. Quiet Done saves on device with no
Send-pending, accepted or answered state. The pane marker then reads Saved
notes and reopens that saved view with its replies section. Edit saved view opens the saved text and ink as a separate child
revision with the same capture URL context; its Send stays Send pending (or
visibly retryable) through Retry sync and relaunch, while the original revision
keeps its text and stays unsent. The Step 2 saved view's pending Send is
rechecked after that relaunch. `testOutboundBrowserLinkBackToEarlierURL` parks a
note on the first card, follows the in-page link, and requires the resumed draft
to report the new pane view while keeping its text and ink. Park and open
current view starts a separate empty draft. Quiet Done then saves the original
capture, before the existing Browser Back assertions run.

The seeded `testOutboundTwoViewSavedRevisionEditAndSend` covers a saved revision
with two views. With the isolated service running, qualification seeds one open
note through the public Notes protocol (`notes.save` with uploads, as
`packages/allocator/exercise-notes.mjs` does): two views with distinct context
URLs and images. It then sends and answers the first view as request A
(`notes.send`, `notes.accept`, `notes.reply`), sends the second view as the newest
unanswered request B, and passes `text`, `firstURL`, `secondURL` and
`reply` as JSON in `SURF_ACE_PROOF_TWO_VIEW_NOTE`. The journey browses both views
(own image, context, the reply only on the answered view, and B's sent status on
the second). Send on the answered first view must keep Answered with its reply
through Retry sync and relaunch, which shows A was reused rather than a new
request opened; B stays unanswered on the second view. It then edits the second
view, and checks that the child's Done keeps both views with the untouched
first view's context and image, no copied reply and no request. Send on the edited
view stays pending through Retry sync and relaunch while the other view stays
unrequested. The parent keeps its answered first view and reply, and its second view's
request B. Like the prior-delivered case, it is not selected by the basic Apple
adapter and needs explicit release-qualification selection.

These are authored assertions reconciled with PR 352 source
`73887132c79154462a5db46c99965e7823cbd9c3` (per-draft write queue, selected-view
request reuse); they are not compiled or executed evidence. Limits: the Resize UI target builds for iPhone and iPad only, so
Vision Pro blank-sheet and composer behavior is not covered by this journey.
Offline coverage cannot observe fleet receipt, agent acceptance or replies.
Request identity is not visible in the UI, so the journey checks a stable saved
revision and pending status rather than the request ID. The UI cannot count requests, so
"no third request" rests on the retained Answered status; an exact count needs a
`notes list` readback or a component proof. Asset identity is not
visible in the UI; preserved originals are checked through their displayed image
and context. The browser fixture has
no responder. Replies are covered only for the seeded two-view note; an answer
arriving on a display-sent child still needs a fleet journey with a responder.

The existing receipt/order recovery phase also injects the agreed
`notes_link_pending` response before forwarding the first explicitly linked
frame. It requires the display to retry the same frame, epoch, event, sequence
and revision link, followed by the existing lost-receipt replay. Neither the
display writes nor the observed journal may replace that source sequence with
a gap. This injected response checks the consumer retry branch only; exact
service compatibility still requires the service owner's runtime-ready revision.

The nominated pair is display `c1aec6d132a7d9903f73f6901cce28dc792503d8`
(with unchanged client source `8daed44f`) and service
`d45c9f62454e3dd99cfe999fd66d471e1d7fce9f`. Bounded component evidence for
that pair does not establish a rendered journey or Apple runtime pass. The
old-peer display fixture finds the store's saved original by its retained
`legacy.record` frame (the store uses the frame ID as that revision's view ID)
and checks it is the display's original appended event and record. It now requires pre-association alias request/reply
history and checks the exact original IDs/revisions through both the old alias
and new UUID after display restart and association; the check is not optional
when aliases are absent.

Step 3 extends the same desktop journey with the Electron Notes composer,
driven through the pane's New note on this view, Blank sheet, Recent notes and
Notes marker controls and real pointer and text input in the composer window. A new note
starts empty on an already marked view; typed text, ink, undo, Erase ink and
Cancel are checked against the private `noteDrafts` state. An agent push still
displays in the pane while the composer is open; the draft keeps its original
captured entry and image, and Note new view offers the new content as a
separate empty draft. Park and closing the composer window keep private drafts
across relaunch without any outbox record. Done and blank-sheet Done are durable
in the fleet store with no request. Recent notes reopens a saved view with its
reply. An offline Send from the pane marker keeps the exact saved revision and
one request identity through Retry sync, acceptance and reply, and a later Edit
saves a parent-linked child that keeps the saved view ID and clean image without
changing the sent revision, request or reply. Because that staging path is
also the Store's own transient write file, these cases place their directory or
FIFO only once no Store write holds it (bounded, reporting the occupying node)
and remove only a node of the kind they placed, and only after the Store write it
blocked has settled; if a step fails first, the desktop is killed before that
cleanup so no Store write can race it. A regression case makes the
profile's staging path a directory so private autosaves fail deterministically
(not a stall), then opens Recent notes from the pane: the original draft stays
active with its newest text and ink, and no replacement draft, preview, note or
request is committed. After the fixture is removed the same transition flushes
those edits and they resume intact. A second case makes edits while autosave
fails and drains those autosaves, then holds Done's write on the existing
staging FIFO while Done is the composer's only pending command, and presses
Recent notes once the composer has received that request. Closing the FIFO's reader
fails the held write. The draft must stay active with its latest text and ink,
nothing is saved, and an ordinary Done retry saves them quietly. Because the pane's draw control now opens the composer, the Step 1/2
sections enter the transitional pane drawing path through the pane's own
drawing toggle, and Send after Done uses the saved note's Send in the composer.
These are authored assertions; syntax checks do not establish a journey pass.

The CLI journey also exercises Notes through the real executable and a scripted
store: quiet saved work versus a blocking Send wait, unassigned list filters,
exact sent revision and verified image downloads after an edit, separate
acceptance and reply, and recovery of a lost reply receipt with the original
identity and text. Its job-owned fake `tightbeam` covers exact destination and
stable wake key, quiet saves, missing/retired destinations, transport retry,
unchanged-request deduplication, and reported redirection with cancellation and
unassignment (including cancellation too late). It never invokes a live bridge.
These assertions establish CLI/consumer behavior; service durability and display
Save/Send behavior require their respective journeys.

The same Notes journey reads preserved legacy drawings with empty `views`
through both `get` and `request`: original context/record and exact sent revision,
verified clean bytes, no invented geometry or marked preview, and rejection of a
mismatched asset descriptor even after caching. These fixtures cover CLI reads,
not legacy journal import or display migration.

Notes scripted long polls race their event against socket closure and join both
waiters; subprocess cleanup terminates, then kills and reaps an unresponsive
child. To check only that fixture lifecycle (without a CLI build, product journey
or live bridge), run `python3 packages/cli/exercise/notes_cleanup.py` with the
journey's Python `websockets` dependency installed. It covers disconnect during
long poll, preservation of an original assertion during server teardown,
notification, cancellation and an unresponsive test-owned subprocess.

The scripted Notes CLI fixture also checks blocking `notes.changes` at sequence
zero (no repeated list or Tightbeam call on an empty store), and a previously
notified pending request becoming unassigned without a Notes mutation or a
second wake. After the production 30-second cadence, a failed authoritative
lookup preserves the notified disposition; the next successful lookup observes
absence and unassigns. A further cadence with no eligible routes stays quiet.
Acceptance is final. The same fixture keeps an accepted request (with an exact
accepting identity separate from capture and responder) in the bridge's store
while its capture and accepting conversations retire: it is returned even by the
bridge's pending-only query, yet causes no Tightbeam lookup, wake, unassignment,
release or output, and stays unchanged across a further 30-second cadence. A
pending Send whose destination has retired is unassigned once (`applied: true`,
disposition `unassigned`). When acceptance commits first, for both a fresh route
and one already notified, the route-only unassignment returns `applied: false`:
the request's status, claim and prior unassigned value are unchanged, the bridge
records disposition `unchanged`, issues no wake or repeat unassignment, and keeps
running. A retirement intent saved by an older CLI build is
retained byte-for-byte and `notes retry` refuses it (`notes_operation_unsupported`)
without transmitting it.
The desktop narrow-controls journey (`packages/electron/proof/narrow-controls.mjs`)
keeps the 512x384 Markdown and HTML panes on one line beside the label and
checks that Blank sheet and Recent notes appear there as icons, keeping their
names, tooltips and 44x44 targets. The real mouse on each opens an empty draft ready to write in (no preparation error) or the
Notes lists, and afterwards the controls and label stay where they were. In the whole
window, before and after, both show their words.
The accept fixture uses the service's explicit-claim receipt entity (acceptance ID),
checks fresh claims and same-claim retry, and pins uncertain replies to that claim.
A default reply from another state root with the same responder UUID has no
confirmed claim of its own and is rejected before sending.
The existing Notes budget remains 100 seconds. Reply-ID conflicts retain the original saved payload and leave the pending queue;
accept/responder conflicts, lost replies and malformed receipts retain retry intent.


The same pending-route fixture pings every idle bridge transport before a later
Send and verifies one wake to the captured destination. It also pings after the
last routed request drains, preserving the blocked feed and quiet scan assertions.
This covers the serviced idle connection lifecycle, without a live heartbeat
service or a release acceptance claim.

The CLI journey covers known-target commands without a prior CLI `list`: split
by full address and show by bare pane number, each from fresh agent state. Its
scripted directory then removes the pane and the whole window in turn; both
commands must report `address_not_found` with the exact requested address and
send no invocation. The discovery path selects an online address from `list`
and shows content there. This exercises the CLI behavior used by the operating
skill; it does not establish that an agent follows the skill. No rendered or
live-fleet acceptance is claimed.
