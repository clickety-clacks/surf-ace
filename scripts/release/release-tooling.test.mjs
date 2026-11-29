import "./test-release-env.mjs";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import {
  assertExactPublicFiles,
  assertDisjointTrees,
  assertSourceIdentity,
  assertTrackedInputsUnchanged,
  canonicalJson,
  createTarGz,
  createZip,
  createDirectoryTarGz,
  createDirectoryZip,
  parseArgs,
  resolveInside,
  requiredReleaseOutput,
  sha256,
  writeChecksumReceipt,
} from "./release-lib.mjs";
import { compareReleaseBuilds } from "./compare-release-builds.mjs";
import { waitForWebSocketOpen } from "./wait-for-websocket-open.mjs";
import { cargoLockedPackages, lockedPackages, packagedProductionInventory, workspaceProductionInventory } from "./lockfile-inventory.mjs";
import { verifySri } from "./verify-sri.mjs";
import {
  assembleTightbeamCliStage,
  assembleTightbeamLinuxStage,
  assertTightbeamLinuxQualificationClaims,
  buildTightbeamLinuxQualification,
  buildTightbeamRelease,
  installLinuxElectronLauncher,
  TIGHTBEAM_CLI_FILES,
  TIGHTBEAM_LINUX_SERVER_FILES,
  TIGHTBEAM_LINUX_RUNTIME_FILES,
  copyTightbeamSkillAsset,
  verifyTightbeamSkillAsset,
  verifyTightbeamOperatingSkillManifest,
  verifyTightbeamSkillDescribesCli,
  verifyStandaloneElectronSource,
  writeTightbeamManifest,
  verifyTightbeamCliStage,
  verifyTightbeamLinuxStage,
} from "./build-tightbeam-release.mjs";
import {
  TIGHTBEAM,
  TIGHTBEAM_BUILD_COMMANDS,
  TIGHTBEAM_PLATFORM_ASSETS,
  TIGHTBEAM_PUBLIC_FILES,
  TIGHTBEAM_ROUTING,
  TIGHTBEAM_SKILL_ASSET,
  TIGHTBEAM_TEST_COMMANDS,
  TIGHTBEAM_TOOLING_TAG,
  TOOLCHAINS,
} from "./tightbeam-release-config.mjs";
import {
  assertTightbeamElectronPackageIdentity,
  assertTightbeamSmokeParticipantIdentities,
  assertTightbeamSmokeParticipantAssetBytes,
  electronSmokePlan,
  macosSmokePlan,
  buildTightbeamSmokeParticipantIdentities,
  formatSmokeFailure,
  installElectronArchive,
  runMacosSmokePlan,
  smokeLinuxFreshInstall,
  runLinuxFreshInstallStateDriver,
  smokeTightbeamLinuxQualification,
  validateTightbeamFreshInstallState,
  verifyTightbeamChecksums,
} from "./smoke-tightbeam-release.mjs";
import { verifyClientAppVersion } from "./smoke-lib.mjs";
import { waitForScreenshotPixels } from "./wait-for-screenshot-pixels.mjs";
import { verifySmokeReceipt, writeSmokeReceipt } from "./write-smoke-receipt.mjs";
import tightbeamServerLauncher from "./tightbeam-server-launcher.cjs";
import { publicReleaseNames, publicReleaseNamesFromTags } from "./public-release-names.mjs";

const environmentSpecificReference = new RegExp([
  String.raw`\b[a-z0-9-]+\.local\b`,
  String.raw`/(?:Users|home)/[^/\s]+`,
  String.raw`\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2}\b`,
].join("|"), "i");

const testProductCommit = "a".repeat(40);
process.env.PRODUCT_COMMIT = testProductCommit;

const screenshotFixturePng = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAECAIAAAA8r+mnAAAAFUlEQVR4nGO4aWYGRyrZ5+CIgXoSADGsKiGSGiX+AAAAAElFTkSuQmCC";
const screenshotFixtureImage = createRequire(import.meta.url)("./png-pixel-evidence.cjs").inspectScreenshotPixels;
const screenshotPixelFixtureHtml = [
  "<style>",
  "html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden}",
  ".left,.right{position:absolute;top:0;bottom:0;width:50%}",
  ".left{left:0;background:#d93636}",
  ".right{right:0;background:#246bce}",
  "</style><div class=left></div><div class=right></div>",
].join("");

const DESIGN_INVARIANT_CHECKS = [
  ["Window Letter Labels", [{ suite: "ios", file: "packages/ios/SurfAceTests/SurfAceCentralRegistrationTests.swift", marker: "func testProductionAllocatorAssignsDistinctLabelsAndRetainsIdentityOnReconnect" }]],
  ["Pane Name Authority", [{ suite: "electron", file: "packages/electron/test/surface-core.test.ts", marker: "test(\"surface core renders the visible pane label separately from paneId\"" }]],
  ["Pane Label Authority", [
    { suite: "electron", file: "packages/electron/test/surface-core.test.ts", marker: "test(\"pane number projections require exact registry confirmation\"" },
    { suite: "release-smoke", file: "scripts/release/tightbeam-state-smoke-fixture.ts", marker: "fresh_install_fleet_pane_numbers_not_unique_or_unconfirmed" },
  ]],
  ["Prominent Surface Labels", [
    { suite: "electron", file: "packages/electron/test/renderer-ui-projection.test.ts", marker: "test(\"assigned identity labels remain visible across connection states\"" },
    { suite: "ios", file: "packages/ios/SurfAceTests/SurfAceToolbarThemeTests.swift", marker: "func testPaneIdentityChromeKeepsAssignedLabelsAcrossConnectionStates" },
  ]],
  ["Displayed Content Persistence", [{ suite: "ios", file: "packages/ios/SurfAceTests/SurfAceSurfaceTopologyPersistenceTests.swift", marker: "func testRegisterSurfaceRestoresPersistedPaneContentHistoryAndTargetStateAfterRelaunch" }]],
  ["Visible Back/Forward Behavior", [{ suite: "electron", file: "packages/electron/test/surface-core.test.ts", marker: "test(\"surface core emits history navigation after back/forward\"" }]],
  ["History Navigation Controls", [{ suite: "electron", file: "packages/electron/test/renderer-sizing.test.ts", marker: "test(\"keyboard shortcuts route pane navigation and focused pane scroll intents\"" }]],
  ["Floating History Controls", [{ suite: "electron", file: "packages/electron/test/renderer-dom-integration.test.ts", marker: "test(\"renderer DOM integrates authoritative connection states and live scale controls\"" }]],
  ["Disabled History Controls", [{ suite: "electron", file: "packages/electron/test/renderer-ui-projection.test.ts", marker: "test(\"disabled history controls stay disabled without a hover affordance\"" }]],
  ["No History Counters", [{ suite: "electron", file: "packages/electron/test/renderer-ui-projection.test.ts", marker: "test(\"history controls expose no depth counters\"" }]],
  ["Degraded Restore Safety", [{ suite: "electron", file: "packages/electron/test/surface-core.test.ts", marker: "test(\"surface core repairs partial saved pane order and layout while retaining readable panes\"" }]],
  ["Restore Failure UI", [{ suite: "ios", file: "packages/ios/SurfAceTests/SurfAceBrowserURLTargetApplyTests.swift", marker: "func testBrowserURLTargetApplyRecordsFailedNavigationEvidence" }]],
  ["Connection State Indicator", [{ suite: "electron", file: "packages/electron/test/renderer-ui-projection.test.ts", marker: "test(\"assigned identity labels remain visible across connection states\"" }]],
  ["Connected State UI", [{ suite: "ios", file: "packages/ios/SurfAceTests/SurfAceCentralRegistrationTests.swift", marker: "func testCentralStatusTracksRegistrationPersistenceLossRetryAndStop" }]],
  ["Connecting State UI", [{ suite: "ios", file: "packages/ios/SurfAceTests/SurfAceCentralRegistrationTests.swift", marker: "func testCentralStatusTracksRegistrationPersistenceLossRetryAndStop" }]],
  ["Disconnected State UI", [{ suite: "ios", file: "packages/ios/SurfAceTests/SurfAceCentralRegistrationTests.swift", marker: "func testEmptyStartupPublishesConnectedAfterRegistryBind" }]],
  ["Window Label Placement", [{ suite: "electron", file: "packages/electron/test/renderer-sizing.test.ts", marker: "test(\"renderer fits pane identity labels inside pane bounds for native and renderer panes\"" }]],
  ["Window Label Visibility", [{ suite: "electron", file: "packages/electron/test/renderer-ui-projection.test.ts", marker: "test(\"an assigned window label remains visible while a pane awaits its registry number\"" }]],
  ["Primary Addressing Handle", [{ suite: "ios", file: "packages/ios/SurfAceTests/SurfAceSurfaceTopologyPersistenceTests.swift", marker: "func testPaneChromeIdentityUsesGlobalPaneTokenAndWindowLabelOnly" }]],
  ["Pane Label Placement", [{ suite: "electron", file: "packages/electron/test/overlay-rects.test.ts", marker: "test(\"pane label overlay region uses tight combined label affordance bounds\"" }]],
  ["Pane Label Visibility", [{ suite: "electron", file: "packages/electron/test/renderer-ui-projection.test.ts", marker: "test(\"pointer and touch activity have no rule that hides assigned identity labels\"" }]],
  ["Pencil Auto Entry", [{ suite: "ios", file: "packages/ios/SurfAceTests/SurfAceRenderAndAnnotationDiagnosticsTests.swift", marker: "func testPencilContactTransitionsAnnotationModeBeforeStroke" }]],
  ["Drawing Input Button (👆)", [{ suite: "electron", file: "packages/electron/test/renderer-ui-projection.test.ts", marker: "test(\"drawing input, navigation, and Done controls keep their two-pill contract\"" }]],
  ["Done Exit Control", [{ suite: "ios", file: "packages/ios/SurfAceTests/SurfAceRenderAndAnnotationDiagnosticsTests.swift", marker: "func testDoneExitsAnnotationModeAndClearsRenderedAndStoredMarks" }]],
  ["Annotation Mode Visual State", [{ suite: "ios", file: "packages/ios/SurfAceTests/SurfAceRenderAndAnnotationDiagnosticsTests.swift", marker: "func testAnnotationBorderIsDrivenByAnnotationMode" }]],
  ["Two-Pill Control Rule", [{ suite: "electron", file: "packages/electron/test/renderer-ui-projection.test.ts", marker: "test(\"drawing input, navigation, and Done controls keep their two-pill contract\"" }]],
  ["Keyboard Focus Affordance", [{ suite: "ios", file: "packages/ios/SurfAceTests/SurfAceSurfaceTopologyPersistenceTests.swift", marker: "func testKeyboardFocusOutlineShowsOnlyForActivePaneWhenMultiplePanesExist" }]],
  ["Explicit Pane Routing", [{ suite: "electron", file: "packages/electron/test/surface-core.test.ts", marker: "test(\"surface core projects one authoritative pane focus and emits only real focus changes\"" }]],
  ["Accessibility Touch Targets", [{ suite: "electron", file: "packages/electron/test/renderer-sizing.test.ts", marker: "test(\"toolbar chrome shrinks visually while button hit targets stay at least 44px\"" }]],
  ["Electron Shortcut Defaults", [{ suite: "electron", file: "packages/electron/test/renderer-sizing.test.ts", marker: "test(\"keyboard shortcuts route pane navigation and focused pane scroll intents\"" }]],
  ["Unsupported Content Empty State", [{ suite: "ios", file: "packages/ios/SurfAceTests/SurfAceRenderAndAnnotationDiagnosticsTests.swift", marker: "func testVisibleEmptyEntryTracksPushedBrowserAndClearedStates" }]],
  ["Blocked Attempt Toast", [{ suite: "ios", file: "packages/ios/SurfAceTests/SurfAceBrowserURLTargetApplyTests.swift", marker: "func testHTMLNavigationEventIsRejectedWhileAnnotationModeIsActive" }]],
  ["Flush Indicator", [{ suite: "electron", file: "packages/electron/test/renderer-ui-projection.test.ts", marker: "test(\"drawing flush animation follows the in-flight bit and ends with the flush\"" }]],
  ["Flush Indicator Completion Rule", [{ suite: "electron", file: "packages/electron/test/renderer-ui-projection.test.ts", marker: "test(\"drawing flush animation follows the in-flight bit and ends with the flush\"" }]],
  ["Content Area Fill", [{ suite: "ios", file: "packages/ios/SurfAceTests/SurfAceRenderAndAnnotationDiagnosticsTests.swift", marker: "func testRootContentFillIgnoresBottomSafeAreaButKeepsTopStatusBarSafeArea" }]],
  ["Normal Interaction Affordances", [{ suite: "electron", file: "packages/electron/test/renderer-sizing.test.ts", marker: "test(\"renderer applies keyboard scroll intents to regular and browser-hosted pane content\"" }]],
  ["Annotation Interaction Suspension", [{ suite: "ios", file: "packages/ios/SurfAceTests/SurfAceLocklessContentOperationsTests.swift", marker: "func testAnnotationGuardRejectsWithoutMutation" }]],
  ["Annotation Visibility Lock", [{ suite: "ios", file: "packages/ios/SurfAceTests/SurfAceBrowserURLTargetApplyTests.swift", marker: "func testHTMLNavigationEventIsRejectedWhileAnnotationModeIsActive" }]],
  ["Post-Done Context Switch", [
    { suite: "ios", file: "packages/ios/SurfAceTests/SurfAceRenderAndAnnotationDiagnosticsTests.swift", marker: "func testDoneExitsAnnotationModeAndClearsRenderedAndStoredMarks" },
    { suite: "ios", file: "packages/ios/SurfAceTests/SurfAceLocklessWebSocketIntegrationTests.swift", marker: "func testAnnotationFrameReentryUsesTheExplicitCommitBoundary" },
  ]],
  ["Viewport Overlay Positioning (iOS)", [{ suite: "ios", file: "packages/ios/SurfAceTests/SurfAceSurfaceTopologyPersistenceTests.swift", marker: "func testPaneViewportPayloadUsesSwiftUIResolvedSnapshotIncludingSplitSpacing" }]],
  ["Viewport Overlay Positioning (Electron)", [{ suite: "electron", file: "packages/electron/test/native-pane-bridge.test.ts", marker: "test(\"native pane bridge derives native overlay rectangles from pane geometry\"" }]],
  ["No Explicit Browsing Modes", [{ suite: "electron", file: "packages/electron/test/renderer-ui-projection.test.ts", marker: "test(\"the surface has no explicit browsing-mode selector and treats browser content as pane content\"" }]],
  ["UI-Only Mode Distinction", [{ suite: "electron", file: "packages/electron/test/renderer-ui-projection.test.ts", marker: "test(\"the surface has no explicit browsing-mode selector and treats browser content as pane content\"" }]],
  ["Entry-Bound Composite Provenance", [
    { suite: "electron", file: "packages/electron/test/renderer-sizing.test.ts", marker: "test(\"renderer chrome keeps entry-bound composite provenance in navigation chrome\"" },
    { suite: "ios", file: "packages/ios/SurfAceTests/SurfAceRenderAndAnnotationDiagnosticsTests.swift", marker: "func testACPROV02CompositeIsCapturedByVisibleEntryAcrossNavigation" },
  ]],
];

// Mike's v0.2.4 ship-with-gaps ruling keeps these index rows visible without
// turning unresolved or future work into a release blocker. The existing
// contrast test remains in its suite; it does not settle the opacity conflict.
const DESIGN_INVARIANT_KNOWN_GAPS = [
  ["Accessibility Contrast", {
    status: "blocked",
    reason: "§15.1 pane-label opacity and §15.2 WCAG AA contrast are in conflict pending Mike's ruling.",
  }],
  ["Canvas Presentation", {
    status: "pending",
    reason: "The current release does not implement the future blank-or-gridded canvas presentation.",
  }],
  ["Native Overlay Visual Distinction Gap", {
    status: "pending",
    reason: "The native-overlay visual distinction protocol remains an open-topic follow-up.",
  }],
  ["Native Overlay Model Markup Goal", {
    status: "pending",
    reason: "Model-side native-overlay markup rendering remains future work.",
  }],
  ["Future Interactive Affordances", {
    status: "pending",
    reason: "Interactive native-overlay widgets remain future work.",
  }],
];

test("capture screenshot evidence decodes the expected pixels and rejects a different image", () => {
  const evidence = screenshotFixtureImage(screenshotFixturePng, ["#d93636", "246bce"]);
  assert.equal(evidence.width, 8);
  assert.equal(evidence.height, 4);
  assert.deepEqual(evidence.matchedRgbHex, ["246bce", "d93636"]);
  assert.throws(() => screenshotFixtureImage(screenshotFixturePng, ["#ff00ff"]), /capture_screenshot_expected_pixels_missing/);
  assert.throws(() => screenshotFixtureImage("not a png", ["d93636"]), /capture_screenshot_image_missing/);
});

test("screenshot polling waits for visible pixels and preserves failure on timeout", async () => {
  let captures = 0;
  const observed = [];
  const visible = await waitForScreenshotPixels(
    async () => ({ frame: ++captures }),
    (capture) => {
      if (capture.frame < 3) throw new Error("capture_screenshot_expected_pixels_missing:246bce,d93636");
    },
    { intervalMs: 0, timeoutMs: 1_000, onAttempt: (capture) => observed.push(capture.frame) },
  );
  assert.equal(visible.frame, 3);
  assert.deepEqual(observed, [1, 2, 3]);
  await assert.rejects(
    waitForScreenshotPixels(async () => ({}), () => {
      throw new Error("capture_screenshot_expected_pixels_missing:246bce");
    }, { timeoutMs: 0 }),
    /capture_screenshot_pixels_timeout:1:capture_screenshot_expected_pixels_missing:246bce/,
  );
  await assert.rejects(
    waitForScreenshotPixels(async () => ({}), () => { throw new Error("capture_screenshot_png_invalid_header"); }),
    /capture_screenshot_png_invalid_header/,
  );
});

const exec = promisify(execFile);
const workspaceRequire = createRequire(import.meta.url);
const { WebSocketServer } = workspaceRequire("../../packages/electron/node_modules/ws");
const repository = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");

test("release smoke verifier can be imported from a Node stdin script", () => {
  const moduleUrl = new URL("./smoke-tightbeam-release.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module"], {
    cwd: repository,
    encoding: "utf8",
    input: `await import(${JSON.stringify(moduleUrl)});\nprocess.stdout.write("import-ok");\n`,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "import-ok");
});

function smokeParticipantIdentities(component, changes = {}) {
  const assetNames = component === "linux"
    ? TIGHTBEAM.assets.slice(0, 3)
    : [TIGHTBEAM.assets[3], TIGHTBEAM.assets[4]];
  const roles = component === "linux" ? ["server", "cli", "client"] : ["cli", "client"];
  const details = assetNames.map((name) => ({ name, sha256: "a".repeat(64), sizeBytes: 1 }));
  return buildTightbeamSmokeParticipantIdentities({
    assetDetails: details,
    component,
    identityBasis: "manifest-and-SHA256SUMS",
    sourceCommit: TIGHTBEAM.candidateCommit,
    toolingCommit: "b".repeat(40),
    version: TIGHTBEAM.version,
  }).map((identity) => ({ ...identity, ...changes[identity.participant] }));
}

async function recordClientAppLaunch(logPath, version = TIGHTBEAM.version) {
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  await fs.writeFile(logPath, `2026-09-27T00:00:00.000Z [surf-ace:app] event=app_launch app_version=${version} platform=linux\n`);
}

async function temporary(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "surf-ace-release-test-"));
  t.after(() => fs.rm(directory, { force: true, recursive: true }));
  return directory;
}

test("canonical JSON recursively sorts object keys without changing array order", () => {
  assert.equal(canonicalJson({ z: 1, a: { d: 4, b: 2 }, list: [{ y: 2, x: 1 }] }), '{\n  "a": {\n    "b": 2,\n    "d": 4\n  },\n  "list": [\n    {\n      "x": 1,\n      "y": 2\n    }\n  ],\n  "z": 1\n}\n');
});

test("argument parsing rejects missing, duplicate, and unknown release inputs", () => {
  assert.deepEqual(parseArgs(["--source", "a", "--output", "b"], ["source"], ["output"]), { source: "a", output: "b" });
  assert.throws(() => parseArgs([], ["source"]), /missing_argument/);
  assert.throws(() => parseArgs(["--source", "a", "--source", "b"], ["source"]), /duplicate_argument/);
  assert.throws(() => parseArgs(["--other", "a"], ["source"]), /unknown_argument/);
});

test("release paths cannot escape the owned root", () => {
  assert.equal(resolveInside("/tmp/release", "a/b"), "/tmp/release/a/b");
  assert.throws(() => resolveInside("/tmp/release", "../input"), /path_escapes_root/);
  assert.throws(() => assertDisjointTrees("/tmp/source", "/tmp/source/build"), /release_trees_overlap/);
  assert.equal(requiredReleaseOutput("tightbeam", "build/release/tightbeam"), path.resolve("build/release/tightbeam"));
  assert.throws(() => requiredReleaseOutput("tightbeam", "/tmp/output"), /release_output_mismatch/);
});

test("normalized tar-gzip and zip bytes are stable across mtime and creation order", async (t) => {
  const root = await temporary(t);
  const left = path.join(root, "left");
  const right = path.join(root, "right");
  await fs.mkdir(path.join(left, "nested"), { recursive: true });
  await fs.writeFile(path.join(left, "nested/b.txt"), "b\n");
  await fs.writeFile(path.join(left, "a.txt"), "a\n");
  await fs.mkdir(path.join(right, "nested"), { recursive: true });
  await fs.writeFile(path.join(right, "a.txt"), "a\n");
  await fs.writeFile(path.join(right, "nested/b.txt"), "b\n");
  await fs.utimes(path.join(right, "a.txt"), new Date(1), new Date());
  for (const [format, build] of [["tgz", createTarGz], ["zip", createZip]]) {
    const one = path.join(root, `one.${format}`);
    const two = path.join(root, `two.${format}`);
    await build(left, one, 1_700_000_000);
    await build(right, two, 1_700_000_000);
    assert.equal(await sha256(one), await sha256(two));
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    if (format === "tgz") await exec("tar", ["-tzf", one]);
    else await exec("unzip", ["-t", one]);
  }
});

test("archive creation refuses absolute and escaping symbolic links", async (t) => {
  const root = await temporary(t);
  await fs.symlink("../outside", path.join(root, "escape"));
  await assert.rejects(createTarGz(root, path.join(root, "bad.tgz"), 1_700_000_000), /path_escapes_root/);
  const longRoot = path.join(root, "long-root");
  await fs.mkdir(longRoot);
  const longTarget = `dir/${"a".repeat(97)}`;
  await fs.mkdir(path.join(longRoot, "dir"));
  await fs.writeFile(path.join(longRoot, longTarget), "target\n");
  await fs.symlink(longTarget, path.join(longRoot, "long-link"));
  await assert.rejects(createTarGz(longRoot, path.join(root, "long.tgz"), 1_700_000_000), /tar_link_target_too_long/);
});

