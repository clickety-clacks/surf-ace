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
completed frame. Apple outbox assertions cover versioned Done between gaps over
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
