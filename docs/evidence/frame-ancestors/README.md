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

Result: iOS 27.0 iPad simulator, Xcode 27.2, one test passed with zero failures
(4.455 seconds). Runtime source was `aefe87f06d4000e189b409db4f4285942c69f093`;
only the test was added. This is production-renderer integration evidence,
not proof of controller transport or an installed device's build or history.

| Input | Result | Capture |
| --- | --- | --- |
| Browser URL | Protected page visible | [Screenshot](browser-url.png) |
| HTML meta refresh | Protected page visible | [Screenshot](meta-refresh.png) |
| HTML location.replace | Protected page visible | [Screenshot](location-replace.png) |
| HTML iframe, negative control | Protected page blocked | [Screenshot](framed-negative-control.png) |

## Documented CLI path

The companion runner builds no fake protocol responses. It reads the
`target-apply` example from the built Rust CLI, checks that it matches the
portable skill, substitutes the private runtime's surface/pane and fixture
URL, and sends that request through the CLI. The test hosts the real
`SurfAceWindowView`, runtime, and browser. It requires the protected page's
text and destination URL to be visible in that pane after the request.

```sh
cargo build --manifest-path packages/cli/Cargo.toml
python3 packages/ios/scripts/run-website-cli-proof.py \
  --device <dedicated-iPad-simulator-id> \
  --cli packages/cli/target/debug/surf-ace \
  --output /path/to/new-evidence-directory
```

The output includes the exact CLI input and receipt, test log, and result
bundle with a screenshot. The companion test skips when run without its CLI
runner; the runner requires both a successful CLI receipt and the visible-page
assertion, so a skipped companion test cannot be reported as a pass.

The documented CLI run passed on the same iOS 27.0 simulator with Xcode 27.2:
both tests passed, including the real CLI-to-visible-pane assertion. CLI help
checks also passed (four tests). [CLI-loaded protected page](documented-cli-protected-site.png).