test("release archive wrappers retain the required install roots", async (t) => {
  const root = await temporary(t);
  const contents = path.join(root, "contents");
  await fs.mkdir(contents);
  await fs.writeFile(path.join(contents, "file.txt"), "bytes\n");
  const tarball = path.join(root, "package.tgz");
  const zip = path.join(root, "app.zip");
  await createDirectoryTarGz(contents, "package", tarball, 1_700_000_000);
  await createDirectoryZip(contents, "Surf Ace.app", zip, 1_700_000_000);
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  assert.match((await exec("tar", ["-tzf", tarball])).stdout, /^package\//m);
  assert.match((await exec("unzip", ["-Z1", zip])).stdout, /^Surf Ace\.app\//m);
});

test("SRI verification compares literal SHA-512 bytes", async (t) => {
  const root = await temporary(t);
  const file = path.join(root, "package.tgz");
  await fs.writeFile(file, "literal package bytes");
  const expected = `sha512-${createHash("sha512").update("literal package bytes").digest("base64")}`;
  assert.equal(await verifySri(file, expected), expected);
  await assert.rejects(verifySri(file, `${expected.slice(0, -2)}AA`), /sri_mismatch/);
});

test("pnpm lock inventory binds every packaged third-party name and version to integrity", async (t) => {
  const root = await temporary(t);
  const lockfile = path.join(root, "pnpm-lock.yaml");
  await fs.writeFile(lockfile, "lockfileVersion: '9.0'\npackages:\n\n  alpha@1.2.3:\n    resolution: {integrity: sha512-AAAA}\n\nsnapshots:\n\n  alpha@1.2.3: {}\n");
  await fs.mkdir(path.join(root, "package/node_modules/alpha"), { recursive: true });
  await fs.writeFile(path.join(root, "package/node_modules/alpha/package.json"), '{"name":"alpha","version":"1.2.3"}\n');
  const locked = await lockedPackages(lockfile);
  assert.deepEqual(locked.get("alpha@1.2.3"), { integrity: "sha512-AAAA", name: "alpha", version: "1.2.3" });
  assert.deepEqual(await packagedProductionInventory(path.join(root, "package"), lockfile), [{ integrity: "sha512-AAAA", name: "alpha", version: "1.2.3" }]);
  await fs.writeFile(path.join(root, "package/node_modules/alpha/package.json"), '{"name":"alpha","version":"1.2.4"}\n');
  await assert.rejects(packagedProductionInventory(path.join(root, "package"), lockfile), /packaged_dependency_not_locked/);
});

test("Cargo lock inventory binds every registry dependency to its checksum", async (t) => {
  const root = await temporary(t);
  const lockfile = path.join(root, "Cargo.lock");
  await fs.writeFile(lockfile, 'version = 4\n\n[[package]]\nname = "alpha"\nversion = "1.2.3"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "aaaaaaaa"\n\n[[package]]\nname = "workspace-root"\nversion = "0.1.0"\n');
  assert.deepEqual(await cargoLockedPackages(lockfile), [{ checksum: "aaaaaaaa", name: "alpha", version: "1.2.3" }]);
});

test("two-build comparison requires identical receipts and every public byte", async (t) => {
  const root = await temporary(t);
  const left = path.join(root, "left");
  const right = path.join(root, "right");
  for (const directory of [left, right]) {
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, "a.tgz"), "same");
    await fs.writeFile(path.join(directory, "manifest.json"), "{}\n");
    await writeChecksumReceipt(directory, ["a.tgz", "manifest.json"]);
    await assertExactPublicFiles(directory, ["a.tgz", "manifest.json"]);
  }
  assert.equal((await compareReleaseBuilds(left, right, ["a.tgz", "manifest.json"])).length, 2);
  await fs.writeFile(path.join(right, "a.tgz"), "different");
  await assert.rejects(compareReleaseBuilds(left, right, ["a.tgz", "manifest.json"]), /release_file_bytes_differ/);
  await fs.writeFile(path.join(left, "extra.txt"), "not public\n");
  await assert.rejects(assertExactPublicFiles(left, ["a.tgz", "manifest.json"]), /public_file_set_mismatch/);
});

test("smoke receipts bind the manifest identity and unchanged release bytes", async (t) => {
  const root = await temporary(t);
  const manifest = path.join(root, "manifest.json");
  const artifact = path.join(root, "artifact.tgz");
  const receipt = path.join(root, "smoke.json");
  await fs.writeFile(manifest, '{"source":{"commit":"product","tag":"product-tag"},"tooling":{"commit":"tooling","tag":"tooling-tag"}}\n');
  await fs.writeFile(artifact, "candidate bytes");
  const options = { channel: "test", files: [artifact], manifest };
  await writeSmokeReceipt({ ...options, output: receipt });
  await verifySmokeReceipt({ ...options, receipt });
  await fs.writeFile(artifact, "changed bytes");
  await assert.rejects(verifySmokeReceipt({ ...options, receipt }), /smoke_receipt_mismatch/);
});

test("smoke receipt CLI writes and verifies multiple files and rejects tampering", async (t) => {
  const root = await temporary(t);
  const manifest = path.join(root, "manifest.json");
  const first = path.join(root, "first.tgz");
  const second = path.join(root, "second.zip");
  const receipt = path.join(root, "smoke.json");
  const script = path.resolve(path.dirname(new URL(import.meta.url).pathname), "write-smoke-receipt.mjs");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  const args = [
    script,
    "--channel", "test",
    "--manifest", manifest,
    "--files", `${first},${second}`,
  ];
  await fs.writeFile(manifest, '{"source":{"commit":"product","tag":"product-tag"},"tooling":{"commit":"tooling","tag":"tooling-tag"}}\n');
  await fs.writeFile(first, "first bytes");
  await fs.writeFile(second, "second bytes");

  await exec(process.execPath, [...args, "--output", receipt]);
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(receipt, "utf8")).files), ["first.tgz", "second.zip"]);
  await exec(process.execPath, [...args, "--receipt", receipt]);

  await fs.writeFile(first, "tampered bytes");
  await assert.rejects(exec(process.execPath, [...args, "--receipt", receipt]), /smoke_receipt_mismatch/);
  await fs.writeFile(first, "first bytes");
  await fs.writeFile(manifest, '{"source":{"commit":"changed","tag":"product-tag"},"tooling":{"commit":"tooling","tag":"tooling-tag"}}\n');
  await assert.rejects(exec(process.execPath, [...args, "--receipt", receipt]), /smoke_receipt_mismatch/);
});

test("Electron handshake binds smoke identity to an explicit userData launch path", async (t) => {
  const root = await temporary(t);
  const home = path.join(root, "profile");
  const { electronLaunchConfig, launchElectron } = await import("./smoke-lib.mjs");
  const priorRegistry = process.env.SURF_ACE_SERVER;
  const priorGpu = process.env.SURF_ACE_DISABLE_GPU;
  let launch;
  try {
    process.env.SURF_ACE_SERVER = "ws://operator-registry.invalid/ws";
    delete process.env.SURF_ACE_DISABLE_GPU;
    launch = electronLaunchConfig(home, 19101, null, undefined, "darwin");
    assert.equal(launch.userDataDir, path.join(home, "user-data"));
    assert.deepEqual(launch.args, [`--user-data-dir=${launch.userDataDir}`]);
    assert.equal(launch.env.HOME, home);
    assert.equal(launch.env.SURF_ACE_STATE_DIR, undefined);
    assert.equal(launch.env.SURF_ACE_SERVER, undefined, "unqualified host registry configuration is stripped");
    assert.equal(electronLaunchConfig(home, 19101, null, undefined, "darwin").env.SURF_ACE_DISABLE_GPU, undefined);
    assert.equal(electronLaunchConfig(home, 19101, null, undefined, "darwin", true).env.SURF_ACE_DISABLE_GPU, "1");
    assert.equal(electronLaunchConfig(home, 19101, null, undefined, "linux").env.SURF_ACE_DISABLE_GPU, undefined);
    assert.equal(electronLaunchConfig(home, 19101, "ws://127.0.0.1:19301/ws").env.SURF_ACE_SERVER, "ws://127.0.0.1:19301/ws");
    assert.deepEqual(
      electronLaunchConfig(home, 19101, null, undefined, "linux").args,
      [`--user-data-dir=${launch.userDataDir}`, "--disable-gpu", "--disable-dev-shm-usage"],
    );
  } finally {
    if (priorRegistry === undefined) delete process.env.SURF_ACE_SERVER;
    else process.env.SURF_ACE_SERVER = priorRegistry;
    if (priorGpu === undefined) delete process.env.SURF_ACE_DISABLE_GPU;
    else process.env.SURF_ACE_DISABLE_GPU = priorGpu;
  }
  const sentinel = {};
  let invocation;
  const launched = await launchElectron("/fixture/Surf Ace", home, 19101, (command, args, options) => {
    invocation = { args, command, options };
    return sentinel;
  });
  assert.equal(launched.started, sentinel);
  assert.deepEqual(invocation, {
    args: launched.launch.args,
    command: "/fixture/Surf Ace",
    options: { env: launched.launch.env },
  });
  let gpuFallbackInvocation;
  await launchElectron("/fixture/Surf Ace", home, 19101, (command, args, options) => {
    gpuFallbackInvocation = { args, command, options };
    return sentinel;
  }, undefined, undefined, true);
  assert.equal(gpuFallbackInvocation.options.env.SURF_ACE_DISABLE_GPU, "1");
  assert.equal((await fs.stat(launch.userDataDir)).isDirectory(), true);
});

test("Linux Electron ZIP launcher binds the expected name and documented sandbox contract", async (t) => {
  const builder = await fs.readFile(path.join(repository, "scripts/release/build-tightbeam-release.mjs"), "utf8");
  assert.match(builder, /"--config\.executableName", "surf-ace"/);
  assert.match(builder, /installLinuxElectronLauncher\(electronRoot\)/);

  const root = await temporary(t);
  const electronRoot = path.join(root, "linux-unpacked");
  await fs.mkdir(electronRoot, { recursive: true });
  await fs.writeFile(path.join(electronRoot, "surf-ace"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o755 });
  const launcher = await installLinuxElectronLauncher(electronRoot);
  assert.equal(launcher, path.join(electronRoot, "surf-ace"));
  assert.equal((await fs.stat(launcher)).mode & 0o777, 0o755);
  assert.equal((await fs.stat(path.join(electronRoot, "surf-ace-bin"))).mode & 0o777, 0o755);
  assert.match(await fs.readFile(launcher, "utf8"), /--no-sandbox/);
  const invoked = await exec(launcher, ["--fixture-argument", "value"]);
  assert.equal(invoked.stdout, "--no-sandbox\n--fixture-argument\nvalue\n");

  const packageSource = path.join(root, "package-source");
  const packagedRoot = path.join(packageSource, "Surf Ace");
  await fs.mkdir(packagedRoot, { recursive: true });
  await fs.cp(electronRoot, packagedRoot, { recursive: true });
  const archive = path.join(root, "electron.zip");
  await createDirectoryZip(packageSource, ".", archive, 1_790_000_000);
  const installed = await installElectronArchive(archive, path.join(root, "installed"), "linux");
  assert.equal(installed, path.join(root, "installed/Surf Ace/surf-ace"));
  assert.equal((await fs.stat(installed)).mode & 0o111, 0o111);
});

test("Tightbeam macOS smoke plans one exact candidate profile", async (t) => {
  const root = await temporary(t);
  const candidate = path.join(root, "candidate.zip");
  const { electronLaunchConfig } = await import("./smoke-lib.mjs");
  const { macosSmokePlan } = await import("./smoke-tightbeam-release.mjs");
  const plan = macosSmokePlan(root, candidate);
  assert.equal(plan.length, 1);
  assert.deepEqual(plan.map(({ archive, phase }) => ({ archive, phase })), [{ archive: candidate, phase: "candidate" }]);
  assert.equal(plan[0].identityFile, path.join(electronLaunchConfig(plan[0].home, plan[0].port).userDataDir, "surface-identity.json"));
});

test("smoke participant identity gate binds server, CLI, and client to the selected package version", () => {
  const valid = smokeParticipantIdentities("linux");
  assert.deepEqual(assertTightbeamSmokeParticipantIdentities(valid, "linux").map(({ participant, version }) => ({ participant, version })), [
    { participant: "server", version: TIGHTBEAM.version },
    { participant: "cli", version: TIGHTBEAM.version },
    { participant: "client", version: TIGHTBEAM.version },
  ]);
  for (const participant of ["server", "cli", "client"]) {
    const mismatched = valid.map((identity) => identity.participant === participant
      ? { ...identity, version: "0.1.0" }
      : identity);
    assert.throws(() => assertTightbeamSmokeParticipantIdentities(mismatched, "linux"),
      new RegExp(`tightbeam_smoke_participant_identity_mismatch:${participant}`));
  }
  assert.deepEqual(assertTightbeamElectronPackageIdentity({ packageName: "@surf-ace/electron", version: TIGHTBEAM.version }), {
    packageName: "@surf-ace/electron", version: TIGHTBEAM.version,
  });
  assert.throws(() => assertTightbeamElectronPackageIdentity({ packageName: "@surf-ace/electron", version: "0.1.0" }),
    /tightbeam_smoke_electron_package_identity_mismatch/);
  assert.throws(() => assertTightbeamElectronPackageIdentity({ name: "@surf-ace/electron", version: TIGHTBEAM.version }),
    /tightbeam_smoke_electron_package_identity_mismatch/);
});

test("smoke hashes each actual server, CLI, and client archive before participant use", async (t) => {
  const root = await temporary(t);
  const roles = ["server", "cli", "client"];
  const assetNames = TIGHTBEAM.assets.slice(0, 3);
  const assetPaths = Object.fromEntries(await Promise.all(roles.map(async (role, index) => {
    const assetPath = path.join(root, assetNames[index]);
    await fs.writeFile(assetPath, `v0.2.4-${role}`);
    return [role, assetPath];
  })));
  const details = await Promise.all(roles.map(async (role, index) => {
    const assetPath = assetPaths[role];
    const bytes = await fs.readFile(assetPath);
    return { name: assetNames[index], sha256: createHash("sha256").update(bytes).digest("hex"), sizeBytes: bytes.byteLength };
  }));
  const identities = buildTightbeamSmokeParticipantIdentities({
    assetDetails: details,
    component: "linux",
    identityBasis: "manifest-and-SHA256SUMS",
    sourceCommit: TIGHTBEAM.candidateCommit,
    toolingCommit: "b".repeat(40),
    version: TIGHTBEAM.version,
  });
  assert.deepEqual(await assertTightbeamSmokeParticipantAssetBytes(identities, "linux", assetPaths), identities);

  for (const role of roles) {
    const original = await fs.readFile(assetPaths[role]);
    await fs.writeFile(assetPaths[role], `${original.toString()}-substituted`);
    await assert.rejects(assertTightbeamSmokeParticipantAssetBytes(identities, "linux", assetPaths),
      new RegExp(`tightbeam_smoke_participant_asset_digest_mismatch:${role}`));
    await fs.writeFile(assetPaths[role], original);
  }
});

test("Linux smoke fails on a changed participant archive before requiring or launching the smoke fixture", async (t) => {
  const root = await temporary(t);
  const assetNames = TIGHTBEAM.assets.slice(0, 3);
  const roles = ["server", "cli", "client"];
  const assetPaths = Object.fromEntries(await Promise.all(roles.map(async (role, index) => {
    const name = assetNames[index];
    const assetPath = path.join(root, name);
    await fs.writeFile(assetPath, name);
    return [role, assetPath];
  })));
  const details = await Promise.all(roles.map(async (role, index) => {
    const name = assetNames[index];
    const bytes = await fs.readFile(assetPaths[role]);
    return { name, sha256: createHash("sha256").update(bytes).digest("hex"), sizeBytes: bytes.byteLength };
  }));
  const participantIdentities = buildTightbeamSmokeParticipantIdentities({
    assetDetails: details,
    component: "linux",
    identityBasis: "manifest-and-SHA256SUMS",
    sourceCommit: TIGHTBEAM.candidateCommit,
    toolingCommit: "b".repeat(40),
    version: TIGHTBEAM.version,
  });
  await fs.writeFile(assetPaths.server, "substituted server archive");
  const priorDriver = process.env.SURF_ACE_TIGHTBEAM_STATE_DRIVER;
  delete process.env.SURF_ACE_TIGHTBEAM_STATE_DRIVER;
  try {
    await assert.rejects(smokeLinuxFreshInstall({
      backend: assetPaths.server,
      cli: assetPaths.cli,
      electron: assetPaths.client,
      participantIdentities,
    }), /tightbeam_smoke_participant_asset_digest_mismatch:server/);
  } finally {
    if (priorDriver === undefined) delete process.env.SURF_ACE_TIGHTBEAM_STATE_DRIVER;
    else process.env.SURF_ACE_TIGHTBEAM_STATE_DRIVER = priorDriver;
  }
});

test("running Electron release identity is read from one app_launch diagnostic and hash-bound", async (t) => {
  const root = await temporary(t);
  const diagnostic = path.join(root, "client-flight-recorder.ndjson");
  await recordClientAppLaunch(diagnostic, "0.2.1");
  const identity = await verifyClientAppVersion(diagnostic, "0.2.1");
  assert.equal(identity.source, "electron.app.getVersion");
  assert.equal(identity.version, "0.2.1");
  assert.equal(identity.evidenceSha256, createHash("sha256").update(await fs.readFile(diagnostic)).digest("hex"));
  await recordClientAppLaunch(diagnostic, "0.1.0");
  await assert.rejects(verifyClientAppVersion(diagnostic, "0.2.1"), /tightbeam_client_app_version_mismatch/);
  await fs.writeFile(diagnostic, "no app launch evidence\n");
  await assert.rejects(verifyClientAppVersion(diagnostic, "0.2.1"), /tightbeam_client_app_launch_identity_missing_or_ambiguous/);
});

test("running Electron release candidate identity must match the exact selected version", async (t) => {
  const root = await temporary(t);
  const diagnostic = path.join(root, "client-flight-recorder.ndjson");
  await recordClientAppLaunch(diagnostic, "0.2.10-rc1");
  const identity = await verifyClientAppVersion(diagnostic, "0.2.10-rc1");
  assert.equal(identity.source, "electron.app.getVersion");
  assert.equal(identity.version, "0.2.10-rc1");
  assert.equal(identity.evidenceSha256, createHash("sha256").update(await fs.readFile(diagnostic)).digest("hex"));
  for (const observedVersion of ["0.2.10", "0.2.10-rc2"]) {
    await recordClientAppLaunch(diagnostic, observedVersion);
    await assert.rejects(verifyClientAppVersion(diagnostic, "0.2.10-rc1"), /tightbeam_client_app_version_mismatch/);
  }
  for (const expectedVersion of [null, "0.2.10-rc0", "0.2.10-rc01", "0.2.10-rc", "0.2.10-beta.1"]) {
    await assert.rejects(verifyClientAppVersion(diagnostic, expectedVersion), /tightbeam_client_expected_version_invalid/);
  }
});

test("Electron smoke rejects a mismatched participant identity before launching a client", async (t) => {
  const root = await temporary(t);
  const plan = macosSmokePlan(root, "candidate.zip");
  let launches = 0;
  const identities = smokeParticipantIdentities("macos", { cli: { version: "0.1.0" } });
  await assert.rejects(runMacosSmokePlan(plan, {
    cliBinary: "/fixture/bin/surf-ace",
    participantIdentities: identities,
    launchClient: async () => { launches += 1; return { async stop() {} }; },
  }), /tightbeam_smoke_participant_identity_mismatch:cli/);
  assert.equal(launches, 0);
});

test("Electron smoke rejects the packaged client version before launching it", async (t) => {
  const root = await temporary(t);
  const plan = macosSmokePlan(root, "candidate.zip");
  let launches = 0;
  await assert.rejects(runMacosSmokePlan(plan, {
    cliBinary: "/fixture/bin/surf-ace",
    extract: async (_archive, installRoot) => fs.mkdir(path.join(installRoot, "Surf Ace.app/Contents/MacOS"), { recursive: true }),
    participantIdentities: smokeParticipantIdentities("macos"),
    readElectronPackageIdentity: async () => ({ packageName: "@surf-ace/electron", version: "0.1.0" }),
    launchClient: async () => { launches += 1; return { async stop() {} }; },
  }), /tightbeam_smoke_electron_package_identity_mismatch/);
  assert.equal(launches, 0);
});

test("Electron smoke checks the running app version before any CLI request", async (t) => {
  const root = await temporary(t);
  const plan = macosSmokePlan(root, "candidate.zip");
  let cliCalls = 0;
  await assert.rejects(runMacosSmokePlan(plan, {
    cliBinary: "/fixture/bin/surf-ace",
    extract: async (_archive, installRoot) => fs.mkdir(path.join(installRoot, "Surf Ace.app/Contents/MacOS"), { recursive: true }),
    participantIdentities: smokeParticipantIdentities("macos"),
    readElectronPackageIdentity: async () => ({ packageName: "@surf-ace/electron", version: TIGHTBEAM.version }),
    invokeCli: async () => { cliCalls += 1; throw new Error("CLI must not run after an identity Red"); },
    launchClient: async (_executable, step, _endpoint, evidence) => {
      await fs.mkdir(path.dirname(step.identityFile), { recursive: true });
      await fs.writeFile(step.identityFile, "test-identity");
      await recordClientAppLaunch(evidence.diagnosticLogPath, "0.1.0");
      return { async stop() {} };
    },
    stateRoot: path.join(root, "cli-state"),
    waitForEndpoint: async () => undefined,
  }), (error) => error.message === `tightbeam_client_app_version_mismatch:0.1.0:${TIGHTBEAM.version}`);
  assert.equal(cliCalls, 0);
});

test("Tightbeam macOS smoke uses the packaged CLI directly against one candidate client", async (t) => {
  const root = await temporary(t);
  const { macosSmokePlan, runMacosSmokePlan } = await import("./smoke-tightbeam-release.mjs");
  const plan = macosSmokePlan(root, "candidate.zip");
  let visibleId;
  const calls = [];
  let activePort;
  const launchClient = async (_exe, step, _endpoint, evidence) => {
    activePort = step.port;
    assert.equal(evidence.disableGpu, true, "macOS smoke must request the GPU fallback for headless hosted runners");
    await fs.mkdir(path.dirname(step.identityFile), { recursive: true });
    await fs.writeFile(step.identityFile, "candidate");
    await recordClientAppLaunch(evidence.diagnosticLogPath);
    assert.ok(evidence.rawCliEvidencePath.endsWith("macos-candidate-raw-cli-evidence.ndjson"));
    return { async stop() {} };
  };
  const invokeCli = async (commandName, input, endpoint) => {
    if (endpoint === undefined) endpoint = `ws://127.0.0.1:${activePort}/ws`;
    calls.push({ commandName, endpoint, input });
    const surfaceId = "sf_macos_candidate";
    if (commandName === "list") return { ok: true, result: { surfaces: [{ surfaceId, topology: { panes: [{ paneId: 1 }], topologyRevision: 1 } }] } };
    if (commandName === "push") {
      if (input.surfaceId !== surfaceId) return { ok: false, error: "unknown_surface" };
      visibleId = input.contentId;
      return { ok: true, result: { accepted: true } };
    }
    if (commandName === "capture-pane") return { ok: true, result: {
      contentId: visibleId, image: screenshotFixturePng, paneId: input.paneId, revision: calls.length,
    } };
    if (commandName === "read") return { ok: true, result: {
      cacheStatus: "current", consumableLoss: null,
      currentContentRecord: { recordClass: "content", payload: {
        contentId: visibleId, historyEntryId: "history-1", paneId: 1, revision: calls.length, surfaceId,
      } }, scopeId: input.scopeId,
    } };
    throw new Error(`unexpected CLI command ${commandName}`);
  };
  const result = await runMacosSmokePlan(plan, {
    cliBinary: "/fixture/bin/surf-ace",
    extract: async (_archive, installRoot) => fs.mkdir(path.join(installRoot, "Surf Ace.app/Contents/MacOS"), { recursive: true }),
    invokeCli, launchClient,
    participantIdentities: smokeParticipantIdentities("macos"),
    readElectronPackageIdentity: async () => ({ packageName: "@surf-ace/electron", version: TIGHTBEAM.version }),
    stateRoot: path.join(root, "cli-state"), waitForEndpoint: async () => undefined,
  });
  assert.deepEqual(result.phases.map(({ phase }) => phase), ["candidate"]);
  assert.equal(result.phases[0].currentContentId, result.phases[0].contentId);
  assert.equal(result.phases[0].wrongSurfaceRejection.expectedSurfaceId, "sf_macos_candidate");
  assert.deepEqual(calls.map(({ commandName }) => commandName), ["list", "push", "capture-pane", "read", "push"]);
  assert.ok(calls.filter(({ commandName }) => commandName === "read").every(({ endpoint }) => endpoint === null));
  assert.ok(calls.filter(({ commandName }) => commandName !== "read").every(({ endpoint }) => endpoint === "ws://127.0.0.1:19101/ws"));
});

test("Tightbeam direct capture rejects a contradictory response surface", async (t) => {
  const root = await temporary(t);
  const { macosSmokePlan, runMacosSmokePlan } = await import("./smoke-tightbeam-release.mjs");
  const [step] = macosSmokePlan(root, "candidate.zip");
  await assert.rejects(runMacosSmokePlan([step], {
    cliBinary: "/fixture/bin/surf-ace",
    extract: async (_archive, installRoot) => fs.mkdir(path.join(installRoot, "Surf Ace.app/Contents/MacOS"), { recursive: true }),
    invokeCli: async (commandName, input) => {
      if (commandName === "list") return { ok: true, result: { surfaces: [{ surfaceId: "sf_expected", topology: { panes: [{ paneId: 1 }], topologyRevision: 1 } }] } };
      if (commandName === "push") return { ok: true, result: { accepted: true } };
      if (commandName === "capture-pane") return { ok: true, result: { contentId: "candidate-write", paneId: input.paneId, revision: 1, surfaceId: "sf_wrong" } };
      throw new Error(`unexpected CLI command ${commandName}`);
    },
    launchClient: async (_executable, launchedStep, _endpoint, evidence) => {
      await fs.mkdir(path.dirname(launchedStep.identityFile), { recursive: true });
      await fs.writeFile(launchedStep.identityFile, "test-identity");
      await recordClientAppLaunch(evidence.diagnosticLogPath);
      return { async stop() {} };
    },
    participantIdentities: smokeParticipantIdentities("macos"),
    readElectronPackageIdentity: async () => ({ packageName: "@surf-ace/electron", version: TIGHTBEAM.version }),
    stateRoot: path.join(root, "cli-state"), waitForEndpoint: async () => undefined,
  }), /tightbeam_macos_candidate_capture_target_mismatch/);
});

