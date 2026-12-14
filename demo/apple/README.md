# Surf Ace outbound display for iPad

This standalone iPadOS 17+ app is the Apple client for the outbound display demonstration. Its bundle identifier is `com.clicketyclacks.surfacedemo.outbound`. Open `SurfAceDemo.xcodeproj` directly in Xcode. The app has no package dependencies.

## Run on an authorized test iPad

1. Start the isolated demonstration fleet service and have its reachable WebSocket URL available. Use the demo service's Bonjour advertisement for automatic discovery on the same network.
2. Pair the test iPad and enable its development mode. In the authorized signing session, use a development team and provisioning profile for the demo identifier. Set `DEMO_TEAM` to the development team ID and use `xcrun devicectl list devices` to get the test iPad identifier for `IPAD_ID`.
3. From this directory, build, install and launch the demo.

   ```sh
   xcodebuild -project SurfAceDemo.xcodeproj -scheme SurfAceDemo \
     -destination 'generic/platform=iOS' -derivedDataPath ./DerivedData \
     -configuration Debug DEVELOPMENT_TEAM="$DEMO_TEAM" build
   xcrun devicectl device install app --device "$IPAD_ID" \
     DerivedData/Build/Products/Debug-iphoneos/SurfAceDemo.app
   xcrun devicectl device process launch --device "$IPAD_ID" \
     com.clicketyclacks.surfacedemo.outbound
   ```

4. Allow Local Network access when prompted. If Bonjour is unavailable, open **Fleet Settings**, enter the test service URL including `/ws`, and save. A launcher can also supply the hint as `SURF_ACE_DEMO_URL`. Clear the hint field to let the app locate the fleet from its last successful address and Bonjour.
5. Wait for **Connected** and compare the pane's on-screen address with `surf-ace list`. The **Windows** menu selects an in-app window or adds one. Each pane's menu opens a URL, moves Back or Forward through saved entries, splits the pane, or closes it. Local actions and viewing remain available when the service disconnects.

## Build and run unsigned in Simulator

From this directory, with a booted test iPad Simulator and its UUID in `SIMULATOR_ID`:

```sh
xcodebuild -project SurfAceDemo.xcodeproj -scheme SurfAceDemo \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath ./DerivedData \
  -configuration Debug CODE_SIGNING_ALLOWED=NO build

xcrun simctl install "$SIMULATOR_ID" \
  DerivedData/Build/Products/Debug-iphonesimulator/SurfAceDemo.app
SIMCTL_CHILD_SURF_ACE_DEMO_URL="$SURF_ACE_DEMO_URL" \
  xcrun simctl launch "$SIMULATOR_ID" com.clicketyclacks.surfacedemo.outbound
```

## Exercise the display through the demo CLI

Use the same fleet URL in the standalone CLI's environment. Use the iPad pane address from `list` as `ADDRESS`, a page that sends `frame-ancestors 'none'` as `PROTECTED_URL`, and a readable local PDF as `PDF`.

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

Use `surf-ace status REQUEST_ID` for a pending capture or an interrupted command. For a URL, `loaded` records completed WebKit navigation. A successful capture of that entry provides a frame observation and returns PNG pixels, their dimensions and the entry identity. Select the target window on the iPad before capturing it. A request for a hidden window's capture returns a specific failure.

Compare the captures to the live pane, including the address badge and readable PDF text. Terminate and relaunch the app without deleting it. Repeat `list`, `inspect`, and `capture` to verify that names, history and the PDF survive. Restart the fleet service during a show, reconcile the original request with `status`, and inspect history for a single entry. Confirm the iPad continues to show local content during the interruption. Record the **badgeTrace** lines from the device log, which list the assignments in the selected window after the UI transaction.

The display keeps content, inventory, and command receipts in its own app container. Its installation-local publication record is excluded from backup. A restored copy without that record enrolls separately. If local state is older than its publication record, saved content opens with names pending; the app keeps the prior reservations intact.
