# Surf Ace for Apple platforms

Use the `SurfAce` scheme in `SurfAce.xcodeproj` for iPhone, iPad and Apple Vision Pro. The `SurfAce` target builds a native app for both iOS and visionOS under the existing `co.clicketyclacks.SurfAce` bundle identifier, so both platforms ship as one App Store Connect app. Choose the destination to pick the platform; visionOS builds use `SurfAceSpatial/Info.plist` and the `SurfAceSpatialAppIcon` icon. Apple TV remains frozen and is excluded from this release and its checks.

Xcode Cloud archives each platform with a separate archive action on the `SurfAce` scheme: "Archive - iOS" and "Archive - visionOS". The committed `SurfAce.xcodeproj` is what Xcode Cloud builds. It also carries the `SurfAceResizeUITests` target, which `project.yml` does not describe, so keep `project.yml` and the project file in step by hand rather than regenerating the project.

Surf Ace discovers the fleet WebSocket with Bonjour. To supply an address instead, open the globe menu and save the fleet service URL. When moving to a different fleet, choose **Switch fleet…**, review the probed fleet ID and address, then confirm. A saved fleet remains selected through reconnects and restarts.

## Unsigned iPad Simulator

Run the checks from an assembled checkout in a disposable test allocation. The fixture uses a loopback WebSocket and HTTP server. It drives the production app and records the ordered display trace, pane captures, Simulator screenshots, and screen video in the scratch directory.

```sh
packages/ios/Proof/run-simulator.sh "$SCRATCH"
```

For a manually built app and an isolated service, use the actual Simulator identifier and service address. The hint is scoped to the launched process.

```sh
xcrun simctl install "$SIMULATOR" "$APP"
SIMCTL_CHILD_SURF_ACE_URL="$SERVICE_URL" xcrun simctl launch "$SIMULATOR" co.clicketyclacks.SurfAce
xcrun simctl terminate "$SIMULATOR" co.clicketyclacks.SurfAce
```

Keep the requested pane's window in the foreground for capture. On iPad Simulator, swipe from the bottom edge to the middle and hold to open the app switcher, then tap the Surf Ace preview for the window you want. When the **Show All Windows** control appears, you can also tap it and choose the window there. Capture describes the pane's logical viewport and the decoded PNG dimensions. For a manual run, start the unified log stream and video before changing the topology.

```sh
xcrun simctl spawn "$SIMULATOR" log stream --style ndjson --level info \
  --predicate 'process == "SurfAce" AND (eventMessage CONTAINS "badgeTrace" OR eventMessage CONTAINS "wireTrace")' \
  > simulator-log.ndjson
xcrun simctl io "$SIMULATOR" recordVideo --codec=h264 screen.mp4
xcrun simctl io "$SIMULATOR" screenshot screen.png
jq -Rr 'fromjson? | .eventMessage? // empty | fromjson? | select(.type == "badgeTrace" or .type == "wireTrace")' \
  simulator-log.ndjson > display.jsonl
```

Stop the recording with Ctrl-C to finalize the video. The display trace includes the fleet ID and committed inventory revision at badge changes and the exact exchange ID for an announce and its assignment. Compare the ordered trace with service observations and use the continuous recording for pixel evidence.

For the interaction proof against an isolated fleet service, first show content in an enrolled iPad pane with the service running. Stop the isolated service and run the UI test on that same Simulator. It opens the saved pane, exercises rotation, draws with simulated touch, commits Done while offline, and backgrounds and foregrounds the app. Restart the service, relaunch the app, and verify that a journal consumer receives and acknowledges the saved frame.

```sh
xcodebuild -project packages/ios/SurfAce.xcodeproj -scheme SurfAceOutboundProof \
  -destination "platform=iOS Simulator,id=$SIMULATOR" -derivedDataPath "$SCRATCH/UI" \
  -parallel-testing-enabled NO -resultBundlePath "$SCRATCH/apple-interactions.xcresult" \
  -only-testing:SurfAceResizeUITests/SurfAceResizeUITests/testOutboundRotationBackgroundAndOfflineDone \
  ARCHS=arm64 CODE_SIGNING_ALLOWED=NO test
```

