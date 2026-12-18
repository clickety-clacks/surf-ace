# Surf Ace outbound product qualification

Use the assembled outbound product with a fresh disposable PostgreSQL store
and witness, separate display state directories and the shipped `surf-ace`
binary. Use packaged builds for release qualification. The
driver requires Python 3.10 or newer. The separate service replay exercise
uses Node 22 or newer.

## Prepare the run

1. Record the assembled source commit and the build/revision of every executable.
   Build the binary with `cargo build --locked --manifest-path packages/cli/Cargo.toml`.
   Follow the service, desktop and Apple READMEs to build and launch those
   components. Use the same test service WebSocket URL throughout.
2. Use a disposable PostgreSQL instance with a store and its witness
   database. Keep service stdout and stderr in one ordered file across
   restarts. For causal reuse evidence, launch
   the built service with the trace launcher in the reuse section below.
   Keep a separate ordered output stream for each display. Follow the
   platform README to export its JSON payloads without reordering them.
3. Set `SURF_ACE_URL` for each desktop and launch each Electron instance
   with its own empty absolute `--user-data-dir`. Use two independent Electron instances and a freshly installed
   iPad simulator app with the same test URL in settings. Start continuous
   recordings of both desktop outputs and Simulator before joining. Start the clients together from fresh state with one
   window and pane each. Preserve the initial local and enrolled states in
   the recording.
4. Generate the PDF and start the fixture site. The default loopback bind is
   suitable for clients on the same test machine. On a test network, bind to
   the selected test interface and use an origin all participating displays
   can reach. The fixture prints its actual port in `siteReady`.

```sh
proof=$PWD/scripts/qualification/outbound
run=$(mktemp -d)
python3 "$proof/fixtures.py" pdf "$run/reading.pdf"
python3 "$proof/fixtures.py" serve --pdf "$run/reading.pdf" >"$run/site.jsonl" &
fixture_pid=$!
```

Each card uses ordinary HTML, CSS, JavaScript and a link to a second page.
The origin sends `Content-Security-Policy: frame-ancestors 'none'` and
`X-Frame-Options: DENY`. Its log records the request destination when the
browser sends that header. Check the received response headers, the card
reading **Top-level page**, the styled page and a click that shows
**Interaction confirmed**. A navigation response alone cannot establish
any of those observations. The two-page PDF contains selectable text and
the reading code **Cedar 47**. For a file-forwarding workload, pass a larger
ordinary PDF as `--pdf` or generate a longer fixture with `--pages`.

## Run the public CLI scenario

```sh
python3 "$proof/drive.py" \
  --cli "$PWD/packages/cli/target/debug/surf-ace" \
  --service "$test_service_url" --site "$test_fixture_origin" \
  --pdf "$run/reading.pdf" --evidence "$run/cli" --review-screens
```

The default is two Electron desktops plus an iPad app, using Simulator for isolated development. `--displays 2` is useful for
development on two displays. The CLI takes its assignments from the
directory. The runner lists and attempts captures before writes, opens
and splits concurrently on all installations. An open or split can
definitively refuse an observation made stale by its concurrent edit.
The transcript keeps the original calls and refusal. The runner confirms
the same fleet and pane identity, records a fresh revision observation,
and submits a new CLI request for the refused edit. It then shows distinguishable
cards in every pane by number and by full address, compares each pane's
history, and checks both agents' concurrent edits. It uploads and captures
the PDF while invoking an unrelated control read. The transcript records
monotonic invocation intervals and results, so a reviewer can see if the
calls overlapped and compare the timings with the same workload on the
reference build. Overlapping CLI intervals alone say nothing about
WebSocket frame ordering. The trace launcher emits `transferTrace` part
offsets, lengths and credit alongside same-process `controlTrace` rows.
Match the session and transfer UUID, then show an unrelated control
exchange completing between two actual parts. Retain the raw ordered
trace. Measure production timing from the ordinary service start so the
proof instrumentation does not affect the comparison.

Foreground the targeted window on its device at the checkpoints. Keep
the recording running through switches. Save the original PNGs and check
their content against the displayed card or PDF and the receipt's entry
and geometry. An initial capture refusal is in the transcript and leaves
that case open. `--review-screens` pauses to gather observations and can
be omitted for an unattended run. Avoid interacting with pane topology
or history during the automated sequence. Use the local interaction,
navigation, resize, cover and rotation checks after that sequence.

