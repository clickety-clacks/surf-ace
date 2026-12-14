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

Use an isolated service launcher executable that starts the service in the
foreground, with the same URL and PostgreSQL store before and after restart.
The runner owns this process group. Provide the service's documented demo
fault settings and the exact JSON event that identifies a blocking point.
The launcher must respect those settings as received from its environment.
Arm the fault for the next **show** so the preceding inspect can finish.
The blocking event must be emitted from the fault boundary, not inferred
from a timer or printed by the launcher.

```sh
python3 "$proof/restart.py" \
  --cli "$PWD/demo/cli/target/debug/surf-ace" \
  --service "$test_service_url" --site "$test_fixture_origin" \
  --address "$live_full_address" --launch "$isolated_service_launcher" \
  --gate-env "$service_fault_setting" --gate "$blocking_event_json" \
  --expect committed --evidence "$run/after-commit" --review-screens
```

For `committed`, use the service boundary after it receives the original
display's durable receipt and before returning it to the CLI. For
`not_committed`, use the boundary before dispatch to the display, choose
a fresh evidence directory and change `--expect` accordingly. A log
event without a blocking gate cannot make either exercise deterministic.
The runner kills the service after observing the gate, requires the CLI's
unknown receipt and original request ID, restarts against the same
database, waits for restored routing and reconciles through the same
agent's `status`. It checks unchanged assignments and either exactly
one edit or an unchanged history. Test local content and input during
the stopped-service checkpoint without editing the target's history.
Retain a service trace covering the initial allocation and the restart in
causal order, even if the fault run begins with a populated database.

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
