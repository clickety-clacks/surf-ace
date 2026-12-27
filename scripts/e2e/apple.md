# Apple client journeys

On an allocated Mac runner with Xcode and installed OS 27 or newer simulators:

```sh
python3 scripts/e2e/apple.py iphone /path/to/run-evidence/iphone
python3 scripts/e2e/apple.py ipad /path/to/run-evidence/ipad --full-suite
python3 scripts/e2e/apple.py visionos /path/to/run-evidence/visionos
```

Use a fresh evidence directory for each invocation. The adapter selects an
installed runtime and compatible device type, creates a new simulator, and
deletes only that simulator on completion or cancellation. Derived data is
temporary. The caller owns the runner allocation; this adapter never chooses a
physical host, attaches to an existing simulator, or launches Xcode Cloud.
The allocation wrapper must set `MAC_TEST_SIMULATOR_REGISTRY` to its simulator
registry file. Immediately after creation, the adapter appends and flushes the
new simulator UUID there so the shared cleanup can recover it after interruption.

The canonical `SurfAce` scheme and its `SurfAceUnitTests` plan run three existing
`SurfAceLocklessWebSocketIntegrationTests` journeys. The plan disables app-host
autostart. Each journey uses its own loopback fleet fixture, state directory,
defaults suite and identity; the production native client connects to that
fixture, with Bonjour discovery and publication isolated from live services.
The iPad invocation uses `--full-suite` to preserve the existing complete
canonical test plan in Release with testability enabled. Other invocations run
the three representative journeys in Debug. Both modes require successful
Xcode execution and result-bundle evidence with no failed tests; the full suite
must include at least three passing tests.

* Show and history reach mounted WebKit and assert visible green page pixels
  (`DESIGN.md` content display and recoverable history behavior).
* Split into seven panes, target one, and replay its command without mutating
  sibling panes or annotation state (pane targeting and idempotent receipts).
* Distinct controller receipts and a stale target cannot change another pane
  (controller receipt identity and stale-target behavior).

These exercise real native views and transport against a fixture fleet. They do
not prove physical-device Pencil input, spatial interaction, or the full real
fleet server/client combination. The `.xcresult` retains screenshot attachments;
`test-summary.json`, `xcodebuild.log`, and `apple-result.json` retain execution and
cleanup evidence. Missing Mac tools or simulator runtimes fail explicitly; they
are not a passing or skipped journey. Runtime execution must be verified on the
allocated Mac before reporting a platform pass.

Keep routine per-push checks on Linux. Invoke Apple runs for relevant Apple
changes or complete release-candidate chunks on the allocated Mac runner.
visionOS coverage remains advisory rather than a delivery or release gate, as
specified in `DESIGN.md`. tvOS is frozen and excluded. Never regenerate the
committed Xcode project: it includes UI targets absent from `project.yml`.