## Prove interleaving with a held upload credit

Use a fresh test service and a new run directory. Start the displays
and use `list` to choose two different panes on one installation. The PDF must span
multiple parts, so generate the longer fixture for this run. Use a
unique file name for matching the intended upload.

```sh
python3 "$proof/fixtures.py" pdf "$run/interleave.pdf" --pages 256
mkfifo "$run/release-credit"
HOST=127.0.0.1 PORT="$test_port" node "$proof/launch-fault-service.mjs" \
  "$PWD/packages/allocator/dist/main.js" between-upload-parts interleave.pdf \
  "$run/release-credit" >"$run/interleave-service.jsonl" 2>&1 &
interleave_service_pid=$!
# Join the test displays, then choose the full addresses using list.
python3 "$proof/interleave.py" --cli "$test_cli" --service "$test_service_url" \
  --pdf "$run/interleave.pdf" --upload-address "$upload_address" \
  --control-address "$control_address" --evidence "$run/interleave" \
  --service-trace "$run/interleave-service.jsonl" --release-pipe "$run/release-credit"
kill "$interleave_service_pid"
```

The launcher holds the next credit on the original upload socket after
the first complete part. A separate public CLI process reads the
unrelated pane. The driver releases the credit only after that read
returns and checks the receipt, both part offsets and corresponding
service log lines. It also checks that both directions of the read
exchange fall between the first two parts on the same display socket.
Keep the trace and the CLI transcript together.

## Check a service interruption during a real command

Build the product service with `pnpm --filter @surf-ace/allocator... build`.
The standard entry is `packages/allocator/dist/main.js`. Supply an alternate
built or unpacked package entry with `--service-entry`.
For a source build without `packages/allocator/build.json`, export
`SURF_ACE_BUILD_VERSION` and `SURF_ACE_BUILD_COMMIT` with the actual
source version and full commit before launching any proof service.
Use the same disposable PostgreSQL store and witness for both starts of
each fault run. Stop any earlier
service on the selected test port. Keep the fixture origin running and
the displays configured to reconnect to the test service URL. The
runner starts and stops its own service process and takes the port from
`--service` so both starts use the same address. Set `HOST` to the test
bind address. Loopback works when all displays are local.

Use the current full address of the pane under test. On a fresh fleet
with one test display and one pane, that address is `a1`. Start the
driver before launching displays for a fresh run. With a populated test
store, the displays can reconnect to their prior addresses.

```sh
export DATABASE_URL="$restart_test_database_url"
export WITNESS_DATABASE_URL="$restart_test_witness_url"
export HOST=127.0.0.1
# test_service_url includes the chosen test port, such as ws://127.0.0.1:18787/ws
for boundary in before-dispatch after-receipt; do
  python3 "$proof/restart.py" \
    --cli "$PWD/packages/cli/target/debug/surf-ace" \
    --service "$test_service_url" --site "$test_fixture_origin" \
    --address a1 --boundary "$boundary" \
    --evidence "$run/$boundary" --review-screens || break
done
```

The test launcher runs the built service and holds exactly one outgoing
WebSocket message for the runner's unique show URL. At `before-dispatch`
it holds the invoke before the display can receive it. At `after-receipt`
it observes the display's matching commit result on the service socket
and holds it before the service handles it. The runner kills the service
only after the matching `restartFault` event. The CLI may already have
returned `pending` with a request ID, or may return `unknown` when its
connection drops. The runner restarts the ordinary service on the same
database, waits for restored routing and reconciles that original ID
through `status` in the same agent state directory.

The before-dispatch run must reconcile as `not_committed` with unchanged
history. The after-receipt run must match the observed receipt's exact
entry ID with one durable edit. Asking for status again must leave that
history unchanged. At the stopped-service checkpoint use the page's
interaction button or other local input that preserves the saved history.
Keep the recording running over the interruption. Retain a service trace
covering the initial allocation and the restart in order, including any
earlier traces if the fault run begins with a populated database.

## Qualify an upgrade across two packaged builds

Use the same directory for display state, the same CLI state root, and the
same service and witness databases. Put the two versions and evidence
directories side by side. Transfer managed artifacts by their exact source
revision. Record the packaged CLI and display build identifiers with each run.

