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
