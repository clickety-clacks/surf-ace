# Surf Ace outbound display for iPad Simulator

This standalone iPadOS 17+ app is the Apple client for the outbound display demonstration. Its bundle identifier is `com.clicketyclacks.surfacedemo.outbound`. It has no package dependencies.

## Build and launch

Run from this directory with a booted test iPad Simulator and its UUID in `SIMULATOR_ID`. Set `SURF_ACE_DEMO_URL` to the same WebSocket URL used by the demo Electron displays and CLI. For a service on the same Mac, a hint such as `ws://127.0.0.1:8080/ws` reaches its loopback listener from Simulator. Use an HTTP fixture origin the simulator can reach as well.

```sh
xcodebuild -project SurfAceDemo.xcodeproj -scheme SurfAceDemo \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath ./DerivedData \
  -configuration Debug CODE_SIGNING_ALLOWED=NO build

xcrun simctl install "$SIMULATOR_ID" \
  DerivedData/Build/Products/Debug-iphonesimulator/SurfAceDemo.app
SIMCTL_CHILD_SURF_ACE_DEMO_URL="$SURF_ACE_DEMO_URL" \
  xcrun simctl launch "$SIMULATOR_ID" com.clicketyclacks.surfacedemo.outbound
```

Allow Local Network access if prompted. Use **Fleet Settings** and **Save** to change the runtime hint. An empty hint uses the last successful address and Bonjour. Once enrolled, the app keeps its fleet and saved badges when only a different fleet is reachable. To move the display, enter that fleet's WebSocket URL and tap **Join Different Fleet**. The app retains local content and withdraws the old badges before publishing to the chosen fleet.

## Select a window and capture

Bring **Surf Ace Demo** to the foreground in Simulator. To select a pane such as `a1`, open **Windows** at the top left and tap **Window a**. Verify the exact pane badge before running `capture`. All panes within that selected window are eligible for capture. An agent can commit a show to a different window, then select that window to load and view the saved entry. The capture of a hidden window returns a visibility failure. The pane menu opens a URL, moves Back and Forward through saved entries, splits the pane, or closes it. Local actions and viewing remain available during service disconnection.

Set `ADDRESS` from `surf-ace list`, `PROTECTED_URL` to the framing-protected fixture's URL, and `PDF` to a readable local PDF.

```sh
surf-ace list
surf-ace capture "$ADDRESS" --out empty.png
surf-ace show "$ADDRESS" "$PROTECTED_URL"
surf-ace capture "$ADDRESS" --out website.png
surf-ace show "$ADDRESS" --pdf "$PDF"
surf-ace capture "$ADDRESS" --out document.png
surf-ace inspect "$ADDRESS"
surf-ace split "$ADDRESS"
surf-ace list
```

Use `surf-ace status REQUEST_ID` for pending capture and interrupted commands. A loaded URL records completed WebKit navigation. A successful capture returns PNG pixels, dimensions and the entry identity. Restart the service during a show, reconcile the original request with `status`, and verify one history entry and continued local viewing. Terminate and relaunch the app without deleting it. Repeat `list`, `inspect` and `capture` to verify that names, history and the PDF survive.

## Select a window headlessly

Within your approved Simulator run, build the unsigned XCUITest helper. Use the same disposable Simulator UUID and the window letters from the pane address. This invokes the existing Windows menu and waits for an assigned pane badge in the chosen window.

```sh
xcodebuild build-for-testing -project SurfAceDemo.xcodeproj -scheme SurfAceDemo \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath ./DerivedData \
  CODE_SIGNING_ALLOWED=NO

./UITests/run-ui-test.sh "$PWD"/DerivedData/Build/Products/SurfAceDemo_iphonesimulator*.xctestrun \
  "$SIMULATOR_ID" select a
```

After this command succeeds, capture the corresponding pane through the demo CLI.

## Export evidence

Start the log stream and continuous recording in separate terminals before launching the app. Stop each with Control-C after the last observation. Save a screenshot whenever the exercise calls for a visual comparison.

```sh
xcrun simctl spawn "$SIMULATOR_ID" log stream --style ndjson --level info \
  --predicate 'process == "SurfAceDemo" AND (eventMessage CONTAINS "badgeTrace" OR eventMessage CONTAINS "wireTrace")' \
  | jq --unbuffered -c '.eventMessage | fromjson? | select(.type == "badgeTrace" or .type == "wireTrace")' \
  > ipad-display.jsonl
```

```sh
xcrun simctl io "$SIMULATOR_ID" recordVideo --codec=h264 ipad-screen.mp4
xcrun simctl io "$SIMULATOR_ID" screenshot ipad-screen.png
```

Each `badgeTrace` includes the fleet and installation IDs, the committed inventory revision, and the assigned badges in the selected window after its UI transaction. Close writes a trace with the closed badge absent at the new revision before the app sends the announcement containing that release. If a fleet changes, the app emits a final empty snapshot for the old fleet and installation. Use the recording to compare the trace and CLI output with the actual presentation.

The same ordered stream includes `wireTrace` for the outgoing `announce` at socket send and incoming `assign` before handling it. Each row has `direction`, `fleetId`, `installationId` and a `message` with its type, exchange ID and revision. Announcements also include release references. Join these observations to the fleet service by exchange ID.

The display keeps content, inventory and command receipts in its app container. The installation-local publication record is excluded from backup. The app saves that record before saving an enrollment, even before the first pane assignment. A restored copy without matching local ownership retains its content and enrolls separately. If local state is older than its publication record, saved content opens with names pending and the app preserves the existing reservations.