The unsigned visionOS build uses the simulator SDK and writes to scratch.

```sh
xcodebuild -project packages/ios/SurfAce.xcodeproj -scheme SurfAce \
  -destination 'generic/platform=visionOS Simulator' -configuration Debug \
  -derivedDataPath "$SCRATCH/spatial" CODE_SIGNING_ALLOWED=NO build
```

## Build provenance and attended checks

Xcode Cloud embeds its source commit in the app. Builds from an exported source tree can set `SURF_ACE_SOURCE_COMMIT` to the exact checkout commit. The fleet hello reports that commit, release version, and Apple platform.

For attended iPad acceptance, record the Cloud commit and build numbers for both builds. Check finger and Pencil drawing, offline Done and retry, orientation changes with the same frozen frame geometry, and disconnect and rejoin across Wi-Fi changes. Install the second Cloud build over the first and verify that private enrollment, panes, history and queued drawing frames survive. Attribute these observations separately from Simulator evidence.

## Notes on the drawing surface

Done keeps a note quietly; Send saves and queues a request for that captured
revision. Send is also available on the saved view after Done. Local save,
fleet receipt, acceptance and answer are separate statuses, with replies shown
on the note. Retry sync keeps the same IDs and original image bytes. When the
fleet does not advertise Notes support, work stays on the device and the
existing drawing journal continues. Local migration archives original frames
and ordered delivery identities before removing anything from that queue;
legacy feed retention remains unchanged during this transition.

A pre-upgrade saved drawing can Send through its recovered store revision even
when its old delivery queue has drained. If recovery is unavailable or ambiguous,
the original remains retained and the failure stays visible for Retry sync.
Historical image bytes and geometry are preserved without re-encoding. New
captures save their Notes/source association before linked journal delivery;
older queued saves and original journal event identities remain unchanged.

## Notes composer and saved views

The pane's Notes marker opens recent saved revisions, their original images,
status and replies. New note on this view captures the clean view with empty
text and ink; Blank sheet supplies an empty canvas without a conversation route.
The composer owns its capture and drawing input. Incoming pane content does not
replace that capture; Park and open current view starts a separate private draft.

Text, ink, undo and stroke erasure live in private device drafts. Park, closing
the sheet and backgrounding retain those drafts for Resume across relaunch;
Cancel removes only that draft. None of these operations stages a journal event
or sends a request. Done writes a complete immutable revision to the existing
local Notes outbox and syncs quietly. Send uses that same durable save path and
the existing permanent request/retry behavior. Failed writes keep the private
original with visible failure and retry controls.

Draft edits carry a durable generation. Edits, Park/Close, Cancel and Save share
the same per-draft write queue; a delayed older completion cannot replace newer
text or ink resumed in another window. Changes made while an earlier Save is in
flight remain private as a child of the committed revision.

Edit saved view copies its exact clean bytes, capture context and ink into a
private child draft, retaining note identity and identifying the parent revision.
It never paints over the pane's new pixels or rewrites an earlier request/reply.
Child saves use the ordinary Notes revision path without rebinding the original
journal source. New composer captures also use ordinary Notes revisions; the
transitional drawing controls keep their existing source-associated journal path.
The browser selects individual captured views. Editing one preserves the other
views, and Send retains the selected view with its own permanent retry identity.
The original drawing controls and pre-upgrade queued material remain intact;
legacy journal retention has not changed. Recent fleet notes use the established
verified asset transfers and keep cached originals available offline. An old
record without a recoverable editable view stays retained with a visible error.

This shared Apple UI serves iOS and Vision Pro. Written journey coverage,
unsigned compilation, simulator interaction and attended device acceptance are
separate evidence. Full journeys run for release qualification only.