test("Tightbeam direct smoke rejects missing current content despite a matching scroll event", async (t) => {
  const root = await temporary(t);
  const { macosSmokePlan, runMacosSmokePlan } = await import("./smoke-tightbeam-release.mjs");
  const [step] = macosSmokePlan(root, "candidate.zip");
  await assert.rejects(runMacosSmokePlan([step], {
    cliBinary: "/fixture/bin/surf-ace",
    extract: async (_archive, installRoot) => fs.mkdir(path.join(installRoot, "Surf Ace.app/Contents/MacOS"), { recursive: true }),
    invokeCli: async (commandName, input) => {
      if (commandName === "list") return { ok: true, result: { surfaces: [{ surfaceId: "sf_expected", topology: { panes: [{ paneId: 1 }], topologyRevision: 1 } }] } };
      if (commandName === "push") return { ok: true, result: { accepted: true } };
      if (commandName === "capture-pane") return { ok: true, result: {
        contentId: "tightbeam-macos-candidate-write", paneId: input.paneId,
        image: screenshotFixturePng,
      } };
      if (commandName === "read") return { ok: true, result: {
        cacheStatus: "current", consumableLoss: null, currentContentRecord: null,
        records: [{ recordClass: "scroll", payload: { contentId: "tightbeam-macos-candidate-write" } }],
        scopeId: input.scopeId,
      } };
      throw new Error(`unexpected CLI command ${commandName}`);
    },
    launchClient: async (_executable, launchedStep, _endpoint, evidence) => {
      await fs.mkdir(path.dirname(launchedStep.identityFile), { recursive: true });
      await fs.writeFile(launchedStep.identityFile, "test-identity");
      await recordClientAppLaunch(evidence.diagnosticLogPath);
      return { async stop() {} };
    },
    participantIdentities: smokeParticipantIdentities("macos"),
    readElectronPackageIdentity: async () => ({ packageName: "@surf-ace/electron", version: TIGHTBEAM.version }),
    stateRoot: path.join(root, "cli-state"), waitForEndpoint: async () => undefined,
  }), /tightbeam_macos_candidate_capture_read_content_mismatch/);
});

test("Tightbeam Linux Electron smoke plans one matching candidate client", async (t) => {
  const root = await temporary(t);
  const candidate = path.join(root, "candidate.zip");
  const { electronLaunchConfig } = await import("./smoke-lib.mjs");
  const plan = electronSmokePlan(root, candidate, "linux");
  assert.equal(plan.length, 1);
  assert.deepEqual(plan.map(({ archive, phase, platform }) => ({ archive, phase, platform })), [{ archive: candidate, phase: "candidate", platform: "linux" }]);
  assert.equal(plan[0].identityFile, path.join(electronLaunchConfig(plan[0].home, plan[0].port).userDataDir, "surface-identity.json"));
});

test("tracked-product guard detects worktree and index changes", async (t) => {
  const root = await temporary(t);
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  await exec("git", ["init", "-q"], { cwd: root });
  await exec("git", ["config", "user.email", "release-test@example.invalid"], { cwd: root });
  await exec("git", ["config", "user.name", "Release Test"], { cwd: root });
  await fs.writeFile(path.join(root, "tracked.txt"), "clean\n");
  await exec("git", ["add", "tracked.txt"], { cwd: root });
  await exec("git", ["commit", "-qm", "fixture"], { cwd: root });
  await assertTrackedInputsUnchanged(root);
  await fs.writeFile(path.join(root, "tracked.txt"), "dirty\n");
  await assert.rejects(assertTrackedInputsUnchanged(root));
});

