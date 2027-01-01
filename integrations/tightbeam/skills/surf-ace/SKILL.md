---
name: surf-ace
description: Control Surf Ace displays through the standalone surf-ace CLI. Use for Surf Ace panes, windows, content, captures and annotations, and for any request to put, show, open or serve something in a pane given by number or label, such as "put example.com in pane 1 and the dashboard in 8", even if Surf Ace is not named. Pane labels are the ones shown on the displays, such as 8, a1 or aa100. Run commands directly on a given pane number or full pane or window address. Use surf-ace list only when the target needs discovery or clarification.
---

# Surf Ace

Use the installed `surf-ace` executable and guide from the same verified
release. Keep the same controller state root across calls. The CLI finds
the selected fleet through its deployment hint, remembered location, or
Bonjour. Deployment settings live outside this guide.

## List, show, check status, and capture

```sh
surf-ace show 114 https://example.com/
surf-ace show bg114 --markdown document.md
surf-ace status REQUEST_ID
surf-ace capture bg114 --out pane.png
```

Given a pane number or full pane or window address, run the requested
command directly, such as `show 114 URL` or `split bg114`, without a prior
`list`. If it fails with `address_not_found`, report the exact missing pane
or window from the error. Use `surf-ace list` if the user wants to pick another.
Use `surf-ace list` first only when the target needs discovery or clarification,
such as "the dashboard pane"; choose the matching address, then run the command.

```sh
# Discover an address only when the target is unclear.
surf-ace list
# Then use the chosen address with the requested command.
```

Websites open directly in the pane's browser. Use `--html`,
`--markdown`, `--image`, `--pdf`, `--video`, or `--canvas` for authored files.
The pane shows who pushed its content. Name your product with the global
`--provider NAME` option and the conversation with `--chat NAME` on `show`,
for example `surf-ace --provider "Tight Beam" show 114 URL --chat "Q3 review"`.
A file show also sends the file's absolute path. When the display can read
that path, its Reload button reads the edited file again.
Use `--terminal URL` on a display that supports terminal content.

Read the returned `state`. `pending` means the action is still in progress.
`committed` confirms the saved edit, `loaded` confirms the viewer loaded the
entry, and `displayed` confirms presentation was observed. An `unknown`
operation may have committed. Use its `requestId` with `status` before
taking another action. A command whose connection goes silent ends this way
after 75 seconds instead of waiting. Run `surf-ace requests` to find saved request IDs
if the caller stopped before printing a result. Match the original pane
and saved input before checking status. A close reports `input.scope`
(`pane` or `window`), the affected pane IDs and generations, and the
expected inventory and topology revisions. A URL show reports its origin
and the SHA-256 of the exact submitted URL, with credential-bearing URL
parts omitted from the output. For example, compare `printf '%s' "$URL" |
sha256sum` on Linux or `printf '%s' "$URL" | shasum -a 256` on macOS. A file
show reports its saved content SHA-256 and byte length. After an explicit
`not_committed` result, `surf-ace retry REQUEST_ID` rechecks the original
request before replay. It retains the original target and ID.

After a mutation returns `pending`, immediately run `surf-ace status REQUEST_ID`
using that same `requestId`. While the operation is still pending and the task
needs a later state, keep checking at a short cadence inside one shell/task
loop. Do not insert fixed multi-second sleeps or spread the checks across
extra agent turns. Confirm as soon as the state the task requires is reached:
`committed`, `loaded`, or `displayed`, as appropriate. Take a capture only when
the request needs a screenshot.

Capture gives the exact entry, presentation revision and geometry. A
pending capture saves to the original path when status obtains the complete
PNG. A capture always ends: it is saved, or it fails with the reason, such as
a page that has shown nothing after 30 seconds or a compositor that does not
answer. A show that failed because its page had not arrived changes to
`displayed` if the page arrives later, so check its `status` again.
Add `--include-drawings` when the image should include the pane's ink.
Inspect an error's `code`, `message` and available `details` or `stage`.

## Read annotations

```sh
surf-ace --state-root "$STATE" annotations watch --consumer-id reviewer
surf-ace --state-root "$STATE" annotations resume --consumer-id reviewer
surf-ace --state-root "$STATE" annotations ack --consumer-id reviewer --cursor "$CURSOR"
```