The release runner invokes `node scripts/qualification/outbound/packaged.mjs
PHASE CONTEXT_JSON` with `seed-first`, `save-first-offline`,
`observe-upgrade-offline`, `verify-upgrade` and `fresh-second`. The
context supplies `cli`, `cliState`, `skill`, `serviceUrl`, `evidenceDir`,
`displays`, `annotationMode` and optionally `baseline` and `observation`.
The default verify output is `outbound-verify-upgrade/observation.json`
under the evidence directory. Use two disposable display
profiles for drawing qualification. The driver fills both profiles and
puts the authored pixel fixture and the drawing on separate panes. For
the framing-protected page and the authored fixture it waits for the
original show to report `loaded` or `displayed`, then captures that
exact entry and checks the actual pixels. The authored
capture must show both expected colors after the upgrade. Capture size and
PNG digest are recorded as evidence but need not match across the two
builds, because a release may change a pane's content size. Other captures
retain identity evidence.

With `annotationMode: "checkpoints"` and the release runner's
`--annotation-checkpoints FILE`, add an object
for each drawing phase to the same JSON file when prompted. The driver
records the pane and entry in `outbound-PHASE/drawing-target.json`.
Each object identifies `windowId`, `paneId`, `entryId` and the absolute
path to an original `screenshot`. Record `delivery` as `drawn` after
online Done and `pending` in each offline phase. Record `frameId`,
`viewport`, `strokes` and `imageSha256` from the locally frozen frame
for both offline phases. Keep the source observation and recording.
In checkpoints mode, an executable set by `SURF_ACE_QUALIFICATION_UI` or
context `uiDriver` can drive the ordinary UI. It receives the phase and
context file and prints that phase's observation JSON. Driver diagnostics
are saved as `ui-driver.stderr.log` in the phase evidence directory,
including when the driver exits unsuccessfully. The unattended
release run checks content without the annotation stages.

For an interactive source-build run, the same observations can be
recorded through the individual CLI stages.

```sh
python3 "$proof/drive.py" --stage seed --cli "$build_a_cli"   --service "$test_service_url" --state-root "$cli_state" --site "$test_fixture_origin"   --pdf "$run/reading.pdf" --evidence "$run/seed" --review-screens   --annotation-checkpoints "$run/offline-frame.json"

python3 "$proof/drive.py" --stage observe --cli "$build_b_cli"   --service "$test_service_url" --state-root "$cli_state" --evidence "$run/observe"   --baseline "$run/seed/baseline.json" --review-screens

python3 "$proof/drive.py" --stage resume --cli "$build_b_cli"   --service "$test_service_url" --state-root "$cli_state" --evidence "$run/resume"   --baseline "$run/seed/baseline.json"
```

During seed draw the connected frame on a known entry and press Done. Observe
its two independent consumer deliveries. The driver acknowledges it for
reader A only. Stop the test fleet service and draw and save a second frame
offline. Record the exact observed frame by `windowId`, `paneId`, `entryId`,
`frameId`, `viewport`, `strokes` and `imageSha256` in the supplied checkpoint JSON. Attach
the observation or instrumentation that supplied those values beside the
screen recording. The driver reads that checkpoint after the prompt.
Quit normally, replace the build, and open it while the test service is
still stopped. Record that local saved work and the pending delivery
survive. Restore the service against its preserved databases. Run observe
before issuing new content or topology edits. It lists, inspects, reads and
captures prior entries and compares their identities. Resume
checks the two durable cursor positions and exact source and payload
replay, including the offline frame. `verify-upgrade` runs observe and
resume consecutively. A seed without annotation checkpoints supports the
content-only observe stage.

## Exercise lost consumer acknowledgement

Run each boundary with a fresh consumer and a fresh CLI state root. Start
the test launcher with the boundary and consumer ID, then use an ordinary
display to commit two frames with Done. Order them and preserve their
original source observations. Use its service trace and the public CLI:

