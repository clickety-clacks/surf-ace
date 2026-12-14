# Surf Ace outbound demonstration proof

Use the assembled `demo/outbound` demonstration with a fresh PostgreSQL database,
separate display state directories and the standalone `surf-ace` binary. The
driver requires Python 3.10 or newer. The separate service replay exercise
uses Node 22 or newer.

## Prepare the run

1. Record the assembled source commit and the build/revision of every executable.
   Build the binary with `cargo build --locked --manifest-path demo/cli/Cargo.toml`.
   Follow the service, desktop and Apple READMEs to build and launch those
   components. Use the same test service WebSocket URL throughout.
2. Use a disposable PostgreSQL instance and capture service stdout and stderr
   in one ordered file, retaining it across restarts. Run the service with
   `DATABASE_URL` and `PORT` for this instance. Keep a separate ordered badge
   log for each installation. Export JSON payloads as JSONL if a platform
   logging tool prefixes the original rows.
3. Set `SURF_ACE_DEMO_URL` and a distinct, empty `SURF_ACE_DEMO_STATE` for each
   desktop. Use two independent Electron instances and a freshly installed
   iPad simulator app with the same test URL in settings. Start continuous
   recordings of both desktop outputs and Simulator before joining. Start the clients together from fresh state with one
   window and pane each. Preserve the initial local and enrolled states in
   the recording.
4. Generate the PDF and start the fixture site. The default loopback bind is
   suitable for clients on the same test machine. On a test network, bind to
   the selected test interface and use an origin all participating displays
   can reach. The fixture prints its actual port in `siteReady`.

```sh
proof=$PWD/demo/proof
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
  --cli "$PWD/demo/cli/target/debug/surf-ace" \
  --service "$test_service_url" --site "$test_fixture_origin" \
  --pdf "$run/reading.pdf" --evidence "$run/cli" --review-screens
```

The default is two Electron desktops plus the iPad simulator. `--displays 2` is useful for
development on two displays. The CLI takes its assignments from the
directory. The runner lists and attempts captures before writes, opens
and splits concurrently on all installations, shows distinguishable
cards in every pane by number and by full address, compares each pane's
history, and checks both agents' concurrent edits. It uploads and captures
the PDF while invoking an unrelated control read. The transcript records
monotonic invocation intervals and results, so a reviewer can see if the
calls overlapped and compare the timings with the same workload on the
reference build. Overlapping CLI intervals alone say nothing about
WebSocket frame ordering.

Foreground the targeted window on its device at the checkpoints. Keep
the recording running through switches. Save the original PNGs and check
their content against the displayed card or PDF and the receipt's entry
and geometry. An initial capture refusal is in the transcript and leaves
that case open. `--review-screens` pauses to gather observations and can
be omitted for an unattended run. Avoid interacting with pane topology
or history during the automated sequence. Use the local interaction,
navigation, resize, cover and rotation checks after that sequence.

## Check a service interruption during a real command

Build the adjacent demonstration service with
`npm --prefix demo/service ci` and `npm --prefix demo/service run build`.
Use a disposable PostgreSQL database for these runs. Stop any earlier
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
export HOST=127.0.0.1
# test_service_url includes the chosen test port, such as ws://127.0.0.1:18787/ws
for boundary in before-dispatch after-receipt; do
  python3 "$proof/restart.py" \
    --cli "$PWD/demo/cli/target/debug/surf-ace" \
    --service "$test_service_url" --site "$test_fixture_origin" \
    --address a1 --boundary "$boundary" \
    --evidence "$run/$boundary" --review-screens || break