Watch establishes a durable consumer. Resume uses its acknowledged position
and replaces its lease. Both stream newline-delimited JSON. Keep the emitted
`cursor`, its command-ready `cursorText`, and the original source key when processing an event. Save your work
before acknowledging its exact cursor. Receiving a record does not
acknowledge it. Both commands reconnect by themselves after a lost
connection, including one that only went silent. They then print an
`annotation.watching` record with a new lease, and again every drawing you
have not acknowledged. If an acknowledgement loses its reply, resume the same
consumer and check `ackCursor` before sending another acknowledgement.
A reported history gap has its own `gapId`; use
`annotations ack --consumer-id NAME --gap-id ID` only after accounting for
the missing range. A received drawing image is saved to its reported
`imagePath` after verifying it. A source-gap record is a journal event and uses its
ordinary cursor. Use a separate consumer ID and state root for each
independent reader.

## Read a captured drawing

A show can carry `--conversation-ref REFERENCE`, an optional opaque stable
conversation or work reference independent of any harness. For example:
`surf-ace show 12 https://example.org --conversation-ref conversation:review-42`.
This is distinct from the friendly `--chat` label. The display saves the reference
with that history entry and copies it into drawings of that original view.
It does not route, send or wake an agent.

A `frame_commit` with `frame.formatVersion: 1` includes:

- `coordinateSpace: "viewport-points"`: logical points from the captured view's
  top-left, x right and y down. `viewport.width` and `height` describe that
  frozen space. Multiply points by `viewport.scale` for image pixels; do not
  add the scroll offset. Crop and device rotation are already applied.
- `presentationRevision`, `entryId`, frame ID, capture times, optional URL and
  `conversationRef`: attribution to the original captured view, even after a
  later show or navigation. A URL alone does not prove current pixels match.
- `image`: the clean PNG transfer descriptor. The CLI writes verified bytes to
  the event's `imagePath`.
- `markedPreview`: base64 PNG of the same captured view with this drawing's ink,
  ready to view. Decode it to a PNG instead of reconstructing vectors. For an
  NDJSON event saved as `drawing.json`, use
  `jq -r '.record.frame.markedPreview' drawing.json | base64 --decode > marked.png`.
  The preview shares the clean image's dimensions. Large images are reduced
  together, with the resulting pixels-per-point scale recorded in the frame.

New `live_delta` records declare the same version and point units, presentation
revision and optional conversation reference, but remain partial ink, not a
finished drawing or a request for action. Done with no new strokes emits no
frame. A second drawing of a view contains only that session's new strokes.
Content replacement and navigation are refused while drawing; finish Done and repeat the command.
Save failure leaves the drawing available to retry and shows the failure. Done exits drawing and saves the completed frame and its delivery intent locally, including offline. If outbound staging is full or has a gap, the existing outbox retains that completed frame as pending delivery with its original ID and sequence. The UI shows saved locally with delivery deferred. It sends in source order after earlier records drain, including after relaunch or final close, and removes the pending payload only after a durable receipt. Earlier and later gap ranges do not swallow the completed frame. A failure to save locally keeps the drawing available for retry and is shown separately.

When upgrading an existing fleet, preserve its databases and display and CLI
profiles. Saved drawings and pending records retain their original geometry and
bytes. For versioned drawings, use the declared units and scale or view the
marked preview. For earlier drawings, view the preserved image; do not infer
vector units when version or producer metadata is missing. Upgrades preserve
journal cursors, consumer acknowledgements and pending delivery identities.

## Read and answer Notes

```sh
surf-ace notes list --status outstanding
surf-ace notes list --status outstanding --unassigned
surf-ace notes wait --conversation-ref conversation:review-42
surf-ace notes request REQUEST_ID
surf-ace notes accept REQUEST_ID
surf-ace notes reply REQUEST_ID "Here is the answer."
```

Send creates a durable request for the exact captured revision. Save/Done and
pause are quiet. List/get/request/wait never accept work. `notes request`
resolves the request's original revision; `notes get NOTE_ID --revision ID`
reads a specified revision, while omitting `--revision` reads all revisions.
The returned views include context, ink, verified `cleanImagePath` and
`markedPreviewPath` files. View the marked preview directly. A later edit or
pane replacement does not change those sent pixels or their history.

Drawings saved in earlier releases remain readable with their original context
and captured image. Read the exact note revision or request to recover the saved
frame. A saved image can be available even when no marked preview is provided.