```sh
boundary=before-consumer-ack # repeat with after-consumer-ack
consumer=proof-reader
DATABASE_URL="$ack_database_url" WITNESS_DATABASE_URL="$ack_witness_url" \
  HOST=127.0.0.1 PORT="$ack_port" node "$proof/launch-fault-service.mjs" \
  "$PWD/packages/allocator/dist/main.js" "$boundary" "$consumer" \
  >"$run/$boundary-service.jsonl" 2>&1 &
ack_service_pid=$!
# Rejoin the test display and save both frames before running the CLI exercise.
python3 "$proof/ack-loss.py" --cli "$test_cli" --service "$ack_service_url" \
  --state-root "$run/$boundary-state" --evidence "$run/$boundary" \
  --boundary "$boundary" --consumer "$consumer" \
  --service-trace "$run/$boundary-service.jsonl"
kill "$ack_service_pid"
```

The launcher closes only the matching ACK socket, before dispatch or
after the durable commit and before sending the reply. Resume must
replay the original frame with the same cursor, commit time and image
digest in the first case, and deliver the next frame in the second.
The original live reader must receive lease replacement and an ACK
from a disposable copy of its stale CLI state must be refused.

## Check additional product boundaries

To exercise a restored creation counter, quit a joined test display and
save its disposable profile. Reopen the profile, create a window, and
record its assigned window and pane IDs. Quit, restore the earlier
profile, and keep the fleet connection offline while creating another
window through the display UI. Record both local creation refs and the
fleet's existing assignment. Reconnect and check that the distinct
offline window receives fresh refs and IDs. The earlier fleet refs
stay reserved. Repeat with an offline close before reconnect and check
that its release uses the repaired refs. A previously sent annotation
retains its original journal source, and a new offline drawing uses the
repaired source on its first append.

Use `--stage closed-source --annotation-checkpoints FILE --review-screens`
with an isolated fresh fleet and a previously unenrolled display to prove
Done followed by close before first claim. The checkpoint carries the
observed entry, frame, viewport, strokes and frozen image digest. The proof requires a durable
journal source and null historical pane/window IDs. Record the app trace,
release and append, connected replay and screen evidence. A seeded protocol
fixture only verifies its own transport or journal boundary.

Use `--stage native --address ADDR --native-app APP --review-screens` on the
approved appliance setup. It lists supported descriptors on the selected
pane, launches through the CLI, reconciles the original request and checks
host and overlay application plus composed capture. Keep the actual device
focus, input, owner-loss, overlap, resize and capture evidence. A local
compositor call is supplemental evidence.

Use `--stage competing-fleet --address ADDR --foreign-service URL --site ORIGIN
--review-screens` with two isolated service/witness pairs containing the
same address. Stop and restore the original test service at the checkpoints.
The independent fleet remains available to a fresh CLI context. The saved
context must report a mismatch, and the independent pane's history must
stay the same.

## Replay allocation and reuse through the service

On a **separate empty store and witness pair**, start the service with the trace
launcher and run the replay with synthetic display traces enabled:

```sh
DATABASE_URL="$replay_database_url" WITNESS_DATABASE_URL="$replay_witness_url" \
  HOST=127.0.0.1 PORT="$replay_port" node "$proof/launch-fault-service.mjs" "$PWD/packages/allocator/dist/main.js" \
  >"$run/replay-service.jsonl" 2>&1 &
replay_service_pid=$!
# Use the matching ws:// loopback URL after its listening event.
SURF_ACE_PROOF_BADGE_DIR="$run/replay-displays" \
  node "$proof/replay.mjs" "$separate_test_service_url" \
  "$PWD/packages/cli/target/debug/surf-ace" "$run/replay-agent" >"$run/replay.jsonl"

python3 "$proof/exercise-causal-trace.py" --service "$run/replay-service.jsonl" \
  --badges "$run"/replay-displays/*.jsonl
kill "$replay_service_pid"
```

The replay covers an assignment interrupted before confirmation, repeated
and stale inventory, reconnect, offline reservations, explicit retirement,
reuse with fresh IDs and generations, and delayed commands and releases.
The optional CLI path uses status to reconcile a pending or unknown show.
The causal exercise first accepts a positive trace. It then rejects
copies that move withdrawal after release, move the first replacement
paint ahead of assignment, or substitute the wrong session for a
release. Final badge snapshots stay valid in all three copies. These
are service and analyzer exercises with synthetic protocol peers.

## Compare an offline close after a lost assignment and after restore

