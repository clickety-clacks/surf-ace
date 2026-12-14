# Surf Ace for Apple platforms

Use the `SurfAce` scheme in `SurfAce.xcodeproj` for iPhone and iPad, `SurfAceSpatial` in the same project for visionOS, and `SurfAceTV` in `SurfAceTV.xcodeproj` for Apple TV. The iPad app uses the existing `co.clicketyclacks.SurfAce` bundle identifier.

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

Keep the requested pane's window in the foreground for capture. Use the ordinary Simulator window controls or the iPad app switcher to bring a different native scene forward. Capture describes the pane's logical viewport and the decoded PNG dimensions. For a manual run, start the unified log stream and video before changing the topology.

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

## Build provenance and attended checks

Xcode Cloud embeds its source commit in the app. Builds from an exported source tree can set `SURF_ACE_SOURCE_COMMIT` to the exact checkout commit. The fleet hello reports that commit, release version, and Apple platform.

For attended iPad acceptance, record the Cloud commit and build numbers for both builds. Check finger and Pencil drawing, offline Done and retry, orientation changes with the same frozen frame geometry, and disconnect and rejoin across Wi-Fi changes. Install the second Cloud build over the first and verify that private enrollment, panes, history and queued drawing frames survive. Attribute these observations separately from Simulator evidence.