test("source identity binds HEAD and the immutable source tag to one commit", async (t) => {
  const root = await temporary(t);
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  await exec("git", ["init", "-q"], { cwd: root });
  await exec("git", ["config", "user.email", "release-test@example.invalid"], { cwd: root });
  await exec("git", ["config", "user.name", "Release Test"], { cwd: root });
  await fs.writeFile(path.join(root, "tracked.txt"), "one\n");
  await exec("git", ["add", "tracked.txt"], { cwd: root });
  await exec("git", ["commit", "-qm", "one"], { cwd: root });
  const commit = (await exec("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
  await assert.rejects(assertSourceIdentity(root, "product-v1", commit));
  await exec("git", ["tag", "product-v1"], { cwd: root });
  await assertSourceIdentity(root, "product-v1", commit);
  await fs.writeFile(path.join(root, "tracked.txt"), "two\n");
  await exec("git", ["commit", "-qam", "two"], { cwd: root });
  await assert.rejects(assertSourceIdentity(root, "product-v1", commit), /source_commit_mismatch/);
});

test("standalone release builder rejects source identity drift before I/O", async () => {
  await assert.rejects(buildTightbeamRelease({ sourceDir: ".", outputDir: "build/release/tightbeam", sourceTag: "wrong", sourceCommit: "wrong", version: "0", target: "wrong" }), /tightbeam_release_identity_mismatch/);
});

test("Linux qualification accepts only exact P and full tooling SHA claims", () => {
  const toolingCommit = "a".repeat(40);
  assert.doesNotThrow(() => assertTightbeamLinuxQualificationClaims({
    sourceCommit: TIGHTBEAM.candidateCommit,
    toolingCommit,
    version: TIGHTBEAM.version,
    target: TOOLCHAINS.linuxRustTarget,
  }));
  assert.throws(() => assertTightbeamLinuxQualificationClaims({
    sourceCommit: "b".repeat(40), toolingCommit, version: TIGHTBEAM.version, target: TOOLCHAINS.linuxRustTarget,
  }), /tightbeam_linux_qualification_identity_mismatch/);
  assert.throws(() => assertTightbeamLinuxQualificationClaims({
    sourceCommit: TIGHTBEAM.candidateCommit, toolingCommit: "short", version: TIGHTBEAM.version, target: TOOLCHAINS.linuxRustTarget,
  }), /tightbeam_linux_qualification_tooling_commit_invalid/);
  assert.throws(() => assertTightbeamLinuxQualificationClaims({
    sourceCommit: TIGHTBEAM.candidateCommit, toolingCommit, version: "0.0.0", target: TOOLCHAINS.linuxRustTarget,
  }), /tightbeam_linux_qualification_identity_mismatch/);
  assert.throws(() => assertTightbeamLinuxQualificationClaims({
    sourceCommit: TIGHTBEAM.candidateCommit, toolingCommit, version: TIGHTBEAM.version, target: "wrong-target",
  }), /tightbeam_linux_qualification_identity_mismatch/);
});

test("tagless Linux qualification verifies exact HEADs and emits only Linux packages", async (t) => {
  const root = await temporary(t);
  const sourceDir = path.join(root, "source");
  const toolingRoot = path.join(root, "tooling");
  const outputDir = path.join(root, "qualification-output");
  await fs.mkdir(sourceDir);
  await fs.mkdir(toolingRoot);
  const toolingCommit = "c".repeat(40);
  const gitCalls = [];
  const cleanCalls = [];
  let buildCalls = 0;
  const previousComponent = process.env.SURF_ACE_RELEASE_COMPONENT;
  process.env.SURF_ACE_RELEASE_COMPONENT = "linux";
  t.after(() => {
    if (previousComponent === undefined) delete process.env.SURF_ACE_RELEASE_COMPONENT;
    else process.env.SURF_ACE_RELEASE_COMPONENT = previousComponent;
  });

  const result = await buildTightbeamLinuxQualification({
    outputDir,
    sourceCommit: TIGHTBEAM.candidateCommit,
    sourceDir,
    target: TOOLCHAINS.linuxRustTarget,
    toolingCommit,
    version: TIGHTBEAM.version,
  }, {
    assertTrackedInputsUnchanged: async (tree) => { cleanCalls.push(tree); },
    buildLinuxPackages: async (inputs) => {
      buildCalls += 1;
      assert.deepEqual(inputs, { sourceDir, outputDir, target: TOOLCHAINS.linuxRustTarget, includeSkillAsset: false });
      return { files: ["server.tar.gz", "cli.tar.gz", "electron.zip"], outputDir };
    },
    capture: async (command, args) => {
      gitCalls.push([command, args]);
      return args[1] === sourceDir ? TIGHTBEAM.candidateCommit : toolingCommit;
    },
    toolingRoot,
  });

  assert.deepEqual(gitCalls, [
    ["git", ["-C", sourceDir, "rev-parse", "HEAD"]],
    ["git", ["-C", toolingRoot, "rev-parse", "HEAD"]],
    ["git", ["-C", sourceDir, "rev-parse", "HEAD"]],
    ["git", ["-C", toolingRoot, "rev-parse", "HEAD"]],
  ]);
  assert.deepEqual(cleanCalls, [sourceDir, toolingRoot, sourceDir, toolingRoot]);
  assert.equal(buildCalls, 1);
  assert.equal(result.qualificationOnly, true);
  assert.equal(result.releaseAdmitted, false);
  assert.equal(result.sourceCommit, TIGHTBEAM.candidateCommit);
  assert.equal(result.toolingCommit, toolingCommit);
  assert.deepEqual(result.files, ["server.tar.gz", "cli.tar.gz", "electron.zip"]);
  assert.equal(Object.hasOwn(result, "manifestPath"), false);
});

test("tagless Linux qualification fails closed before output/build on drift or non-Linux component", async (t) => {
  const root = await temporary(t);
  const sourceDir = path.join(root, "source");
  const toolingRoot = path.join(root, "tooling");
  const outputDir = path.join(root, "output");
  await fs.mkdir(sourceDir);
  await fs.mkdir(toolingRoot);
  const previousComponent = process.env.SURF_ACE_RELEASE_COMPONENT;
  process.env.SURF_ACE_RELEASE_COMPONENT = "linux";
  t.after(() => {
    if (previousComponent === undefined) delete process.env.SURF_ACE_RELEASE_COMPONENT;
    else process.env.SURF_ACE_RELEASE_COMPONENT = previousComponent;
  });
  let buildCalls = 0;
  let readCount = 0;
  const options = {
    outputDir,
    sourceCommit: TIGHTBEAM.candidateCommit,
    sourceDir,
    target: TOOLCHAINS.linuxRustTarget,
    toolingCommit: "d".repeat(40),
    version: TIGHTBEAM.version,
  };
  const dependencies = {
    assertTrackedInputsUnchanged: async () => {},
    buildLinuxPackages: async () => { buildCalls += 1; return { files: [] }; },
    capture: async () => { readCount += 1; return "e".repeat(40); },
    toolingRoot,
  };
  await assert.rejects(buildTightbeamLinuxQualification(options, dependencies), /source_commit_mismatch/);
  assert.equal(readCount, 1);
  assert.equal(buildCalls, 0);
  await assert.rejects(fs.access(outputDir));

  process.env.SURF_ACE_RELEASE_COMPONENT = "manifest";
  await assert.rejects(buildTightbeamLinuxQualification(options, dependencies), /requires_linux_component/);
  assert.equal(readCount, 1);
  assert.equal(buildCalls, 0);
});

test("tagless Linux qualification refuses a non-empty output directory without replacing evidence", async (t) => {
  const root = await temporary(t);
  const sourceDir = path.join(root, "source");
  const toolingRoot = path.join(root, "tooling");
  const outputDir = path.join(root, "output");
  await fs.mkdir(sourceDir);
  await fs.mkdir(toolingRoot);
  await fs.mkdir(outputDir);
  const sentinel = path.join(outputDir, "preserve.txt");
  await fs.writeFile(sentinel, "do not overwrite\n");
  const previousComponent = process.env.SURF_ACE_RELEASE_COMPONENT;
  process.env.SURF_ACE_RELEASE_COMPONENT = "linux";
  t.after(() => {
    if (previousComponent === undefined) delete process.env.SURF_ACE_RELEASE_COMPONENT;
    else process.env.SURF_ACE_RELEASE_COMPONENT = previousComponent;
  });
  let buildCalls = 0;
  await assert.rejects(buildTightbeamLinuxQualification({
    outputDir,
    sourceCommit: TIGHTBEAM.candidateCommit,
    sourceDir,
    target: TOOLCHAINS.linuxRustTarget,
    toolingCommit: "e".repeat(40),
    version: TIGHTBEAM.version,
  }, {
    assertTrackedInputsUnchanged: async () => {},
    buildLinuxPackages: async () => { buildCalls += 1; return { files: [] }; },
    capture: async (_command, args) => args[1] === sourceDir ? TIGHTBEAM.candidateCommit : "e".repeat(40),
    toolingRoot,
  }), /output_not_empty/);
  assert.equal(buildCalls, 0);
  assert.equal(await fs.readFile(sentinel, "utf8"), "do not overwrite\n");
});

test("tagless Linux qualification detects a source HEAD change during packaging", async (t) => {
  const root = await temporary(t);
  const sourceDir = path.join(root, "source");
  const toolingRoot = path.join(root, "tooling");
  const outputDir = path.join(root, "output");
  await fs.mkdir(sourceDir);
  await fs.mkdir(toolingRoot);
  const previousComponent = process.env.SURF_ACE_RELEASE_COMPONENT;
  process.env.SURF_ACE_RELEASE_COMPONENT = "linux";
  t.after(() => {
    if (previousComponent === undefined) delete process.env.SURF_ACE_RELEASE_COMPONENT;
    else process.env.SURF_ACE_RELEASE_COMPONENT = previousComponent;
  });
  let sourceReads = 0;
  let buildCalls = 0;
  await assert.rejects(buildTightbeamLinuxQualification({
    outputDir,
    sourceCommit: TIGHTBEAM.candidateCommit,
    sourceDir,
    target: TOOLCHAINS.linuxRustTarget,
    toolingCommit: "a".repeat(40),
    version: TIGHTBEAM.version,
  }, {
    assertTrackedInputsUnchanged: async () => {},
    buildLinuxPackages: async () => { buildCalls += 1; return { files: ["partial-linux-output"] }; },
    capture: async (_command, args) => {
      if (args[1] === sourceDir) {
        sourceReads += 1;
        return sourceReads === 1 ? TIGHTBEAM.candidateCommit : "b".repeat(40);
      }
      return "a".repeat(40);
    },
    toolingRoot,
  }), /source_commit_changed_during_qualification/);
  assert.equal(sourceReads, 2);
  assert.equal(buildCalls, 1);
});

test("tagless Linux qualification smoke binds exact P/S heads and only the three Linux assets", async (t) => {
  const root = await temporary(t);
  const sourceDir = path.join(root, "source");
  const toolingRoot = path.join(root, "tooling");
  const packageDir = path.join(root, "packages");
  await fs.mkdir(sourceDir);
  await fs.mkdir(toolingRoot);
  await fs.mkdir(packageDir);
  for (const name of TIGHTBEAM.assets.slice(0, 3)) await fs.writeFile(path.join(packageDir, name), `fixture:${name}\n`);

  const previousComponent = process.env.SURF_ACE_SMOKE_COMPONENT;
  process.env.SURF_ACE_SMOKE_COMPONENT = "linux";
  t.after(() => {
    if (previousComponent === undefined) delete process.env.SURF_ACE_SMOKE_COMPONENT;
    else process.env.SURF_ACE_SMOKE_COMPONENT = previousComponent;
  });

  const toolingCommit = "f".repeat(40);
  const assetDetails = await Promise.all(TIGHTBEAM.assets.slice(0, 3).map(async (name) => {
    const bytes = await fs.readFile(path.join(packageDir, name));
    return { name, sha256: createHash("sha256").update(bytes).digest("hex"), sizeBytes: bytes.byteLength };
  }));
  const expectedParticipantIdentities = buildTightbeamSmokeParticipantIdentities({
    assetDetails,
    component: "linux",
    identityBasis: "source-tooling-HEAD-and-package-SHA256",
    sourceCommit: TIGHTBEAM.candidateCommit,
    toolingCommit,
    version: TIGHTBEAM.version,
  });
  const gitCalls = [];
  const cleanCalls = [];
  let smokeCalls = 0;
  const dependencies = {
    assertTrackedInputsUnchanged: async (tree) => { cleanCalls.push(tree); },
    capture: async (command, args) => {
      gitCalls.push([command, args]);
      return args[1] === sourceDir ? TIGHTBEAM.candidateCommit : toolingCommit;
    },
    runLinuxFreshInstallSmoke: async (options) => {
      smokeCalls += 1;
      assert.deepEqual(options, {
        backend: path.join(packageDir, TIGHTBEAM.assets[0]),
        candidateCommit: TIGHTBEAM.candidateCommit,
        cli: path.join(packageDir, TIGHTBEAM.assets[1]),
        electron: path.join(packageDir, TIGHTBEAM.assets[2]),
        participantIdentities: expectedParticipantIdentities,
        sourceDir,
      });
      return { component: "linux", mode: "fresh-install", status: "passed" };
    },
    toolingRoot,
  };
  const options = {
    packageDir,
    sourceCommit: TIGHTBEAM.candidateCommit,
    sourceDir,
    toolingCommit,
  };
  const result = await smokeTightbeamLinuxQualification(options, dependencies);
  assert.equal(smokeCalls, 1);
  assert.deepEqual(gitCalls, [
    ["git", ["-C", sourceDir, "rev-parse", "HEAD"]],
    ["git", ["-C", toolingRoot, "rev-parse", "HEAD"]],
    ["git", ["-C", sourceDir, "rev-parse", "HEAD"]],
    ["git", ["-C", toolingRoot, "rev-parse", "HEAD"]],
  ]);
  assert.deepEqual(cleanCalls, [sourceDir, toolingRoot, sourceDir, toolingRoot]);
  assert.equal(result.qualificationOnly, true);
  assert.equal(result.releaseAdmitted, false);
  assert.equal(result.sourceCommit, TIGHTBEAM.candidateCommit);
  assert.equal(result.toolingCommit, toolingCommit);
  assert.deepEqual(result.participantIdentities, expectedParticipantIdentities);
  assert.equal(result.status, "passed");
  assert.equal(Object.keys(result.assets).length, 3);
  assert.equal(Object.hasOwn(result, "manifest"), false);

  await fs.writeFile(path.join(packageDir, TIGHTBEAM.manifest), "not-an-admitted-manifest\n");
  await assert.rejects(smokeTightbeamLinuxQualification(options, dependencies), /asset_set_mismatch/);
  assert.equal(smokeCalls, 1);
});

test("tagless Linux qualification smoke rejects a moving source HEAD after smoke", async (t) => {
  const root = await temporary(t);
  const sourceDir = path.join(root, "source");
  const toolingRoot = path.join(root, "tooling");
  const packageDir = path.join(root, "packages");
  await fs.mkdir(sourceDir);
  await fs.mkdir(toolingRoot);
  await fs.mkdir(packageDir);
  for (const name of TIGHTBEAM.assets.slice(0, 3)) await fs.writeFile(path.join(packageDir, name), `fixture:${name}\n`);
  const previousComponent = process.env.SURF_ACE_SMOKE_COMPONENT;
  process.env.SURF_ACE_SMOKE_COMPONENT = "linux";
  t.after(() => {
    if (previousComponent === undefined) delete process.env.SURF_ACE_SMOKE_COMPONENT;
    else process.env.SURF_ACE_SMOKE_COMPONENT = previousComponent;
  });
  const toolingCommit = "c".repeat(40);
  let sourceReads = 0;
  let smokeCalls = 0;
  await assert.rejects(smokeTightbeamLinuxQualification({
    packageDir,
    sourceCommit: TIGHTBEAM.candidateCommit,
    sourceDir,
    toolingCommit,
  }, {
    assertTrackedInputsUnchanged: async () => {},
    capture: async (_command, args) => {
      if (args[1] === sourceDir) {
        sourceReads += 1;
        return sourceReads === 1 ? TIGHTBEAM.candidateCommit : "d".repeat(40);
      }
      return toolingCommit;
    },
    runLinuxFreshInstallSmoke: async () => { smokeCalls += 1; return { status: "passed" }; },
    toolingRoot,
  }), /source_commit_changed_during_qualification_smoke/);
  assert.equal(sourceReads, 2);
  assert.equal(smokeCalls, 1);
});

test("tagless qualification leaves release build and manifest-smoke tag admission intact", async () => {
  const builder = await fs.readFile(path.join(repository, "scripts/release/build-tightbeam-release.mjs"), "utf8");
  const builderEntryPointGuard = "if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)";
  const builderRelease = builder.slice(
    builder.indexOf("export async function buildTightbeamRelease"),
    builder.indexOf(builderEntryPointGuard),
  );
  assert.match(builderRelease, /await assertSourceIdentity\(sourceDir, options\.sourceTag, options\.sourceCommit\)/);
  assert.match(builderRelease, /refs\/tags\/\$\{TIGHTBEAM_TOOLING_TAG\}\^\{commit\}/);
  assert.doesNotMatch(builderRelease, /qualificationOnly|buildTightbeamLinuxQualification/);

  const smoke = await fs.readFile(path.join(repository, "scripts/release/smoke-tightbeam-release.mjs"), "utf8");
  const manifestSmoke = smoke.slice(smoke.indexOf("export async function smokeTightbeam(options)"));
  assert.match(manifestSmoke, /await verifyManifestFiles\(options\.manifest, assetFiles\)/);
  assert.match(manifestSmoke, /await verifyTightbeamChecksums\(options\.manifest\)/);
  assert.match(manifestSmoke, /manifest_identity_mismatch/);
  const linuxQualificationSmoke = smoke.slice(smoke.indexOf("async function smokeLinuxFreshInstall"), smoke.indexOf("export function macosSmokePlan"));
  assert.match(linuxQualificationSmoke, /runLinuxFreshInstallSmoke/);
  assert.match(linuxQualificationSmoke, /tightbeam_smoke_state_driver_not_current_tooling_input/);
  assert.doesNotMatch(linuxQualificationSmoke, /baselineCommit/);
  const freshInstallFixture = await fs.readFile(path.join(repository, "scripts/release/tightbeam-state-smoke-fixture.ts"), "utf8");
  const freshInstallMain = freshInstallFixture.slice(freshInstallFixture.indexOf("async function freshInstallMain"), freshInstallFixture.indexOf("async function main()"));
  assert.ok(freshInstallMain.indexOf("await verifyDisplayReady()") < freshInstallMain.indexOf("await startPackagedElectronClient("));
  assert.match(freshInstallMain, /fresh_install_wrong_surface_changed_valid_target/);
});

test("packaged registry release smokes bind a discovery-reachable listener", async () => {
  const fixture = await fs.readFile(path.join(repository, "scripts/release/tightbeam-state-smoke-fixture.ts"), "utf8");
  const stagedServer = fixture.slice(fixture.indexOf("const serverConfig = {"), fixture.indexOf("const launcher =", fixture.indexOf("const serverConfig = {")));
  const freshInstallServer = fixture.slice(fixture.indexOf("const registryConfig = {"), fixture.indexOf("let registryProcess", fixture.indexOf("const registryConfig = {")));

  assert.match(stagedServer, /listenHost:\s*"0\.0\.0\.0"/);
  assert.match(freshInstallServer, /listenHost:\s*"0\.0\.0\.0"/);
  assert.doesNotMatch(stagedServer, /listenHost:\s*"127\.0\.0\.1"/);
  assert.doesNotMatch(freshInstallServer, /listenHost:\s*"127\.0\.0\.1"/);
});

test("DESIGN UI index separates release checks from nonblocking known gaps", async () => {
  const design = await fs.readFile(path.join(repository, "DESIGN.md"), "utf8");
  const workflow = await fs.readFile(path.join(repository, ".github/workflows/release-tightbeam.yml"), "utf8");
  const electronPackage = JSON.parse(await fs.readFile(path.join(repository, "packages/electron/package.json"), "utf8"));
  const indexStart = design.indexOf("## UI/UX Invariants Index");
  const indexEnd = design.lastIndexOf("## Open Topics");
  const index = design.slice(indexStart, indexEnd);
  const separateIndexStart = design.lastIndexOf("**Invariant index entry:**");
  const allIndexBlocks = `${index}\n${design.slice(separateIndexStart)}`;
  const indexNames = [...allIndexBlocks.matchAll(/^- \*\*(.+?)\*\* —/gm)].map((match) => match[1]);
  const coveredNames = DESIGN_INVARIANT_CHECKS.map(([name]) => name);
  const knownGapNames = DESIGN_INVARIANT_KNOWN_GAPS.map(([name]) => name);
  const classifiedNames = [...coveredNames, ...knownGapNames];

  assert.deepEqual(classifiedNames.sort(), [...indexNames].sort());
  assert.equal(new Set(classifiedNames).size, classifiedNames.length, "every index row needs exactly one covered-or-gap classification");
  for (const [name, gap] of DESIGN_INVARIANT_KNOWN_GAPS) {
    assert.ok(["pending", "blocked"].includes(gap.status), `${name}: invalid known-gap status`);
    assert.ok(typeof gap.reason === "string" && gap.reason.trim(), `${name}: known-gap reason missing`);
  }
  assert.match(electronPackage.scripts.test, /dist\/test\/\*\.test\.js/);
  assert.ok(TIGHTBEAM_TEST_COMMANDS.some((command) => command.includes("@surf-ace/electron test")));
  assert.ok(TIGHTBEAM_TEST_COMMANDS.some((command) => command.startsWith("xcodebuild test ")));
  assert.match(workflow, /pnpm --dir source --filter @surf-ace\/electron test/);
  assert.match(workflow, /xcodebuild test/);
  assert.match(workflow, /xcodebuild test[\s\S]*?-parallel-testing-enabled NO/);
  assert.ok(TIGHTBEAM_TEST_COMMANDS.some((command) => command.includes("-parallel-testing-enabled NO")));

  const contentByFile = new Map();
  for (const [name, checks] of DESIGN_INVARIANT_CHECKS) {
    assert.ok(checks.length > 0, `${name}: missing conformance test`);
    for (const check of checks) {
      let contents = contentByFile.get(check.file);
      if (contents === undefined) {
        contents = await fs.readFile(path.join(repository, check.file), "utf8");
        contentByFile.set(check.file, contents);
      }
      assert.ok(contents.includes(check.marker), `${name}: missing mapped ${check.suite} check ${check.marker}`);
      if (check.suite === "electron") assert.match(check.file, /^packages\/electron\/test\//);
      if (check.suite === "ios") assert.match(check.file, /^packages\/ios\/SurfAceTests\//);
      if (check.suite === "release-smoke") assert.match(check.file, /^scripts\/release\/tightbeam-state-smoke-fixture\.ts$/);
    }
  }
  assert.match(workflow, /smoke-tightbeam-release\.mjs/);
  const smokeRunner = await fs.readFile(path.join(repository, "scripts/release/smoke-tightbeam-release.mjs"), "utf8");
  assert.match(smokeRunner, /tightbeam-state-smoke-fixture\.ts/);
});

test("Linux packaged acceptance allocates pane numbers uniquely across two clients on one registry", async () => {
  const fixture = await fs.readFile(path.join(repository, "scripts/release/tightbeam-state-smoke-fixture.ts"), "utf8");
  const freshInstallMain = fixture.slice(fixture.indexOf("async function freshInstallMain"), fixture.indexOf("async function main()"));

  assert.equal((freshInstallMain.match(/await startPackagedElectronClient\(/g) ?? []).length, 2);
  assert.match(freshInstallMain, /registryEndpoint[\s\S]*registryEndpoint/);
  assert.match(freshInstallMain, /fresh_install_two_clients_not_distinct/);
  assert.match(freshInstallMain, /firstPaneNumber === secondPaneNumber/);
  assert.match(freshInstallMain, /fresh_install_fleet_pane_numbers_not_unique_or_unconfirmed/);
  assert.match(freshInstallMain, /matchesRegisteredDirectTarget\(secondClientId, secondRegistration, secondVisible\)/);
  assert.match(freshInstallMain, /secondDirectClientEndpoint: secondApp\.endpoint/);
  assert.match(freshInstallMain, /Number\(registration\.surface\.panes\[0\]\?\.paneLabel\) !== firstPaneNumber/);
  assert.match(freshInstallMain, /Number\(secondRegistration\.surface\.panes\[0\]\?\.paneLabel\) !== secondPaneNumber/);
});

test("Linux fresh-install raw CLI evidence binds two isolated roots to their client endpoints", async () => {
  const { assertLinuxFreshInstallCliStateRoots } = await import("./smoke-tightbeam-release.mjs");
  const firstEndpoint = "ws://127.0.0.1:19001/ws";
  const secondEndpoint = "ws://127.0.0.1:19002/ws";
  const firstStateRoot = "/fixture/state/cli";
  const secondStateRoot = "/fixture/state/second-cli";
  const event = (stateRoot, endpoint, command = "list") => {
    const args = ["--state-root", stateRoot];
    if (endpoint) args.push("--endpoint", endpoint, "--product-label", "Surf Ace release smoke");
    args.push(command, "--input-json", "{}");
    return { args, endpoint };
  };
  const bindings = { firstEndpoint, firstStateRoot, secondEndpoint, secondStateRoot };

  assert.doesNotThrow(() => assertLinuxFreshInstallCliStateRoots([
    event(firstStateRoot, firstEndpoint),
    event(secondStateRoot, secondEndpoint),
    event(firstStateRoot, null, "read"),
  ], bindings));
  assert.throws(() => assertLinuxFreshInstallCliStateRoots([
    event(firstStateRoot, firstEndpoint),
    event(firstStateRoot, secondEndpoint),
  ], bindings), /linux_fresh_install_cli_state_root_not_bound/);
  assert.throws(() => assertLinuxFreshInstallCliStateRoots([
    event(firstStateRoot, firstEndpoint),
    event(secondStateRoot, secondEndpoint),
    event(secondStateRoot, null, "read"),
  ], bindings), /linux_fresh_install_cli_state_root_not_bound/);
  assert.throws(() => assertLinuxFreshInstallCliStateRoots([
    event(firstStateRoot, firstEndpoint),
    event(secondStateRoot, "ws://127.0.0.1:19003/ws"),
  ], bindings), /linux_fresh_install_cli_state_root_not_bound/);
});

test("Surf Ace v0.2.10-rc2 binds the selected source, six hosted assets, and tooling identity", () => {
  const selectedNames = publicReleaseNamesFromTags({
    productTag: process.env.PRODUCT_TAG,
    toolingTag: process.env.TOOLING_TAG,
  });
  assert.equal(selectedNames.version, "0.2.10-rc2");
  assert.equal(TIGHTBEAM_TOOLING_TAG, selectedNames.toolingTag);
  const { candidateCommit, ...releaseIdentity } = TIGHTBEAM;
  assert.equal(candidateCommit, testProductCommit);
  assert.deepEqual(releaseIdentity, {
    sourceTag: selectedNames.sourceTag, version: selectedNames.version, channel: "surf-ace", toolingTag: selectedNames.toolingTag,
    assets: [...selectedNames.assets],
    manifest: selectedNames.manifest, checksums: "SHA256SUMS",
  });
  assert.equal(TIGHTBEAM_SKILL_ASSET, "surf-ace-skill-v0.2.10-rc2.md");
  assert.equal(TIGHTBEAM.assets.length, 6);
  assert.equal(TIGHTBEAM.sourceTag, selectedNames.sourceTag);
  assert.equal(TOOLCHAINS.macosRunner, "xcode-27");
  assert.equal(TOOLCHAINS.xcode, "27.0");
  assert.deepEqual(TIGHTBEAM_ROUTING, {
    clientOperations: "packaged-cli-direct-to-client-websocket",
    registryResponsibilities: ["client-registration", "global-window-label-allocation", "postgresql-backed-registry-health"],
    securityBoundary: "tailnet",
  });
});

test("Linux fresh-install fixture binds its identity gate to the release candidate", async () => {
  const fixture = await fs.readFile(path.join(repository, "scripts/release/tightbeam-state-smoke-fixture.ts"), "utf8");
  const operations = await fs.readFile(path.join(repository, "docs/release/tightbeam-linux-operations.md"), "utf8");

  assert.match(fixture, /import \{ TIGHTBEAM \} from "\.\/tightbeam-release-config\.mjs";/);
  assert.match(fixture, /options\.candidateCommit !== TIGHTBEAM\.candidateCommit \|\| options\.expectedVersion !== TIGHTBEAM\.version/);
  assert.equal(TIGHTBEAM.candidateCommit, testProductCommit);
  assert.match(operations, /applies only to product commit\s+`17480ecc9dd4ad1b696059d000b903fe38e6454a`/);
  for (const source of [fixture, operations]) {
    assert.doesNotMatch(source, /44421f305516ff3b8b305bc2df24c0f4c40b65c0/);
  }
});

test("fresh-install smoke requests no image option and validates returned screenshot pixels", async () => {
  const fixture = await fs.readFile(path.join(repository, "scripts/release/tightbeam-state-smoke-fixture.ts"), "utf8");
  const smoke = await fs.readFile(path.join(repository, "scripts/release/smoke-tightbeam-release.mjs"), "utf8");
  assert.match(fixture, /inspectScreenshotPixels\(firstCapture\?\.image, expectedScreenshotColors\)/);
  assert.match(smoke, /inspectScreenshotPixels\(visible\.capture\.image, expectedScreenshotColors\)/);
  assert.doesNotMatch(`${fixture}\n${smoke}`, /includeImage/);
  assert.match(fixture, /\.left\{left:0;background:#d93636\}/);
  assert.match(fixture, /\.right\{right:0;background:#246bce\}/);
  assert.doesNotMatch(fixture, /expectedVisibleText|capture\?\.visibleText/);
  assert.doesNotMatch(smoke, /capture\.visibleText|expectedVisibleText/);
});

test("Tightbeam SHA256SUMS binds exactly the six hosted assets and manifest", async (t) => {
  const root = await temporary(t);
  const assets = [...TIGHTBEAM.assets].sort();
  const lines = [];
  const assetDetails = [];
  for (const name of assets) {
    const bytes = `fixture:${name}\n`;
    await fs.writeFile(path.join(root, name), bytes);
    assetDetails.push({ name, sha256: createHash("sha256").update(bytes).digest("hex"), sizeBytes: Buffer.byteLength(bytes) });
  }
  const manifestPath = path.join(root, TIGHTBEAM.manifest);
  await fs.writeFile(manifestPath, `${JSON.stringify({
    assets: assetDetails,
    checksums: Object.fromEntries(assetDetails.map(({ name, sha256 }) => [name, sha256])),
    components: ["linux", "macos", "skill"],
  })}\n`);
  for (const name of [...assets, TIGHTBEAM.manifest].sort()) {
    lines.push(`${createHash("sha256").update(await fs.readFile(path.join(root, name))).digest("hex")}  ${name}`);
  }
  const sums = path.join(root, TIGHTBEAM.checksums);
  await fs.writeFile(sums, `${lines.join("\n")}\n`);
  assert.deepEqual((await verifyTightbeamChecksums(manifestPath)).files, [...assets, TIGHTBEAM.manifest].sort());
  await fs.writeFile(path.join(root, assets[0]), "tampered\n");
  await assert.rejects(verifyTightbeamChecksums(manifestPath), /tightbeam_checksum_mismatch/);
});

test("Tightbeam manifest assembles the six hosted assets including the exact skill bytes without iOS distribution signing", async (t) => {
  const outputDir = await temporary(t);
  const toolingSkillDir = await temporary(t);
  const toolingSkillPath = path.join(toolingSkillDir, "integrations/tightbeam/skills/surf-ace/SKILL.md");
  await fs.mkdir(path.dirname(toolingSkillPath), { recursive: true });
  const toolingSkillBytes = await fs.readFile(path.join(repository, "integrations/tightbeam/skills/surf-ace/SKILL.md"));
  await fs.writeFile(toolingSkillPath, toolingSkillBytes);
  for (const name of TIGHTBEAM.assets) {
    if (name !== TIGHTBEAM_SKILL_ASSET) await fs.writeFile(path.join(outputDir, name), `fixture:${name}\n`);
  }
  await copyTightbeamSkillAsset(toolingSkillDir, outputDir);

  const iosXCTest = Object.fromEntries(["build-a", "build-b"].map((lane, index) => {
    const simulatorUUID = `00000000-0000-4000-8000-00000000000${index + 1}`;
    return [lane, {
      xcode: "Xcode 27.2\nBuild version 27B52",
      simulatorUUID,
      command: `xcodebuild test -destination "platform=iOS Simulator,id=${simulatorUUID}"`,
    }];
  }));
  const result = await writeTightbeamManifest({
    outputDir,
    sourceDir: repository,
    skillSourceDir: toolingSkillDir,
    toolingCommit: "a".repeat(40),
    iosXCTest,
  });
  const manifest = JSON.parse(await fs.readFile(result.manifestPath, "utf8"));
  assert.equal(manifest.toolchains.xcode, "27.0");
  assert.equal(manifest.toolchains.iosXcode, "27.2");
  assert.deepEqual(manifest.iosXCTest, iosXCTest);
  assert.deepEqual(manifest.commands.tests.filter((command) => command.startsWith("xcodebuild test ")),
    Object.values(iosXCTest).map(({ command }) => command));
  assert.deepEqual(result.files, TIGHTBEAM_PUBLIC_FILES);
  assert.deepEqual(manifest.assets.map(({ name }) => name), TIGHTBEAM.assets);
  const migrationBytes = await fs.readFile(path.join(repository, "packages/allocator/sql/005_window_label_reuse.sql"));
  const disableMigrationBytes = await fs.readFile(path.join(repository, "packages/allocator/sql/006_disable_window_label_reuse.sql"));
  const registrationProjectionMigration = await fs.readFile(path.join(repository, "packages/allocator/sql/007_registration_projection.sql"));
  assert.deepEqual(manifest.serverPackage.schemaMigrations, [{
    path: "schemas/allocator/005_window_label_reuse.sql",
    sha256: createHash("sha256").update(migrationBytes).digest("hex"),
    sizeBytes: migrationBytes.length,
  }, {
    path: "schemas/allocator/006_disable_window_label_reuse.sql",
    sha256: createHash("sha256").update(disableMigrationBytes).digest("hex"),
    sizeBytes: disableMigrationBytes.length,
  }, {
    path: "schemas/allocator/007_registration_projection.sql",
    sha256: createHash("sha256").update(registrationProjectionMigration).digest("hex"),
    sizeBytes: registrationProjectionMigration.length,
  }]);
  const skillRecord = manifest.assets.find(({ name }) => name === TIGHTBEAM_SKILL_ASSET);
  const skillDigest = createHash("sha256").update(toolingSkillBytes).digest("hex");
  assert.equal(skillRecord.sha256, skillDigest);
  assert.deepEqual(manifest.operatingSkill, {
    asset: TIGHTBEAM_SKILL_ASSET,
    clientPlatforms: ["desktop", "cli"],
    publication: "github-release-asset",
    sha256: skillDigest,
    sourcePath: "integrations/tightbeam/skills/surf-ace/SKILL.md",
    version: manifest.version,
  });
  assert.deepEqual(verifyTightbeamOperatingSkillManifest(manifest), manifest.operatingSkill);
  assert.throws(() => verifyTightbeamOperatingSkillManifest({
    ...manifest,
    operatingSkill: { ...manifest.operatingSkill, sha256: "0".repeat(64) },
  }), /tightbeam_operating_skill_manifest_mismatch/);
  assert.throws(() => verifyTightbeamOperatingSkillManifest({
    ...manifest,
    operatingSkill: { ...manifest.operatingSkill, clientPlatforms: ["desktop", "cli", "ios"] },
  }), /tightbeam_operating_skill_manifest_mismatch/);
  assert.deepEqual(await fs.readFile(path.join(outputDir, TIGHTBEAM_SKILL_ASSET)), toolingSkillBytes);
  assert.equal(Object.hasOwn(manifest, "iosSigning"), false);
  assert.deepEqual((await verifyTightbeamChecksums(result.manifestPath)).files,
    [...TIGHTBEAM.assets, TIGHTBEAM.manifest].sort());
  assert.deepEqual((await fs.readdir(outputDir)).sort(), [...TIGHTBEAM_PUBLIC_FILES].sort());

  await fs.writeFile(path.join(outputDir, TIGHTBEAM_SKILL_ASSET), "changed skill bytes\n");
  await assert.rejects(writeTightbeamManifest({
    outputDir,
    sourceDir: repository,
    skillSourceDir: toolingSkillDir,
    toolingCommit: "a".repeat(40),
  }), /tightbeam_skill_asset_source_mismatch/);
  await copyTightbeamSkillAsset(toolingSkillDir, outputDir);

  await fs.writeFile(path.join(outputDir, "surf-ace-ios-ipad-v0.2.1.ipa"), "stale\n");
  await assert.rejects(writeTightbeamManifest({
    outputDir,
    sourceDir: repository,
    skillSourceDir: toolingSkillDir,
    toolingCommit: "a".repeat(40),
  }), /public_file_set_mismatch/);
});

test("each single-platform manifest includes and hashes the shared skill asset", async (t) => {
  for (const component of ["linux", "macos"]) {
    await t.test(component, async (subtest) => {
      const outputDir = await temporary(subtest);
      const toolingSkillDir = await temporary(subtest);
      const toolingSkillPath = path.join(toolingSkillDir, "integrations/tightbeam/skills/surf-ace/SKILL.md");
      const toolingSkillBytes = await fs.readFile(path.join(repository, "integrations/tightbeam/skills/surf-ace/SKILL.md"));
      await fs.mkdir(path.dirname(toolingSkillPath), { recursive: true });
      await fs.writeFile(toolingSkillPath, toolingSkillBytes);
      const selectedAssets = TIGHTBEAM_PLATFORM_ASSETS[component];
      const manifestAssets = TIGHTBEAM.assets.filter((name) =>
        selectedAssets.includes(name) || name === TIGHTBEAM_SKILL_ASSET);
      for (const name of selectedAssets) {
        await fs.writeFile(path.join(outputDir, name), `fixture:${name}\n`);
      }
      const result = await writeTightbeamManifest({
        components: [component],
        outputDir,
        sourceDir: repository,
        skillSourceDir: toolingSkillDir,
        toolingCommit: "b".repeat(40),
      });
      const manifest = JSON.parse(await fs.readFile(result.manifestPath, "utf8"));
      assert.deepEqual(manifest.components, [component, "skill"]);
      assert.deepEqual(manifest.assets.map(({ name }) => name), manifestAssets);
      assert.deepEqual(result.files, [...manifestAssets, TIGHTBEAM.manifest, TIGHTBEAM.checksums]);
      const skillRecord = manifest.assets.find(({ name }) => name === TIGHTBEAM_SKILL_ASSET);
      assert.equal(skillRecord.sha256, createHash("sha256").update(toolingSkillBytes).digest("hex"));
      assert.deepEqual(await fs.readFile(path.join(outputDir, TIGHTBEAM_SKILL_ASSET)), toolingSkillBytes);
      assert.deepEqual(verifyTightbeamOperatingSkillManifest(manifest), manifest.operatingSkill);
      assert.deepEqual(manifest.operatingSkill.clientPlatforms, ["desktop", "cli"]);
      assert.equal(manifest.operatingSkill.version, manifest.version);
      assert.deepEqual((await verifyTightbeamChecksums(result.manifestPath)).files,
        [...manifestAssets, TIGHTBEAM.manifest].sort());
      assert.deepEqual((await fs.readdir(outputDir)).sort(), [...result.files].sort());
      assert.equal(Object.hasOwn(manifest, "serverPackage"), component === "linux");
    });
  }
});

test("the iOS app bundle binds the exact skill bytes to its Xcode Cloud build", async (t) => {
  const root = await temporary(t);
  const scriptPath = path.join(repository, "packages/ios/scripts/embed-operating-skill.sh");
  const appBuildDir = path.join(root, "Build/Products/Release-iphoneos");
  const env = {
    ...process.env,
    PROJECT_DIR: path.join(repository, "packages/ios"),
    TARGET_BUILD_DIR: appBuildDir,
    UNLOCALIZED_RESOURCES_FOLDER_PATH: "SurfAce.app",
    MARKETING_VERSION: "0.1.0",
    CURRENT_PROJECT_VERSION: "17",
    CI_XCODE_CLOUD: "TRUE",
    CI_BUILD_ID: "12345678-ABCD-DEFG-1234-012345ABCDEF",
    CI_BUILD_NUMBER: "42",
    CI_COMMIT: "d".repeat(40),
    CI_WORKFLOW_ID: "87654321-ABCD-DEFG-1234-012345ABCDEF",
    CI_START_CONDITION: "push",
    CI_BRANCH: "main",
    CI_GIT_REF: "refs/heads/main",
    CI_XCODE_SCHEME: "SurfAce",
    CI_PRODUCT_PLATFORM: "iOS",
    CI_XCODEBUILD_ACTION: "archive",
  };
  const result = spawnSync("/bin/sh", [scriptPath], {
    cwd: repository,
    encoding: "utf8",
    env,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const operatingSkillDir = path.join(appBuildDir, "SurfAce.app/SurfAceOperatingSkill");
  const sourceSkill = await fs.readFile(path.join(repository, "integrations/tightbeam/skills/surf-ace/SKILL.md"));
  const embeddedSkill = await fs.readFile(path.join(operatingSkillDir, "SKILL.md"));
  const manifest = JSON.parse(await fs.readFile(path.join(operatingSkillDir, "manifest.json"), "utf8"));
  const skillDigest = createHash("sha256").update(sourceSkill).digest("hex");
  assert.deepEqual(embeddedSkill, sourceSkill);
  assert.deepEqual(manifest.operatingSkill, {
    asset: "SurfAceOperatingSkill/SKILL.md",
    clientPlatforms: ["ios"],
    publication: "app-bundle",
    sha256: skillDigest,
    sourcePath: "integrations/tightbeam/skills/surf-ace/SKILL.md",
    version: "0.1.0",
  });
  assert.equal(manifest.appVersion, "0.1.0");
  assert.equal(manifest.appBuildNumber, "17");
  assert.equal(manifest.xcodeCloudBuildId, env.CI_BUILD_ID);
  assert.equal(manifest.xcodeCloudBuildNumber, env.CI_BUILD_NUMBER);
  assert.equal(manifest.xcodeCloudCommit, env.CI_COMMIT);
  assert.equal(manifest.xcodeCloudWorkflowId, env.CI_WORKFLOW_ID);
  assert.equal(manifest.xcodeCloudStartCondition, "push");
  assert.equal(manifest.xcodeCloudBranch, "main");
  assert.equal(manifest.xcodeCloudGitRef, "refs/heads/main");
  assert.equal(manifest.xcodeCloudScheme, "SurfAce");
  assert.equal(manifest.xcodeCloudPlatform, "iOS");
  assert.equal(manifest.xcodeCloudAction, "archive");

  const projectSpec = await fs.readFile(path.join(repository, "packages/ios/project.yml"), "utf8");
  const projectFile = await fs.readFile(path.join(repository, "packages/ios/SurfAce.xcodeproj/project.pbxproj"), "utf8");
  const iosTargetStart = projectFile.indexOf("E78D6E7B48D8F200079A1C31 /* SurfAce */ = {");
  const iosTarget = projectFile.slice(iosTargetStart, iosTargetStart + 900);
  assert.match(projectSpec, /postBuildScripts:[\s\S]*?path: scripts\/embed-operating-skill\.sh/);
  assert.match(iosTarget, /A90100000000000000000001 \/\* Embed Surf Ace operating skill \*\//);
  assert.match(projectFile, /SurfAceOperatingSkill\/manifest\.json/);

  const missingBuildId = spawnSync("/bin/sh", [scriptPath], {
    cwd: repository,
    encoding: "utf8",
    env: { ...env, TARGET_BUILD_DIR: path.join(root, "MissingBuildIdentity"), CI_BUILD_ID: "" },
  });
  assert.notEqual(missingBuildId.status, 0);
  assert.match(missingBuildId.stderr, /invalid or missing iOS skill build field: CI_BUILD_ID/);

  const wrongScheme = spawnSync("/bin/sh", [scriptPath], {
    cwd: repository,
    encoding: "utf8",
    env: { ...env, TARGET_BUILD_DIR: path.join(root, "WrongScheme"), CI_XCODE_SCHEME: "SurfAceSpatial" },
  });
  assert.notEqual(wrongScheme.status, 0);
  assert.match(wrongScheme.stderr, /requires the SurfAce scheme/);
});

test("a platform manifest cannot be written without the canonical skill asset", async (t) => {
  const outputDir = await temporary(t);
  const toolingSkillDir = await temporary(t);
  for (const name of TIGHTBEAM_PLATFORM_ASSETS.linux) {
    if (name !== TIGHTBEAM_SKILL_ASSET) await fs.writeFile(path.join(outputDir, name), `fixture:${name}\n`);
  }
  await assert.rejects(writeTightbeamManifest({
    components: ["linux"],
    outputDir,
    sourceDir: repository,
    skillSourceDir: toolingSkillDir,
    toolingCommit: "c".repeat(40),
  }), /ENOENT/);
  await assert.rejects(fs.access(path.join(outputDir, TIGHTBEAM.manifest)));
});

test("the packaged CLI help command inventory must be covered by the skill", async (t) => {
  const root = await temporary(t);
  const cliBinary = path.join(root, "surf-ace");
  const skillSourceDir = path.join(root, "tooling");
  const skillPath = path.join(skillSourceDir, "integrations/tightbeam/skills/surf-ace/SKILL.md");
  const commandNames = ["fleet-list", "sync", "annotations watch"];
  const help = { ok: true, result: { commands: commandNames.map((name) => ({ name })) } };
  await fs.mkdir(path.dirname(skillPath), { recursive: true });
  await fs.writeFile(cliBinary, `#!/bin/sh\ncat <<'HELP'\n${JSON.stringify(help)}\nHELP\n`);
  await fs.chmod(cliBinary, 0o755);
  await fs.writeFile(skillPath, "Supported commands include `fleet-list`, `sync`, and `annotations watch`; availability follows the installed CLI schema.\n");

  assert.deepEqual(await verifyTightbeamSkillDescribesCli(cliBinary, skillSourceDir), commandNames);
  await fs.writeFile(skillPath, "Supported commands include `fleet-list` and `annotations watch`; availability follows the installed CLI schema.\n");
  await assert.rejects(
    verifyTightbeamSkillDescribesCli(cliBinary, skillSourceDir),
    /tightbeam_skill_cli_command_coverage_mismatch:sync/,
  );
});

test("the canonical skill covers the real CLI command inventory", async (t) => {
  const commandSource = await fs.readFile(path.join(repository, "packages/cli/src/command.rs"), "utf8");
  const helpSource = await fs.readFile(path.join(repository, "packages/cli/src/help.rs"), "utf8");
  const allCommands = commandSource.match(/pub const ALL: \[Self; \d+\] = \[([\s\S]*?)\n\s*\];/);
  const commandNames = commandSource.match(/pub const fn name\(self\)\s*->\s*&'static str\s*\{\s*match self \{([\s\S]*?)\n\s*\}\n\s*\}/);
  const annotationActions = helpSource.match(/fn annotation_actions\(\)\s*->\s*&'static\s*\[&'static\s+str\]\s*\{\s*&\[([\s\S]*?)\]\s*\}/);
  assert.ok(allCommands, "CLI Command::ALL inventory must remain readable");
  assert.ok(commandNames, "CLI command names must remain readable");
  assert.ok(annotationActions, "CLI annotation actions must remain readable");

  const namesByVariant = new Map(
    [...commandNames[1].matchAll(/Self::([A-Za-z]+)\s*=>\s*"([^"]+)"/g)]
      .map(([, variant, name]) => [variant, name]),
  );
  const variants = [...allCommands[1].matchAll(/Self::([A-Za-z]+)/g)].map(([, variant]) => variant);
  const commandInventory = variants.map((variant) => namesByVariant.get(variant));
  const annotationNames = [...annotationActions[1].matchAll(/"([^"]+)"/g)]
    .map(([, action]) => `annotations ${action}`);
  assert.ok(commandInventory.every((name) => name), "every CLI help command must have a name");

  const root = await temporary(t);
  const cliBinary = path.join(root, "surf-ace");
  const help = {
    ok: true,
    result: { commands: [...commandInventory, ...annotationNames].map((name) => ({ name })) },
  };
  await fs.writeFile(cliBinary, `#!/bin/sh\ncat <<'HELP'\n${JSON.stringify(help)}\nHELP\n`);
  await fs.chmod(cliBinary, 0o755);

  assert.deepEqual(
    await verifyTightbeamSkillDescribesCli(cliBinary, repository),
    [...commandInventory, ...annotationNames],
  );
});

test("v0.2.8 packages the skill from the tooling identity, not the product checkout", async (t) => {
  const outputDir = await temporary(t);
  const toolingSkillDir = await temporary(t);
  const productSkillDir = await temporary(t);
  const skillRelativePath = "integrations/tightbeam/skills/surf-ace/SKILL.md";
  const toolingSkillPath = path.join(toolingSkillDir, skillRelativePath);
  const productSkillPath = path.join(productSkillDir, skillRelativePath);
  await fs.mkdir(path.dirname(toolingSkillPath), { recursive: true });
  await fs.mkdir(path.dirname(productSkillPath), { recursive: true });
  const toolingBytes = await fs.readFile(path.join(repository, skillRelativePath));
  const productBytes = Buffer.from("stale product-checkout skill bytes\n");
  await fs.writeFile(toolingSkillPath, toolingBytes);
  await fs.writeFile(productSkillPath, productBytes);

  await copyTightbeamSkillAsset(toolingSkillDir, outputDir);
  const verified = await verifyTightbeamSkillAsset(toolingSkillDir, outputDir);
  assert.equal(verified.filename, TIGHTBEAM_SKILL_ASSET);
  assert.equal(verified.sha256, createHash("sha256").update(toolingBytes).digest("hex"));
  assert.deepEqual(await fs.readFile(path.join(outputDir, TIGHTBEAM_SKILL_ASSET)), toolingBytes);
  assert.notDeepEqual(toolingBytes, productBytes);

  const builder = await fs.readFile(path.join(repository, "scripts/release/build-tightbeam-release.mjs"), "utf8");
  assert.match(builder, /skillSourceDir = toolingRoot/);
  assert.match(builder, /copyTightbeamSkillAsset\(skillSourceDir, output\)/);
  assert.match(builder, /skillSourceDir: toolingRoot/);
  assert.match(builder, /verifyTightbeamSkillAsset\(skillSourceDir, output\)/);
});

test("Tightbeam manifest inventory follows only Electron production dependencies", async () => {
  const inventory = await workspaceProductionInventory(path.join(repository, "pnpm-lock.yaml"), "packages/electron");
  const names = new Set(inventory.map(({ name }) => name));
  for (const name of ["bonjour-service", "linkedom", "pdfjs-dist", "ws"]) assert.ok(names.has(name));
  for (const name of ["electron", "electron-builder", "esbuild", "typescript"]) assert.equal(names.has(name), false);
  assert.ok(inventory.every(({ integrity }) => integrity.startsWith("sha512-")));
});

test("Tightbeam Linux stage contains only the standalone CLI, callable server closure, schemas, and lifecycle docs", async (t) => {
  const root = await temporary(t);
  const source = path.join(root, "source");
  const stage = path.join(root, "stage");
  const target = "x86_64-unknown-linux-gnu";
  const files = {
    [`packages/cli/target/${target}/release/surf-ace`]: "rust-cli",
    "packages/electron/dist/central-server.cjs": "module.exports={startCentralServer(){}};",
    "packages/electron/dist/schema.json": "{}\n",
    "packages/allocator/sql/001_allocator.sql": "-- schema\n",
    "packages/allocator/sql/002_fleet_panes.sql": "-- migration\n",
    "packages/allocator/sql/003_annotation_journal.sql": "-- annotation migration\n",
    "packages/allocator/sql/004_pane_label_reuse.sql": "-- pane generation migration\n",
    "packages/allocator/sql/005_window_label_reuse.sql": "-- window generation migration\n",
    "packages/allocator/sql/006_disable_window_label_reuse.sql": "-- window reuse operator disable\n",
    "packages/allocator/sql/007_registration_projection.sql": "-- registration inventory migration\n",
  };
  for (const [relative, contents] of Object.entries(files)) {
    const file = path.join(source, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, contents);
  }

  await assembleTightbeamLinuxStage({ sourceDir: source, stageDir: stage, target });
  const actual = [];
  async function walk(directory, relative = "") {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const child = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) await walk(path.join(directory, entry.name), child);
      else actual.push(child);
    }
  }
  await walk(stage);
  assert.deepEqual(actual.sort(), [...TIGHTBEAM_LINUX_SERVER_FILES].sort());
  assert.deepEqual(TIGHTBEAM_LINUX_RUNTIME_FILES, TIGHTBEAM_LINUX_SERVER_FILES);
  const paneGenerationMigration = path.join(stage, "schemas/allocator/004_pane_label_reuse.sql");
  const paneGenerationBytes = await fs.readFile(path.join(source, "packages/allocator/sql/004_pane_label_reuse.sql"));
  assert.deepEqual(await fs.readFile(paneGenerationMigration), paneGenerationBytes);
  const windowGenerationMigration = path.join(stage, "schemas/allocator/005_window_label_reuse.sql");
  const windowGenerationBytes = await fs.readFile(path.join(source, "packages/allocator/sql/005_window_label_reuse.sql"));
  assert.deepEqual(await fs.readFile(windowGenerationMigration), windowGenerationBytes);
  assert.deepEqual(
    await fs.readFile(path.join(stage, "schemas/allocator/006_disable_window_label_reuse.sql")),
    await fs.readFile(path.join(source, "packages/allocator/sql/006_disable_window_label_reuse.sql")),
  );
  const guide = await fs.readFile(path.join(stage, "README.md"), "utf8");
  assert.match(guide, /startCentralServer\(config, name\)/);
  assert.match(guide, /await service\.close\(\)/);
  assert.match(guide, /already-provisioned PostgreSQL (?:16 )?custody/);
  assert.match(guide, /003_annotation_journal\.sql/);
  assert.match(guide, /004_pane_label_reuse\.sql/);
  assert.match(guide, /005_window_label_reuse\.sql/);
  assert.match(guide, /foreground launcher/);
  assert.match(guide, /does not install or enable a service/);
  assert.doesNotMatch(actual.join("\n"), /surf-ace-runtime|controller\/dist\/main\.js/);
  const unit = await fs.readFile(path.join(stage, "service/surf-ace-server@.service"), "utf8");
  assert.match(unit, /Type=notify/);
  assert.match(unit, /Restart=on-failure/);
  assert.match(unit, /KillSignal=SIGTERM/);
  assert.match(unit, /TimeoutStopSec=30s/);
  assert.match(unit, /^Environment=SURF_ACE_CLIENT_DIAGNOSTIC_LOG=\/run\/surf-ace-server\/client-flight-recorder\.log$/m);
  const operations = await fs.readFile(path.join(stage, "docs/OPERATIONS.md"), "utf8");
  assert.match(operations, /pg_dump --format=custom/);
  assert.match(operations, /pg_restore --clean --if-exists --exit-on-error/);
  assert.match(operations, /discard-staging-and-retain-original/);

  await fs.rm(paneGenerationMigration);
  await assert.rejects(verifyTightbeamLinuxStage(stage), /tightbeam_linux_runtime_closure_mismatch/);
  await fs.writeFile(paneGenerationMigration, paneGenerationBytes);
  await verifyTightbeamLinuxStage(stage);
  await fs.rm(windowGenerationMigration);
  await assert.rejects(verifyTightbeamLinuxStage(stage), /tightbeam_linux_runtime_closure_mismatch/);
  await fs.writeFile(windowGenerationMigration, windowGenerationBytes);
  await verifyTightbeamLinuxStage(stage);

  await fs.chmod(path.join(stage, "bin/surf-ace"), 0o644);
  await assert.rejects(verifyTightbeamLinuxStage(stage), /tightbeam_linux_runtime_cli_not_executable/);
  await fs.chmod(path.join(stage, "bin/surf-ace"), 0o755);
  await fs.chmod(path.join(stage, "bin/surf-ace-server"), 0o644);
  await assert.rejects(verifyTightbeamLinuxStage(stage), /tightbeam_linux_server_launcher_not_executable/);
  await fs.chmod(path.join(stage, "bin/surf-ace-server"), 0o755);

  await fs.appendFile(path.join(stage, "service/surf-ace-server@.service"), "ExecStartPre=/usr/bin/pg_restore --dbname prod backup.dump\n");
  await assert.rejects(verifyTightbeamLinuxStage(stage), /tightbeam_linux_unit_performs_provisioning/);
  await fs.copyFile(path.join(repository, "scripts/release/templates/surf-ace-server@.service"), path.join(stage, "service/surf-ace-server@.service"));

  await fs.writeFile(path.join(stage, "surf-ace-runtime"), "obsolete daemon launcher\n");
  await assert.rejects(verifyTightbeamLinuxStage(stage), /tightbeam_linux_runtime_closure_mismatch/);
});

function validTightbeamServerConfig(overrides = {}) {
  return {
    custody: {
      expectedClusterSystemId: "7410123456789012345",
      fleetId: "fleet-release-smoke",
      primaryUrl: "postgresql://allocator_writer:fixture-password@127.0.0.1:5432/postgres",
      recoveryUrl: "postgresql://allocator_recovery:fixture-password@127.0.0.1:5432/postgres",
      witnessApplicationName: "surf_ace_witness",
      witnessPhysicalSlot: "surf_ace_smoke_witness_slot",
      witnessServerId: "witness-smoke",
      witnessUrl: "postgresql://allocator_witness:fixture-password@127.0.0.1:5433/postgres",
    },
    hostLockPath: "/var/run/surf-ace-server/controller.lock",
    listenHost: "127.0.0.1",
    listenPort: 19001,
    name: "Surf Ace test server",
    ...overrides,
  };
}

test("Tightbeam foreground launcher validates exact PG16 config and WebSocket health safely", async (t) => {
  const root = await temporary(t);
  const configPath = path.join(root, "server.json");
  await fs.writeFile(configPath, `${JSON.stringify(validTightbeamServerConfig())}\n`, { mode: 0o600 });
  await fs.chmod(configPath, 0o600);
  assert.deepEqual(tightbeamServerLauncher.validateServerConfig(validTightbeamServerConfig()), validTightbeamServerConfig());
  assert.deepEqual(await tightbeamServerLauncher.readServerConfig(configPath), validTightbeamServerConfig());
  assert.throws(() => tightbeamServerLauncher.validateServerConfig(validTightbeamServerConfig({ listenPort: 0 })), /server_config_listen_port_invalid/);
  assert.throws(() => tightbeamServerLauncher.validateServerConfig(validTightbeamServerConfig({ listenPort: 65536 })), /server_config_listen_port_invalid/);
  assert.throws(() => tightbeamServerLauncher.validateServerConfig(validTightbeamServerConfig({ listenHost: "http://127.0.0.1" })), /server_config_listen_host_invalid/);
  assert.throws(() => tightbeamServerLauncher.validateServerConfig(validTightbeamServerConfig({ unexpected: true })), /server_config_shape_invalid/);
  assert.throws(() => tightbeamServerLauncher.validateServerConfig(validTightbeamServerConfig({
    custody: { ...validTightbeamServerConfig().custody, witnessApplicationName: "wrong" },
  })), /server_config_custody_shape_invalid|server_config_witness_application_invalid/);
  assert.throws(() => tightbeamServerLauncher.healthUrl("ws://user:secret@127.0.0.1:19001/ws"), /health_endpoint_invalid/);
  assert.throws(() => tightbeamServerLauncher.healthUrl("ws://127.0.0.1:19001/not-ws"), /health_endpoint_invalid/);
  assert.throws(() => tightbeamServerLauncher.healthUrl("ws://127.0.0.1:19001/"), /health_endpoint_invalid/);
  assert.equal(tightbeamServerLauncher.healthUrl("ws://127.0.0.1:19001/ws").pathname, "/ws");
  if (process.platform === "linux") {
    await fs.chmod(configPath, 0o644);
    await assert.rejects(tightbeamServerLauncher.readServerConfig(configPath), /server_config_permissions_too_open/);
    await fs.chmod(configPath, 0o600);
  }

  const healthServer = new WebSocketServer({ host: "127.0.0.1", path: "/ws", port: 0 });
  let acceptTopology = true;
  let registrationReady = true;
  await new Promise((resolve, reject) => {
    healthServer.once("error", reject);
    healthServer.once("listening", resolve);
  });
  healthServer.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const request = JSON.parse(raw.toString());
      socket.send(JSON.stringify({
        id: request.id,
        op: request.op,
        type: "response",
        v: 1,
        ok: acceptTopology,
        ...(acceptTopology
          ? { payload: { clients: [], registrationReady } }
          : { error: { code: "registry_unavailable", message: "registry unavailable" } }),
      }));
    });
  });
  const address = healthServer.address();
  const endpoint = `ws://127.0.0.1:${address.port}/ws`;
  try {
    assert.deepEqual(await tightbeamServerLauncher.checkHealth(endpoint), {
      endpoint: `ws://127.0.0.1:${address.port}`,
      status: "healthy",
      transport: "fleet.topology",
    });
    for (const readiness of [false, undefined]) {
      registrationReady = readiness;
      await assert.rejects(tightbeamServerLauncher.checkHealth(endpoint), /registration_writer_unavailable/);
    }
    registrationReady = true;
    assert.equal((await tightbeamServerLauncher.checkHealth(endpoint)).status, "healthy");
    acceptTopology = false;
    await assert.rejects(tightbeamServerLauncher.checkHealth(endpoint), /health_fleet_topology_rejected:registry_unavailable/);
    await assert.rejects(
      tightbeamServerLauncher.checkHealth(`ws://127.0.0.2:${address.port}/ws`),
      /health_websocket_connect_failed|health_websocket_closed_before_open|health_websocket_connect_timeout/,
    );
    await assert.rejects(
      tightbeamServerLauncher.checkHealth(`ws://127.0.0.1:${address.port + 1}/ws`),
      /health_websocket_connect_failed|health_websocket_closed_before_open|health_websocket_connect_timeout/,
    );
  } finally {
    await new Promise((resolve, reject) => healthServer.close((error) => error ? reject(error) : resolve()));
  }
  await assert.rejects(tightbeamServerLauncher.checkHealth(endpoint), /health_websocket_connect_failed|health_websocket_closed_before_open/);
});

test("Tightbeam foreground output admits lifecycle readiness and rejects unexpected output", () => {
  assert.deepEqual(tightbeamServerLauncher.parseForegroundOutputLine(JSON.stringify({
    endpoint: "ws://127.0.0.1:59625/ws", event: "ready", host: "127.0.0.1", pid: 1234, port: 59625,
  })), {
    event: { endpoint: "ws://127.0.0.1:59625/ws", event: "ready", host: "127.0.0.1", pid: 1234, port: 59625 },
    kind: "lifecycle",
  });
  assert.throws(() => tightbeamServerLauncher.parseForegroundOutputLine("unstructured unexpected output"), /server_output_line_invalid/);
  assert.throws(() => tightbeamServerLauncher.parseForegroundOutputLine(JSON.stringify({ event: "unknown" })), /server_output_line_invalid/);
  assert.throws(
    () => tightbeamServerLauncher.parseForegroundOutputLine("unstructured unexpected output"),
    (error) => error.publicCode === "server_output_line_invalid" && error.outputIssue === "not_json_or_server_diagnostic",
  );
  assert.throws(
    () => tightbeamServerLauncher.parseForegroundOutputLine(JSON.stringify({ event: "unknown" })),
    (error) => error.publicCode === "server_output_line_invalid" && error.outputIssue === "lifecycle_event_unexpected",
  );
});

test("Tightbeam launcher reports bounded shutdown location without exposing error messages", () => {
  const error = new Error("postgresql://user:secret@host/database");
  error.code = "57P01";
  error.stack = `Error: postgresql://user:secret@host/database\n    at Custody.release (server.js:123:4)\n    at async close (central-server.js:45:2)`;
  const diagnostic = tightbeamServerLauncher.shutdownFailureDiagnostic(error);
  assert.deepEqual(diagnostic, {
    event: "shutdown_error",
    name: "Error",
    code: "57P01",
    causeCode: null,
    frames: ["at Custody.release (server.js:123:4)", "at async close (central-server.js:45:2)"],
  });
  assert.doesNotMatch(JSON.stringify(diagnostic), /secret/);
});

test("Tightbeam startup retains only an allowlisted cause code", async (t) => {
  const root = await temporary(t);
  const modulePath = path.join(root, "central-server.cjs");
  await fs.writeFile(modulePath, `
    module.exports = { startCentralServer: async () => {
      const error = new TypeError("postgresql://user:secret@host/database");
      error.code = "ERR_INVALID_URL";
      throw error;
    } };
  `);
  await assert.rejects(
    tightbeamServerLauncher.startForeground(validTightbeamServerConfig(), { serverModulePath: modulePath }),
    (error) => {
      assert.equal(error.publicCode, "server_start_failed");
      const diagnostic = tightbeamServerLauncher.startupCauseDiagnostic(error.cause);
      assert.deepEqual(diagnostic, { name: "TypeError", causeCode: "ERR_INVALID_URL" });
      assert.doesNotMatch(JSON.stringify(diagnostic), /secret|postgresql/);
      return true;
    },
  );
});

test("Tightbeam foreground lifecycle holds and releases its server on SIGTERM without logging custody URLs", async (t) => {
  const root = await temporary(t);
  const modulePath = path.join(root, "central-server.cjs");
  const markerPath = path.join(root, "closed.marker");
  await fs.writeFile(modulePath, `
    const fs = require("node:fs");
    module.exports = { startCentralServer: async () => ({
      server: { address: { host: "127.0.0.1", port: 19001, url: "ws://127.0.0.1:19001" } },
      health: {
        snapshot: () => ({ status: "healthy", endpoint: "ws://registry.local/ws" }),
        subscribe: (listener) => { listener({ status: "healthy", endpoint: "ws://registry.local/ws" }); return () => {}; },
      },
      close: async () => fs.writeFileSync(${JSON.stringify(markerPath)}, "closed\\n"),
    }) };
  `);
  const signals = new EventEmitter();
  const lines = [];
  let readyResolve;
  const ready = new Promise((resolve) => { readyResolve = resolve; });
  const running = tightbeamServerLauncher.startForeground(validTightbeamServerConfig(), {
    serverModulePath: modulePath,
    signalSource: signals,
    write(line) {
      lines.push(JSON.parse(line));
      if (lines.at(-1).event === "ready") readyResolve();
    },
  });
  await ready;
  assert.equal(lines[0].port, 80);
  signals.emit("SIGTERM");
  assert.deepEqual(await running, { endpoint: "ws://registry.local/ws", status: "stopped" });
  assert.deepEqual(lines.map(({ event }) => event), ["ready", "stopped"]);
  assert.equal(await fs.readFile(markerPath, "utf8"), "closed\n");
  assert.doesNotMatch(JSON.stringify(lines), /fixture-password/);
});

test("Tightbeam Linux and macOS CLI packages carry the same fleet discovery guidance", async (t) => {
  const root = await temporary(t);
  const binary = path.join(root, "surf-ace");
  await fs.writeFile(binary, "offline fixture binary\n");
  const guides = [];
  for (const platform of ["Linux x86_64", "macOS arm64"]) {
    const stage = path.join(root, `cli-stage-${platform.replaceAll(" ", "-")}`);
    await assembleTightbeamCliStage({ binary, stageDir: stage, platform });
    const verified = await verifyTightbeamCliStage(stage);
    assert.deepEqual(verified.files, [...TIGHTBEAM_CLI_FILES].sort());
    const guide = await fs.readFile(path.join(stage, "README.md"), "utf8");
    assert.match(guide, /does not start a\s+server or provision PostgreSQL/);
    assert.match(guide, /--state-root/);
    assert.match(guide, /--registry .*fleet-list/);
    assert.match(guide, /registered inventory only/);
    assert.match(guide, /the registry snapshot includes\s+configured direct endpoints and leases/);
    assert.match(guide, /do not\s+prove reachability or live health/);
    assert.match(guide, /Bonjour\/DNS-SD steps to discover and resolve/);
    assert.match(guide, /directly to that client/);
    assert.match(guide, /does not infer one from\s+configuration or environment variables/);
    guides.push(guide.replace(`# Surf Ace standalone ${platform} CLI`, "# Surf Ace standalone PLATFORM CLI"));
    await fs.chmod(path.join(stage, "bin/surf-ace"), 0o644);
    await assert.rejects(verifyTightbeamCliStage(stage), /tightbeam_cli_not_executable/);
    await fs.chmod(path.join(stage, "bin/surf-ace"), 0o755);
    await fs.writeFile(path.join(stage, "server.cjs"), "must not ship\n");
    await assert.rejects(verifyTightbeamCliStage(stage), /tightbeam_cli_runtime_closure_mismatch/);
  }
  assert.equal(guides[0], guides[1]);
});

test("fleet-list discovery is the first client-selection step in the shipped skill and public docs", async () => {
  const skill = await fs.readFile(path.join(repository, "integrations/tightbeam/skills/surf-ace/SKILL.md"), "utf8");
  const selectionStart = skill.indexOf("## Discover registered clients, then select a client");
  const endpointStart = skill.indexOf("## Select a client and endpoint");
  assert.ok(selectionStart >= 0 && endpointStart > selectionStart);
  assert.match(skill, /--registry "ws:\/\/<registry-host>:<port>" fleet-list/);

  for (const file of ["README.md", "packages/cli/README.md"]) {
    const readme = await fs.readFile(path.join(repository, file), "utf8");
    assert.match(readme, /--registry[\s\S]{0,120}fleet-list/);
    assert.match(readme, /fleet-list/);
    assert.doesNotMatch(readme, environmentSpecificReference);
  }
});

function semanticPhase(sourceCommit, overrides = {}) {
  const phase = {
    allocatorAfterRegistration: {
      allocatorId: "allocator-owned", assignmentCount: 1, nextOrdinalFence: 7, primaryHeadSeq: 4, stateVersion: 1,
    },
    allocatorBeforeRegistration: {
      allocatorId: "allocator-owned", assignmentCount: 1, nextOrdinalFence: 7, primaryHeadSeq: 4, stateVersion: 1,
    },
    allocatorFence: 7,
    allocatorHeadSeq: 4,
    allocatorIdentity: "allocator-owned",
    allocatorStateVersion: 1,
    clientIdentity: "0123abcd",
    commandRoute: "direct-client-websocket",
    controllerIdentity: "controller-stable",
    currentContentRecord: null,
    databaseIdentity: "database-owned",
    directClientEndpoint: "ws://127.0.0.1:19001/ws",
    loss: null,
    registrationIdentity: `0123abcd${"a".repeat(56)}`,
    registryEndpoint: "ws://127.0.0.1:19002/ws",
    registryRegistration: {
      panes: [{ paneId: "1", paneLabel: 1 }],
      surfaceId: "sf_1",
      windowLabel: "a",
    },
    resetCount: 0,
    resetEvidence: { databaseIdentity: "database-owned", priorDatabaseIdentity: null },
    semanticState: {
      content: { seed: { contentId: "seed" } },
      history: { "pane:sf_1:1": ["seed"] },
      labels: { pane1: 1, surface: "a" },
      panes: [1, 2],
      tombstones: ["pane-old"],
    },
    sequence: 12,
    surfaceId: "sf_1",
    sourceCommit,
    ...overrides,
  };
  const records = Object.keys(phase.semanticState.content).map((contentId, index) => ({
    payload: { contentId },
    recordClass: "content",
    recordId: `record-${contentId}`,
    sequence: index + 1,
  }));
  if (!("allocatorAfterRegistration" in overrides)) {
    phase.allocatorAfterRegistration = {
      ...phase.allocatorAfterRegistration,
      allocatorId: phase.allocatorIdentity,
      nextOrdinalFence: phase.allocatorFence,
      primaryHeadSeq: phase.allocatorHeadSeq,
      stateVersion: phase.allocatorStateVersion,
    };
  }
  if (!("allocatorBeforeRegistration" in overrides)) {
    phase.allocatorBeforeRegistration = structuredClone(phase.allocatorAfterRegistration);
  }
  phase.readEvidence ??= [{
    captureOutput: {
      result: { contentId: records.at(-1)?.payload?.contentId ?? null, contentType: "html", paneId: 1, revision: 1 },
    },
    output: {
      controllerInstanceId: phase.controllerIdentity,
      result: {
        cacheStatus: "current",
        consumableLoss: null,
        currentContentRecord: records.at(-1) ?? null,
        records,
        scopeId: "pane:sf_1:1",
      },
    },
    endpoint: phase.directClientEndpoint,
    paneId: 1,
    scopeId: "pane:sf_1:1",
    surfaceId: phase.surfaceId,
  }];
  phase.readControllerIdentities ??= [phase.controllerIdentity];
  return phase;
}

function postgresRecoveryFixture(candidateContentId = "write-candidate-1", overrides = {}) {
  const lifecycleCheck = (phase, delta) => ({
    appendedRevisionHeads: delta,
    custodyRevisionDelta: delta,
    journalHeadUnchanged: true,
    leaseGenerationDelta: delta,
    ok: true,
    phase,
    semanticProjectionUnchanged: true,
  });
  return {
    backup: { bytes: 4096, format: "custom", listSha256: "b".repeat(64), sha256: "a".repeat(64) },
    rollback: {
      originalProjectionAfterStageSha256: "c".repeat(64),
      originalProjectionBeforeStageSha256: "c".repeat(64),
      strategy: "discard-staging-and-retain-original",
      verified: true,
    },
    schema: { has_fleets: true, has_journal: true, has_journal_validator: true, has_read_state: true },
    sourceDatabaseIdentity: "database-owned",
    stagedDatabaseIdentity: "staging-owned",
    stagedProjectionAfterServiceSha256: "e".repeat(64),
    stagedProjectionBeforeServiceSha256: "d".repeat(64),
    stagedLifecycleEvidence: {
      checks: {
        completeCycle: lifecycleCheck("completed", 2),
        healthRead: { afterProjectionSha256: "e".repeat(64), beforeProjectionSha256: "e".repeat(64), ok: true },
        serviceRelease: lifecycleCheck("released", 1),
        serviceStart: lifecycleCheck("active", 1),
      },
      path: "fixture/staged-server-lifecycle.json",
      sha256: "f".repeat(64),
    },
    clientObservation: {
      endpoint: "ws://127.0.0.1:19001/ws",
      paneId: 1,
      route: "packaged-cli-direct-client",
      surfaceId: "sf_1",
    },
    stagedServer: {
      health: { status: "healthy", transport: "fleet.topology" },
      lifecycle: { exitCode: 0, stopped: { signal: "SIGTERM", status: "clean" } },
    },
    ...overrides,
  };
}

function postgresRestartFixture(overrides = {}) {
  const lifecycle = (pid) => ({
    pidAfter: pid + 1,
    pidBefore: pid,
    startExitCode: 0,
    startStdout: "server started\n",
    stopExitCode: 0,
    stopStdout: "server stopped\n",
  });
  return {
    databaseIdentity: "database-owned",
    lifecycle: { primary: lifecycle(101), witness: lifecycle(201) },
    projectionAfterSha256: "e".repeat(64),
    projectionBeforeSha256: "e".repeat(64),
    registryHealth: { event: "health", status: "healthy", transport: "fleet.topology" },
    status: "verified",
    witnessSynchronized: true,
    ...overrides,
  };
}







test("Tightbeam PG restart continuity is part of candidate fresh-install smoke only", async () => {
  const repository = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
  const fixture = await fs.readFile(path.join(repository, "scripts/release/tightbeam-state-smoke-fixture.ts"), "utf8");
  const main = fixture.slice(fixture.indexOf("async function main()"));
  assert.match(main, /await freshInstallMain\(options\)/);
  assert.doesNotMatch(fixture, /registryStopBeforePostgresRestart|async function runPhase/);
  assert.match(fixture, /const postgresRestart = await restartPostgresCluster\(cluster, allocatorProjectionAfterRegistryShutdown\)/);
  assert.match(fixture, /fresh-install-registry-after-restart/);
});

test("Tightbeam fresh install separates expected registry lease release from PostgreSQL restart continuity", async () => {
  const repository = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
  const fixture = await fs.readFile(path.join(repository, "scripts/release/tightbeam-state-smoke-fixture.ts"), "utf8");
  const smoke = await fs.readFile(path.join(repository, "scripts/release/smoke-tightbeam-release.mjs"), "utf8");
  const freshInstall = fixture.slice(
    fixture.indexOf("async function freshInstallMain("),
    fixture.indexOf("async function main()"),
  );
  const projectionBeforeStop = freshInstall.indexOf("const allocatorProjectionBeforeRestart = await allocatorDatabaseProjection(cluster.adminUrl, cluster.config.fleetId);");
  const stop = freshInstall.indexOf("const registryShutdownBeforeRestart = await registryProcess.stop();");
  const projectionAfterStop = freshInstall.indexOf("const allocatorProjectionAfterRegistryShutdown = await allocatorDatabaseProjection(cluster.adminUrl, cluster.config.fleetId);");
  const releaseContinuity = freshInstall.indexOf("const registryShutdownContinuity = verifyAllocatorServiceLifecycle(");
  const restart = freshInstall.indexOf("const postgresRestart = await restartPostgresCluster(cluster, allocatorProjectionAfterRegistryShutdown);");
  const start = freshInstall.indexOf('"fresh-install-registry-after-restart"');
  assert.ok(projectionBeforeStop >= 0 && projectionBeforeStop < stop && stop < projectionAfterStop &&
    projectionAfterStop < releaseContinuity && releaseContinuity < restart && restart < start);
  assert.match(freshInstall, /if \(!registryShutdownContinuity\.ok\)\s*\{\s*throw new Error\(`fresh_install_registry_shutdown_semantics_changed:/);
  assert.match(freshInstall, /verifyAllocatorServiceLifecycle\(\s*allocatorProjectionBeforeRestart,\s*allocatorProjectionAfterRegistryShutdown,\s*"released",\s*\)/);
  assert.doesNotMatch(freshInstall, /allocatorProjectionBeforeRestart\.projectionSha256\s*!==\s*postgresRestart\.projectionBeforeSha256/);
  assert.match(fixture, /async function restartPostgresCluster\(\s*cluster: Cluster,\s*expectedProjectionBefore\?: Awaited<ReturnType<typeof allocatorDatabaseProjection>>,\s*\)/);
  assert.match(fixture, /const projectionBefore = expectedProjectionBefore \?\? await allocatorDatabaseProjection\(cluster\.adminUrl, cluster\.config\.fleetId\)/);
  assert.match(smoke, /const registryShutdown = restart\.registryShutdown/);
  assert.match(smoke, /registryShutdown\.releasedProjectionSha256 !== restart\.projectionBeforeSha256/);
  assert.match(smoke, /registryShutdown\.continuity\?\.semanticProjectionUnchanged !== true/);
});

test("Tightbeam registered direct targets bind client, surface, and valid pane IDs rather than display labels", async () => {
  const { matchesRegisteredDirectTarget } = await import("./smoke-lib.mjs");
  assert.equal(typeof matchesRegisteredDirectTarget, "function");
  const registration = {
    client: { clientId: "client-expected" },
    surface: {
      panes: [{ paneId: 99, paneLabel: 99 }],
      surfaceId: "sf_expected",
      windowLabel: "a",
    },
  };
  const directSurface = {
    surfaceId: "sf_expected",
    topology: { panes: [{ paneId: 1, paneLabel: 1 }, { paneId: 4, paneLabel: 2 }] },
    windowLabel: "b",
  };

  assert.equal(matchesRegisteredDirectTarget("client-expected", registration, directSurface), true,
    "the client's direct pane IDs and exact registered surface remain authoritative when display labels lag");
  assert.equal(matchesRegisteredDirectTarget("other-client", registration, directSurface), false);
  assert.equal(matchesRegisteredDirectTarget("client-expected", registration, { ...directSurface, surfaceId: "sf_wrong" }), false);
  assert.equal(matchesRegisteredDirectTarget("client-expected", registration, {
    ...directSurface, topology: { panes: [{ paneId: 0 }, { paneId: 1 }] },
  }), false);
  assert.equal(matchesRegisteredDirectTarget("client-expected", registration, {
    ...directSurface, topology: { panes: [{ paneId: 1 }, { paneId: 1 }] },
  }), false);
});

test("Tightbeam PG backup validation parses pg_restore schema and table tokens", async () => {
  const { hasRequiredAllocatorBackupObjects } = await import("./smoke-lib.mjs");
  assert.equal(typeof hasRequiredAllocatorBackupObjects, "function");
  const complete = [
    "222; 1259 16527 TABLE surf_ace_allocator custody_journal surf_ace_allocator_owner",
    "218; 1259 16437 TABLE surf_ace_allocator fleets surf_ace_allocator_owner",
    "3992; 0 16527 TABLE DATA surf_ace_allocator custody_journal surf_ace_allocator_owner",
    "3988; 0 16437 TABLE DATA surf_ace_allocator fleets surf_ace_allocator_owner",
  ].join("\n");
  assert.equal(hasRequiredAllocatorBackupObjects(complete), true);
  const missingFleets = [
    "222; 1259 16527 TABLE surf_ace_allocator custody_journal surf_ace_allocator_owner",
    "3992; 0 16527 TABLE DATA surf_ace_allocator custody_journal surf_ace_allocator_owner",
  ].join("\n");
  assert.equal(hasRequiredAllocatorBackupObjects(missingFleets), false);
  assert.equal(hasRequiredAllocatorBackupObjects(complete.replaceAll("surf_ace_allocator", "wrong_schema")), false);
});

test("Tightbeam staged restore preserves the packaged server custody config envelope", async () => {
  const repository = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
  const fixture = await fs.readFile(path.join(repository, "scripts/release/tightbeam-state-smoke-fixture.ts"), "utf8");
  assert.match(fixture, /const serverConfig = \{\s* custody: stage\.config,/);
  assert.doesNotMatch(fixture, /const serverConfig = \{\s*\.\.\.stage\.config,/);
});

test("Tightbeam staged server allows only append-only writer lease bookkeeping", async () => {
  const { verifyAllocatorServiceLifecycle } = await import("./smoke-lib.mjs");
  assert.equal(typeof verifyAllocatorServiceLifecycle, "function");
  const beforeFleet = {
    accepted_generation_id: "gen-1", allocator_id: "alloc-smoke", custody_revision: 5,
    fleet_id: "fleet-smoke", head_hash: "head-3", head_seq: 3, last_commit_at: "before",
    lease_backend_pid: 111, lease_generation: 4, lease_id: "lease_old", lease_mode: "writer",
    lifecycle: "active", next_ordinal_fence: 2, state_version: 1,
  };
  const before = { databaseIdentity: "db-stage", tables: {
    allocation_transactions: [{ transaction_id: "tx-1", status: "committed" }],
    assignments: [{ surface_id: "sf_one", ordinal: 1, window_label: "a" }],
    authority_owners: [{ authority_id: "auth-one", owner_anchor_id: "owner-one" }],
    custody_journal: [{ head_seq: 3, head_hash: "head-3", event: { type: "allocation" } }],
    custody_revision_heads: [
      { custody_revision: 4, head_seq: 3, head_hash: "head-3" },
      { custody_revision: 5, head_seq: 3, head_hash: "head-3" },
    ],
    fleet_tombstones: [{ fleet_id: "fleet-smoke", first_allocator_id: "alloc-smoke" }],
    fleets: [beforeFleet],
    restore_generations: [],
  } };
  const acquiredFleet = {
    ...beforeFleet, custody_revision: 6, last_commit_at: "acquired", lease_backend_pid: 222,
    lease_generation: 5, lease_id: "lease_new", lease_mode: "writer",
  };
  const active = { ...before, tables: {
    ...before.tables,
    custody_revision_heads: [
      ...before.tables.custody_revision_heads,
      { custody_revision: 6, head_seq: 3, head_hash: "head-3" },
    ],
    fleets: [acquiredFleet],
  } };
  const releasedFleet = {
    ...acquiredFleet, custody_revision: 7, last_commit_at: "released", lease_backend_pid: null,
    lease_generation: 6, lease_id: null, lease_mode: null,
  };
  const released = { ...active, tables: {
    ...active.tables,
    custody_revision_heads: [
      ...active.tables.custody_revision_heads,
      { custody_revision: 7, head_seq: 3, head_hash: "head-3" },
    ],
    fleets: [releasedFleet],
  } };

  assert.equal(verifyAllocatorServiceLifecycle(before, active, "active").ok, true);
  assert.equal(verifyAllocatorServiceLifecycle(active, released, "released").ok, true);
  assert.equal(verifyAllocatorServiceLifecycle(before, released, "completed").ok, true);
  assert.equal(verifyAllocatorServiceLifecycle(before, { tables: {
    ...released.tables, assignments: [{ surface_id: "sf_wrong", ordinal: 1, window_label: "a" }],
  } }, "completed").ok, false);
  assert.equal(verifyAllocatorServiceLifecycle(before, { tables: {
    ...released.tables, custody_journal: [...released.tables.custody_journal, { head_seq: 4, head_hash: "head-4" }],
  } }, "completed").ok, false);
  assert.equal(verifyAllocatorServiceLifecycle(before, { tables: {
    ...released.tables, custody_revision_heads: released.tables.custody_revision_heads.slice(0, -1),
  } }, "completed").ok, false);
  assert.equal(verifyAllocatorServiceLifecycle(before, { tables: {
    ...released.tables, fleets: [{ ...releasedFleet, lease_id: "lease_still_active", lease_mode: "writer", lease_backend_pid: 222 }],
  } }, "completed").ok, false);
  assert.equal(verifyAllocatorServiceLifecycle(before, { ...active, tables: {
    ...active.tables, fleets: [{ ...acquiredFleet, custody_revision: 8 }],
  } }, "active").reason, "lease_revision_delta_invalid");
});

test("Tightbeam Linux acceptance uses packaged behavior, not transient acknowledgement helper fields", async () => {
  const repository = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
  const fixture = await fs.readFile(path.join(repository, "scripts/release/tightbeam-state-smoke-fixture.ts"), "utf8");
  const smoke = await fs.readFile(path.join(repository, "scripts/release/smoke-tightbeam-release.mjs"), "utf8");
  const shared = await fs.readFile(path.join(repository, "scripts/release/smoke-lib.mjs"), "utf8");
  assert.doesNotMatch(fixture, /readPackagedControllerState|acknowledgeObservedReads|acknowledgementOutbox|acknowledgedWriteIds|clientCursor|lastRetainedSequence|acknowledgementEvidence/);
  assert.doesNotMatch(smoke, /acknowledgement_state_not_current|acknowledgedWriteIds|outboxBeforeCount|outboxAfterCount|clientCursor|lastRetainedSequence/);
  assert.doesNotMatch(shared, /acknowledgementEvidenceForReads/);
  assert.match(fixture, /raw-cli-evidence\.ndjson/);
  assert.match(fixture, /raw-cli-progress\.ndjson/);
  assert.match(fixture, /annotation-journal-progress\.ndjson/);
  assert.match(fixture, /timeout: 120_000, killSignal: "SIGTERM"/);
  assert.ok(fixture.indexOf('phase: "started"') < fixture.indexOf('result = await command(binary, args, { timeout: 120_000'));
  assert.ok(fixture.indexOf('stage("watch_subscription"') < fixture.indexOf('socket = new WebSocket(registryEndpoint'));
  assert.match(fixture, /stage\("registry_websocket_open", \(\) => \{[\s\S]*?socket = new WebSocket\(registryEndpoint,[\s\S]*?return waitForWebSocketOpen\(socket, 10_000\)/);
  assert.match(fixture, /stage\("ack", \(\) => command\(cliBinary,/);
  assert.match(fixture, /stage\("retire", \(\) => command\(cliBinary,/);
  assert.match(fixture, /rawCliEvidenceSha256/);
  assert.match(fixture, /rawCliEvidenceBase64/);
  assert.match(fixture, /function summarizeFreshInstallPhase/);
  assert.match(fixture, /matchesFreshInstallCurrentContent\(firstRecord, contentId, surfaceId, paneId\)/);
  assert.match(fixture, /content: currentContentRecord/);
  assert.match(fixture, /const directList = await cli\(options\.cliBinary, cliStateRoot, "list", \{\}, app\.endpoint\)/);
  assert.match(fixture, /await cli\(options\.cliBinary, cliStateRoot, "push",/);
  assert.match(fixture, /pushOutput\.command !== "push" \|\| pushOutput\.ok !== true/);
  assert.match(fixture, /firstCapture\?\.contentId !== contentId/);
  assert.match(fixture, /const firstRead = await readVisiblePane\(app\.endpoint, surfaceId, paneId\)/);
  assert.match(fixture, /const afterWrongSurfaceRead = await readVisiblePane\(app\.endpoint, surfaceId, paneId\)/);
  assert.match(fixture, /rejectedWrongSurfacePush\(/);
  assert.match(fixture, /const registryShutdownBeforeRestart = await registryProcess\.stop\(\)/);
  assert.match(fixture, /const postgresRestart = await restartPostgresCluster\(cluster, allocatorProjectionAfterRegistryShutdown\)/);
  assert.match(fixture, /const registryStop = await registryProcess\.stop\(\)/);
  assert.match(smoke, /function requireLinuxFreshInstallRawCliCoverage/);
  assert.match(smoke, /matchesFreshInstallCurrentContent\(result\?\.currentContentRecord/);
  assert.match(fixture, /matchesRegisteredDirectTarget\(electronClientId, registration, firstVisible\)/);
  assert.match(fixture, /await verifyDisplayReady\(\)/);
  assert.doesNotMatch(fixture, /function semanticState\(/);
  assert.doesNotMatch(fixture, /runPhase\("(?:baseline|candidate|rollback)"/);
});

test("release smoke WebSocket open wait handles late observation and bounds a stuck handshake", async () => {
  const alreadyOpen = new EventEmitter();
  alreadyOpen.readyState = 1;
  await waitForWebSocketOpen(alreadyOpen, 5);

  const connecting = new EventEmitter();
  connecting.readyState = 0;
  connecting.terminate = () => { connecting.readyState = 3; };
  const opened = waitForWebSocketOpen(connecting, 50);
  connecting.readyState = 1;
  connecting.emit("open");
  await opened;

  const stalled = new EventEmitter();
  stalled.readyState = 0;
  let terminated = false;
  stalled.terminate = () => {
    terminated = true;
    stalled.readyState = 3;
    process.nextTick(() => {
      stalled.emit("error", new Error("WebSocket was closed before the connection was established"));
      stalled.emit("close");
    });
  };
  await assert.rejects(waitForWebSocketOpen(stalled, 5), /annotation_registry_websocket_open_timeout_10s/);
  assert.equal(terminated, true);
});

function rawCliEvidenceFixture(endpoint = "ws://127.0.0.1:19001/ws", stateRoot = "/fixture/state/cli") {
  const events = [];
  const record = (command, input, target = endpoint) => {
    const inputJson = JSON.stringify(input);
    const args = ["--state-root", stateRoot];
    if (target) args.push("--endpoint", target, "--product-label", "Surf Ace release smoke");
    args.push(command, "--input-json", inputJson);
    const output = { ok: true, result: {} };
    events.push({
      args,
      command,
      endpoint: target,
      input,
      inputJson,
      output,
      route: target ? "direct-client-websocket" : "endpointless-local-read",
      status: 0,
      stderr: "",
      stdout: JSON.stringify(output),
    });
  };
  record("list", {});
  record("topology-intent", { action: "split", count: 3, paneId: 1, surfaceId: "sf_1" });
  record("push", { contentId: "candidate-write", paneId: 2, surfaceId: "sf_1" });
  record("capture-pane", { paneId: 2, surfaceId: "sf_1" });
  record("read", { scopeId: "pane:sf_1:2" }, null);
  record("topology-intent", { action: "close", paneId: 3, surfaceId: "sf_1" });
  const bytes = Buffer.from(`${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
  return {
    rawCliEvidenceBase64: bytes.toString("base64"),
    rawCliEvidenceBytes: bytes.byteLength,
    rawCliEvidenceSha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

test("fresh-install Linux qualification requires direct current content, wrong-surface rejection, and restart continuity", async () => {
  const contentId = "linux-fresh-install-content";
  const screenshotPixelEvidence = screenshotFixtureImage(screenshotFixturePng, ["246bce", "d93636"]);
  const clientIdentity = "1234abcd";
  const registrationIdentity = `${clientIdentity}${"a".repeat(56)}`;
  const directClientEndpoint = "ws://127.0.0.1:19001/ws";
  const registryEndpoint = "ws://127.0.0.1:19999/ws";
  const phase = (overrides = {}) => ({
    capture: { contentId, paneId: 1, requestSurfaceId: "sf_fresh", responseSurfaceId: null, pixelEvidence: screenshotPixelEvidence },
    clientIdentity,
    clientAppVersion: TIGHTBEAM.version,
    clientAppVersionEvidenceSha256: "d".repeat(64),
    commandRoute: "direct-client-websocket",
    controllerIdentity: "ctl_fresh",
    currentRead: {
      cacheStatus: "current",
      consumableLoss: null,
      content: {
        recordClass: "content",
        payload: {
          contentId,
          historyEntryId: "he_fresh_install_1",
          paneId: 1,
          revision: 1,
          surfaceId: "sf_fresh",
        },
      },
      contentId,
      scopeId: "pane:sf_fresh:1",
    },
    databaseIdentity: "db_fresh",
    directClientEndpoint,
    paneId: 1,
    paneLabel: 1,
    registeredClientId: registrationIdentity,
    registeredPaneIds: [1],
    registeredPaneLabel: 1,
    registeredSurfaceId: "sf_fresh",
    registeredWindowLabel: "a",
    registrationIdentity,
    registryEndpoint,
    sourceCommit: TIGHTBEAM.candidateCommit,
    surfaceId: "sf_fresh",
    windowLabel: "a",
    ...overrides,
  });
  const projection = "b".repeat(64);
  const evidence = {
    mode: "fresh-install",
    sourceCommit: TIGHTBEAM.candidateCommit,
    displayReady: { display: ":99", probeSha256: "a".repeat(64), status: "verified", tool: "xdpyinfo" },
    expectedContentId: contentId,
    expectedScreenshotColors: ["246bce", "d93636"],
    expectedVersion: TIGHTBEAM.version,
    initial: phase(),
    afterRestart: phase(),
    offlineLocal: {
      directClientEndpoint,
      existingSurfaceId: "sf_fresh",
      existingWindowLabel: "a",
      preservedContentId: contentId,
      newSurfaceId: "sf_offline",
      newPaneIds: [2, 3],
      pendingWindowLabel: null,
      pendingPaneLabels: [null, null],
      confirmedWindowLabel: "c",
      confirmedPaneLabels: [3, 4],
      registryEndpointUnavailable: true,
    },
    fleetPaneUniqueness: {
      firstClientId: registrationIdentity,
      firstPaneNumber: 1,
      firstSurfaceId: "sf_fresh",
      secondClientId: `5678abcd${"b".repeat(56)}`,
      secondPaneNumber: 2,
      secondSurfaceId: "sf_second",
      secondDirectClientEndpoint: "ws://127.0.0.1:19002/ws",
      sharedRegistryEndpoint: registryEndpoint,
    },
    migrationEvidence: {
      backupSha256: "a".repeat(64), headHashBefore: "b".repeat(64),
      headHashAfter: "b".repeat(64), restoredHeadHash: "b".repeat(64),
      headSeqBefore: 1, headSeqAfter: 1, annotationEpoch: "e".repeat(32),
      writerCanClaim: true, witnessSynchronized: true,
    },
    annotationJournal: {
      status: "verified", journalEpoch: "e".repeat(32), consumerId: "release-test",
      recordSourceEventId: "event-test", ackCursor: `ann1:${"e".repeat(32)}:1`,
      acceptedCursor: { epoch: "e".repeat(32), sequence: "1" },
    },
    wrongSurfaceRejection: {
      directClientEndpoint,
      expectedSurfaceId: "sf_fresh",
      requestedSurfaceId: "sf_wrong",
      status: "rejected",
      errorCode: "unknown_surface",
    },
    postgresRestart: {
      status: "verified",
      databaseIdentity: "db_fresh",
      projectionBeforeSha256: projection,
      projectionAfterSha256: projection,
      registryShutdown: {
        activeProjectionSha256: "c".repeat(64),
        releasedProjectionSha256: projection,
        releaseWitnessEventsBeforeRestart: [],
        releaseWitnessEventsAfterRestart: ["release_witness_retry_required_commit_replay", "release_witness_recovered_verified"],
        continuity: {
          appendedRevisionHeads: 1,
          custodyRevisionDelta: 1,
          journalHeadUnchanged: true,
          leaseGenerationDelta: 1,
          ok: true,
          phase: "released",
          semanticProjectionUnchanged: true,
        },
      },
      witnessSynchronized: true,
      registryHealth: { event: "health", status: "healthy", transport: "fleet.topology" },
      registryShutdownClean: true,
      initialRegistryHealth: { event: "health", status: "healthy", transport: "fleet.topology" },
      schema: { has_fleets: true, has_journal: true, has_read_state: true, has_journal_validator: true },
      lifecycle: {
        primary: { stopExitCode: 0, startExitCode: 0, pidBefore: 100, pidAfter: 101, stopStdout: "stopped", startStdout: "started" },
        witness: { stopExitCode: 0, startExitCode: 0, pidBefore: 200, pidAfter: 201, stopStdout: "stopped", startStdout: "started" },
      },
    },
    cleanup: { clientStopped: true, registryStopped: true, postgresStopped: true },
  };

  const validated = validateTightbeamFreshInstallState(evidence);
  assert.equal(validated.status, "passed");
  assert.deepEqual(validated.offlineLocal.newPaneIds, [2, 3]);
  assert.throws(() => validateTightbeamFreshInstallState({
    ...evidence,
    offlineLocal: { ...evidence.offlineLocal, pendingWindowLabel: "b" },
  }), /fresh_install_offline_local_open_split_unverified/);
  assert.deepEqual(validated.registryReleaseWitnessEvents, {
    beforeRestart: [],
    afterRestart: ["release_witness_retry_required_commit_replay", "release_witness_recovered_verified"],
  });
  assert.equal(validated.clientAppVersion, TIGHTBEAM.version);
  assert.equal(validated.clientAppVersionEvidenceSha256, "d".repeat(64));
  assert.throws(() => validateTightbeamFreshInstallState({
    ...evidence,
    postgresRestart: { ...evidence.postgresRestart, registryShutdown: undefined },
  }), /fresh_install_registry_release_witness_evidence_invalid/);
  assert.throws(() => validateTightbeamFreshInstallState({
    ...evidence,
    postgresRestart: {
      ...evidence.postgresRestart,
      registryShutdown: { ...evidence.postgresRestart.registryShutdown,
        releaseWitnessEventsAfterRestart: ["release_witness_retry_unclassified_secret"],
      },
    },
  }), /fresh_install_registry_release_witness_evidence_invalid/);
  assert.throws(() => validateTightbeamFreshInstallState({
    ...evidence,
    initial: phase({ currentRead: { ...phase().currentRead, contentId: "other" } }),
  }), /fresh_install_initial_content_read_mismatch/);
  assert.throws(() => validateTightbeamFreshInstallState({
    ...evidence,
    initial: phase({ currentRead: {
      ...phase().currentRead,
      content: {
        ...phase().currentRead.content,
        payload: { ...phase().currentRead.content.payload, surfaceId: "sf_wrong" },
      },
    } }),
  }), /fresh_install_initial_content_read_mismatch/);
  assert.throws(() => validateTightbeamFreshInstallState({
    ...evidence,
    initial: phase({ capture: { ...phase().capture, responseSurfaceId: "sf_wrong" } }),
  }), /fresh_install_initial_screenshot_pixel_evidence_mismatch/);
  assert.throws(() => validateTightbeamFreshInstallState({
    ...evidence,
    afterRestart: phase({ clientAppVersion: "0.1.0" }),
  }), /fresh_install_after_restart_client_release_identity_mismatch/);
  assert.throws(() => validateTightbeamFreshInstallState({
    ...evidence,
    wrongSurfaceRejection: { ...evidence.wrongSurfaceRejection, status: "accepted" },
  }), /fresh_install_wrong_surface_not_rejected/);
  assert.throws(() => validateTightbeamFreshInstallState({
    ...evidence,
    annotationJournal: { ...evidence.annotationJournal, ackCursor: null },
  }), /fresh_install_annotation_journal_unverified/);
  assert.throws(() => validateTightbeamFreshInstallState({
    ...evidence,
    afterRestart: phase({
      clientIdentity: "deadbeef",
      registrationIdentity: `deadbeef${"c".repeat(56)}`,
      registeredClientId: `deadbeef${"c".repeat(56)}`,
    }),
  }), /fresh_install_client_identity_changed/);
  assert.throws(() => validateTightbeamFreshInstallState({
    ...evidence,
    postgresRestart: { ...evidence.postgresRestart, projectionAfterSha256: "c".repeat(64) },
  }), /fresh_install_postgres_restart_changed_projection/);
  assert.throws(() => validateTightbeamFreshInstallState({
    ...evidence,
    postgresRestart: {
      ...evidence.postgresRestart,
      registryShutdown: { ...evidence.postgresRestart.registryShutdown, releasedProjectionSha256: "d".repeat(64) },
    },
  }), /fresh_install_registry_shutdown_projection_not_verified/);
  assert.throws(() => validateTightbeamFreshInstallState({
    ...evidence,
    postgresRestart: {
      ...evidence.postgresRestart,
      registryShutdown: {
        ...evidence.postgresRestart.registryShutdown,
        continuity: { ...evidence.postgresRestart.registryShutdown.continuity, semanticProjectionUnchanged: false },
      },
    },
  }), /fresh_install_registry_shutdown_projection_not_verified/);
  assert.throws(() => validateTightbeamFreshInstallState({
    ...evidence,
    cleanup: { ...evidence.cleanup, postgresStopped: false },
  }), /fresh_install_owned_process_cleanup_unverified/);
  assert.throws(() => validateTightbeamFreshInstallState({
    ...evidence,
    afterRestart: phase({ directClientEndpoint: "ws://127.0.0.1:19002/ws" }),
  }), /fresh_install_endpoint_changed_after_restart/);
});

test("fresh-install wrong-surface probe omits fixture metadata from the packaged CLI request", async () => {
  const fixture = await fs.readFile(path.join(repository, "scripts/release/tightbeam-state-smoke-fixture.ts"), "utf8");
  const start = fixture.indexOf("async function rejectedWrongSurfacePush(");
  const end = fixture.indexOf("\nfunction summarizeFreshInstallPhase", start);
  assert.ok(start >= 0 && end > start);
  const helper = fixture.slice(start, end);
  assert.match(helper, /const \{ expectedSurfaceId, \.\.\.request \} = input;/);
  assert.match(helper, /const inputJson = JSON\.stringify\(request\);/);
  assert.match(helper, /unknown_surface:\$\{request\.surfaceId\}/);
  assert.match(helper, /input: request/);
  assert.doesNotMatch(helper, /JSON\.stringify\(input\)/);
  const returnedSummary = helper.slice(helper.lastIndexOf("  return {"));
  assert.match(returnedSummary, /request,/,
    "the smoke summary must use the request field consumed by the independent validator");
  assert.doesNotMatch(returnedSummary, /input: request/);
});

test("Linux fresh-install acceptance is based on direct current-content evidence", () => {
  const screenshotPixelEvidence = screenshotFixtureImage(screenshotFixturePng, ["246bce", "d93636"]);
  const phase = (contentId = "linux-fresh-install-content") => ({
    capture: { contentId, paneId: 1, requestSurfaceId: "sf_fresh", responseSurfaceId: null, pixelEvidence: screenshotPixelEvidence },
    clientIdentity: "1234abcd",
    clientAppVersion: TIGHTBEAM.version,
    clientAppVersionEvidenceSha256: "d".repeat(64),
    commandRoute: "direct-client-websocket",
    controllerIdentity: "ctl_fresh",
    currentRead: {
      cacheStatus: "current",
      consumableLoss: null,
      content: { recordClass: "content", payload: { contentId, historyEntryId: "he_fresh", paneId: 1, revision: 1, surfaceId: "sf_fresh" } },
      contentId,
      scopeId: "pane:sf_fresh:1",
    },
    databaseIdentity: "db_fresh",
    directClientEndpoint: "ws://127.0.0.1:19001/ws",
    paneId: 1,
    paneLabel: 1,
    registeredClientId: `1234abcd${"a".repeat(56)}`,
    registeredPaneIds: [1],
    registeredPaneLabel: 1,
    registeredSurfaceId: "sf_fresh",
    registeredWindowLabel: "a",
    registrationIdentity: `1234abcd${"a".repeat(56)}`,
    registryEndpoint: "ws://127.0.0.1:19999/ws",
    sourceCommit: TIGHTBEAM.candidateCommit,
    surfaceId: "sf_fresh",
    windowLabel: "a",
  });
  const projection = "b".repeat(64);
  const contentId = "linux-fresh-install-content";
  const state = {
    mode: "fresh-install",
    sourceCommit: TIGHTBEAM.candidateCommit,
    displayReady: { display: ":99", probeSha256: "a".repeat(64), status: "verified", tool: "xdpyinfo" },
    expectedContentId: contentId,
    expectedScreenshotColors: ["246bce", "d93636"],
    expectedVersion: TIGHTBEAM.version,
    initial: phase(contentId),
    afterRestart: phase(contentId),
    offlineLocal: {
      directClientEndpoint: "ws://127.0.0.1:19001/ws",
      existingSurfaceId: "sf_fresh",
      existingWindowLabel: "a",
      preservedContentId: contentId,
      newSurfaceId: "sf_offline",
      newPaneIds: [2, 3],
      pendingWindowLabel: null,
      pendingPaneLabels: [null, null],
      confirmedWindowLabel: "c",
      confirmedPaneLabels: [3, 4],
      registryEndpointUnavailable: true,
    },
    fleetPaneUniqueness: {
      firstClientId: `1234abcd${"a".repeat(56)}`,
      firstPaneNumber: 1,
      firstSurfaceId: "sf_fresh",
      secondClientId: `5678abcd${"b".repeat(56)}`,
      secondPaneNumber: 2,
      secondSurfaceId: "sf_second",
      secondDirectClientEndpoint: "ws://127.0.0.1:19002/ws",
      sharedRegistryEndpoint: "ws://127.0.0.1:19999/ws",
    },
    migrationEvidence: {
      backupSha256: "a".repeat(64), headHashBefore: "b".repeat(64),
      headHashAfter: "b".repeat(64), restoredHeadHash: "b".repeat(64),
      headSeqBefore: 1, headSeqAfter: 1, annotationEpoch: "e".repeat(32),
      writerCanClaim: true, witnessSynchronized: true,
    },
    annotationJournal: {
      status: "verified", journalEpoch: "e".repeat(32), consumerId: "release-test",
      recordSourceEventId: "event-test", ackCursor: `ann1:${"e".repeat(32)}:1`,
      acceptedCursor: { epoch: "e".repeat(32), sequence: "1" },
    },
    wrongSurfaceRejection: {
      directClientEndpoint: "ws://127.0.0.1:19001/ws",
      expectedSurfaceId: "sf_fresh",
      requestedSurfaceId: "sf_wrong",
      status: "rejected",
      errorCode: "unknown_surface",
    },
    postgresRestart: {
      status: "verified",
      databaseIdentity: "db_fresh",
      projectionBeforeSha256: projection,
      projectionAfterSha256: projection,
      registryShutdown: {
        activeProjectionSha256: "c".repeat(64),
        releasedProjectionSha256: projection,
        releaseWitnessEventsBeforeRestart: [],
        releaseWitnessEventsAfterRestart: [],
        continuity: {
          appendedRevisionHeads: 1,
          custodyRevisionDelta: 1,
          journalHeadUnchanged: true,
          leaseGenerationDelta: 1,
          ok: true,
          phase: "released",
          semanticProjectionUnchanged: true,
        },
      },
      witnessSynchronized: true,
      registryHealth: { event: "health", status: "healthy", transport: "fleet.topology" },
      registryShutdownClean: true,
      initialRegistryHealth: { event: "health", status: "healthy", transport: "fleet.topology" },
      schema: { has_fleets: true, has_journal: true, has_read_state: true, has_journal_validator: true },
      lifecycle: {
        primary: { stopExitCode: 0, startExitCode: 0, pidBefore: 100, pidAfter: 101, stopStdout: "stopped", startStdout: "started" },
        witness: { stopExitCode: 0, startExitCode: 0, pidBefore: 200, pidAfter: 201, stopStdout: "stopped", startStdout: "started" },
      },
    },
    cleanup: { clientStopped: true, registryStopped: true, postgresStopped: true },
  };
  assert.equal(validateTightbeamFreshInstallState(state).status, "passed");
});

test("Linux fresh-install state driver binds candidate-only inputs and packaged CLI evidence", async (t) => {
  const root = await temporary(t);
  const output = path.join(root, "fresh-install-state.json");
  const stateRoot = path.join(root, "state");
  const driver = path.join(root, "tightbeam-state-smoke-fixture.ts");
  const productSourceDir = path.join(root, "product");
  const tsxLoader = path.join(productSourceDir, "packages/allocator/node_modules/tsx/dist/loader.mjs");
  await fs.mkdir(path.dirname(tsxLoader), { recursive: true });
  await fs.writeFile(tsxLoader, "export {};\n");
  const initialEndpoint = "ws://127.0.0.1:19001/ws";
  const secondEndpoint = "ws://127.0.0.1:19002/ws";
  const contentId = "linux-fresh-install-content";
  const screenshotPixelEvidence = screenshotFixtureImage(screenshotFixturePng, ["246bce", "d93636"]);
  const clientIdentity = "1234abcd";
  const registrationIdentity = `${clientIdentity}${"a".repeat(56)}`;
  const phase = (endpoint) => ({
    capture: { contentId, paneId: 1, requestSurfaceId: "sf_fresh", responseSurfaceId: null, pixelEvidence: screenshotPixelEvidence },
    clientIdentity,
    clientAppVersion: TIGHTBEAM.version,
    clientAppVersionEvidenceSha256: "d".repeat(64),
    commandRoute: "direct-client-websocket",
    controllerIdentity: "ctl_fresh",
    currentRead: {
      cacheStatus: "current",
      consumableLoss: null,
      content: {
        recordClass: "content",
        payload: {
          contentId,
          historyEntryId: "he_fresh_install_1",
          paneId: 1,
          revision: 1,
          surfaceId: "sf_fresh",
        },
      },
      contentId,
      scopeId: "pane:sf_fresh:1",
    },
    databaseIdentity: "db_fresh",
    directClientEndpoint: endpoint,
    paneId: 1,
    paneLabel: 1,
    registeredClientId: registrationIdentity,
    registeredPaneIds: [1],
    registeredPaneLabel: 1,
    registeredSurfaceId: "sf_fresh",
    registeredWindowLabel: "a",
    registrationIdentity,
    registryEndpoint: "ws://127.0.0.1:19999/ws",
    sourceCommit: TIGHTBEAM.candidateCommit,
    surfaceId: "sf_fresh",
    windowLabel: "a",
  });
  const stateSequence = {
    mode: "fresh-install",
    sourceCommit: TIGHTBEAM.candidateCommit,
    expectedVersion: TIGHTBEAM.version,
    displayReady: { display: ":99", probeSha256: "a".repeat(64), status: "verified", tool: "xdpyinfo" },
    expectedContentId: contentId,
    expectedScreenshotColors: ["246bce", "d93636"],
    initial: phase(initialEndpoint),
    afterRestart: phase(initialEndpoint),
    offlineLocal: {
      directClientEndpoint: initialEndpoint,
      existingSurfaceId: "sf_fresh",
      existingWindowLabel: "a",
      preservedContentId: contentId,
      newSurfaceId: "sf_offline",
      newPaneIds: [2, 3],
      pendingWindowLabel: null,
      pendingPaneLabels: [null, null],
      confirmedWindowLabel: "c",
      confirmedPaneLabels: [3, 4],
      registryEndpointUnavailable: true,
    },
    fleetPaneUniqueness: {
      firstClientId: registrationIdentity,
      firstPaneNumber: 1,
      firstSurfaceId: "sf_fresh",
      secondClientId: `5678abcd${"b".repeat(56)}`,
      secondPaneNumber: 2,
      secondSurfaceId: "sf_second",
      secondDirectClientEndpoint: secondEndpoint,
      sharedRegistryEndpoint: "ws://127.0.0.1:19999/ws",
    },
    migrationEvidence: {
      backupSha256: "a".repeat(64), headHashBefore: "b".repeat(64),
      headHashAfter: "b".repeat(64), restoredHeadHash: "b".repeat(64),
      headSeqBefore: 1, headSeqAfter: 1, annotationEpoch: "e".repeat(32),
      writerCanClaim: true, witnessSynchronized: true,
    },
    annotationJournal: {
      status: "verified", journalEpoch: "e".repeat(32), consumerId: "release-test",
      recordSourceEventId: "event-test", ackCursor: `ann1:${"e".repeat(32)}:1`,
      acceptedCursor: { epoch: "e".repeat(32), sequence: "1" },
    },
    wrongSurfaceRejection: {
      directClientEndpoint: initialEndpoint,
      endpoint: initialEndpoint,
      expectedSurfaceId: "sf_fresh",
      requestedSurfaceId: "sf_wrong",
      status: "rejected",
      errorCode: "unknown_surface",
      request: { surfaceId: "sf_wrong" },
      rawOutput: "unknown_surface:sf_wrong",
    },
    postgresRestart: {
      status: "verified",
      databaseIdentity: "db_fresh",
      projectionBeforeSha256: "b".repeat(64),
      projectionAfterSha256: "b".repeat(64),
      registryShutdown: {
        activeProjectionSha256: "c".repeat(64),
        releasedProjectionSha256: "b".repeat(64),
        releaseWitnessEventsBeforeRestart: [],
        releaseWitnessEventsAfterRestart: [],
        continuity: {
          appendedRevisionHeads: 1,
          custodyRevisionDelta: 1,
          journalHeadUnchanged: true,
          leaseGenerationDelta: 1,
          ok: true,
          phase: "released",
          semanticProjectionUnchanged: true,
        },
      },
      witnessSynchronized: true,
      registryHealth: { event: "health", status: "healthy", transport: "fleet.topology" },
      registryShutdownClean: true,
      initialRegistryHealth: { event: "health", status: "healthy", transport: "fleet.topology" },
      schema: { has_fleets: true, has_journal: true, has_read_state: true, has_journal_validator: true },
      lifecycle: {
        primary: { stopExitCode: 0, startExitCode: 0, pidBefore: 100, pidAfter: 101, stopStdout: "stopped", startStdout: "started" },
        witness: { stopExitCode: 0, startExitCode: 0, pidBefore: 200, pidAfter: 201, stopStdout: "stopped", startStdout: "started" },
      },
    },
    cleanup: { clientStopped: true, registryStopped: true, postgresStopped: true },
  };
  const events = [];
  const record = (command, input, endpoint, response = {}) => {
    const inputJson = JSON.stringify(input);
    const cliRoot = endpoint === secondEndpoint ? "second-cli" : "cli";
    const args = ["--state-root", path.join(stateRoot, cliRoot)];
    if (endpoint) args.push("--endpoint", endpoint, "--product-label", "Surf Ace release smoke");
    args.push(command, "--input-json", inputJson);
    const output = { command, controllerInstanceId: "ctl_fresh", ok: true, result: { ok: true, ...response } };
    const stdout = JSON.stringify(output);
    events.push({ args, command, endpoint: endpoint ?? null, input, inputJson,
      route: endpoint ? "direct-client-websocket" : "endpointless-local-read", status: 0,
      stderr: "", output, stdout });
  };
  const listed = { surfaces: [{ surfaceId: "sf_fresh", topology: { panes: [{ paneId: 1 }] } }] };
  const secondListed = { surfaces: [{ surfaceId: "sf_second", topology: { panes: [{ paneId: 2 }] } }] };
  const capture = { contentId, image: screenshotFixturePng, paneId: 1, surfaceId: null };
  const read = {
    cacheStatus: "current",
    consumableLoss: null,
    currentContentRecord: {
      recordClass: "content",
      payload: {
        contentId,
        historyEntryId: "he_fresh_install_1",
        paneId: 1,
        revision: 1,
        surfaceId: "sf_fresh",
      },
    },
    scopeId: "pane:sf_fresh:1",
  };
  record("list", {}, initialEndpoint, listed);
  record("list", {}, secondEndpoint, secondListed);
  record("push", { content: { html: screenshotPixelFixtureHtml }, contentId, paneId: 1, surfaceId: "sf_fresh" }, initialEndpoint);
  record("capture-pane", { paneId: 1, surfaceId: "sf_fresh" }, initialEndpoint, capture);
  record("read", { scopeId: "pane:sf_fresh:1" }, null, read);
  events.push({
    args: ["--state-root", path.join(stateRoot, "cli"), "--endpoint", initialEndpoint,
      "--product-label", "Surf Ace release smoke", "push", "--input-json",
      JSON.stringify({ contentId: `${contentId}-wrong-surface`, paneId: 1, surfaceId: "sf_wrong" })],
    command: "push",
    endpoint: initialEndpoint,
    expectedRejection: { code: "unknown_surface", expectedSurfaceId: "sf_fresh", requestedSurfaceId: "sf_wrong" },
    input: { contentId: `${contentId}-wrong-surface`, paneId: 1, surfaceId: "sf_wrong" },
    inputJson: JSON.stringify({ contentId: `${contentId}-wrong-surface`, paneId: 1, surfaceId: "sf_wrong" }),
    route: "direct-client-websocket", status: 1, stderr: "", stdout: "unknown_surface:sf_wrong",
  });
  record("capture-pane", { paneId: 1, surfaceId: "sf_fresh" }, initialEndpoint, capture);
  record("read", { scopeId: "pane:sf_fresh:1" }, null, read);
  record("list", {}, initialEndpoint, listed);
  record("surface-intent", { action: "open", expectedSurfaceSetRevision: 1 }, initialEndpoint,
    { surfaceId: "sf_offline" });
  record("list", {}, initialEndpoint, { surfaces: [...listed.surfaces, {
    surfaceId: "sf_offline", topology: { panes: [{ paneId: 2, paneLabel: null }], windowLabel: null },
  }] });
  record("topology-intent", { action: "split", count: 2, direction: "horizontal",
    expectedTopologyRevision: 1, paneId: 2, surfaceId: "sf_offline" }, initialEndpoint);
  record("list", {}, initialEndpoint, { surfaces: [...listed.surfaces, {
    surfaceId: "sf_offline", topology: { panes: [
      { paneId: 2, paneLabel: null }, { paneId: 3, paneLabel: null },
    ], windowLabel: null },
  }] });
  record("capture-pane", { paneId: 1, surfaceId: "sf_fresh" }, initialEndpoint, capture);
  record("read", { scopeId: "pane:sf_fresh:1" }, null, read);
  record("list", {}, initialEndpoint, listed);
  record("capture-pane", { paneId: 1, surfaceId: "sf_fresh" }, initialEndpoint, capture);
  record("read", { scopeId: "pane:sf_fresh:1" }, null, read);
  const bytes = Buffer.from(`${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
  Object.assign(stateSequence, {
    rawCliEvidenceBase64: bytes.toString("base64"),
    rawCliEvidenceBytes: bytes.byteLength,
    rawCliEvidenceSha256: createHash("sha256").update(bytes).digest("hex"),
  });
  let calls = 0;
  const options = {
    candidateCommit: TIGHTBEAM.candidateCommit,
    candidateElectron: path.join(root, "candidate-electron/Surf Ace/surf-ace"),
    candidateRoot: path.join(root, "candidate"),
    cliBinary: path.join(root, "cli/bin/surf-ace"),
    driver,
    output,
    productSourceDir,
    stateRoot,
  };
  const result = await runLinuxFreshInstallStateDriver(options, async (command, args, invocationOptions) => {
    calls += 1;
    assert.equal(command, process.execPath);
    assert.deepEqual(args, [
      "--import", tsxLoader,
      driver,
      "--mode", "fresh-install",
      "--candidate-commit", options.candidateCommit,
      "--expected-version", TIGHTBEAM.version,
      "--candidate-electron", options.candidateElectron,
      "--candidate-root", options.candidateRoot,
      "--cli-binary", options.cliBinary,
      "--product-source", options.productSourceDir,
      "--output", options.output,
      "--state-root", options.stateRoot,
    ]);
    assert.equal(invocationOptions.env.SURF_ACE_CLIENT_DIAGNOSTIC_LOG, path.join(stateRoot, "client-flight-recorder.log"));
    assert.equal(args.includes("--baseline-commit"), false);
    await fs.writeFile(output, JSON.stringify(stateSequence));
  });
  assert.equal(calls, 1);
  assert.equal(result.mode, "fresh-install");
  assert.equal(result.status, "passed");
  assert.deepEqual(result.registryReleaseWitnessEvents, { beforeRestart: [], afterRestart: [] });
  assert.equal(result.rawCliEvidence.events.length, events.length);
  assert.equal(result.rawCliEvidence.events.filter((event) => event.command === "surface-intent").length, 1);
  assert.equal(result.rawCliEvidence.events.filter((event) => event.command === "topology-intent").length, 1);
  assert.equal(result.rawCliEvidence.events.at(-1).command, "read");
  const unacceptedPushEvents = events.map((event) => event.command === "push" && event.status === 0
    ? { ...event, output: { ...event.output, ok: false }, stdout: JSON.stringify({ ...event.output, ok: false }) }
    : event);
  const unacceptedPushBytes = Buffer.from(`${unacceptedPushEvents.map((event) => JSON.stringify(event)).join("\n")}\n`);
  const unacceptedPushSequence = {
    ...stateSequence,
    rawCliEvidenceBase64: unacceptedPushBytes.toString("base64"),
    rawCliEvidenceBytes: unacceptedPushBytes.byteLength,
    rawCliEvidenceSha256: createHash("sha256").update(unacceptedPushBytes).digest("hex"),
  };
  await assert.rejects(runLinuxFreshInstallStateDriver(options, async () => {
    await fs.writeFile(output, JSON.stringify(unacceptedPushSequence));
  }), /linux_fresh_install_raw_cli_stdout_result_mismatch/);
  const invalidEvents = events.map((event) => event.expectedRejection ? {
    ...event,
    expectedRejection: { ...event.expectedRejection, code: "accepted" },
  } : { ...event });
  const invalidRawBytes = Buffer.from(`${invalidEvents.map((event) => JSON.stringify(event)).join("\n")}\n`);
  const invalidSequence = {
    ...stateSequence,
    rawCliEvidenceBase64: invalidRawBytes.toString("base64"),
    rawCliEvidenceBytes: invalidRawBytes.byteLength,
    rawCliEvidenceSha256: createHash("sha256").update(invalidRawBytes).digest("hex"),
  };
  await assert.rejects(runLinuxFreshInstallStateDriver(options, async () => {
    await fs.writeFile(output, JSON.stringify(invalidSequence));
  }), /linux_fresh_install_raw_cli_unexpected_nonzero_result/);
  const wrongCurrentRecordEvents = events.map((event) => {
    if (event.command !== "read") return event;
    const outputWithWrongTarget = {
      ...event.output,
      result: {
        ...event.output.result,
        currentContentRecord: {
          ...event.output.result.currentContentRecord,
          payload: { ...event.output.result.currentContentRecord.payload, surfaceId: "sf_wrong" },
        },
      },
    };
    return { ...event, output: outputWithWrongTarget, stdout: JSON.stringify(outputWithWrongTarget) };
  });
  const wrongCurrentRecordBytes = Buffer.from(`${wrongCurrentRecordEvents.map((event) => JSON.stringify(event)).join("\n")}\n`);
  const wrongCurrentRecordSequence = {
    ...stateSequence,
    rawCliEvidenceBase64: wrongCurrentRecordBytes.toString("base64"),
    rawCliEvidenceBytes: wrongCurrentRecordBytes.byteLength,
    rawCliEvidenceSha256: createHash("sha256").update(wrongCurrentRecordBytes).digest("hex"),
  };
  await assert.rejects(runLinuxFreshInstallStateDriver(options, async () => {
    await fs.writeFile(output, JSON.stringify(wrongCurrentRecordSequence));
  }), /linux_fresh_install_current_content_read_evidence_missing/);
  const wrongCaptureSurfaceEvents = events.map((event) => {
    if (event.command !== "capture-pane") return event;
    const outputWithWrongTarget = {
      ...event.output,
      result: { ...event.output.result, surfaceId: "sf_wrong" },
    };
    return { ...event, output: outputWithWrongTarget, stdout: JSON.stringify(outputWithWrongTarget) };
  });
  const wrongCaptureSurfaceBytes = Buffer.from(`${wrongCaptureSurfaceEvents.map((event) => JSON.stringify(event)).join("\n")}\n`);
  const wrongCaptureSurfaceSequence = {
    ...stateSequence,
    rawCliEvidenceBase64: wrongCaptureSurfaceBytes.toString("base64"),
    rawCliEvidenceBytes: wrongCaptureSurfaceBytes.byteLength,
    rawCliEvidenceSha256: createHash("sha256").update(wrongCaptureSurfaceBytes).digest("hex"),
  };
  await assert.rejects(runLinuxFreshInstallStateDriver(options, async () => {
    await fs.writeFile(output, JSON.stringify(wrongCaptureSurfaceSequence));
  }), /linux_fresh_install_direct_capture_target_mismatch/);
  await assert.rejects(runLinuxFreshInstallStateDriver(options, async () => {
    await fs.writeFile(output, JSON.stringify({ ...stateSequence, rawCliEvidenceSha256: "c".repeat(64) }));
  }), /raw_cli_evidence_digest_mismatch/);
});

test("Linux smoke reports state-driver failures and redacts subprocess secrets", async (t) => {
  const root = await temporary(t);
  const output = path.join(root, "fresh-install-state.json");
  const productSourceDir = path.join(root, "product");
  const tsxLoader = path.join(productSourceDir, "packages/allocator/node_modules/tsx/dist/loader.mjs");
  await fs.mkdir(path.dirname(tsxLoader), { recursive: true });
  await fs.writeFile(tsxLoader, "export {};\n");
  const options = {
    candidateCommit: TIGHTBEAM.candidateCommit,
    candidateElectron: path.join(root, "candidate-electron/Surf Ace/surf-ace"),
    candidateRoot: path.join(root, "candidate"),
    cliBinary: path.join(root, "cli/bin/surf-ace"),
    driver: path.join(root, "tightbeam-state-smoke-fixture.ts"),
    output,
    productSourceDir,
    stateRoot: path.join(root, "state"),
  };
  const processError = Object.assign(new Error("state driver exited nonzero"), {
    code: 1,
    stderr: "client launch failed: ECONNREFUSED 127.0.0.1:19001 password=hunter2",
    stdout: "",
  });

  await assert.rejects(runLinuxFreshInstallStateDriver(options, async () => {
    await fs.writeFile(output, JSON.stringify({
      error: "fresh-install-direct-client-endpoint-timeout:last=ECONNREFUSED",
      mode: "fresh-install",
      sourceCommit: TIGHTBEAM.candidateCommit,
      status: "failed",
    }));
    throw processError;
  }), (error) => {
    const jobLog = formatSmokeFailure(error);
    assert.match(jobLog, /fresh-install-direct-client-endpoint-timeout:last=ECONNREFUSED/);
    assert.match(jobLog, /ECONNREFUSED 127\.0\.0\.1:19001/);
    assert.match(jobLog, /exit_code: 1/);
    assert.match(jobLog, /stderr:/);
    assert.match(jobLog, /password=\[REDACTED\]/);
    assert.doesNotMatch(jobLog, /hunter2/);
    return true;
  });
});

test("Tightbeam Linux smoke fixture binds adapter dependencies to the exact product checkout", async () => {
  const fixture = await fs.readFile(path.join(repository, "scripts/release/tightbeam-state-smoke-fixture.ts"), "utf8");
  const smoke = await fs.readFile(path.join(repository, "scripts/release/smoke-tightbeam-release.mjs"), "utf8");
  assert.match(fixture, /createRequire\(allocatorPackage\)/);
  assert.match(fixture, /packages\/allocator\/src\/custody\.ts/);
  assert.match(fixture, /packages\/protocol\/src\/lockless\.ts/);
  assert.match(fixture, /allocatorRequire\("pg"\)/);
  assert.match(fixture, /allocatorRequire\("ws"\)/);
  assert.match(smoke, /packages\/allocator\/node_modules\/tsx\/dist\/loader\.mjs/);
  assert.doesNotMatch(fixture, /^import\s+(?:pg|WebSocket)\s+from\s+["'](?:pg|ws)["']/m);
});

test("stable v0.2.8 documentation stays historical and release gates bind the selected version", async () => {
  const specification = await fs.readFile(path.join(repository, "docs/release/surf-ace-standalone-v0.2.8.md"), "utf8");
  const readme = await fs.readFile(path.join(repository, "README.md"), "utf8");
  const skill = await fs.readFile(path.join(repository, "integrations/tightbeam/skills/surf-ace/SKILL.md"), "utf8");
  const stableNames = publicReleaseNames({ version: "0.2.8", sourceRevision: "r1", toolingRevision: "r1" });
  const workflowPath = path.join(repository, ".github/workflows/release-tightbeam.yml");
  const workflow = await fs.readFile(workflowPath, "utf8");
  assert.match(specification, /Product source: tag/);
  assert.match(specification, /17480ecc9dd4ad1b696059d000b903fe38e6454a/);
  assert.match(specification, /No old-version participant/);
  assert.match(specification, /surf-ace-release-tooling-v0\.2\.8/);
  assert.match(specification, /surf-ace-v0\.2\.8/);
  assert.match(specification, /optional Surf Ace skill for Tightbeam agents/);
  assert.match(specification, /copied byte-for-byte from the pinned tooling checkout/);
  for (const name of [...stableNames.assets, stableNames.manifest]) assert.ok(specification.includes(name));
  assert.match(specification, /custom-format backup/);
  assert.match(specification, /restores only into a\s+separate staged cluster/);
  assert.match(specification, /packaged CLI connects\s+directly to the selected client's/);
  assert.match(specification, /Publication is separately opt-in/);
  assert.match(readme, /sha256sum -c SHA256SUMS/);
  assert.match(readme, /server archive\s+includes `docs\/OPERATIONS\.md`/);
  assert.doesNotMatch(`${readme}\n${skill}`, environmentSpecificReference);
  assert.match(workflow, /^on:\n  workflow_dispatch:/m);
  for (const [, action] of workflow.matchAll(/^\s*uses:\s*([^\s]+)$/gm)) {
    if (action !== "./tooling/.github/actions/linux-release-smoke") assert.match(action, /@[0-9a-f]{40}$/);
  }
  assert.match(workflow, /run_smoke:[\s\S]*?default: false/);
  assert.match(workflow, /publish_release:[\s\S]*?default: false/);
  assert.match(workflow, /product_commit:[\s\S]*?required: true[\s\S]*?type: string/);
  assert.match(workflow, /product_tag:[\s\S]*?required: true[\s\S]*?type: string/);
  assert.match(workflow, /tooling_tag:[\s\S]*?required: true[\s\S]*?type: string/);
  assert.doesNotMatch(workflow, /^\s*PRODUCT_COMMIT:\s*[a-f0-9]{40}\s*$/m);
  assert.match(workflow, /test "\$\{product_remote\}" = "\$\{PRODUCT_COMMIT_INPUT\}"/);
  assert.match(workflow, /product_commit: \$\{\{ steps\.identity\.outputs\.product_commit \}\}/);
  assert.match(workflow, /product_version: \$\{\{ steps\.identity\.outputs\.product_version \}\}/);
  assert.match(workflow, /PRODUCT_COMMIT: \$\{\{ needs\.guard\.outputs\.product_commit \}\}/);
  assert.match(workflow, /PRODUCT_TAG: \$\{\{ inputs\.product_tag \}\}/);
  assert.match(workflow, /TOOLING_TAG: \$\{\{ inputs\.tooling_tag \}\}/);
  assert.doesNotMatch(workflow, /surf-ace-v\d+\.\d+\.\d+(?:-rc\d+)?-r\d+/);
  assert.doesNotMatch(workflow, /surf-ace-release-tooling-v\d+\.\d+\.\d+(?:-rc\d+)?-r\d+/);
  assert.match(workflow, /GITHUB_EVENT_NAME/);
  assert.match(workflow, /GITHUB_REF_TYPE/);
  assert.doesNotMatch(workflow, /build-ios|tightbeam-ios-ipa|xcodebuild archive|-exportArchive|\.ipa\b|IOS_CERTIFICATE|IOS_PROVISIONING_PROFILE|tightbeam-ios-signing/);
  const linuxSmokeAction = await fs.readFile(path.join(repository, ".github/actions/linux-release-smoke/action.yml"), "utf8");
  assert.match(linuxSmokeAction, /trap 'rm -rf "\$smoke_tmp"' EXIT/);
  assert.match(linuxSmokeAction, /timeout --signal=TERM --kill-after=10s 20m sudo -n env \\\s+PRODUCT_VERSION="\$\{PRODUCT_VERSION\}" \\\s+PRODUCT_TAG="\$\{PRODUCT_TAG\}" \\\s+TOOLING_TAG="\$\{TOOLING_TAG\}" \\\s+unshare --net -- bash -c/);
  assert.match(linuxSmokeAction, /ip route add 224\.0\.0\.0\/4 dev veth0/);
  assert.match(linuxSmokeAction, /test -z "\$\(ip route show default\)"/);
  assert.match(linuxSmokeAction, /exec runuser -u "\$smoke_user" -- env/);
  assert.match(linuxSmokeAction, /PRODUCT_COMMIT="\$product_commit" \\\s+PRODUCT_TAG="\$PRODUCT_TAG" \\\s+TOOLING_TAG="\$TOOLING_TAG" \\\s+SURF_ACE_SMOKE_COMPONENT=linux \\\s+SURF_ACE_TIGHTBEAM_STATE_DRIVER="\$state_driver"/);
  assert.match(workflow, /subject-path: release\/\.receipts\/linux-smoke-receipt\.json/);
  assert.match(workflow, /subject-path: release\/\.receipts\/macos-smoke-receipt\.json/);
  const linuxCompareStart = workflow.indexOf("  compare-linux:\n");
  const macosCompareStart = workflow.indexOf("  compare-macos:\n");
  const aggregateCompareStart = workflow.indexOf("  compare-six-file-warning:\n");
  const linuxCompareJob = workflow.slice(linuxCompareStart, macosCompareStart);
  const macosCompareJob = workflow.slice(macosCompareStart, aggregateCompareStart);
  assert.match(macosCompareJob, /needs: \[build-linux, build-macos, guard\]/);
  assert.match(macosCompareJob, /tightbeam-cli-help-linux-build-a/);
  assert.match(macosCompareJob, /for lane in linux-build-b macos-build-a macos-build-b/);
  assert.match(macosCompareJob, /diff -u linux-commands\.json lane-commands\.json/);
  assert.match(macosCompareJob, /COMPARE_OUTCOME: \$\{\{ steps\.compare_assets\.outcome \}\}/);
  for (const name of TIGHTBEAM_PLATFORM_ASSETS.linux) {
    assert.ok(linuxCompareJob.includes(name.replace(TIGHTBEAM.version, "${PRODUCT_VERSION}")));
  }
  for (const name of TIGHTBEAM_PLATFORM_ASSETS.macos) {
    assert.ok(macosCompareJob.includes(name.replace(TIGHTBEAM.version, "${PRODUCT_VERSION}")));
  }
  const aggregateAssembleStart = workflow.indexOf("  assemble-linux:\n", aggregateCompareStart);
  const aggregateCompareJob = workflow.slice(aggregateCompareStart, aggregateAssembleStart);
  for (const name of TIGHTBEAM.assets) {
    assert.ok(aggregateCompareJob.includes(name.replace(TIGHTBEAM.version, "${PRODUCT_VERSION}")));
  }
  assert.match(aggregateCompareJob, /continue-on-error: true/);
  const assemblerStart = workflow.indexOf("  assemble:\n");
  const publishStart = workflow.indexOf("  publish:\n", assemblerStart);
  const assemblerJob = workflow.slice(assemblerStart, publishStart);
  const publishJob = workflow.slice(publishStart);
  for (const dependency of ["test-ios", "summarize-ios-tests", "compare-linux", "compare-macos", "compare-six-file-warning"]) {
    assert.ok(assemblerJob.includes(`- ${dependency}\n`), `final assembly does not wait for ${dependency}`);
  }
  for (const dependency of ["test-ios", "summarize-ios-tests", "smoke-linux", "smoke-macos", "assemble"]) {
    assert.ok(publishJob.includes(`- ${dependency}\n`), `publish does not wait for ${dependency}`);
  }
  assert.match(workflow, /needs\.smoke-linux\.outputs\.gate_state == 'passed'/);
  assert.match(workflow, /needs\.smoke-macos\.outputs\.gate_state == 'passed'/);
  assert.match(publishJob, /needs\.assemble\.outputs\.has_linux == 'true'/);
  assert.match(publishJob, /needs\.assemble\.outputs\.has_macos == 'true'/);
  assert.match(publishJob, /verifyTightbeamOperatingSkillManifest\(manifest\)/);
  assert.match(publishJob, /OPERATING_SKILL_SHA256/);
  assert.match(publishJob, /Surf Ace operating skill asset:/);
  assert.match(publishJob, /iPhone builds carry their own operating skill copy and build manifest/);
  assert.match(publishJob, /The tooling tag version label differs from the product tag version label/);
  assert.match(publishJob, /release_assets\+=\("release\/\$\{name\}"\)/);
  assert.match(workflow, /VERSION_NAME_MISMATCH/);
  assert.doesNotMatch(workflow, /test "\$\{tooling_version\}" = "\$\{product_version\}"/);
  assert.doesNotMatch(TIGHTBEAM_BUILD_COMMANDS.join("\n"), /xcodebuild archive|-exportArchive|\.ipa\b/);
});

test("publication requires every platform gate and both packaged desktop candidates", async () => {
  const workflow = await fs.readFile(path.join(repository, ".github/workflows/release-tightbeam.yml"), "utf8");
  const publish = workflow.slice(workflow.indexOf("\n  publish:\n"));
  const condition = publish.match(/^    if: >-\n\s+\$\{\{([\s\S]+?)\}\}/m)?.[1];
  assert.ok(condition, "publish job contains its gate condition");
  const dependencyList = publish.match(/^    needs:\n((?:      - [^\n]+\n)+)/m)?.[1];
  assert.ok(dependencyList, "publish job contains the dependency list");
  const dependencies = [...dependencyList.matchAll(/- ([^\n]+)/g)].map(([, name]) => name);
  const requiredJobs = [
    "guard", "build-linux", "build-macos", "compare-linux", "compare-macos",
    "assemble-linux", "assemble-macos", "smoke-linux", "smoke-macos",
    "test-ios", "summarize-ios-tests", "assemble",
  ];
  for (const job of requiredJobs) assert.ok(dependencies.includes(job), `publish waits for ${job}`);

  // Evaluate the actual boolean expression, translating hyphenated needs keys
  // and modeling the Actions success() status function over direct dependencies.
  const expression = condition.replace(/needs\.([a-z-]+)\./g, 'needs["$1"].');
  const inputs = { publish_release: true, run_smoke: true, run_linux_smoke_only: false };
  const needs = Object.fromEntries(dependencies.map((name) => [name, { result: "success", outputs: {} }]));
  needs["smoke-linux"].outputs.gate_state = "passed";
  needs["smoke-macos"].outputs.gate_state = "passed";
  needs["summarize-ios-tests"].outputs.state = "passed";
  needs.assemble.outputs = { has_linux: "true", has_macos: "true" };
  const eligible = () => runInNewContext(expression, {
    inputs,
    needs,
    success: () => Object.values(needs).every(({ result }) => result === "success"),
  });
  assert.equal(eligible(), true, "a complete passing release can publish");
  for (const job of requiredJobs) {
    for (const result of ["failure", "cancelled", "skipped"]) {
      needs[job].result = result;
      assert.equal(eligible(), false, `${job} is ${result}`);
    }
    needs[job].result = "success";
  }
  for (const [job, output, passing] of [
    ["smoke-linux", "gate_state", "passed"],
    ["smoke-macos", "gate_state", "passed"],
    ["summarize-ios-tests", "state", "passed"],
    ["assemble", "has_linux", "true"],
    ["assemble", "has_macos", "true"],
  ]) {
    needs[job].outputs[output] = "";
    assert.equal(eligible(), false, `${job} has no passing ${output}`);
    needs[job].outputs[output] = passing;
  }
  inputs.publish_release = false;
  assert.equal(eligible(), false, "verification runs cannot publish");
  inputs.publish_release = true;
  inputs.run_linux_smoke_only = true;
  assert.equal(eligible(), false, "Linux-only runs cannot publish");
});

test("rc2 release smoke gates bind only matching candidate participants", async () => {
  const workflow = await fs.readFile(path.join(repository, ".github/workflows/release-tightbeam.yml"), "utf8");
  const smoke = await fs.readFile(path.join(repository, "scripts/release/smoke-tightbeam-release.mjs"), "utf8");
  const fixture = await fs.readFile(path.join(repository, "scripts/release/tightbeam-state-smoke-fixture.ts"), "utf8");
  const specification = await fs.readFile(path.join(repository, "docs/release/surf-ace-standalone-v0.2.8.md"), "utf8");

  assert.equal(Object.hasOwn(TIGHTBEAM, "baselineCommit"), false);
  for (const input of [workflow, smoke]) assert.doesNotMatch(input, /cf91ef1baab26d6045fac5300487c29d0ddf332d/);
  assert.doesNotMatch(workflow, /build-smoke-baseline|BASELINE_(?:BACKEND|ELECTRON)|baseline-(?:commit|electron|root)/i);
  assert.doesNotMatch(smoke, /SURF_ACE_TIGHTBEAM_BASELINE|function smokeLinux\(|runLinuxStateDriver|validateTightbeamStateSequence/);
  const linuxSmokeAction = await fs.readFile(path.join(repository, ".github/actions/linux-release-smoke/action.yml"), "utf8");
  assert.match(linuxSmokeAction, /--candidate-commit "\$product_commit"/);
  assert.match(workflow, /--candidate-commit "\$\{PRODUCT_COMMIT\}"/);
  assert.match(smoke, /tightbeam-\$\{channel\}-v023-candidate-write/);
  assert.match(smoke, /inspectScreenshotPixels\(visible\.capture\.image, expectedScreenshotColors\)/);
  assert.doesNotMatch(`${smoke}\n${fixture}`, /includeImage/);
  const fixturePath = path.join(repository, "scripts/release/tightbeam-state-smoke-fixture.ts");
  const loader = path.join(repository, "packages/allocator/node_modules/tsx/dist/loader.mjs");
  await assert.rejects(
    exec(process.execPath, ["--import", loader, fixturePath, "--mode", "transition"]),
    (error) => {
      assert.match(error.stderr, /old_version_smoke_mode_forbidden/);
      return true;
    },
  );
  await assert.rejects(
    exec(process.execPath, ["--import", loader, fixturePath, "--baseline-commit", "cf91ef1baab26d6045fac5300487c29d0ddf332d"]),
    (error) => {
      assert.match(error.stderr, /old_version_smoke_inputs_forbidden/);
      return true;
    },
  );
  assert.match(smoke, /validateTightbeamFreshInstallState/);
  assert.match(fixture, /mode: "fresh-install"/);
  assert.doesNotMatch(fixture, /runPhase\("baseline"|runPhase\("candidate"|runPhase\("rollback"/);
  assert.match(specification, /Smoke is an explicit candidate-only gate/);
  assert.match(specification, /Historical old-version results\s+remain archived/);
});
