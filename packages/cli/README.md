# Surf Ace CLI

Build the standalone Rust executable with the repository toolchain.

```sh
cargo build --locked --manifest-path packages/cli/Cargo.toml
packages/cli/target/debug/surf-ace --help
```

A checkout build reads its source revision from Git. Release packaging sets
`SURF_ACE_BUILD_COMMIT` and `SURF_ACE_BUILD_VERSION` at build time from the
verified product revision and version. The CLI includes them in its fleet
handshake. The packaged binary is `bin/surf-ace`.

The CLI finds a fleet service through Bonjour or an optional deployment URL
from `SURF_ACE_URL` or `--service URL`. The first session binds its state
root to the selected fleet. Use the same `--state-root DIR` for requests,
capture output recovery and annotation consumer operations. Without it,
the CLI uses the platform's local data directory under `surf-ace`.
`--provider NAME` gives the product name and `show ... --chat NAME` the
conversation name that the display shows as the content's provenance. Each
history entry keeps the names it was shown with.

A hint can locate the same fleet at a new address. To deliberately select
another fleet, use `fleet switch --to URL --expect-fleet FLEET_ID` with the
confirmed destination ID. Requests for the old fleet remain available when
you select it again. You can also give a separate fleet its own state root.

Read the [shipped agent guide](../../integrations/tightbeam/skills/surf-ace/SKILL.md)
for list, show, status, capture, annotations and other operations. Commands
emit a JSON object to stdout. Annotation watches and resumes emit NDJSON.
Use `help COMMAND` or `schema COMMAND` for machine-readable usage.
A pending result is a handoff or in-progress operation. A capture only
reports an `out` path after complete PNG bytes have been verified and saved.
A status, retry or capture can be invoked in a different working directory.

The service sends something on every open connection at least every 30 seconds.
A command treats its connection as lost once nothing has arrived for 75
seconds, or when a new connection is not set up after 10 seconds. Slow
commands and transfers are not limited. `annotations watch` and `annotations
resume` then reconnect by themselves and continue from the acknowledged
position, so drawings not yet acknowledged are printed again. Any other
command ends with an error. If a command with a request ID, such as `show`,
had already sent its request, the state is `unknown` and the message gives
the `status` command that checks it. For `annotations ack` and `annotations
retire` the message says how to check. `list` changes nothing; run it again.

## Notes

`notes list/get/accept/reply/wait` uses the shared
[store-v1 contract](../protocol/notes-service.md). `notes request REQUEST_ID`
retrieves the exact sent revision and verified clean/marked images. Accept and
reply save a permanent operation before transmission; `notes pending` and
`notes retry OPERATION_ID` recover uncertain writes without changing request,
responder, reply identity or text. Wait reconnects within the original fleet. A permanent reply-ID content
conflict is saved as a rejected result and excluded from pending; its original
operation stays available. Uncertain writes and other retry intents are retained.
Preserved legacy captures keep original context under `revision.legacy.record`
and download the verified clean asset to `revision.legacy.cleanImagePath`,
including older records with no ordinary view or marked preview. Request reads
retain `viewId: null` and exact legacy revision attribution. Each acceptance
mints a fresh permanent claim ID. An optional exact
`--accepting-conversation-ref` records accepting provenance; it can differ from
the captured route. Acceptance is final, including when that session ends. The
bridge never releases an accepted claim or returns it to the unassigned queue.
Default reply requires a confirmed own accept receipt for
the current claim in this state root; it never adopts a foreign replacement
from the service. Missing own acceptance returns notes_not_accepted before
sending. Use --acceptance-id deliberately for cross-root use; a matching legacy
ID-less owner remains compatible. Retries keep the original claim. Use the shipped guide and `help notes` for complete syntax.

`notes bridge --tightbeam enabled` explicitly opts into the optional Tightbeam
consumer. It uses only supported `tightbeam list` and `tightbeam wake --key`
interfaces in the caller's existing CLI context, with no credentials or
organization destinations embedded in Surf Ace. Other harnesses use list/wait.
The bridge stores successful request dispositions in the selected state root,
queries pending requests after reconnect, and keeps Notes change delivery
responsive on its continuously serviced monitor connection. Each reconciliation
round opens and closes its own command connection, so no unread socket idles
between rounds. While routed pending work
remains it also performs read-only destination lookup every 30 seconds (and unassigns confirmed retired routes);
without that work it blocks on store changes with no periodic Tightbeam lookup.
Use the same configured Tightbeam org/read principal with stable visibility
of every exact destination. The lookup has no completeness proof and cannot
distinguish hidden sessions from retired ones if that visibility changes.
Lookup failure or unknown visibility cannot establish retirement. Lookup/transport failures keep work pending and retry with backoff.
If acceptance wins a pending unassign race, the unapplied receipt leaves ownership
unchanged and the bridge continues. A replayed receipt describes its original
operation outcome; use list/get for current request ownership.
Concurrent retirement can redirect a wake; the bridge attempts cancellation,
records the readback, and unassigns the request. A structured disposition reports
if the hint could not be recalled. Redirects never count as delivery to the
captured conversation, and notifications contain no note contents. Keep that
root and its controller identity stable across restarts.

## Exercise the CLI

With Python 3 and `websockets==15.0.1` in an isolated environment:

```sh
cargo build --locked --manifest-path packages/cli/Cargo.toml
python3 packages/cli/exercise/websocket.py packages/cli/target/debug/surf-ace
```

The peer is scripted. The exercise covers product wire exchanges through the
actual executable, including binary credit and capture, interrupted requests,
revision-bound edits, fleet switching and journal cursors. On an isolated
Bonjour-capable network without other Surf Ace fleets, also run:

```sh
cargo test --locked --manifest-path packages/cli/Cargo.toml --test discovery -- --ignored --nocapture
```

Shared product scenarios exercise actual service forwarding, packaged clients,
rendering, native presentation and upgrade continuity.

Run the guide workflow against an assembled isolated test fleet with verified
packaged service, display and CLI. Supply that test fleet through
`SURF_ACE_URL` and provide a loopback framing-protected website and readable
PDF fixture. Review the PNGs alongside the observed test display.

```sh
python3 packages/cli/exercise/guide.py --cli "$CLI" --state-root "$CONTROLLER_STATE" \
  --website "$PROTECTED_SITE" --pdf "$PDF_FIXTURE" --out "$EVIDENCE"
```

Accepted work is silent and is excluded from bridge destination lookups and
periodic reconciliation. Acceptance remains with its responder if the session
ends. Saved retirement intents from older CLI builds are retained as evidence;
`notes retry` refuses to transmit them. Normal accept/reply recovery still reuses
the original saved identities and payload.