Run both cases with the real client and a disposable store, witness and
display profile for each case. Start with one confirmed window. Record
the window and pane IDs, the directory and the allocation ledger revision.
Keep the display and service wire logs through both rejoins.

1. **Close the submitted window.** Create a second window and hold
   its real `assign` reply before delivery to the display. Record the
   reply and verify that the ledger already reserves those window and
   pane refs while the directory has yet to publish them. Disconnect
   the display and keep its connection down while using the pane's
   Close control to close that window. Reconnect and verify that its
   final release carries the original submitted refs and null
   assignments. Both of those reservations must retire.
2. **Close distinct restored work.** Save the confirmed one-window
   profile, then open and confirm a second window. Restore the
   earlier profile while disconnected. Open and close a different
   window locally using the restored creation counter. On rejoin,
   verify that the release uses the fresh refs above the fleet's
   high-water mark. The earlier window and pane IDs and labels must
   remain reserved in the ledger. The directory should omit those
   names while the restored display does not present their objects.

In both cases the first window and pane keep their original IDs and
labels. After the close is reconciled, reconnect again. Check the
ledger for the same rows and allocation revision, and check that the
directory again publishes the same confirmed assignments. The two
directory snapshots can look alike even though the ledger records
opposite outcomes for the allocated second window.

## Record and verify causal reuse with Electron and iPad Simulator

1. Start a fresh disposable service with the trace launcher, as shown
   above, using the database and port selected for the integrated run.
   Save output as `service.jsonl`. Keep native `allocationTrace` and
   `directoryTrace` rows interleaved with the launcher's `wireTrace`
   rows in the original file order. The launcher records incoming
   release announcements and outgoing assignments on the actual service
   WebSocket. It does not arm a fault when given just the service entry.
2. Start one ordered JSONL stream and one continuous recording per
   display before either installation joins. Retain both `badgeTrace`
   and `wireTrace` in the same stream. The display records the release
   announcement at socket send and the assignment at receipt before
   applying it. Each wire row carries `fleetId`, `installationId`, `sessionId`,
   `direction` (`sent` or `received`), and `message` with `type`, `id`
   and `revision`. An announce includes its exact `releases` array.
   The service's assignment row includes the assigned `windows`.
   Keep the session from the connection's welcome on each row. Badge
   rows carry the presenting session, including a withdrawal while
   disconnected, and the committed local inventory revision. Append
   reconnects and app restarts to the same per-installation file in log
   order. Keep recording through the reconnect and keep both trace types
   in that file.
3. Choose a visible one-pane window on the old owner and show a
   distinctive card in it. Keep another window available on that
   display. Mark the old label and visible card in its recording, then
   close the one-pane window. After the directory shows retirement,
   open a new window on the other display and foreground it. Verify the
   same label is reused with a new window ID, pane ID and generations.
   Put a different card in the new pane and keep recording through the
   first appearance of its badge. Repeat for a case with the old display
   offline, so the reservation survives absence before explicit close.
4. Save the original recordings, screenshots and CLI transcript.
   For each reported reuse, note the old recording's timecode for its
   last visible badge and first withdrawal, and the new recording's
   timecode for the first replacement badge. Match those frames to the
   installation, full address, card and corresponding badge JSONL
   line in the report. The recording timecodes locate frames within
   their own files. They are not used to order different devices.

```sh
python3 "$proof/analyze.py" --require-reuse --service "$run/service.jsonl" \
  --badges "$run/desktop-one.jsonl" "$run/desktop-two.jsonl" "$run/ipad.jsonl" \
  >"$run/trace-report.json"
```

The analyzer checks each snapshot for uniqueness, stable bindings,
retired IDs and allocation-backed directory entries. For every reused
label it requires the old display's last painted badge to be followed
by withdrawal before the release send. It matches that exact release
exchange on the service side before retirement and locates the later
allocation and publication. It then matches the exact assignment
exchange on both sides before the replacement's first observed paint.
Each edge follows file order within one process or the send and
receipt of the same exchange. Missing edges, a late old repaint or an
early replacement paint fail the check even when the final badges
look correct. Run independent fleets in separate reports.

Identify which Apple observations came from Simulator and which came
from the actual device. Record Pencil, physical rotation and real Wi-Fi
switching on the applicable device.

