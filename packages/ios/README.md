# @surf-ace/ios

Surf Ace's Apple-platform client package contains the shared iOS/iPadOS runtime
and the native visionOS SurfAceSpatial target.

The visionOS target uses the same current lockless client model as iOS. It
reuses the local HTTP/WebSocket runtime, Bonjour discovery, surface
registration, topology handling, and pane geometry snapshot reporting.

The client uses `SURF_ACE_SERVER` (a `ws://` or `wss://` URL) first for
central registration, then discovers `_surf-ace._tcp` advertisements with
`role=server`. Registration uses the persisted signing identity and stores
allocated window labels in the lockless authority generation. Direct controller
pairing remains on the client WebSocket endpoint. Configured registration is
attempted first; a successful configured registration does not start browsing.
Only absent, invalid, or failed configuration enters Bonjour discovery.

An operator can also save a registry URL in the installed app (the network
button in the pane controls opens the Registry settings). The saved value must
be a `ws://` or `wss://` URL with a host, is validated before saving, and
persists across relaunch. Selection order is `SURF_ACE_SERVER`, then the saved
URL, then Bonjour; an invalid value is reported and skipped, an unreachable one
is reported and kept so the next retry tries it first, and clearing it returns
to Bonjour. Bonjour-learned addresses are never saved.

Transport security is narrow by design: hostname URLs, all `wss://` URLs, and
non-local numeric URLs continue through URLSession and ATS. A local-use numeric
`ws://` endpoint uses Network.framework's WebSocket transport to avoid the
numeric-host ATS rejection, while route selection retains the configured-first
then Bonjour fallback contract. If a configured numeric attempt fails, the
existing advertised-controller fallback may be selected and the configured route
is retried while fallback remains healthy. No arbitrary-loads exception, LAN
scan, or remote transport weakening is used.

Release acceptance environments:

- Linux host: Electron/client acceptance and configured-controller checks.
- macOS host: macOS acceptance checks.
- iPad simulator on the macOS host: the supported Apple client acceptance target. Use only
  installed iPad simulator destinations reported by Xcode, or the generic
  simulator destination for a build-only check; do not assume a device name.
- Spatial release attempt: use the shared `SurfAceSpatial` scheme's Release
  Archive action to attempt a visionOS archive, then attempt registration on
  the intended device if archiving succeeds. If archiving or registration fails,
  retain the source commit, Xcode and SDK versions, scheme and destination,
  exact command, complete build output or result bundle, and any device
  registration error. Record the attempt and use this evidence for the release
  decision; an attempt alone does not establish Spatial acceptance.

For an installed Xcode toolchain, enumerate the available destinations first,
then select an installed iPad simulator ID for the focused test:

```bash
xcodebuild -project packages/ios/SurfAce.xcodeproj -scheme SurfAce -showdestinations
xcodebuild -project packages/ios/SurfAce.xcodeproj -scheme SurfAce -configuration Debug -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build-for-testing
xcodebuild -project packages/ios/SurfAce.xcodeproj -scheme SurfAce -configuration Debug -sdk iphonesimulator -destination 'platform=iOS Simulator,id=<installed-iPad-simulator-id>' CODE_SIGNING_ALLOWED=NO test-without-building
```

Surf Ace accepts only fresh or already-valid current lockless state. It does not
ship a state translation or recovery executable.

Web pages (`browser_url` and supplied HTML) use WebKit's opaque browser canvas:
white when the document supplies no background, with author color schemes and
media queries handled by WebKit. Generated presentations such as idle and
markdown retain their existing transparent composition. The shared surface host
provides the same behavior on iOS/iPadOS and visionOS; tvOS renders HTML as a
native text diagnostic rather than a WebKit browser.

The focused `SurfAceWebCanvasRenderingTests` rendering test compares the real
pane host with an unmodified WebKit view in light and dark appearance. Set
`SURF_ACE_CANVAS_ACCEPTANCE_URL` in the test environment to include a reachable
sign-in page. Screenshots are retained as result-bundle attachments. Desktop's
`packages/electron/scripts/test-browser-canvas.mjs` exercises the production
renderer in a temporary profile against ordinary Chromium windows; it uses the
same optional URL and writes screenshots under `SURF_ACE_CANVAS_OUTPUT`.

Electron guests also disable their default transparency so Chromium can paint
its own canvas. A white CSS backing alone cannot provide the dark canvas of a
page that opts into a dark color scheme.