done
```

The test launcher runs the built service and holds exactly one outgoing
WebSocket message for the runner's unique show URL. At `before-dispatch`
it holds the invoke before the display can receive it. At `after-receipt`
it holds the display's matching commit result before the CLI can receive
it. The runner observes a `restartFault` event, kills the service,
checks the CLI's unknown receipt and restarts the ordinary service on
the same database without arming the fault. It waits for restored
routing and calls `status` with the original request ID and agent state.

The before-dispatch run must reconcile as `not_committed` with unchanged
history. The after-receipt run must match the observed receipt's exact
entry ID with one durable edit. Asking for status again must leave that
history unchanged. At the stopped-service checkpoint use the page's
interaction button or other local input that preserves the saved history.
Keep the recording running over the interruption. Retain a service trace
covering the initial allocation and the restart in order, including any
earlier traces if the fault run begins with a populated database.

## Replay allocation and reuse through the service

On a **separate empty test database**, run:

```sh
node "$proof/replay.mjs" "$separate_test_service_url" \
  "$PWD/demo/cli/target/debug/surf-ace" "$run/replay-agent" >"$run/replay.jsonl"
```

The script drives the service with synthetic protocol peers and optionally
checks public CLI routing through the live service to one of them. It covers
an assignment interrupted before confirmation, repeated and stale
inventory, reconnect, offline reservations, explicit retirement, reuse
with fresh IDs and generations, and a delayed command and release
against the original assignment after reuse. Its transcript is evidence
about the service protocol. The CLI and real-display runs supply the
product-path evidence.

## Read the traces and finish the review

The selected iPad target is Simulator. Record app behavior there as
simulator evidence. Physical iPad, Pencil, physical rotation and real
Wi-Fi switching belong to the later hardware build.

```sh
python3 "$proof/analyze.py" --service "$run/service.jsonl" \
  --badges "$run/desktop-one.jsonl" "$run/desktop-two.jsonl" "$run/ipad.jsonl" \
  >"$run/trace-report.json"
```

Use one fleet per report, with the service log starting at the first
allocation. The report checks uniqueness and generation changes at every
allocation and directory snapshot, stable surviving assignments, retired
ID reuse, publication against outstanding allocations, and the displayed
bindings represented by badge rows. Run each independent fleet separately.
A reservation can appear in the allocation trace without appearing on a
screen, such as after a deliberately interrupted first claim.

For each reused name, match the exact old badge withdrawal to the old
assignment's release and the new assignment's publication and first
appearance. Use inventory revisions, assignment IDs, generations and
recorded message order. Per-device clocks and final screenshots cannot
establish cross-device order. A stale or missing badge or release trace,
an unrecorded window switch, and unobserved output leave the corresponding
claim open. Include the capture and actual screen observations separately.

| Remaining physical or instrumented exercise | Evidence to retain |
| --- | --- |
| Close and reuse during simultaneous local and agent work | Original pane visible, settled local close with badge withdrawal, exact release and a different new ID and generation. Repeat a delayed command and release. Inspect the new occupant to prove it is untouched. |
| Restart across allocation and confirmation boundaries | Stop before and after allocation commit, after local save, before confirmation, and after withdrawal before release. Save the fault boundary, ordered traces and the restored directory and on-screen badges. A pre-commit stop leaves no allocation. A post-commit stop recovers the same one. |
| Retain content and use during loss | Record offline and unnamed new local work, input in the last usable view, service recovery, and the reinstated directory. Repeat after desktop restart, Simulator backgrounding, a controlled loss of the test connection, and an in-place upgrade if available. |
| Authority and stale owners | With isolated stores, try concurrent service instances, same-store replacement and a fresh independent fleet. Repeat with clock changes or a colliding candidate, restored copy and rolled-back state using approved test instrumentation. Keep uncertain names off-screen until reconciled. |
| Ordinary content and capture | Verify top-level framing-protected page, interaction, PDF text and matching captures through covering, resizing and rotation. Record read/transfer duration, memory and idle CPU alongside reference-build observations under the same conditions. |
| Outbound-only path | Record packaged-app listener bindings during local-resource and compositor use, where applicable. Demonstrate that remote CLI control flows through the service and that local resources are loopback-only if HTTP is used. |

Preserve the source revisions, build commands, launch settings with private
details removed, the CLI transcript, JSONL traces, screen recordings,
original PNGs and reviewer observations. Record each unrun or failed
exercise with its reason. When finished, stop the fixture using its
recorded PID and clean up the disposable service, client and database
state after saving the evidence.
