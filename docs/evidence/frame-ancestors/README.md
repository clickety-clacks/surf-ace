# Protected websites in an iPad pane

The production `SurfAceSurfaceHostView` displays a real HTTP page that sends
`Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY`
when loaded through a browser URL, a supplied HTML meta refresh, or a supplied
HTML JavaScript redirect. An iframe supplied inside HTML is blocked by WebKit.

The self-contained `SurfAceFrameAncestorsRenderingTests` starts a loopback HTTP
fixture on an ephemeral port, exercises the production pane, verifies the page
text and distinct destination URL for each positive case, and captures the
rendered view. The negative control verifies that the framed document cannot
display the protected page. No headers are removed or modified in transit.

Run on an installed iPad simulator:

```sh
xcodebuild -project packages/ios/SurfAce.xcodeproj -scheme SurfAce   -configuration Debug -sdk iphonesimulator   -destination 'platform=iOS Simulator,id=<simulator-id>'   -only-testing:SurfAceTests/SurfAceFrameAncestorsRenderingTests   -resultBundlePath FrameAncestors.xcresult CODE_SIGNING_ALLOWED=NO test
```

The existing test plan disables runtime autostart, so this test does not
discover a registry or connect to user panes.

Historical fixture run: iOS 27.0 iPad simulator, Xcode 27.2, one test passed with zero failures
(4.455 seconds). Runtime source was `aefe87f06d4000e189b409db4f4285942c69f093`;
only the test was added. This is production-renderer integration evidence,
not proof of controller transport or an installed device's build or history.

| Input | Result | Capture |
| --- | --- | --- |
| Browser URL | Protected page visible | [Screenshot](browser-url.png) |
| HTML meta refresh | Protected page visible | [Screenshot](meta-refresh.png) |
| HTML location.replace | Protected page visible | [Screenshot](location-replace.png) |
| HTML iframe, negative control | Protected page blocked | [Screenshot](framed-negative-control.png) |

## Current outbound CLI proof

Build the Rust CLI and allocator from the assembled revision. Start a
disposable loopback fleet with fresh PostgreSQL store and witness databases
as described in the [fleet service README](../../../packages/allocator/README.md).
Wait for its JSON listening record and retain the bound port and fleet ID.
Build and boot an unsigned, dedicated iPad Simulator using the
[Apple guide](../../../packages/ios/README.md). Use a fresh simulator
without an installed Surf Ace app and keep its window in the foreground.

From the assembled checkout:

```sh
cargo build --locked --manifest-path packages/cli/Cargo.toml
xcodebuild -project packages/ios/SurfAce.xcodeproj -scheme SurfAce \
  -configuration Debug -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath "$SCRATCH/DerivedData" CODE_SIGNING_ALLOWED=NO \
  SURF_ACE_SOURCE_COMMIT="$(git rev-parse HEAD)" build

python3 packages/ios/scripts/run-website-cli-proof.py \
  --device "$SIMULATOR" \
  --app "$SCRATCH/DerivedData/Build/Products/Debug-iphonesimulator/SurfAce.app" \
  --cli packages/cli/target/debug/surf-ace \
  --service "$SERVICE_URL" --output "$SCRATCH/protected-site"
```

The runner installs the supplied app on that simulator, launches it with
the process-scoped service hint, and uses the public `list`, `show ADDRESS URL`,
`status REQUEST_ID`, `capture ADDRESS --out FILE`, and `history ADDRESS`
commands in the [shipped skill](../../../integrations/tightbeam/skills/surf-ace/SKILL.md).
It waits for the original show receipt and captures that entry. The
proof checks fixture colors in the pane capture, exact entry identity,
and the new history entry. Retain the CLI transcript, pane PNG, Simulator
screenshot, service log, and source versions. Shut down the disposable
fleet, its databases, and the simulator after the test.

To check targeted Rust CLI operations on seven panes, use the same arguments
with `packages/ios/scripts/run-cli-native-interop.py` on a fresh fleet
and simulator. It uses the current outbound `split` command and verifies
the addressed pane's current entry and predecessor, all six sibling
histories, and the confirmed pane names.

The captures in the table above document the local WebKit fixture run.
The [archived CLI capture](documented-cli-protected-site.png) records a
historical direct-controller run. The outbound runners produce their own
captures and transcripts.
