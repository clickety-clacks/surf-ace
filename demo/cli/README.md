# Surf Ace outbound demo CLI

Build the standalone CLI from this directory with stable Rust and Cargo.

```sh
cargo build --locked
target/debug/surf-ace --help
```

Run against the demo fleet service. The CLI browses for
`_surf-ace-demo._tcp.local.` and connects on `/ws`. Set
`SURF_ACE_DEMO_URL` to the demo service's WebSocket URL to use a deployment
hint. The first successful connection binds the state directory to the
fleet ID. Later commands accept another location for that fleet and keep
the same binding during an outage. If no usable location reaches the
saved fleet, the CLI browses for one Bonjour query round. It reports
`fleet_mismatch` when it reached a different fleet, or `service_unavailable`
when it found no reachable service. A later invocation browses again when
needed. Use a fresh `SURF_ACE_DEMO_STATE` directory to join a different
fleet. Keep the previous directory to recover its requests with `status`.

Use `SURF_ACE_DEMO_STATE` to select the controller's state directory, or use
the platform's local data directory under `surf-ace-demo`. Use separate
state directories to exercise independent controllers. Invocations in one
directory share a controller ID and record each request separately before
sending it.

See [the portable skill](SKILL.md) for the command sequence. The CLI emits
one JSON object per command. Errors and unsuccessful final states exit
nonzero. Pending and successful receipts exit zero. A capture result
replaces the wire PNG payload with `out`, the path to the saved PNG, and
retains the display's dimensions and entry ID.

After a connection fails during a command, use the reported `requestId`
with `status`. If the CLI process was killed before it could print a result,
the request IDs are the JSON filenames without extensions under
`requests/` in its state directory. Status uses the saved controller,
target, and capture destination, even when the label has been reassigned.
It sends a status query only.

## Run the CLI WebSocket exercise

With Python 3 and `websockets==15.0.1` available in the test environment:

```sh
cargo build --locked
python3 exercise/websocket.py target/debug/surf-ace
```

The exercise starts a scripted fleet peer on a disposable loopback port.
It drives separate CLI processes through real WebSocket connections to
check label resolution, concurrent invocations, fragmented PDF upload,
offline and failed receipts, capture completion, lost replies, killed
callers, and status recovery after reassignment. It supports component
verification. Service forwarding, rendering and screen evidence are
covered by the integrated demonstration.

On an isolated Bonjour-capable network with no other demo advertisements,
run the CLI discovery exercise:

```sh
cargo test --locked --test discovery -- --ignored --nocapture
```

It checks empty browse rounds with and without a remembered location, fresh
discovery with a live advertisement, and fallback from an unreachable hint.