Accept records one responder, using the controller identity in your saved CLI
state by default. Use the same state root for reply, or explicitly pass the
same `--responder-id ID` to both. Each accept mints a fresh permanent
`acceptanceId` for that ownership claim; `--acceptance-id ID` can supply one.
The optional `--accepting-conversation-ref REFERENCE` records your exact accepting
session as provenance, independently of the captured route. Acceptance is final:
if that session ends, the request stays with its responder. The bridge never
releases an accepted claim or returns it to the unassigned queue. Default reply uses
only a current claim with a confirmed saved accept receipt for this exact
state root, fleet, request and responder. A foreign replacement claim is never
adopted from the store. If no own confirmed claim exists, reply returns
`notes_not_accepted` before sending; reconcile an uncertain saved accept first.
`--acceptance-id ID` deliberately selects a claim for cross-root use. A current
legacy ID-less owner may omit it when the responder matches. Retry keeps the original claim and reply identity.
A stale accept retry returns its original receipt and does not reacquire work.
Concurrent waiters can see the same request;
only one responder can accept it. Wait reconnects and queries outstanding
work again after a disconnect. Its default is pending work; use
`--status outstanding` to include accepted requests. A reply answers the
request and remains on the note; it does not close the note.

Accept/reply save the permanent request/responder/reply identity and text
before sending. If the outcome is uncertain, use `notes retry OPERATION_ID`
with the returned operation ID. `notes pending` finds saved operations if
interruption happened before output. A reply rejected because its permanent
reply ID already identifies different content is recorded as rejected and
excluded from pending; the original operation remains saved. Other rejections
retain their saved retry intent; a conflict does not transfer final ownership.
Retry reuses the original content and identities in the original fleet. Do not issue a fresh reply for the same
uncertain operation. `--reply-id ID` also permits a caller-supplied permanent
reply identity. Annotation watch, resume and acknowledgement commands remain
available alongside Notes. After an upgrade, use the same consumer ID and state
root to resume at its acknowledged position, and handle any reported gap before
acknowledging it.

### Optional Tightbeam bridge

Only enable the bridge when that fleet should route requests to Tightbeam:

```sh
surf-ace notes bridge --tightbeam enabled
```