| Remaining physical or instrumented exercise | Evidence to retain |
| --- | --- |
| Close and reuse during simultaneous local and agent work | Original pane visible, settled local close with badge withdrawal, exact release and a different new ID and generation. Repeat a delayed command and release. Inspect the new occupant to prove it is untouched. |
| Restart across allocation and confirmation boundaries | Stop before and after allocation commit, after local save, before confirmation, and after withdrawal before release. Save the fault boundary, ordered traces and the restored directory and on-screen badges. A pre-commit stop leaves no allocation. A post-commit stop recovers the same one. |
| Retain content and use during loss | Record offline and unnamed new local work, input in the last usable view, service recovery, and the reinstated directory. Repeat after desktop restart, Simulator backgrounding, a controlled loss of the test connection, and an in-place upgrade if available. |
| Authority and stale owners | With isolated stores, try concurrent service instances, same-store replacement and a fresh independent fleet. Repeat with clock changes or a colliding candidate, restored copy and rolled-back state using approved test instrumentation. Keep uncertain names off-screen until reconciled. |
| Ordinary content and capture | Verify top-level framing-protected page, interaction, PDF text and matching captures through covering, resizing and rotation. Record read/transfer duration, memory and idle CPU alongside reference-build observations under the same conditions. |
| Outbound-only path | Record packaged-app listener bindings during local-resource and compositor use, where applicable. Demonstrate that remote CLI control flows through the service and that local resources are loopback-only if HTTP is used. |

Inspect listener bindings with the approved OS tooling while the packaged
app is displaying local content. Record application-owned TCP listeners and
Unix sockets alongside the service trace. On Linux use the app processes'
`ss -lntp` and `ss -lxnp` rows. On Apple save the corresponding approved
process/socket observations. The display control route is the one outbound
service session; a needed HTTP viewer listener stays on loopback.

In the service component exercise, distinguish a blocked store operation
while confirmed routing still has authority from loss of store/witness
ownership. Use its documented isolated database mutation checkpoints and
save the exact SQL lock/release and service traces. Compare the public
CLI on an unaffected pane while allocation or journal work is pending and
verify the stored state after restart. Use the trace pipeline here to
correlate screen badges and test capture identities; the store's protocol
fixture is service evidence.

Preserve the source revisions, build commands, launch settings with private
details removed, the CLI transcript, JSONL traces, screen recordings,
original PNGs and reviewer observations. Record each unrun or failed
exercise with its reason. When finished, stop the fixture using its
recorded PID and clean up the disposable service, client and database
state after saving the evidence.

## Qualify browser control in panes

Start the two-site browser-control fixture server so Chromium places child
iframes in out-of-process frames and WebKit treats them as cross-origin. On
loopback, the defaults serve `127.0.0.1` and `localhost` on ephemeral ports and
print one `browserSitesReady` JSON line with `primaryOrigin` and `crossOrigin`.
For remote iPad testing, supply reachable `--primary-bind`/`--primary-host` and
`--cross-bind`/`--cross-host` values.

```sh
proof=$PWD/scripts/qualification/outbound
run=$(mktemp -d)
python3 "$proof/browser_fixtures.py" >"$run/browser-sites.jsonl" &
browser_fixture_pid=$!
```

Run the 20-scenario qualification driver through the shipped `surf-ace` CLI
with `SURF_ACE_FEATURE_BROWSER_CONTROL=1` (set automatically by the driver).
Record `electron`, `ipad-simulator`, and `ipad-device` evidence into separate
directories:

```sh
python3 "$proof/browser_drive.py" \
  --platform electron \
  --cli "$PWD/packages/cli/target/debug/surf-ace" \
  --service "$test_service_url" \
  --primary-site "$primary_origin" \
  --cross-site "$cross_origin" \
  --pdf "$run/reading.pdf" \
  --evidence "$run/browser-electron" \
  --scenarios all
```

Use `--scenarios 1,2,3` (or ranges such as `1-9`) to run a subset, `--review-screens`
for interactive checkpoints (covering/unfocusing panes, drawing mode, dialog dismissal,
display restart, renderer kill), or pass optional `--on-*-cmd` hooks for automated
harnesses. The driver writes `results.json`, `transcript.jsonl`, and captured PNGs
under the chosen `--evidence` directory. Stop `browser_fixtures.py` via its recorded
PID when finished.