This opt-in command requires `tightbeam` on PATH in its normal authenticated
session context, in the same configured org and read principal throughout.
The referenced command surface is documented in the
[public Tightbeam v0.1.18+8949 release](https://github.com/clickety-clacks/tightbeam/releases/tag/v0.1.18%2B8949)
and its [versioned CLI help](https://github.com/clickety-clacks/tightbeam/blob/0172016efcdf098b3ae0760a1cd4ace53e36329a/cli/src/args.rs).
The installed lookup lists sessions that principal can address; it provides no
completeness proof. Run the bridge only with visibility of every destination
and keep that visibility stable. It cannot distinguish a hidden session from
a retired one under an otherwise unchanged principal. Failed or malformed
lookups never establish retirement. For Tightbeam content, pass the full session key from
`tightbeam identity current` as `show ... --conversation-ref`, optionally
prefixed with `tightbeam:`. Friendly chat names are never routing keys.
Other harness references remain available through Notes list/wait.

The bridge reads durable pending routed requests, resolves the captured key
with `tightbeam list`, and sends a direct `wake --key` naming the request.
Tightbeam delivers an idle session's prompt or queues it
until a running session's turn boundary. A successfully resolved missing or
retired destination becomes unassigned. Lookup and transport failures leave
requests pending and retry with capped backoff. If a retirement races the wake,
Tightbeam may redirect the hint: the bridge tries `cancel-wake`, records its
cancellation readback, and unassigns the request regardless. It never counts a
redirect as delivery to the original conversation. Its structured disposition
reports when a redirected hint could not be recalled and may already have
arrived. The hint contains only a durable request lookup and expected exact
destination, never note contents, and tells a different receiving session to
leave the request queued. The bridge saves successful dispositions,
recovers pending work after reconnect, and keeps a blocking Notes changes
reader open to service protocol heartbeats. It opens a separate command
connection only during each reconciliation round and closes it afterward.
While routed pending work remains, it also looks up exact destinations every
30 seconds without another wake. These lookups are read-only; confirmed pending
route retirement can commit unassignment. If acceptance wins that race, the
service returns `applied: false` and the bridge records `unchanged`, preserving
accepted ownership. When no routed pending work remains,
it blocks until the store changes, without periodic Tightbeam lookups. A
repeated wake uses the same fleet/request key. Notification deduplication does
not prevent a still-pending request from becoming unassigned if its destination
has since retired. It never accepts a request, and quiet saves,
Done, pause, transfer receipts and journal acknowledgements never wake anyone.
Accepted work is silent and is never included in bridge destination lookup or
periodic reconciliation. It remains accepted even if the receiving session ends.
Pending-route lookup uses the same configured Tightbeam org/read principal and
stable visibility. The interface has no completeness flag, so unknown visibility
or lookup failure cannot establish pending destination retirement.

Retry resumes a saved accept or reply in its original fleet with the same
identities and payload. Acceptance is final. Get preserves acceptance history
when provided by the service.
Stop the bridge process to opt out; requests remain queryable in the store.

## Work with panes

- Use `inspect ADDRESS` for layout and current entry, `history ADDRESS` for
  committed entries, and `read ADDRESS` for content metadata and selection.
- Use `history ADDRESS back` or `forward` to navigate. Use `clear ADDRESS`
  to clear the current pane.
- Use `open ADDRESS`, `split ADDRESS`, `resize ADDRESS --weights 1,2`,
  `rename ADDRESS NAME` or `close ADDRESS` to change a layout. The CLI
  carries the exact assignment and latest observed revisions. Check the
  current layout before issuing a fresh edit after a stale-result error.
- On a supported appliance, use `native list ADDRESS` then
  `native launch ADDRESS --app APP --confirm`. Check the application and
  intended pane before launch. Use `native status ADDRESS` and capture to
  observe the applied host and presentation. Closing or replacing the pane
  of a native program fails while the compositor does not answer. The pane
  stays and nothing is lost track of, so repeat the request later.
- To intentionally change fleets, use a fresh `--state-root` or
  `fleet switch --to URL --expect-fleet FLEET_ID` with a destination you
  have confirmed. A failed address or a competing fleet does not change
  the saved selection. Old requests can be recovered in their original
  fleet.

Run `surf-ace --help` for syntax, `surf-ace help COMMAND` for usage, and
`surf-ace schema COMMAND` for machine-readable command input and output.

## Install and verify the CLI

Choose the Linux x86_64 or macOS arm64 CLI archive listed by the release
manifest. From the same published release, download the selected archive,
`surf-ace-skill-v${VERSION}.md`, `surf-ace-v${VERSION}-manifest.json`, and
`SHA256SUMS`, using the manifest's top-level `version` field for `VERSION`.
The CLI archives are `surf-ace-cli-linux-x86_64-v${VERSION}.tar.gz` and
`surf-ace-cli-macos-arm64-v${VERSION}.tar.gz`; select the one listed for your
platform. Verify the selected assets before extracting or installing them.
The following commands check every entry in `SHA256SUMS`, so download every
file it lists before running them:

```sh
CHECKSUMS="SHA256SUMS"

# Linux
sha256sum -c "$CHECKSUMS"

# macOS
shasum -a 256 -c "$CHECKSUMS"
```

Extract into a versioned, user-owned directory and keep the prior version
available until the new copy is checked. Substitute the exact version and
asset filename from the verified manifest:

```sh
VERSION="REPLACE_WITH_MANIFEST_VERSION"
INSTALL_ROOT="$HOME/.local/opt/surf-ace/$VERSION"
mkdir -p "$INSTALL_ROOT"
tar -xzf "surf-ace-cli-linux-x86_64-v${VERSION}.tar.gz" -C "$INSTALL_ROOT"
CLI="$INSTALL_ROOT/surf-ace-cli/bin/surf-ace"
```

The macOS CLI archive has the same `surf-ace-cli/bin/surf-ace` path. Check the
release manifest's `version`, `source.tag`, `source.commit`, `tooling.tag`,
and `tooling.commit`, plus each selected `assets[]` entry's `name`,
`sizeBytes`, and `sha256`. Match the CLI archive and skill to those entries;
the manifest describes archive bytes, not a separate binary checksum.
Verify the asset checksum to identify the installed bytes. Use `--help` and
command help for a local capability check. To upgrade or roll back, select the versioned
executable path for the desired verified release; no in-place CLI updater is
provided.
