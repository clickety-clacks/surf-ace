import "./test-release-env.mjs";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
  unpackElectronArchive,
} from "./release-lib.mjs";
import { compareReleaseBuilds } from "./compare-release-builds.mjs";
import { cargoLockedPackages, lockedPackages, packagedProductionInventory, workspaceProductionInventory } from "./lockfile-inventory.mjs";
import { verifySri } from "./verify-sri.mjs";
import {
  assembleTightbeamCliStage,
  assertTightbeamLinuxQualificationClaims,
  buildTightbeamLinuxQualification,
  buildTightbeamRelease,
  installLinuxElectronLauncher,
  TIGHTBEAM_CLI_FILES,
  copyTightbeamSkillAsset,
  verifyTightbeamSkillAsset,
  verifyTightbeamOperatingSkillManifest,
  verifyTightbeamSkillDescribesCli,
  verifyStandaloneElectronSource,
  writeTightbeamManifest,
  verifyTightbeamCliStage,
} from "./build-tightbeam-release.mjs";
import {
  SURF_ACE_APPLIANCE_ASSET,
  TIGHTBEAM,
  tightbeamBuildCommands,
  tightbeamElectronBuildArgs,
  TIGHTBEAM_PLATFORM_ASSETS,
  TIGHTBEAM_PUBLIC_FILES,
  TIGHTBEAM_ROUTING,
  TIGHTBEAM_SKILL_ASSET,
  TIGHTBEAM_TEST_COMMANDS,
  TIGHTBEAM_TOOLING_TAG,
  TOOLCHAINS,
} from "./tightbeam-release-config.mjs";
import { verifyTightbeamChecksums } from "./smoke-tightbeam-release.mjs";
import { verifyClientAppIdentity } from "./smoke-lib.mjs";
import { verifySmokeReceipt, writeSmokeReceipt } from "./write-smoke-receipt.mjs";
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
test("capture screenshot evidence decodes the expected pixels and rejects a different image", () => {
  const evidence = screenshotFixtureImage(screenshotFixturePng, ["#d93636", "246bce"]);
  assert.equal(evidence.width, 8);
  assert.equal(evidence.height, 4);
  assert.deepEqual(evidence.matchedRgbHex, ["246bce", "d93636"]);
  assert.throws(() => screenshotFixtureImage(screenshotFixturePng, ["#ff00ff"]), /capture_screenshot_expected_pixels_missing/);
  assert.throws(() => screenshotFixtureImage("not a png", ["d93636"]), /capture_screenshot_image_missing/);
});

const exec = promisify(execFile);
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

test("Linux Electron ZIP launcher binds the expected name and documented sandbox contract", async (t) => {
  const builder = await fs.readFile(path.join(repository, "scripts/release/build-tightbeam-release.mjs"), "utf8");
  assert.match(tightbeamElectronBuildArgs("source", "linux").join(" "), /--config\.executableName surf-ace/);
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
  const app = await unpackElectronArchive(archive, path.join(root, "installed"), false);
  const installed = path.join(app, "surf-ace");
  assert.equal(installed, path.join(root, "installed/Surf Ace/surf-ace"));
  assert.equal((await fs.stat(installed)).mode & 0o111, 0o111);
});

test("running Electron release identity binds one app_launch record to the selected version and commit", async (t) => {
  const root = await temporary(t);
  const diagnostic = path.join(root, "client-flight-recorder.ndjson");
  const expected = { version: "0.2.10-rc1", commit: "a".repeat(40) };
  const launch = { event: "app_launch", ...expected };
  await fs.writeFile(diagnostic, `${JSON.stringify(launch)}\n`);
  const identity = await verifyClientAppIdentity(diagnostic, expected);
  assert.deepEqual(identity, { source: "app_launch", ...expected, evidenceSha256: await sha256(diagnostic) });
  for (const mismatch of [{ version: "0.2.10-rc2" }, { commit: "b".repeat(40) }]) {
    await assert.rejects(verifyClientAppIdentity(diagnostic, { ...expected, ...mismatch }), /surf_ace_client_app_identity_mismatch/);
  }
  await fs.appendFile(diagnostic, `${JSON.stringify(launch)}\n`);
  await assert.rejects(verifyClientAppIdentity(diagnostic, expected), /surf_ace_client_app_launch_identity_missing_or_ambiguous/);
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

test("tagless Linux qualification verifies exact HEADs and emits a Linux manifest", async (t) => {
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
    writeManifest: async (input) => {
      assert.deepEqual(input, {
        sourceDir, outputDir, toolingCommit, qualification: true, components: ["linux"],
        qualificationBuildCommands: ["node tooling/scripts/release/build-tightbeam-release.mjs --qualification-only linux"],
      });
      return { files: ["server.tar.gz", "cli.tar.gz", "electron.zip", "manifest.json"], manifestPath: path.join(outputDir, "manifest.json") };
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
  assert.deepEqual(result.files, ["server.tar.gz", "cli.tar.gz", "electron.zip", "manifest.json"]);
  assert.equal(result.manifestPath, path.join(outputDir, "manifest.json"));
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
    writeManifest: async () => ({}),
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

test("Surf Ace v0.2.10-rc2 binds the selected source, hosted assets, and tooling identity", () => {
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
    assets: [...selectedNames.assets, SURF_ACE_APPLIANCE_ASSET],
    manifest: selectedNames.manifest, checksums: "SHA256SUMS",
  });
  assert.equal(TIGHTBEAM_SKILL_ASSET, "surf-ace-skill-v0.2.10-rc2.md");
  assert.equal(TIGHTBEAM.assets.length, 7);
  assert.equal(TIGHTBEAM.sourceTag, selectedNames.sourceTag);
  assert.equal(TOOLCHAINS.macosRunner, "xcode-27");
  assert.equal(TOOLCHAINS.xcode, "27.0");
  assert.deepEqual(TIGHTBEAM_ROUTING, {
    clientOperations: "packaged-cli-via-fleet-service",
    fleetServiceResponsibilities: ["display-enrollment", "fleet-name-allocation", "command-forwarding", "annotation-journal"],
  });
});

test("Tightbeam SHA256SUMS binds exactly the hosted assets and manifest", async (t) => {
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

async function manifestSourceFixture(t) {
  const source = await temporary(t);
  const files = [
    "pnpm-lock.yaml", "packages/cli/Cargo.lock", "packages/electron/package.json",
    "integrations/tightbeam/skills/surf-ace/SKILL.md",
  ];
  for (const relative of files) {
    const output = path.join(source, relative);
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.copyFile(path.join(repository, relative), output);
  }
  const schemas = path.join(source, "packages/allocator/sql");
  await fs.mkdir(schemas, { recursive: true });
  for (const name of ["fleet.sql", "witness.sql", "annotation-journal.sql"]) {
    await fs.writeFile(path.join(schemas, name), `-- fixture: ${name}\n`);
  }
  await fs.mkdir(path.join(source, "packages/appliance"));
  await fs.writeFile(path.join(source, "packages/appliance/compositor.patch"), "fixture patch");
  await fs.writeFile(path.join(source, "packages/appliance/upstream.env"),
    `UPSTREAM_REPOSITORY=https://example.invalid/compositor.git\nUPSTREAM_REVISION=${"a".repeat(40)}\n`);

  return source;
}

async function applianceManifestFixture(t, source, output, upstream = "https://example.invalid/compositor.git") {
  const stage = await temporary(t);
  await fs.writeFile(path.join(stage, "surf-ace-compositor"), "fixture binary", { mode: 0o755 });
  await createDirectoryTarGz(stage, path.basename(SURF_ACE_APPLIANCE_ASSET, ".tar.gz"),
    path.join(output, SURF_ACE_APPLIANCE_ASSET), 1790000000);
  await fs.mkdir(path.join(output, ".receipts"));
  await fs.writeFile(path.join(output, ".receipts/surf-ace-compositor-provenance.json"), JSON.stringify({
    surfAceCommit: TIGHTBEAM.candidateCommit,
    upstreamRepository: upstream,
    upstreamRevision: "a".repeat(40),
    patchSha256: await sha256(path.join(source, "packages/appliance/compositor.patch")),
    cargoLockSha256: "0".repeat(64),
    compiler: "rustc 1.95.0",
    target: TOOLCHAINS.linuxRustTarget,
    archive: SURF_ACE_APPLIANCE_ASSET,
    archiveSha256: await sha256(path.join(output, SURF_ACE_APPLIANCE_ASSET)),
    binarySha256: await sha256(path.join(stage, "surf-ace-compositor")),
  }));

}

test("Tightbeam manifest assembles the hosted assets including the exact skill bytes without iOS distribution signing", async (t) => {
  const outputDir = await temporary(t);
  const sourceDir = await manifestSourceFixture(t);
  const toolingSkillDir = await temporary(t);
  const toolingSkillPath = path.join(toolingSkillDir, "integrations/tightbeam/skills/surf-ace/SKILL.md");
  await fs.mkdir(path.dirname(toolingSkillPath), { recursive: true });
  const toolingSkillBytes = await fs.readFile(path.join(repository, "integrations/tightbeam/skills/surf-ace/SKILL.md"));
  await fs.writeFile(toolingSkillPath, toolingSkillBytes);
  for (const name of TIGHTBEAM.assets) {
    if (name !== TIGHTBEAM_SKILL_ASSET) await fs.writeFile(path.join(outputDir, name), `fixture:${name}\n`);
  }
  await applianceManifestFixture(t, sourceDir, outputDir);
  await copyTightbeamSkillAsset(toolingSkillDir, outputDir);

  const iosXCTest = Object.fromEntries(["build-a", "build-b"].map((lane, index) => {
    const simulatorUUID = `00000000-0000-4000-8000-00000000000${index + 1}`;
    return [lane, {
      xcode: "Xcode 27.3\nBuild version 27C50",
      simulatorUUID,
      command: `xcodebuild test -destination "platform=iOS Simulator,id=${simulatorUUID}"`,
    }];
  }));
  const result = await writeTightbeamManifest({
    outputDir,
    sourceDir,
    toolingCommit: "a".repeat(40),
    iosXCTest,
  });
  const manifest = JSON.parse(await fs.readFile(result.manifestPath, "utf8"));
  assert.equal(manifest.toolchains.xcode, "27.0");
  assert.equal(manifest.toolchains.iosXcode, "27.3");
  const provenance = JSON.parse(await fs.readFile(path.join(outputDir, ".receipts/build-provenance.json"), "utf8"));
  assert.equal(provenance.manifestSha256, await sha256(result.manifestPath));
  assert.deepEqual(provenance.iosXCTest, iosXCTest);
  assert.equal(manifest.iosXCTest, undefined);
  assert.equal(manifest.commands, undefined);
  assert.equal(manifest.acceptance.status, undefined);
  assert.equal(manifest.acceptance.publicationEligible, undefined);
  assert.equal(manifest.toolchains.macosRunner, undefined);
  assert.equal(provenance.toolchains.macosRunner, TOOLCHAINS.macosRunner);
  assert.deepEqual(provenance.commands.tests.filter((command) => command.startsWith("xcodebuild test ")),
    Object.values(iosXCTest).map(({ command }) => command));
  // The published manifest keeps every customer verification identity...
  assert.equal(manifest.formatVersion, 2);
  assert.deepEqual(manifest.source, { commit: TIGHTBEAM.candidateCommit, tag: TIGHTBEAM.sourceTag });
  assert.deepEqual(manifest.tooling, { commit: "a".repeat(40), tag: TIGHTBEAM_TOOLING_TAG });
  assert.deepEqual(manifest.lockfiles, {
    cargoSha256: await sha256(path.join(sourceDir, "packages/cli/Cargo.lock")),
    pnpmSha256: await sha256(path.join(sourceDir, "pnpm-lock.yaml")),
  });
  assert.ok(manifest.dependencyInventory.cargo.length > 0 && manifest.dependencyInventory.node.length > 0);
  for (const asset of manifest.assets) {
    assert.equal(asset.sha256, await sha256(path.join(outputDir, asset.name)));
    assert.equal(manifest.checksums[asset.name], asset.sha256);
  }
  assert.equal(manifest.toolchains.node, TOOLCHAINS.node);
  assert.equal(manifest.toolchains.pnpm, TOOLCHAINS.pnpm);
  assert.equal(manifest.toolchains.rust, TOOLCHAINS.rust);
  // ...while qualification evidence stays only in the retained receipt.
  const publishedText = await fs.readFile(result.manifestPath, "utf8");
  for (const privateDetail of [
    ...Object.values(iosXCTest).map(({ simulatorUUID }) => simulatorUUID), "xcodebuild", "iOS Simulator",
    `"${TOOLCHAINS.macosRunner}"`, "macosRunner", "operator-approval", "publicationEligible", ".receipts", "pnpm install",
  ]) assert.equal(publishedText.includes(privateDetail), false, `published manifest omits ${privateDetail}`);
  assert.deepEqual(provenance.source, { commit: TIGHTBEAM.candidateCommit });
  assert.deepEqual(provenance.tooling, { commit: "a".repeat(40) });
  assert.deepEqual(provenance.acceptance, { publicationEligible: false, status: "pending-separate-smoke-and-operator-approval" });
  assert.ok(provenance.commands.build.length > 0);
  assert.equal(result.files.some((name) => name.startsWith(".receipts")), false, "receipts are outside the public file list");
  assert.deepEqual(result.files, TIGHTBEAM_PUBLIC_FILES);
  assert.deepEqual(manifest.assets.map(({ name }) => name), TIGHTBEAM.assets);
  const schemaNames = ["fleet.sql", "witness.sql", "annotation-journal.sql"];
  assert.deepEqual(manifest.serverPackage.freshSchemas, await Promise.all(schemaNames.map(async (name) => {
    const bytes = await fs.readFile(path.join(sourceDir, "packages/allocator/sql", name));
    return { path: `server/sql/${name}`, sha256: createHash("sha256").update(bytes).digest("hex"), sizeBytes: bytes.length };
  })));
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
  assert.deepEqual((await fs.readdir(outputDir)).filter((name) => name !== ".receipts").sort(), [...TIGHTBEAM_PUBLIC_FILES].sort());

  await fs.writeFile(path.join(outputDir, TIGHTBEAM_SKILL_ASSET), "changed skill bytes\n");
  await assert.rejects(writeTightbeamManifest({
    outputDir,
    sourceDir,
    toolingCommit: "a".repeat(40),
  }), /tightbeam_skill_asset_source_mismatch/);
  await copyTightbeamSkillAsset(toolingSkillDir, outputDir);

  await fs.writeFile(path.join(outputDir, "surf-ace-ios-ipad-v0.2.1.ipa"), "stale\n");
  await assert.rejects(writeTightbeamManifest({
    outputDir,
    sourceDir,
    toolingCommit: "a".repeat(40),
  }), /public_file_set_mismatch/);
});

test("each single-platform manifest includes and hashes the shared skill asset", async (t) => {
  for (const component of ["linux", "macos"]) {
    await t.test(component, async (subtest) => {
      const outputDir = await temporary(subtest);
      const sourceDir = await manifestSourceFixture(subtest);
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
      if (component === "linux") await applianceManifestFixture(subtest, sourceDir, outputDir);
      const result = await writeTightbeamManifest({
        components: [component],
        outputDir,
        sourceDir,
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
      assert.deepEqual((await fs.readdir(outputDir)).filter((name) => name !== ".receipts").sort(), [...result.files].sort());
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

  const visionBuildDir = path.join(root, "Build/Products/Release-xros");
  const vision = spawnSync("/bin/sh", [scriptPath], {
    cwd: repository,
    encoding: "utf8",
    env: { ...env, TARGET_BUILD_DIR: visionBuildDir, PLATFORM_NAME: "xros", CI_PRODUCT_PLATFORM: "visionOS" },
  });
  assert.equal(vision.status, 0, `${vision.stdout}\n${vision.stderr}`);
  const visionSkillDir = path.join(visionBuildDir, "SurfAce.app/SurfAceOperatingSkill");
  assert.deepEqual(await fs.readFile(path.join(visionSkillDir, "SKILL.md")), sourceSkill);
  const visionManifest = JSON.parse(await fs.readFile(path.join(visionSkillDir, "manifest.json"), "utf8"));
  assert.deepEqual(visionManifest.operatingSkill, { ...manifest.operatingSkill, clientPlatforms: ["visionos"] });
  assert.equal(visionManifest.xcodeCloudPlatform, "visionOS");
});

test("a platform manifest cannot be written without the canonical skill asset", async (t) => {
  const outputDir = await temporary(t);
  const sourceDir = await manifestSourceFixture(t);
  const skillPath = path.join(sourceDir, "integrations/tightbeam/skills/surf-ace/SKILL.md");
  await fs.unlink(skillPath);
  for (const name of TIGHTBEAM_PLATFORM_ASSETS.linux) {
    await fs.writeFile(path.join(outputDir, name), `fixture:${name}\n`);
  }
  await assert.rejects(writeTightbeamManifest({
    components: ["linux"],
    outputDir,
    sourceDir,
    toolingCommit: "c".repeat(40),
  }), { code: "ENOENT", path: skillPath });
  await assert.rejects(fs.access(path.join(outputDir, TIGHTBEAM.manifest)));
});

test("packaged CLI help matches the release version and the shipped guide examples", async (t) => {
  const root = await temporary(t);
  const skillFile = path.join(root, "integrations/tightbeam/skills/surf-ace/SKILL.md");
  const binary = path.join(root, "surf-ace");
  const guide = [
    "surf-ace list",
    "surf-ace show 1 https://example.com/",
    "surf-ace show bg114 --markdown document.md",
    "surf-ace status REQUEST_ID",
    "surf-ace capture 1 --out pane.png",
    'surf-ace --state-root "$STATE" annotations watch --consumer-id reader',
  ].join("\n");
  const commandNames = ["list", "show", "status", "capture", "annotations watch", "annotations ack"];
  const help = { ok: true, result: {
    global: { version: TIGHTBEAM.version },
    commands: commandNames.map((name) => ({ name })),
  } };
  await fs.mkdir(path.dirname(skillFile), { recursive: true });
  await fs.writeFile(skillFile, guide);
  await fs.writeFile(binary, `#!/bin/sh\ncat <<'HELP'\n${JSON.stringify(help)}\nHELP\n`, { mode: 0o755 });
  assert.deepEqual(await verifyTightbeamSkillDescribesCli(binary, root), commandNames);
  await assert.rejects(verifyTightbeamSkillDescribesCli(binary, root, "99.0.0"), /surf_ace_cli_build_version_mismatch/);
  await fs.writeFile(skillFile, guide.replace(" --markdown document.md", " https://example.com/"));
  await assert.rejects(verifyTightbeamSkillDescribesCli(binary, root), /surf_ace_skill_authored_content_example_missing/);
});

test("candidate skill verification rejects bytes from a different checkout", async (t) => {
  const outputDir = await temporary(t);
  const product = await temporary(t);
  const tooling = await temporary(t);
  const skillPath = "integrations/tightbeam/skills/surf-ace/SKILL.md";
  for (const checkout of [product, tooling]) {
    const file = path.join(checkout, skillPath);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, checkout === product ? "product skill\n" : "different tooling skill\n");
  }

  await copyTightbeamSkillAsset(product, outputDir);
  const verified = await verifyTightbeamSkillAsset(product, outputDir);
  assert.equal(verified.sha256, createHash("sha256").update("product skill\n").digest("hex"));
  await assert.rejects(verifyTightbeamSkillAsset(tooling, outputDir), /tightbeam_skill_asset_source_mismatch/);
});

test("Tightbeam manifest inventory follows only Electron production dependencies", async () => {
  const inventory = await workspaceProductionInventory(path.join(repository, "pnpm-lock.yaml"), "packages/electron");
  const names = new Set(inventory.map(({ name }) => name));
  for (const name of ["bonjour-service", "linkedom", "pdfjs-dist", "ws"]) assert.ok(names.has(name));
  for (const name of ["electron", "electron-builder", "esbuild", "typescript"]) assert.equal(names.has(name), false);
  assert.ok(inventory.every(({ integrity }) => integrity.startsWith("sha512-")));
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
    assert.match(guide, /SURF_ACE_URL/);
    assert.match(guide, /bin\/surf-ace list/);
    assert.match(guide, /bin\/surf-ace show/);
    assert.doesNotMatch(guide, /--registry|--endpoint/);
    guides.push(guide.replace(`# Surf Ace standalone ${platform} CLI`, "# Surf Ace standalone PLATFORM CLI"));
    await fs.chmod(path.join(stage, "bin/surf-ace"), 0o644);
    await assert.rejects(verifyTightbeamCliStage(stage), /tightbeam_cli_not_executable/);
    await fs.chmod(path.join(stage, "bin/surf-ace"), 0o755);
    await fs.writeFile(path.join(stage, "server.cjs"), "must not ship\n");
    await assert.rejects(verifyTightbeamCliStage(stage), /tightbeam_cli_runtime_closure_mismatch/);
  }
  assert.equal(guides[0], guides[1]);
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
    if (!["./tooling/.github/actions/linux-release-smoke", "./.github/workflows/packaged-upgrade.yml"].includes(action)) {
      assert.match(action, /@[0-9a-f]{40}$/);
    }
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
  assert.match(linuxSmokeAction, /with-qualification-postgres\.sh/);
  assert.match(linuxSmokeAction, /qualify-packaged-upgrade\.mjs/);
  assert.match(workflow, /subject-path: release\/\.receipts\/linux-smoke-receipt\.json/);
  assert.match(workflow, /subject-path: release\/\.receipts\/macos-smoke-receipt\.json/);
  const linuxCompareStart = workflow.indexOf("  compare-linux:\n");
  const macosCompareStart = workflow.indexOf("  compare-macos:\n");
  const aggregateCompareStart = workflow.indexOf("  compare-all-assets:\n");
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
  const qualifyStart = workflow.indexOf("  qualify:\n", assemblerStart);
  const assemblerJob = workflow.slice(assemblerStart, qualifyStart);
  const qualifyJob = workflow.slice(qualifyStart, publishStart);
  const publishJob = workflow.slice(publishStart);
  for (const dependency of ["test-ios", "summarize-ios-tests", "compare-linux", "compare-macos", "compare-all-assets"]) {
    assert.ok(assemblerJob.includes(`- ${dependency}\n`), `final assembly does not wait for ${dependency}`);
  }
  for (const dependency of ["test-ios", "summarize-ios-tests", "smoke-linux", "smoke-macos", "assemble"]) {
    assert.ok(qualifyJob.includes(`- ${dependency}\n`), `qualification does not wait for ${dependency}`);
  }
  assert.match(workflow, /needs\.smoke-linux\.outputs\.gate_state == 'passed'/);
  assert.match(workflow, /needs\.smoke-macos\.outputs\.gate_state == 'passed'/);
  assert.match(qualifyJob, /needs\.assemble\.outputs\.has_linux == 'true'/);
  assert.match(qualifyJob, /needs\.assemble\.outputs\.has_macos == 'true'/);
  assert.match(publishJob, /verifyTightbeamOperatingSkillManifest\(manifest\)/);
  // Customer notes freeze in qualify; publication uses that frozen text and never regenerates it.
  assert.match(qualifyJob, /OPERATING_SKILL_SHA256/);
  assert.match(qualifyJob, /Surf Ace operating skill asset:/);
  assert.match(qualifyJob, /iPad TestFlight uses the Xcode Cloud build for product commit/);
  assert.match(qualifyJob, /The tooling tag version label differs from the product tag version label/);
  assert.doesNotMatch(publishJob, /cat > release-notes\.md/);
  assert.match(publishJob, /cp customer-evidence\/release-notes\.md release-notes\.md/);
  assert.match(publishJob, /--notes-file release-notes\.md/);
  assert.match(publishJob, /release_assets\+=\("release\/\$\{name\}"\)/);
  assert.match(workflow, /VERSION_NAME_MISMATCH/);
  assert.doesNotMatch(workflow, /test "\$\{tooling_version\}" = "\$\{product_version\}"/);
  const buildCommands = tightbeamBuildCommands(["linux", "macos"]);
  assert.doesNotMatch(buildCommands.join("\n"), /xcodebuild archive|-exportArchive|\.ipa\b/);
  for (const platform of ["linux", "mac"]) {
    const desktop = buildCommands.find((command) => command.includes(`electron-builder --${platform} `));
    assert.ok(desktop.includes(`--config.extraMetadata.version ${TIGHTBEAM.version}`));
  }
  const cliBuilds = buildCommands.filter((command) => command.includes(" cargo build "));
  assert.equal(cliBuilds.length, 2);
  for (const command of cliBuilds) {
    assert.ok(command.includes(`SURF_ACE_BUILD_COMMIT=${TIGHTBEAM.candidateCommit}`));
    assert.ok(command.includes(`SURF_ACE_BUILD_VERSION=${TIGHTBEAM.version}`));
  }
});

test("publication requires every platform gate and both packaged desktop candidates", async () => {
  const workflow = await fs.readFile(path.join(repository, ".github/workflows/release-tightbeam.yml"), "utf8");
  const publish = workflow.slice(workflow.indexOf("\n  qualify:\n"), workflow.indexOf("\n  publish:\n"));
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
  const inputs = { phase: "prepare", run_smoke: true, run_linux_smoke_only: false };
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
  assert.equal(eligible(), true, "a complete passing release can qualify for later publication");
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
  inputs.phase = "publish-prepared";
  assert.equal(eligible(), false, "publish-prepared cannot build a new qualification");
  inputs.phase = "prepare";
  inputs.run_linux_smoke_only = true;
  assert.equal(eligible(), false, "Linux-only runs cannot publish");
});

test("the release iOS XCTest gate pins the configured Xcode and the iOS 27.3 simulator runtime", async () => {
  const workflow = await fs.readFile(path.join(repository, ".github/workflows/release-tightbeam.yml"), "utf8");
  const start = workflow.indexOf("\n  test-ios:\n");
  assert.ok(start >= 0, "release workflow contains the test-ios job");
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n  [a-z][a-z0-9-]*:\n/);
  const job = next >= 0 ? rest.slice(0, next + 1) : rest;
  const xcode = TOOLCHAINS.iosXcode;
  const iosRuntime = "27.3";
  assert.equal(xcode, "27.3");

  assert.ok(job.includes(`grep -Fxq 'Xcode ${xcode}' "$IOS_EVIDENCE_DIR/xcode-version.txt"`),
    "test-ios accepts only the configured Xcode version");
  assert.ok(job.includes(`Pinned Xcode ${xcode} is missing`), "missing-Xcode error names the configured version");
  assert.ok(job.includes(`Expected Xcode ${xcode} at`), "wrong-Xcode error names the configured version");
  assert.ok(job.includes(`grep -F 'iOS ${iosRuntime}'`), "test-ios requires the iOS 27.3 simulator runtime");
  assert.ok(job.includes(`com.apple.CoreSimulator.SimRuntime.iOS-${iosRuntime.replace(".", "-")} >`),
    "the job-owned simulator is created on the iOS 27.3 runtime");

  const xcodeMentions = new Set([...job.matchAll(/Xcode (\d+\.\d+)/g)].map(([, version]) => version));
  assert.deepEqual([...xcodeMentions], [xcode], "test-ios names no other Xcode version");
  const runtimeMentions = new Set([
    ...[...job.matchAll(/iOS (\d+\.\d+)/g)].map(([, version]) => version),
    ...[...job.matchAll(/SimRuntime\.iOS-(\d+)-(\d+)/g)].map(([, major, minor]) => `${major}.${minor}`),
  ]);
  assert.deepEqual([...runtimeMentions], [iosRuntime], "test-ios names no other iOS runtime");
});

// Customer-boundary journey: the release owner's path from an assembled
// candidate to publication, driven through the real release scripts the
// workflow invokes. The reader is a job-owned stand-in, so this proves the
// gate's wiring and decisions, never a real model read of a release.
const customerBoundary = path.join(repository, "scripts/release/customer-boundary");
// The shipped `notes retry` help entry, taken from the CLI help source the package prints.
const [, notesRetryUsage, notesRetrySummary] = (await fs.readFile(path.join(repository, "packages/cli/src/help.rs"), "utf8"))
  .match(/\("notes retry", "([^"]+)", "([^"]+)"\)/);
const customerHelp = {
  ok: true,
  result: {
    global: { binary: "surf-ace", version: TIGHTBEAM.version, options: ["--service URL", "--state-root DIR", "--provider NAME"] },
    commands: [
      { name: "list", usage: "list" },
      { name: "notes list", usage: "notes list [--state open|closed] [--status pending|accepted|answered|outstanding]" },
      { name: "notes retry", usage: notesRetryUsage, summary: notesRetrySummary },
    ],
  },
};

function electronAsar(files) {
  // Minimal Electron ASAR: size pickle, header pickle, then file data.
  let offset = 0;
  const entries = {};
  for (const [name, text] of Object.entries(files)) {
    entries[name] = { size: Buffer.byteLength(text), offset: String(offset) };
    offset += Buffer.byteLength(text);
  }
  const header = Buffer.from(JSON.stringify({ files: entries }));
  const padding = Buffer.alloc((4 - (header.length % 4)) % 4);
  const headerSize = 8 + header.length + padding.length;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerSize, 4);
  prefix.writeUInt32LE(headerSize - 4, 8);
  prefix.writeUInt32LE(header.length, 12);
  return Buffer.concat([prefix, header, padding, ...Object.values(files).map((text) => Buffer.from(text))]);
}

async function customerCandidate(t, { cliGuide, appGuide, serverGuide, readme: readmeText, extra = {} }) {
  const outputDir = await temporary(t);
  const sourceDir = await manifestSourceFixture(t);
  const skill = [
    "# Surf Ace",
    "Run `surf-ace list` to read the fleet, then `surf-ace notes list --status outstanding`.",
    "",
  ].join("\n");
  await fs.writeFile(path.join(sourceDir, "integrations/tightbeam/skills/surf-ace/SKILL.md"), skill);
  const stage = await temporary(t);
  const tree = async (root, files) => {
    for (const [relative, bytes] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
      if (bytes?.symlink) await fs.symlink(bytes.symlink, path.join(root, relative));
      else await fs.writeFile(path.join(root, relative), bytes);
    }
    return root;
  };
  const [server, cli, electron] = TIGHTBEAM_PLATFORM_ASSETS.linux.filter((name) => !name.includes("compositor"));
  await createDirectoryTarGz(await tree(path.join(stage, "server"), {
    "README.md": serverGuide ?? "# Service\nStart the foreground fleet service with `bin/surf-ace-server`.\n",
    "bin/surf-ace-server": await fs.readFile(path.join(repository, "scripts/release/tightbeam-server-launcher.cjs")),
    ...extra.server,
  }), "surf-ace-server", path.join(outputDir, server), 1790000000);
  await createDirectoryTarGz(await tree(path.join(stage, "cli"), {
    "README.md": cliGuide,
    "docs/use.md": "# Usage\n`surf-ace notes list --status outstanding`\n",
    "bin/surf-ace": Buffer.from("\x7fELF\0native"),
    ...extra.cli,
  }), "surf-ace-cli", path.join(outputDir, cli), 1790000000);
  await createDirectoryZip(await tree(path.join(stage, "electron"), {
    "resources/app.asar": electronAsar({ "guide.md": appGuide, ...extra.asar }),
  }), "Surf Ace", path.join(outputDir, electron), 1790000000);
  // A reserved example host keeps Check A's public-link fetch off the network.
  const upstream = "https://compositor.example.com/compositor.git";
  await fs.writeFile(path.join(sourceDir, "packages/appliance/upstream.env"),
    `UPSTREAM_REPOSITORY=${upstream}\nUPSTREAM_REVISION=${"a".repeat(40)}\n`);
  await applianceManifestFixture(t, sourceDir, outputDir, upstream);
  await writeTightbeamManifest({ components: ["linux"], outputDir, sourceDir, toolingCommit: "b".repeat(40) });
  const helps = await temporary(t);
  await tree(helps, { "tightbeam-cli-help-linux-build-a/cli-help.json": JSON.stringify(customerHelp) });
  const readme = path.join(sourceDir, "README.md");
  await fs.writeFile(readme, readmeText ?? [
    "# Surf Ace",
    `Download [the skill](https://github.com/clickety-clacks/surf-ace/releases/download/${TIGHTBEAM.sourceTag}/${TIGHTBEAM_SKILL_ASSET}).`,
    "Run `surf-ace list` against https://fleet.example.com.",
    "",
  ].join("\n"));
  return { outputDir, readme, helps };
}

function customerScript(name, args, env = {}) {
  const result = spawnSync("python3", [path.join(customerBoundary, name), ...args], {
    encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", ...env },
  });
  assert.equal(result.error, undefined);
  return result;
}

const frozenNotes = `Surf Ace v${TIGHTBEAM.version}.\n\nIncluded components: linux,skill.\nRun \`surf-ace list\` after installing.\n`;

async function assembleCustomerEvidence(t, candidate, runId, notes = frozenNotes) {
  // Assembly inventories the candidate and runs A; qualify then freezes the
  // customer notes and smoke receipts into the same evidence and reruns A.
  const evidence = await temporary(t);
  const inventory = path.join(evidence, "inventory.json");
  const assembly = customerScript("customer_boundary.py", [
    "--payload", candidate.outputDir, "--readme", candidate.readme, "--helps", candidate.helps,
    "--run-id", runId, "--attempt", "1", "--output", inventory,
  ]);
  assert.equal(assembly.status, 0, assembly.stderr);
  const checkA = customerScript("check_customer_references.py", [inventory, "--output", path.join(evidence, "check-a.json")]);
  const assemblyA = JSON.parse(await fs.readFile(path.join(evidence, "check-a.json"), "utf8"));
  const assemblyInventory = path.join(evidence, "..", `${path.basename(evidence)}-assembly-inventory.json`);
  await fs.copyFile(inventory, assemblyInventory);
  if (checkA.status !== 0) return { evidence, inventory, checkA, a: assemblyA, assemblyA };
  await fs.writeFile(path.join(evidence, "release-notes.md"), notes);
  await fs.mkdir(path.join(evidence, "smoke-receipts"));
  await fs.writeFile(path.join(evidence, "smoke-receipts/linux-smoke-receipt.json"), JSON.stringify({ channel: "tightbeam-linux" }));
  const frozen = customerScript("finalize_release_text.py", [evidence]);
  assert.equal(frozen.status, 0, frozen.stderr);
  const finalA = customerScript("check_customer_references.py", [inventory, "--output", path.join(evidence, "check-a.json")]);
  return { evidence, inventory, assemblyInventory, checkA: finalA, assemblyA,
    a: JSON.parse(await fs.readFile(path.join(evidence, "check-a.json"), "utf8")) };
}

async function candidateDigests(root) {
  const digests = {};
  for (const name of (await fs.readdir(root)).filter((entry) => entry !== ".receipts").sort()) {
    digests[name] = await sha256(path.join(root, name));
  }
  return digests;
}

async function prepareHandoff(workspace, runId, change = () => {}) {
  // Run the qualify job's own record writer, then the real prepared-run verifier
  // against a GitHub API stand-in describing that run.
  const workflow = await fs.readFile(path.join(repository, ".github/workflows/release-tightbeam.yml"), "utf8");
  const writer = workflow.match(/python3 - <<'PYTHON'\n([\s\S]+?)\n\s*PYTHON\n/)[1].replace(/^ {10}/gm, "");
  const room = await fs.mkdtemp(path.join(workspace, "prepare-"));
  const tooling = "b".repeat(40);
  const values = Object.fromEntries(writer.match(/keys = "([^"]+)"/)[1].split(" ").map((key) => [key, "x"]));
  Object.assign(values, {
    CANDIDATE_ARTIFACT_ID: "902", CUSTOMER_BOUNDARY_ARTIFACT_ID: "903", UPGRADE_LINUX_ARTIFACT_ID: "904",
    UPGRADE_MACOS_ARTIFACT_ID: "905", PRODUCT_COMMIT: TIGHTBEAM.candidateCommit, PRODUCT_TAG: TIGHTBEAM.sourceTag,
    TOOLING_TAG: TIGHTBEAM_TOOLING_TAG, HAS_LINUX: "true", HAS_MACOS: "true", IOS_TEST_STATE: "passed",
  });
  const written = spawnSync("python3", ["-c", writer], { cwd: room, encoding: "utf8", env: {
    ...process.env, PYTHONDONTWRITEBYTECODE: "1", ...values, GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: "1", GITHUB_SHA: tooling,
    GITHUB_REPOSITORY: "clickety-clacks/surf-ace" } });
  assert.equal(written.status, 0, written.stderr);
  const artifact = (name) => ({ expired: false, name, workflow_run: { id: Number(runId), head_sha: tooling } });
  const api = {
    run: { workflow_id: 11, head_sha: tooling, event: "workflow_dispatch", status: "completed" },
    workflow: { path: ".github/workflows/release-tightbeam.yml" },
    jobs: [{ name: "qualify", conclusion: "success" }, { name: "assemble", conclusion: "success" }],
    artifacts: { "901": artifact("release-qualification-attempt-1"), "902": artifact("tightbeam-release-candidate-attempt-1"),
      "903": artifact("customer-boundary-qualified-attempt-1"), "904": artifact("upgrade-linux"), "905": artifact("upgrade-macos") },
  };
  change(api);
  await fs.writeFile(path.join(room, "api.json"), JSON.stringify(api));
  const result = spawnSync("python3", ["-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
from verify_prepared_release import verify
api = json.load(open("api.json"))
def get(route):
    if route.endswith("/runs/${runId}"): return api["run"]
    if "/workflows/" in route: return api["workflow"]
    if "/jobs?" in route: return {"jobs": api["jobs"]}
    return api["artifacts"][route.rsplit("/", 1)[1]]
print(json.dumps(verify(json.load(open("qualification.json")), "${runId}", "901", sys.argv[2],
    "clickety-clacks/surf-ace", sys.argv[3], sys.argv[4], sys.argv[5], get)))
`, customerBoundary, TIGHTBEAM.candidateCommit, tooling, TIGHTBEAM.sourceTag, TIGHTBEAM_TOOLING_TAG],
  { cwd: room, encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
  return { status: result.status, stderr: result.stderr, exported: result.status === 0 ? JSON.parse(result.stdout) : null };
}

test("customer release journey: built packages publish only after clean A and an exact context-blank B", async (t) => {
  const workspace = await temporary(t);
  const calls = path.join(workspace, "reader-calls.jsonl");
  const reader = path.join(workspace, "reader.py");
  await fs.writeFile(reader, String.raw`import json, os, sys
prompt = sys.stdin.read()
with open(os.environ["FIXTURE_READER_LOG"], "a") as log:
    log.write(json.dumps({"home": os.environ.get("HOME"), "cwd": os.getcwd(),
        "entries": os.listdir("."), "leaked": sorted(k for k in os.environ if k.startswith(("TIGHTBEAM_", "CLAUDE_", "CODEX_", "ORG_")))}) + "\n")
if "checked_terms" in prompt:
    terms = json.loads(prompt.rsplit("\n", 1)[1])
    known = terms if os.environ.get("FIXTURE_READER_KNOWS") else []
    print(json.dumps({"tools": [], "known_terms": known, "checked_terms": terms}))
elif os.environ.get("FIXTURE_READER_FLAG") and os.environ["FIXTURE_READER_FLAG"] in prompt.split("<file>", 1)[1]:
    print(json.dumps({"org_specific": True, "findings": [{"quote": os.environ["FIXTURE_READER_FLAG"], "why": "Assumes the author's own runner"}]}))
else:
    print(json.dumps({"org_specific": False, "findings": []}))
`);
  const readerEnv = (extra = {}) => ({
    CUSTOMER_READER_BLANK_TERMS: JSON.stringify(["private fixture organization"]),
    FIXTURE_READER_LOG: calls,
    TIGHTBEAM_FIXTURE_LEAK: "must not reach the reader",
    ...extra,
  });
  const readB = async (inventory, name, extra, allowlist) => {
    const output = path.join(workspace, name);
    const result = customerScript("check_customer_reader.py", [
      inventory, "--reader-command", `python3 -I ${reader}`, "--model", "fixture-stand-in", "--output", output,
      ...(allowlist ? ["--allowlist", allowlist] : []),
    ], readerEnv(extra));
    return { result, output, report: JSON.parse(await fs.readFile(output, "utf8")) };
  };
  const committedAllowlist = path.join(customerBoundary, "allowlist.json");
  assert.deepEqual(JSON.parse(await fs.readFile(committedAllowlist, "utf8")).entries, [], "the exact-approval allowlist ships empty");
  const publish = async (candidate, evidence, reportPath, { runId = "7001", tooling = "b".repeat(40), allowlist = committedAllowlist, reportJson, reportUrl } = {}) => {
    const output = path.join(workspace, `publish-${Math.random().toString(16).slice(2)}.json`);
    const result = customerScript("verify_customer_reader_report.py", [
      "--payload", candidate.outputDir, "--evidence", evidence,
      ...(reportJson !== undefined ? ["--report-json", reportJson] : []),
      ...(reportUrl !== undefined ? ["--report-url", reportUrl] : reportJson === undefined ? ["--report-url", `file://${reportPath}`] : []),
      "--run-id", runId, "--source-commit", TIGHTBEAM.candidateCommit, "--tooling-commit", tooling,
      "--allowlist", allowlist, "--output", output,
    ]);
    return { status: result.status, ...JSON.parse(await fs.readFile(output, "utf8")) };
  };

  // Clean package: assembly inventories every built surface and A resolves its references.
  const appGuide = "# Packaged app\nUse `surf-ace list` to see panes.\n";
  const clean = await customerCandidate(t, {
    cliGuide: "# CLI\nRun `./bin/surf-ace list`. See [usage](docs/use.md).\nAfter a lost connection, run `./bin/surf-ace notes retry OPERATION_ID`.\n",
    appGuide,
  });
  const assembled = await assembleCustomerEvidence(t, clean, "7001");
  assert.equal(assembled.checkA.status, 0, JSON.stringify(assembled.a.findings));
  assert.equal(assembled.a.clean, true);
  assert.deepEqual(assembled.a.findings, []);
  const cli = TIGHTBEAM_PLATFORM_ASSETS.linux.find((name) => name.startsWith("surf-ace-cli-"));
  const electron = TIGHTBEAM_PLATFORM_ASSETS.linux.find((name) => name.startsWith("surf-ace-electron-"));
  for (const surface of ["README.md", `${cli}!/surf-ace-cli/README.md`, `${electron}!/Surf Ace/resources/app.asar!/guide.md`,
    TIGHTBEAM_SKILL_ASSET, "cli-help/tightbeam-cli-help-linux-build-a.json"]) {
    assert.ok(assembled.a.files_read.includes(surface), `Check A reads ${surface}`);
  }
  // Customer-facing retry help: the packaged guide's retry command resolves against the shipped help entry,
  // which describes only the customer retry and no retired internal operations.
  assert.equal(notesRetrySummary, "Retry a saved accept or reply with its original identity and payload.");
  assert.ok(assembled.a.files_read.includes(`${cli}!/surf-ace-cli/README.md`) && assembled.a.findings.length === 0,
    "the packaged retry command resolves against packaged help");
  // The public manifest is read as customer text; its retained build receipt is bound to those
  // exact manifest bytes and never enters the customer inventory.
  const manifestName = (await fs.readdir(clean.outputDir)).find((name) => /^surf-ace-v.*-manifest\.json$/.test(name));
  assert.ok(assembled.a.files_read.includes(manifestName), "Check A reads the published manifest");
  const receipt = JSON.parse(await fs.readFile(path.join(clean.outputDir, ".receipts/build-provenance.json"), "utf8"));
  const assemblyRows = JSON.parse(await fs.readFile(assembled.assemblyInventory, "utf8"));
  assert.equal(receipt.manifestSha256, assemblyRows.candidate_identity.manifest_sha256);
  assert.equal(receipt.manifestSha256, await sha256(path.join(clean.outputDir, manifestName)));
  assert.deepEqual(receipt.acceptance, { publicationEligible: false, status: "pending-separate-smoke-and-operator-approval" });
  assert.ok(receipt.commands.build.length > 0 && receipt.toolchains.macosRunner);
  assert.equal(assemblyRows.files.some(({ file }) => file.includes(".receipts")), false);
  assert.equal(Object.keys(assemblyRows.texts).some((name) => name.includes(".receipts")), false);
  assert.ok(assemblyRows.texts["cli-help/tightbeam-cli-help-linux-build-a.json"].includes(notesRetrySummary));
  const publishedManifest = assemblyRows.texts[manifestName];
  for (const privateDetail of ["publicationEligible", "operator-approval", "macosRunner", `"${receipt.toolchains.macosRunner}"`]) {
    assert.equal(publishedManifest.includes(privateDetail), false, `customer manifest omits ${privateDetail}`);
  }
  assert.equal(Object.hasOwn(JSON.parse(publishedManifest), "commands"), false);
  assert.equal(assembled.assemblyA.clean, true, "assembly-time A passes before notes freeze");
  assert.ok(assembled.a.files_read.includes("release/release-notes.md"), "final A reads the frozen release notes");
  const finalInventory = JSON.parse(await fs.readFile(assembled.inventory, "utf8"));
  assert.equal(finalInventory.candidate_identity.release_notes_sha256, await sha256(path.join(assembled.evidence, "release-notes.md")));
  assert.deepEqual(Object.keys(finalInventory.retained_evidence), ["smoke-receipts/linux-smoke-receipt.json"]);
  assert.ok(assembled.a.skipped_files.some(({ file }) => file === `${cli}!/surf-ace-cli/bin/surf-ace`), "native binary is skipped with a reason");
  assert.ok(assembled.a.runtime_references.some(({ reason }) => reason === "Resolves to exact prepared release asset"));
  const before = await candidateDigests(clean.outputDir);

  // Prepare's qualify job saves the handoff; publish-prepared recovers it from GitHub's
  // record of that run before it downloads anything by artifact ID.
  const handoff = await prepareHandoff(workspace, "7001");
  assert.equal(handoff.exported.PREPARED_RUN_ID, "7001");
  assert.equal(handoff.exported.CUSTOMER_BOUNDARY_ARTIFACT_ID, "903");
  assert.equal(handoff.exported.CANDIDATE_ARTIFACT_ID, "902");
  for (const [label, change] of [
    ["the qualify job did not succeed", (api) => { api.jobs[0].conclusion = "failure"; }],
    ["evidence came from another run", (api) => { api.artifacts["903"].workflow_run.id = 7002; }],
    ["evidence expired", (api) => { api.artifacts["903"].expired = true; }],
    ["evidence is the unfrozen assembly artifact", (api) => { api.artifacts["903"].name = "customer-boundary-attempt-1"; }],
    ["the prepare run used other tooling", (api) => { api.run.head_sha = "c".repeat(40); }],
  ]) {
    const refused = await prepareHandoff(workspace, "7001", change);
    assert.notEqual(refused.status, 0, label);
    assert.match(refused.stderr, /ValueError/, label);
  }

  // First publish-prepared dispatch: no B report at the supplied URL yet, so it fails closed.
  const ownerReport = path.join(workspace, "owner-check-b.json");
  const waiting = await publish(clean, assembled.evidence, ownerReport);
  assert.equal(waiting.status, 1);
  assert.equal(waiting.clean, false);
  assert.ok(waiting.errors.length > 0, "missing B is recorded as a publication refusal");

  // Off-CI B on the retained inventory: every call is a fresh empty room with no org context.
  const cleanB = await readB(assembled.inventory, "check-b-clean.json");
  assert.equal(cleanB.result.status, 0, cleanB.result.stdout + cleanB.result.stderr);
  assert.equal(cleanB.report.clean, true);
  assert.equal(cleanB.report.blankness_passed, true);
  assert.deepEqual(new Set(cleanB.report.files_read), new Set(assembled.a.files_read));
  assert.ok(cleanB.report.files_read.includes("release/release-notes.md"), "B reads the exact notes that will ship");
  const rooms = (await fs.readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rooms.length, cleanB.report.files_read.length + 1, "one blankness probe, then one read per surface");
  assert.equal(new Set(rooms.map(({ home }) => home)).size, rooms.length, "each reader call gets a new HOME");
  for (const room of rooms) {
    assert.equal(room.cwd, room.home);
    assert.deepEqual(room.entries, []);
    assert.deepEqual(room.leaked, [], "organization and agent variables never reach the reader");
  }
  assert.ok(!(await fs.readFile(cleanB.output, "utf8")).includes("private fixture organization"), "private terms stay out of the report");

  const projectionFile = path.join(workspace, "publication-projection.json");
  const projected = customerScript("publication_projection.py", ["--report", cleanB.output,
    "--inventory", assembled.inventory, "--output", projectionFile]);
  assert.equal(projected.status, 0, projected.stderr);
  const cleanProjection = JSON.parse(await fs.readFile(projectionFile, "utf8"));
  assert.deepEqual(cleanProjection.files_read, cleanB.report.files_read);
  assert.deepEqual(cleanProjection.candidate_identity, cleanB.report.candidate_identity);
  assert.equal(cleanProjection.inventory_sha256, cleanB.report.inventory_sha256);
  assert.equal(cleanProjection.blankness_passed, true);
  assert.deepEqual(cleanProjection.errors, []);
  assert.deepEqual(cleanProjection.findings, []);
  assert.equal(cleanProjection.reader_command, undefined);
  assert.equal(cleanProjection.skipped_files, undefined);

  // A later publish-prepared dispatch after the report lands: no rebuild, same prepare
  // run, candidate and evidence.
  await fs.copyFile(cleanB.output, ownerReport);
  const retried = await publish(clean, assembled.evidence, ownerReport);
  assert.equal(retried.status, 0, JSON.stringify(retried.errors));
  assert.equal(retried.clean, true);
  assert.deepEqual(retried.reader_report, cleanProjection, "public evidence retains only accepted publication proof");
  assert.deepEqual(await candidateDigests(clean.outputDir), before, "publication used the bytes A and B read");
  assert.equal(JSON.parse(await fs.readFile(assembled.inventory, "utf8")).candidate_identity.run_attempt, "1");

  // The release owner can submit the same B evidence inline, without hosting a URL.
  const inlineReport = cleanProjection;
  const inlineJson = JSON.stringify(inlineReport);
  const inline = await publish(clean, assembled.evidence, undefined, { reportJson: inlineJson });
  assert.equal(inline.status, 0, JSON.stringify(inline.errors));
  assert.deepEqual(inline.reader_report, inlineReport);
  for (const [label, options] of [
    ["missing", { reportJson: "", reportUrl: "" }],
    ["malformed", { reportJson: "{broken JSON" }],
    ["both transports", { reportJson: inlineJson, reportUrl: `file://${ownerReport}` }],
    ["mismatched candidate", { reportJson: JSON.stringify({ ...inlineReport, inventory_sha256: "0".repeat(64) }) }],
    ["blocked", { reportJson: JSON.stringify({ ...inlineReport, clean: false }) }],
  ]) {
    const refusedInline = await publish(clean, assembled.evidence, undefined, options);
    assert.equal(refusedInline.status, 1, label);
    assert.equal(refusedInline.clean, false, label);
    assert.ok(refusedInline.errors.length > 0, `${label} evidence is retained`);
  }

  // The actual public workflow reads authenticated event-file data, never raw report env/argv.
  const workflow = await fs.readFile(path.join(repository, ".github/workflows/release-tightbeam.yml"), "utf8");
  const stepStart = workflow.indexOf("      - name: Require clean Check B for the exact candidate without rebuilding\n");
  const runStart = workflow.indexOf("        run: |\n", stepStart) + "        run: |\n".length;
  const runEnd = workflow.indexOf("      - name:", runStart);
  const transportScript = workflow.slice(runStart, runEnd).replace(/^ {10}/gm, "");
  assert.ok(!transportScript.includes("${{ inputs."), "input expressions never become shell code");
  assert.ok(!workflow.includes("REPORT_JSON:"), "raw JSON is absent from logged step environments");
  assert.ok(!workflow.includes("REPORT_URL:"), "access URLs are absent from logged step environments");
  const transportRoom = await temporary(t);
  for (const [name, target] of [["tooling", repository], ["release", clean.outputDir], ["customer-evidence", assembled.evidence]]) {
    await fs.symlink(target, path.join(transportRoom, name), "dir");
  }
  const marker = "SYNTHETIC-PRIVATE-ACCESS-MATERIAL";
  const privateReport = { ...cleanB.report, reader_command: ["private-reader", `--token=${marker}`],
    reader_model: `/private/${marker}`, calls: [{ error: marker, recovered: true }],
    private_metadata: { local_path: `/private/${marker}`, access_url: `bad://${marker}` } };
  const privateReportPath = path.join(workspace, "private-reader-report.json");
  await fs.writeFile(privateReportPath, JSON.stringify(privateReport));
  const privateProjection = customerScript("publication_projection.py", ["--report", privateReportPath,
    "--inventory", assembled.inventory, "--output", projectionFile]);
  assert.equal(privateProjection.status, 0, privateProjection.stderr);
  assert.deepEqual(JSON.parse(await fs.readFile(projectionFile, "utf8")), cleanProjection,
    "projection discards reader argv, local metadata and retry diagnostics");
  const eventPath = path.join(transportRoom, "dispatch-event.json");
  const transport = async (reportJson, reportUrl = "") => {
    await fs.writeFile(eventPath, JSON.stringify({ inputs: { customer_reader_report_json: reportJson,
      customer_reader_report_url: reportUrl } }));
    const run = spawnSync("bash", ["--noprofile", "--norc", "-e", "-u", "-o", "pipefail", "-c", transportScript], {
      cwd: transportRoom, encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1",
        GITHUB_EVENT_PATH: eventPath, PREPARED_RUN_ID: "7001", PRODUCT_COMMIT: TIGHTBEAM.candidateCommit,
        GITHUB_SHA: "b".repeat(40) },
    });
    const output = await fs.readFile(path.join(transportRoom, "customer-reader-verification.json"), "utf8");
    assert.ok(!(run.stdout + run.stderr + output).includes(marker), "public logs and receipt contain no private input");
    return { ...run, receipt: JSON.parse(output) };
  };
  const acceptedEvent = await transport(JSON.stringify(privateReport));
  assert.equal(acceptedEvent.status, 0, acceptedEvent.stdout + acceptedEvent.stderr);
  assert.deepEqual(acceptedEvent.receipt.reader_report, cleanProjection);
  // Documented owner handoff: the projection file made privately from the full report is
  // submitted byte-for-byte as the dispatch input; the public receipt keeps exactly those bytes.
  const submittedProjection = await fs.readFile(projectionFile, "utf8");
  assert.ok(!submittedProjection.includes(marker), "the owner's handoff file holds no private reader material");
  const documentedEvent = await transport(submittedProjection);
  assert.equal(documentedEvent.status, 0, documentedEvent.stdout + documentedEvent.stderr);
  assert.equal(`${JSON.stringify(documentedEvent.receipt.reader_report)}\n`, submittedProjection,
    "public evidence preserves the exact checked projection bytes");
  // The URL transport through the same step: an authorized URL whose location is private
  // publishes only the projection, and neither the URL nor the report's private fields are printed.
  const privateUrlReport = path.join(workspace, `${marker}-report.json`);
  await fs.writeFile(privateUrlReport, JSON.stringify(privateReport));
  const urlEvent = await transport("", `file://${privateUrlReport}`);
  assert.equal(urlEvent.status, 0, urlEvent.stdout + urlEvent.stderr);
  assert.deepEqual(urlEvent.receipt.reader_report, cleanProjection);
  await fs.writeFile(privateUrlReport, submittedProjection);
  const urlProjectionEvent = await transport("", `file://${privateUrlReport}`);
  assert.equal(urlProjectionEvent.status, 0, urlProjectionEvent.stdout + urlProjectionEvent.stderr);
  assert.equal(`${JSON.stringify(urlProjectionEvent.receipt.reader_report)}\n`, submittedProjection,
    "URL transport preserves the same exact checked projection bytes");
  for (const [label, json, url] of [
    ["missing", "", ""],
    ["malformed", `{${marker}`, ""],
    ["mismatched", JSON.stringify({ ...privateReport, inventory_sha256: marker }), ""],
    ["ambiguous", JSON.stringify(privateReport), `bad://${marker}`],
    ["access URL failure", "", `bad://${marker}`],
  ]) {
    const refusedEvent = await transport(json, url);
    assert.equal(refusedEvent.status, 1, label);
    assert.deepEqual(refusedEvent.receipt, { clean: false,
      errors: ["Check B publication evidence refused; inspect full evidence privately."] }, label);
  }
  const refusedPrivateProjection = customerScript("publication_projection.py", ["--report", privateReportPath,
    "--inventory", path.join(workspace, marker), "--output", projectionFile]);
  assert.equal(refusedPrivateProjection.status, 1);
  assert.ok(!(refusedPrivateProjection.stdout + refusedPrivateProjection.stderr).includes(marker));
  assert.deepEqual(await candidateDigests(clean.outputDir), before, "inline transport leaves candidate bytes untouched");

  // Blocked B: an exact reader finding blocks; only an exact approval entry clears it.
  const flagged = "Use `surf-ace list` to see panes.";
  const blockedB = await readB(assembled.inventory, "check-b-blocked.json", { FIXTURE_READER_FLAG: flagged });
  assert.equal(blockedB.result.status, 1);
  assert.deepEqual(blockedB.report.findings.map(({ file, quote, allowlisted }) => ({ file, quote, allowlisted })),
    [{ file: `${electron}!/Surf Ace/resources/app.asar!/guide.md`, quote: flagged, allowlisted: false }]);
  const refused = await publish(clean, assembled.evidence, blockedB.output);
  assert.equal(refused.status, 1);
  assert.match(refused.errors.join("\n"), /Check B publication evidence refused/);
  assert.equal(refused.reader_report, undefined, "blocked raw B stays private");
  // A blocked report carrying private explanations is refused before handoff, and through the
  // actual workflow step, without echoing any of it.
  const blockedPrivate = { ...blockedB.report, reader_command: ["private-reader", `--token=${marker}`],
    findings: blockedB.report.findings.map((finding) => ({ ...finding, reason: marker })) };
  await fs.writeFile(privateReportPath, JSON.stringify(blockedPrivate));
  await fs.rm(projectionFile, { force: true });
  const blockedProjection = customerScript("publication_projection.py", ["--report", privateReportPath,
    "--inventory", assembled.inventory, "--output", projectionFile]);
  assert.equal(blockedProjection.status, 1, "a blocked report never becomes a public projection");
  assert.ok(!(blockedProjection.stdout + blockedProjection.stderr).includes(marker));
  await assert.rejects(fs.access(projectionFile), { code: "ENOENT" }, "no handoff file is written for blocked B");
  const blockedEvent = await transport(JSON.stringify(blockedPrivate));
  assert.equal(blockedEvent.status, 1);
  assert.deepEqual(blockedEvent.receipt, { clean: false,
    errors: ["Check B publication evidence refused; inspect full evidence privately."] });
  const approvals = path.join(workspace, "approved.json");
  await fs.writeFile(approvals, JSON.stringify({ entries: [{ file: blockedB.report.findings[0].file, quote: flagged,
    reason: "Fixture approval", approved_by: "product owner" }] }));
  const approvedB = await readB(assembled.inventory, "check-b-approved.json", { FIXTURE_READER_FLAG: flagged }, approvals);
  assert.equal(approvedB.result.status, 0);
  assert.equal((await publish(clean, assembled.evidence, approvedB.output, { allowlist: approvals })).status, 0);
  assert.equal((await publish(clean, assembled.evidence, approvedB.output)).status, 1, "approval must exist in the tooling allowlist");
  const approvedPrivate = { ...approvedB.report, findings: approvedB.report.findings.map((finding) => ({
    ...finding, reason: marker, approval: { private_metadata: marker }, reader_path: `/private/${marker}`,
  })) };
  await fs.writeFile(privateReportPath, JSON.stringify(approvedPrivate));
  const approvedProjectionRun = customerScript("publication_projection.py", ["--report", privateReportPath,
    "--inventory", assembled.inventory, "--output", projectionFile]);
  assert.equal(approvedProjectionRun.status, 0, approvedProjectionRun.stderr);
  const approvedProjectionText = await fs.readFile(projectionFile, "utf8");
  assert.ok(!approvedProjectionText.includes(marker));
  const approvedProjection = JSON.parse(approvedProjectionText);
  assert.deepEqual(approvedProjection.findings, approvedB.report.findings.map(({ file, quote, quote_exact }) => ({ file, quote, quote_exact })),
    "every exact finding remains for the existing allowlist check");
  assert.equal((await publish(clean, assembled.evidence, undefined, { reportJson: approvedProjectionText, allowlist: approvals })).status, 0);
  assert.equal((await publish(clean, assembled.evidence, undefined, { reportJson: approvedProjectionText })).status, 1);

  // A reader that knows the organization reads nothing and cannot clear publication.
  const knowing = await readB(assembled.inventory, "check-b-not-blank.json", { FIXTURE_READER_KNOWS: "1" });
  assert.equal(knowing.result.status, 1);
  assert.deepEqual(knowing.report.files_read, []);
  assert.equal((await publish(clean, assembled.evidence, knowing.output)).status, 1);

  // Flagged package: A blocks at assembly and retains its findings as evidence.
  const dirty = await customerCandidate(t, {
    cliGuide: "# CLI\nTracked in wi_0123abcd. Run `./bin/surf-ace frobnicate`.\n",
    appGuide: "# Packaged app\nSee [runbook](docs/internal.md).\n",
  });
  const dirtyEvidence = await assembleCustomerEvidence(t, dirty, "7001");
  assert.equal(dirtyEvidence.checkA.status, 1);
  assert.equal(dirtyEvidence.a.clean, false);
  assert.deepEqual(dirtyEvidence.a.findings.map(({ quote, reason }) => [quote, reason]), [
    ["wi_0123abcd", "Internal record identifier in shipped text"],
    ["./bin/surf-ace frobnicate", "Command absent from packaged CLI help"],
    ["docs/internal.md", "Path is absent from archive; needs a public documented runtime resolution or rewrite"],
  ]);
  const dirtyB = await readB(dirtyEvidence.inventory, "check-b-dirty.json");
  assert.equal(dirtyB.report.clean, true, "B alone does not clear a package A blocked");
  const dirtyPublish = await publish(dirty, dirtyEvidence.evidence, dirtyB.output);
  assert.equal(dirtyPublish.status, 1);
  // Blocked A fails assembly, so qualify never freezes notes for this candidate.
  assert.match(dirtyPublish.errors.join("\n"), /Check B publication evidence refused/);

  // Mismatched proof: B for another inventory, another run, other tooling, or changed bytes.
  assert.equal((await publish(clean, assembled.evidence, dirtyB.output)).status, 1, "B bound to another candidate");
  const otherRun = await assembleCustomerEvidence(t, clean, "7002");
  assert.equal((await publish(clean, otherRun.evidence, cleanB.output, { runId: "7002" })).status, 1, "B bound to another assembly run");
  assert.equal((await publish(clean, assembled.evidence, cleanB.output, { runId: "7002" })).status, 1, "evidence from another run");
  assert.equal((await publish(clean, assembled.evidence, cleanB.output, { tooling: "c".repeat(40) })).status, 1, "other tooling");
  // Frozen text: B read before the freeze, edited notes or edited smoke receipts are refused.
  const earlyB = await readB(assembled.assemblyInventory, "check-b-before-freeze.json");
  assert.equal(earlyB.report.clean, true);
  assert.equal((await publish(clean, assembled.evidence, earlyB.output)).status, 1, "B that never read the notes");
  const notesPath = path.join(assembled.evidence, "release-notes.md");
  await fs.writeFile(notesPath, `${frozenNotes}Edited after the reads.\n`);
  const editedNotes = await publish(clean, assembled.evidence, cleanB.output);
  assert.equal(editedNotes.status, 1);
  assert.match(editedNotes.errors.join("\n"), /Check B publication evidence refused/);
  await fs.rm(notesPath);
  assert.equal((await publish(clean, assembled.evidence, cleanB.output)).status, 1, "missing frozen notes");
  await fs.writeFile(notesPath, frozenNotes);
  const receiptPath = path.join(assembled.evidence, "smoke-receipts/linux-smoke-receipt.json");
  await fs.writeFile(receiptPath, JSON.stringify({ channel: "edited" }));
  const editedReceipt = await publish(clean, assembled.evidence, cleanB.output);
  assert.equal(editedReceipt.status, 1);
  assert.match(editedReceipt.errors.join("\n"), /Check B publication evidence refused/);
  await fs.writeFile(receiptPath, JSON.stringify({ channel: "tightbeam-linux" }));
  assert.equal((await publish(clean, assembled.evidence, cleanB.output)).status, 0, "restored evidence publishes again");

  // Notes are customer text: an internal id in them blocks final A.
  const leakyNotes = await assembleCustomerEvidence(t, clean, "7001", `${frozenNotes}Tracked in asg_0123abcd.\n`);
  assert.equal(leakyNotes.checkA.status, 1);
  assert.deepEqual(leakyNotes.a.findings.map(({ file, quote }) => [file, quote]), [["release/release-notes.md", "asg_0123abcd"]]);

  await fs.writeFile(path.join(clean.outputDir, TIGHTBEAM_SKILL_ASSET), "# Surf Ace\nchanged after reading\n");
  const changed = await publish(clean, assembled.evidence, cleanB.output);
  assert.equal(changed.status, 1);
  assert.match(changed.errors.join("\n"), /Check B publication evidence refused/);
});

test("customer release journey: assembly retains A evidence and the publisher reads B before publishing", async () => {
  const workflow = await fs.readFile(path.join(repository, ".github/workflows/release-tightbeam.yml"), "utf8");
  const job = (name) => {
    const start = workflow.indexOf(`\n  ${name}:\n`);
    const rest = workflow.slice(start + 1);
    const next = rest.slice(1).search(/\n  [a-z][a-z0-9-]*:\n/);
    return next >= 0 ? rest.slice(0, next + 1) : rest;
  };
  assert.match(workflow, /\n      customer_reader_report_url:\n/);
  const assemble = job("assemble");
  const order = (text, steps) => steps.map((step) => {
    const index = text.indexOf(`- name: ${step}`);
    assert.ok(index >= 0, `${step} exists`);
    return index;
  });
  const assembled = order(assemble, [
    "Inventory built customer surfaces and run Check A",
    "Retain clean or blocked customer-boundary inventory and Check A",
    "Retain the smoke-approved release candidate",
    "Require Check A on the retained candidate",
  ]);
  assert.deepEqual([...assembled].sort((a, b) => a - b), assembled, "A evidence and candidate are retained before A fails assembly");
  assert.match(assemble, /customer_boundary_artifact_id: \$\{\{ steps\.customer-evidence\.outputs\.artifact-id \}\}/);
  const publish = job("publish");
  const published = order(publish, [
    "Download the smoke-approved release candidate",
    "Download customer-boundary evidence from candidate assembly",
    "Require clean Check B for the exact candidate without rebuilding",
    "Verify source identity and the final manifest and SHA256SUMS",
  ]);
  assert.deepEqual([...published].sort((a, b) => a - b), published, "B is required before the existing publication steps");
  assert.match(publish, /artifact-ids: \$\{\{ env\.CUSTOMER_BOUNDARY_ARTIFACT_ID \}\}/);
  assert.match(publish, /--run-id "\$PREPARED_RUN_ID"/);
  assert.ok(publish.indexOf("- name: Verify prepared run and export its qualified artifact identities") <
    publish.indexOf("- name: Download customer-boundary evidence from candidate assembly"), "the handoff is verified before evidence is used");
  assert.match(job("qualify"), /CUSTOMER_BOUNDARY_ARTIFACT_ID: \$\{\{ needs\.assemble\.outputs\.customer_boundary_artifact_id \}\}/);
  assert.match(publish, /--event-path "\$GITHUB_EVENT_PATH"/);
  assert.doesNotMatch(publish, /REPORT_JSON:|REPORT_URL:/);
  assert.match(publish, /--allowlist tooling\/scripts\/release\/customer-boundary\/allowlist\.json/);
});

test("customer release journey: optional Tightbeam commands resolve only against the pinned public release", async (t) => {
  // Check A runs from a copy of the boundary scripts whose integration pin names a
  // stand-in public source, with GitHub answered offline; the proof code is unchanged.
  const committed = JSON.parse(await fs.readFile(path.join(customerBoundary, "public-integrations.json"), "utf8"));
  assert.match(committed.commit, /^[0-9a-f]{40}$/);
  assert.match(committed.source_sha256, /^[0-9a-f]{64}$/);
  assert.match(committed.release_tag, /^v\d+\.\d+\.\d+/);
  const scripts = await temporary(t);
  for (const name of await fs.readdir(customerBoundary)) {
    if (name.endsWith(".py") || name.endsWith(".json")) await fs.copyFile(path.join(customerBoundary, name), path.join(scripts, name));
  }
  const source = Buffer.from([
    "pub const HELP_TEMPLATE: &str = r#\"Usage:",
    "  identity current",
    "  list [--json]",
    "  wake --session <key> --prompt <text> [--after <duration>]",
    "      [--class <class>]",
    "  cancel-wake <wakeId>",
    "\"#;",
    "",
  ].join("\n"));
  await fs.writeFile(path.join(scripts, "public-integrations.json"), JSON.stringify({
    ...committed, source_sha256: createHash("sha256").update(source).digest("hex"),
  }));
  const readmeSkillLine = (await fs.readFile(path.join(repository, "README.md"), "utf8")).split("\n")
    .find((line) => line.includes("[skill source]("));
  const skillSourceUrl = readmeSkillLine.match(/\[skill source\]\(([^)]+)\)/)[1];
  assert.match(skillSourceUrl, /^https:\/\/github\.com\/clickety-clacks\/surf-ace\/blob\/[^/]+\/integrations\/tightbeam\/skills\/surf-ace\/SKILL\.md$/);
  const candidate = await customerCandidate(t, {
    cliGuide: [
      "# CLI with the optional Tightbeam bridge",
      "Wake a session with `tightbeam wake --session KEY --prompt TEXT --class fyi`.",
      "Later, `wake --after 30m` defers it; `tightbeam identity current` names you.",
      "Unsupported: `tightbeam wake --session KEY --frobnicate` and `tightbeam sudo`.",
      "",
    ].join("\n"),
    appGuide: "# Packaged app\nUse `surf-ace list` to see panes.\n",
    // The shipped README's own skill-source pointer, answered offline below.
    readme: `# Surf Ace\n${readmeSkillLine}\n`,
  });
  const evidence = await temporary(t);
  const inventory = path.join(evidence, "inventory.json");
  assert.equal(customerScript("customer_boundary.py", ["--payload", candidate.outputDir, "--readme", candidate.readme,
    "--helps", candidate.helps, "--run-id", "7001", "--attempt", "1", "--output", inventory]).status, 0);
  const runA = (github) => {
    const result = spawnSync("python3", ["-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
import check_customer_references, public_reference
github = json.loads(sys.argv[3])
def get(url):
    for prefix, body in github.items():
        if url.startswith(prefix):
            if body is None: raise ValueError("Public reference redirects to authentication")
            return body.encode() if isinstance(body, str) else json.dumps(body).encode()
    raise AssertionError("unexpected fetch " + url)
check_customer_references.proof = lambda config: public_reference.proof(config, get=get)
check_customer_references.fetch = get
print(json.dumps(check_customer_references.check(json.load(open(sys.argv[2])))))
`, scripts, inventory, JSON.stringify(github)], { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const api = `https://api.github.com/repos/${committed.repository}`;
  const github = (change = {}) => ({
    [`${api}/releases/tags/`]: { tag_name: committed.release_tag, draft: false, html_url: `https://github.com/${committed.repository}/releases/tag/x` },
    [`${api}/git/ref/tags/`]: { object: { type: "tag", sha: "e".repeat(40) } },
    [`${api}/git/tags/`]: { object: { type: "commit", sha: committed.commit } },
    [`https://raw.githubusercontent.com/${committed.repository}/${committed.commit}/${committed.source_path}`]: source.toString(),
    [skillSourceUrl]: "# Surf Ace skill source\n",
    ...change,
  });
  const cliReadme = `${TIGHTBEAM_PLATFORM_ASSETS.linux.find((name) => name.startsWith("surf-ace-cli-"))}!/surf-ace-cli/README.md`;
  const byQuote = (rows) => rows.map((row) => JSON.stringify(row)).sort();
  const pinned = runA(github());
  assert.deepEqual(byQuote(pinned.findings.map(({ file, quote, reason }) => [file, quote, reason])), byQuote([
    [cliReadme, "tightbeam wake --session KEY --frobnicate", "Integration flag absent from pinned public command help: --frobnicate"],
    [cliReadme, "tightbeam sudo", "Integration command absent from pinned public release help"],
  ]));
  const resolved = pinned.runtime_references.filter(({ reason }) => reason.includes("pinned public integration release"));
  assert.deepEqual(byQuote(resolved.map(({ quote, command }) => [quote, command])), byQuote([
    ["tightbeam wake --session KEY --prompt TEXT --class fyi", "wake"],
    ["tightbeam identity current", "identity current"],
    ["wake --after 30m", "wake"],
  ]), "the same references resolve, in any scan order");
  // The README's skill-source link is a public, sign-in-free URL; one that needs sign-in blocks.
  assert.deepEqual(pinned.runtime_references.filter(({ file }) => file === "README.md").map(({ quote, reason, sha256 }) => [quote, reason, sha256]),
    [[skillSourceUrl, "Public URL resolves without authentication", createHash("sha256").update("# Surf Ace skill source\n").digest("hex")]]);
  assert.deepEqual(runA(github({ [skillSourceUrl]: null })).findings.filter(({ file }) => file === "README.md").map(({ quote }) => quote),
    [skillSourceUrl]);
  for (const reference of resolved) {
    assert.equal(reference.release_tag, committed.release_tag);
    assert.equal(reference.commit, committed.commit);
    assert.match(reference.help_entry_sha256, /^[0-9a-f]{64}$/);
  }
  // Without a pinned public proof, every Tightbeam reference blocks rather than passing.
  for (const [label, change] of [
    ["the tag moved", { [`${api}/git/tags/`]: { object: { type: "commit", sha: "f".repeat(40) } } }],
    ["the public source changed", { [`https://raw.githubusercontent.com/`]: `${source}// edited\n` }],
    ["the release is a draft", { [`${api}/releases/tags/`]: { tag_name: committed.release_tag, draft: true } }],
    ["the source needs sign-in", { [`https://raw.githubusercontent.com/`]: null }],
  ]) {
    const refused = runA({ ...change, ...github(change) });
    assert.equal(refused.findings.length, 5, label);
    assert.equal(refused.runtime_references.filter(({ reason }) => reason.includes("pinned public")).length, 0, label);
  }
});

test("customer release journey: the iPad skill's surf-ace commands resolve only against the pinned public CLI package", async (t) => {
  // The release owner inventories an exported IPA whose embedded operating skill keeps
  // its CLI instructions. Apple ships no CLI, so A resolves those commands against the
  // actual help of a pinned public CLI package. GitHub and the package are public
  // stand-ins answered offline; the inventory and proof code are unchanged.
  const committed = JSON.parse(await fs.readFile(path.join(customerBoundary, "public-surf-ace.json"), "utf8"));
  assert.match(committed.commit, /^[0-9a-f]{40}$/);
  assert.match(committed.package_sha256, /^[0-9a-f]{64}$/);
  assert.match(committed.manifest_sha256, /^[0-9a-f]{64}$/);
  const scripts = await temporary(t);
  for (const name of await fs.readdir(customerBoundary)) {
    if (name.endsWith(".py") || name.endsWith(".json")) await fs.copyFile(path.join(customerBoundary, name), path.join(scripts, name));
  }
  const work = await temporary(t);
  const publicHelp = {
    global: { binary: "surf-ace", version: "0.3.13", options: ["--service URL", "--state-root DIR", "--provider NAME"] },
    commands: [
      { name: "list", usage: "list [--json]" },
      { name: "notes list", usage: "notes list [--state open|closed] [--status pending|accepted|answered|outstanding]" },
    ],
  };
  // The stand-in public CLI answers global and per-command help like the real one.
  const publicPackage = async (label, help) => {
    const root = path.join(work, `cli-${label}`);
    await fs.mkdir(path.join(root, "bin"), { recursive: true });
    await fs.writeFile(path.join(root, "bin/surf-ace"), [
      "#!/usr/bin/env python3",
      "import json, sys",
      `help = json.loads(${JSON.stringify(JSON.stringify(help))})`,
      "args = sys.argv[1:]",
      "if args == ['--help']: print(json.dumps({'ok': True, 'result': help}))",
      "elif args[:1] == ['help']:",
      "    row = next(r for r in help['commands'] if r['name'] == ' '.join(args[1:]))",
      "    print(json.dumps({'ok': True, 'result': {'global': help['global'], 'command': row}}))",
      "else: sys.exit(2)",
      "",
    ].join("\n"), { mode: 0o755 });
    const output = path.join(work, `${label}.tar.gz`);
    await createDirectoryTarGz(root, "surf-ace-cli", output, 1790000000);
    return fs.readFile(output);
  };
  const pkg = await publicPackage("pinned", publicHelp);
  const manifest = Buffer.from(JSON.stringify({ source: { tag: committed.release_tag, commit: committed.commit },
    assets: [{ name: committed.package, sha256: createHash("sha256").update(pkg).digest("hex"), sizeBytes: pkg.length }] }));
  const digestOf = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const pin = { ...committed, manifest_sha256: digestOf(manifest), package_sha256: digestOf(pkg) };
  const writePin = (value) => fs.writeFile(path.join(scripts, "public-surf-ace.json"), JSON.stringify(value));
  await writePin(pin);

  // An exported IPA: the embedded skill keeps its CLI instructions, including two
  // that the public CLI does not support.
  const sourceCommit = "c".repeat(40);
  const skill = [
    "# Surf Ace",
    "Run `surf-ace --help` for the full surface, `surf-ace list --json` to read the fleet,",
    "then `surf-ace notes list --status outstanding`.",
    "Unsupported: `surf-ace notes list --frobnicate` and `surf-ace sudo`.",
    "",
  ].join("\n");
  const embedded = Buffer.from(JSON.stringify({ operatingSkill: { sha256: digestOf(Buffer.from(skill)) },
    xcodeCloudCommit: sourceCommit, xcodeCloudBuildId: "cloud-run-fixture", xcodeCloudWorkflowId: "workflow-fixture",
    xcodeCloudBuildNumber: 142 }));
  const app = path.join(work, "Payload");
  const plist = (build) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.example.surfacefixture</string>
<key>CFBundleShortVersionString</key><string>0.3.13</string>
<key>CFBundleVersion</key><string>${build}</string>
</dict></plist>
`;
  for (const [relative, bytes] of Object.entries({
    "SurfAce.app/SurfAceOperatingSkill/SKILL.md": skill,
    "SurfAce.app/SurfAceOperatingSkill/manifest.json": embedded,
    "SurfAce.app/Info.plist": plist(142),
    "SurfAce.app/surf-ace-source-revision.txt": `${sourceCommit}\n`,
    "SurfAce.app/Frameworks/Dep.framework/README.md": "Run `surf-ace frobnicate`.\n",
    "SurfAce.app/SurfAce": Buffer.from("\xcf\xfa\xed\xfe"),
  })) {
    await fs.mkdir(path.dirname(path.join(app, relative)), { recursive: true });
    await fs.writeFile(path.join(app, relative), bytes);
  }
  const ipa = path.join(work, "SurfAce.ipa");
  await createDirectoryZip(app, "Payload", ipa, 1790000000);
  const identity = { source: { commit: sourceCommit }, bundle_id: "com.example.surfacefixture", version: "0.3.13",
    processed_build: 142, processed_build_id: "build-fixture", cloud_run_id: "cloud-run-fixture",
    cloud_workflow_id: "workflow-fixture", archive_id: "archive-fixture", archive_sha256: "a".repeat(64),
    export_id: "export-fixture", export_sha256: "e".repeat(64), ipa_sha256: await sha256(ipa),
    skill_sha256: digestOf(Buffer.from(skill)), embedded_manifest_sha256: digestOf(embedded) };

  // The pinned public README is outside-reader context only; its own instructions never reach A.
  const readme = "# Surf Ace\nInstall into `/Applications`, then run `surf-ace frobnicate`.\n";
  const api = `https://api.github.com/repos/${committed.repository}`;
  const download = `https://github.com/${committed.repository}/releases/download/${committed.release_tag}/`;
  const github = (change = {}) => ({
    [`${api}/releases/tags/`]: { json: { tag_name: committed.release_tag, draft: false,
      html_url: `https://github.com/${committed.repository}/releases/tag/${committed.release_tag}`,
      assets: [committed.manifest, committed.package].map((name) => ({ name, browser_download_url: download + name })) } },
    [`${api}/git/ref/tags/`]: { json: { object: { type: "tag", sha: "e".repeat(40) } } },
    [`${api}/git/tags/`]: { json: { object: { type: "commit", sha: committed.commit } } },
    [download + committed.manifest]: { base64: manifest.toString("base64") },
    [download + committed.package]: { base64: pkg.toString("base64") },
    [`https://raw.githubusercontent.com/clickety-clacks/surf-ace/${sourceCommit}/README.md`]: { base64: Buffer.from(readme).toString("base64") },
    ...change,
  });
  let served = 0;
  const run = async (mode, target, publicFiles) => {
    const routes = path.join(work, `routes-${served++}.json`);
    await fs.writeFile(routes, JSON.stringify(publicFiles));
    const result = spawnSync("python3", ["-c", `
import base64, json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import check_customer_references, inventory_apple, public_surf_ace
routes = json.load(open(sys.argv[2]))
def get(url):
    for prefix in sorted(routes, key=len, reverse=True):
        if url.startswith(prefix):
            body = routes[prefix]
            if body is None: raise ValueError("Public reference redirects to authentication")
            return json.dumps(body["json"]).encode() if "json" in body else base64.b64decode(body["base64"])
    raise AssertionError("unexpected fetch " + url)
inventory_apple.fetch = check_customer_references.fetch = get
inventory_apple.proof = check_customer_references.surf_ace_proof = lambda: public_surf_ace.proof(get=get)
try:
    if sys.argv[3] == "inventory":
        print(json.dumps(inventory_apple.inventory(Path(sys.argv[4]), json.load(open(sys.argv[5])))))
    else:
        print(json.dumps(check_customer_references.check(json.load(open(sys.argv[4])))))
except ValueError as error:
    print(json.dumps({"refused": str(error)}))
`, scripts, routes, mode, ...target], { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const identityPath = path.join(work, "identity.json");
  await fs.writeFile(identityPath, JSON.stringify(identity));
  const save = async (name, value) => {
    const file = path.join(work, name);
    await fs.writeFile(file, JSON.stringify(value));
    return file;
  };

  // Inventory reads the exact IPA's skill, hashes every member and records the public proof.
  const inventory = await run("inventory", [ipa, identityPath], github());
  assert.equal(inventory.refused, undefined, inventory.refused);
  const skillName = "Payload/SurfAce.app/SurfAceOperatingSkill/SKILL.md";
  assert.equal(inventory.texts[skillName], skill, "the embedded skill keeps its CLI instructions");
  assert.equal(inventory.package_sha256, identity.ipa_sha256);
  assert.equal(inventory.candidate_identity.processed_build, 142);
  assert.deepEqual(new Set(inventory.files.map(({ file }) => file)), new Set([skillName,
    "Payload/SurfAce.app/SurfAceOperatingSkill/manifest.json", "Payload/SurfAce.app/Info.plist",
    "Payload/SurfAce.app/surf-ace-source-revision.txt", "Payload/SurfAce.app/Frameworks/Dep.framework/README.md",
    "Payload/SurfAce.app/SurfAce"]));
  assert.equal(Object.hasOwn(inventory.texts, "Payload/SurfAce.app/Frameworks/Dep.framework/README.md"), false);
  assert.deepEqual(inventory.public_surf_ace.pin, pin);
  assert.deepEqual(Object.keys(inventory.public_surf_ace.command_help).sort(), ["list", "notes list"],
    "every command in the public global help has its own help entry");
  assert.equal(inventory.public_surf_ace.command_help["notes list"].command.usage, publicHelp.commands[1].usage);
  assert.equal(inventory.public_readme.sha256, digestOf(Buffer.from(readme)));
  const inventoryPath = await save("inventory.json", inventory);

  // A repeats the public proof and checks each command and its flags against that command's help.
  const a = await run("check", [inventoryPath], github());
  assert.deepEqual(a.errors, []);
  assert.deepEqual(a.findings.map(({ file, quote, reason }) => [file, quote, reason]).sort(), [
    [skillName, "surf-ace notes list --frobnicate", "Flag --frobnicate absent from packaged command help"],
    [skillName, "surf-ace sudo", "Command absent from packaged CLI help"],
  ].sort(), "only the unsupported command and flag block; the public README's own text is not checked by A");
  const pinned = a.runtime_references.filter(({ reason }) => reason.includes("pinned public Surf Ace package"));
  assert.deepEqual(pinned.map(({ quote, command }) => [quote, command ?? null]).sort(), [
    ["surf-ace --help", null],
    ["surf-ace list --json", "list"],
    ["surf-ace notes list --status outstanding", "notes list"],
    ["surf-ace notes list --frobnicate", "notes list"],
  ].sort());
  for (const reference of pinned) assert.deepEqual(reference.pin, pin);
  const notesHashes = new Set(pinned.filter(({ command }) => command === "notes list").map((row) => row.help_entry_sha256));
  assert.equal(notesHashes.size, 1, "each reference cites the same per-command help entry");
  assert.match([...notesHashes][0], /^[0-9a-f]{64}$/);
  assert.deepEqual(a.public_surf_ace, inventory.public_surf_ace, "A's report carries the public proof beside the Apple identity");
  assert.equal(a.candidate_identity.ipa_sha256, identity.ipa_sha256);
  assert.equal(a.files_read.includes("README.md"), false);

  // B reads the same inventory, including the pinned public README as context.
  const reader = path.join(work, "reader.py");
  await fs.writeFile(reader, String.raw`import json, sys
prompt = sys.stdin.read()
if "checked_terms" in prompt:
    print(json.dumps({"tools": [], "known_terms": [], "checked_terms": json.loads(prompt.rsplit("\n", 1)[1])}))
else:
    print(json.dumps({"org_specific": False, "findings": []}))
`);
  const b = customerScript("check_customer_reader.py", [inventoryPath, "--reader-command", `python3 -I ${reader}`,
    "--model", "fixture-model", "--output", path.join(work, "b.json")],
  { CUSTOMER_READER_BLANK_TERMS: JSON.stringify(["private fixture organization"]) });
  assert.equal(b.status, 0, b.stdout + b.stderr);
  assert.deepEqual(new Set(JSON.parse(await fs.readFile(path.join(work, "b.json"), "utf8")).files_read),
    new Set([skillName, "README.md"]));

  // A changed pin, a different public release or different help blocks the iPad bundle.
  const mismatchedPkg = await run("inventory", [ipa, identityPath], github({
    [download + committed.package]: { base64: (await publicPackage("other", { ...publicHelp, commands: [publicHelp.commands[0]] })).toString("base64") } }));
  assert.equal(mismatchedPkg.refused, "Surf Ace public package digest differs");
  await writePin({ ...pin, commit: "f".repeat(40) });
  assert.equal((await run("inventory", [ipa, identityPath], github())).refused, "Surf Ace public tag differs from pinned commit");
  await writePin({ ...pin, package_sha256: "0".repeat(64) });
  assert.equal((await run("inventory", [ipa, identityPath], github())).refused, "Surf Ace public package digest differs");
  const changedPin = await run("check", [inventoryPath], github());
  assert.ok(changedPin.errors.includes("Surf Ace public package digest differs"), "A repeats the proof under the changed pin");
  await writePin(pin);
  const widened = structuredClone(publicHelp);
  widened.commands[1].usage += " [--frobnicate]";
  const help = structuredClone(inventory);
  help.public_surf_ace.command_help["notes list"].command.usage = widened.commands[1].usage;
  for (const [label, change, routes, error] of [
    ["inventoried help no longer matches the public package", help, github(), "Inventoried public Surf Ace proof differs from public release"],
    ["the public tag moved", inventory, github({ [`${api}/git/tags/`]: { json: { object: { type: "commit", sha: "f".repeat(40) } } } }),
      "Surf Ace public tag differs from pinned commit"],
    ["the public release is a draft", inventory, github({ [`${api}/releases/tags/`]: { json: { tag_name: committed.release_tag, draft: true } } }),
      "Surf Ace CLI proof requires a published release"],
  ]) {
    const refused = await run("check", [await save(`refused-${label.replaceAll(" ", "-")}.json`, change)], routes);
    assert.deepEqual(refused.errors, [error], label);
    assert.equal(refused.runtime_references.filter(({ reason }) => reason.includes("pinned public Surf Ace")).length, 0, label);
    assert.ok(refused.findings.some(({ quote }) => quote === "surf-ace list --json"), `${label}: supported commands no longer resolve`);
  }
  const tamperedReadme = structuredClone(inventory);
  tamperedReadme.texts["README.md"] += "Edited.\n";
  assert.deepEqual((await run("check", [await save("readme.json", tamperedReadme)], github())).errors,
    ["Apple public README context identity differs"]);
  for (const [label, change, refusal] of [
    ["a different IPA", { ipa_sha256: "0".repeat(64) }, "IPA differs from exact build identity"],
    ["a different skill", { skill_sha256: "0".repeat(64) }, "Embedded skill/manifest differs from archive/build identity"],
    ["a different processed build", { processed_build: 143 }, "Embedded skill/manifest differs from archive/build identity"],
  ]) {
    const changed = await save(`identity-${label.replaceAll(" ", "-")}.json`, { ...identity, ...change });
    assert.equal((await run("inventory", [ipa, changed], github())).refused, refusal, label);
  }

  // Desktop packages keep resolving against their own packaged CLI help, never the public proof.
  const desktop = await customerCandidate(t, {
    cliGuide: "# CLI\nRun `surf-ace notes list --status outstanding`; never `surf-ace list --nope`.\n",
    appGuide: "# Packaged app\nUse `surf-ace list` to see panes.\n",
  });
  const desktopPath = path.join(work, "desktop.json");
  assert.equal(customerScript("customer_boundary.py", ["--payload", desktop.outputDir, "--readme", desktop.readme,
    "--helps", desktop.helps, "--run-id", "7002", "--attempt", "1", "--output", desktopPath]).status, 0);
  const desktopInventory = JSON.parse(await fs.readFile(desktopPath, "utf8"));
  assert.equal(Object.hasOwn(desktopInventory, "public_surf_ace"), false);
  const local = await run("check", [desktopPath], {});
  assert.deepEqual(local.errors, []);
  assert.equal(local.public_surf_ace, undefined);
  assert.deepEqual(local.findings.map(({ quote, reason }) => [quote, reason]),
    [["surf-ace list --nope", "Flag --nope absent from packaged command help"]], "local help still decides desktop flags");
  const borrowed = await run("check", [await save("desktop-borrowed.json",
    { ...desktopInventory, public_surf_ace: inventory.public_surf_ace })], github());
  assert.deepEqual(borrowed.errors, ["Public CLI proof requires an Apple bundle inventory"]);
});

test("customer release journey: readers see only shipped documentation and A resolves concrete references", async (t) => {
  // Implementation, maps, tests, dependencies and links ship but stay out of the
  // customer texts with recorded reasons, even when they would otherwise block.
  const leak = "Run `surf-ace frobnicate` for wi_0123abcd.\n";
  const cliGuide = [
    "# CLI",
    "Mentioning surf-ace frobnicate in prose is not a command.",
    "Run `./bin/surf-ace list` and read [usage](docs/use.md) or `docs/use.md`.",
    "```sh",
    "surf-ace notes list --status outstanding",
    "```",
    "",
  ].join("\n");
  const serverGuide = [
    "# Service",
    "Start with `bin/surf-ace-server start --config FILE`.",
    "It needs `/usr/bin/node`, as the service unit declares.",
    "",
  ].join("\n");
  const service = await fs.readFile(path.join(repository, "scripts/release/templates/surf-ace-server@.service"));
  const candidate = await customerCandidate(t, {
    cliGuide, serverGuide, appGuide: "# Packaged app\nUse `surf-ace list` to see panes.\n",
    readme: "# Surf Ace\nSee [the design](DESIGN.md) and [a missing page](docs/absent.md).\n",
    extra: {
      server: { "service/surf-ace-server@.service": service, "dist/main.mjs": `const help = \`${leak}\`;\n` },
      cli: {
        "lib/app.js": `console.log(\`${leak}\`);\n`, "lib/app.js.map": `{"sourcesContent":["${leak.trim()}"]}`,
        "tests/README.md": leak, "lib/cli.test.md": leak, "node_modules/dep/README.md": leak, "LICENSE": "MIT\n",
        "bin/sa": { symlink: "surf-ace" },
      },
      asar: { "main.js": `const text = \`${leak}\`;\n` },
    },
  });
  const evidence = await temporary(t);
  const inventoryPath = path.join(evidence, "inventory.json");
  const assembled = customerScript("customer_boundary.py", ["--payload", candidate.outputDir, "--readme", candidate.readme,
    "--helps", candidate.helps, "--run-id", "7001", "--attempt", "1", "--output", inventoryPath]);
  assert.equal(assembled.status, 0, assembled.stderr);
  const inventory = JSON.parse(await fs.readFile(inventoryPath, "utf8"));
  const [server, cli, electron] = TIGHTBEAM_PLATFORM_ASSETS.linux.filter((name) => !name.includes("compositor"));
  const skipped = Object.fromEntries(inventory.skipped_files.map(({ file, reason }) => [file, reason]));
  for (const [file, reason] of [
    [`${server}!/surf-ace-server/dist/main.mjs`, "Implementation or runtime asset; not customer-readable documentation"],
    [`${server}!/surf-ace-server/bin/surf-ace-server`, "Implementation or runtime asset; not customer-readable documentation"],
    [`${cli}!/surf-ace-cli/lib/app.js`, "Implementation or runtime asset; not customer-readable documentation"],
    [`${cli}!/surf-ace-cli/lib/app.js.map`, "Source map; not customer instructions"],
    [`${cli}!/surf-ace-cli/tests/README.md`, "Packaged test/support implementation; not customer instructions"],
    [`${cli}!/surf-ace-cli/lib/cli.test.md`, "Packaged test/support implementation; not customer instructions"],
    [`${cli}!/surf-ace-cli/node_modules/dep/README.md`, "Third-party dependency"],
    [`${cli}!/surf-ace-cli/LICENSE`, "Third-party runtime or license notice"],
    [`${cli}!/surf-ace-cli/bin/sa`, "Non-regular archive member"],
    [`${electron}!/Surf Ace/resources/app.asar!/main.js`, "Implementation or runtime asset; not customer-readable documentation"],
  ]) {
    assert.equal(skipped[file], reason, file);
    assert.ok(inventory.files.some((row) => row.file === file), `${file} stays in the file inventory`);
    assert.equal(Object.hasOwn(inventory.texts, file), false, `${file} is not customer text`);
  }
  for (const file of ["README.md", `${cli}!/surf-ace-cli/README.md`, `${cli}!/surf-ace-cli/docs/use.md`,
    `${server}!/surf-ace-server/README.md`, `${electron}!/Surf Ace/resources/app.asar!/guide.md`,
    TIGHTBEAM_SKILL_ASSET, TIGHTBEAM.manifest, "SHA256SUMS", "cli-help/tightbeam-cli-help-linux-build-a.json"]) {
    assert.ok(Object.hasOwn(inventory.texts, file), `${file} is customer text`);
  }
  assert.equal(inventory.files.find(({ file }) => file === `${cli}!/surf-ace-cli/bin/sa`).target, "surf-ace");
  assert.equal(inventory.command_surfaces["surf-ace-server"].usage, "[start --config FILE]");
  assert.equal(inventory.runtime_paths["/usr/bin/node"].source_file, `${server}!/surf-ace-server/service/surf-ace-server@.service`);

  // README links resolve in the pinned public product source; GitHub is answered offline.
  const runA = (inventoryFile, publicFiles) => {
    const result = spawnSync("python3", ["-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
import check_customer_references
present = json.loads(sys.argv[3])
def fetch(url):
    if url in present: return present[url].encode()
    raise ValueError("HTTP Error 404: Not Found")
check_customer_references.fetch = fetch
print(json.dumps(check_customer_references.check(json.load(open(sys.argv[2])))))
`, customerBoundary, inventoryFile, JSON.stringify(publicFiles)], { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const raw = `https://raw.githubusercontent.com/clickety-clacks/surf-ace/${TIGHTBEAM.candidateCommit}/`;
  const a = runA(inventoryPath, { [`${raw}DESIGN.md`]: "# Design\n" });
  assert.deepEqual(a.findings.map(({ file, quote, reason }) => [file, quote, reason]), [
    ["README.md", "docs/absent.md", "Public reference does not resolve without signing in: HTTP Error 404: Not Found"],
  ], "only the missing README link blocks; skipped implementation text and prose mentions never do");
  const reason = (quote) => a.runtime_references.filter((row) => row.quote === quote).map((row) => row.reason);
  assert.deepEqual(reason("DESIGN.md"), ["README link resolves against pinned public product source"]);
  assert.equal(a.runtime_references.find((row) => row.quote === "DESIGN.md").url, `${raw}DESIGN.md`);
  assert.deepEqual(reason("docs/use.md"), ["Path resolves to built archive member"]);
  assert.deepEqual(reason("./bin/surf-ace"), ["Path resolves to built archive member"]);
  assert.deepEqual(reason("bin/surf-ace-server start --config FILE"), ["Command resolves against built server launcher usage"]);
  assert.deepEqual(reason("/usr/bin/node"), ["Runtime prerequisite declared by packaged service configuration"]);

  // Commands count only inside spans and fences: a fenced or inline unknown command
  // blocks, as does an unknown server flag; the same words in prose do not.
  const changed = structuredClone(inventory);
  const cliReadme = `${cli}!/surf-ace-cli/README.md`;
  const serverReadme = `${server}!/surf-ace-server/README.md`;
  changed.texts[cliReadme] += "```sh\nsurf-ace frobnicate\n```\nAlso `surf-ace list --nope`.\n";
  changed.texts[serverReadme] += "Never `bin/surf-ace-server --daemon`.\n";
  const changedPath = path.join(evidence, "changed-inventory.json");
  await fs.writeFile(changedPath, JSON.stringify(changed));
  const blocked = runA(changedPath, { [`${raw}DESIGN.md`]: "# Design\n", [`${raw}docs/absent.md`]: "# Present\n" });
  assert.deepEqual(blocked.findings.map(({ file, quote, reason }) => [file, quote, reason]).sort(), [
    [cliReadme, "surf-ace frobnicate", "Command absent from packaged CLI help"],
    [cliReadme, "surf-ace list --nope", "Flag --nope absent from packaged command help"],
    [serverReadme, "bin/surf-ace-server --daemon", "Server command/flags absent from built launcher usage"],
  ].sort());

  // Check B reads exactly the customer texts and runs the recorded model.
  const reader = path.join(evidence, "reader.py");
  await fs.writeFile(reader, String.raw`import json, sys
prompt = sys.stdin.read()
if "checked_terms" in prompt:
    print(json.dumps({"tools": [], "known_terms": [], "checked_terms": json.loads(prompt.rsplit("\n", 1)[1])}))
else:
    print(json.dumps({"org_specific": False, "findings": []}))
`);
  const env = { CUSTOMER_READER_BLANK_TERMS: JSON.stringify(["private fixture organization"]) };
  const b = customerScript("check_customer_reader.py", [inventoryPath, "--reader-command", `python3 -I ${reader}`,
    "--model", "fixture-model", "--output", path.join(evidence, "b.json")], env);
  assert.equal(b.status, 0, b.stdout + b.stderr);
  const report = JSON.parse(await fs.readFile(path.join(evidence, "b.json"), "utf8"));
  assert.deepEqual(report.reader_command.slice(-2), ["--model", "fixture-model"]);
  assert.deepEqual(new Set(report.files_read), new Set(Object.keys(inventory.texts)));
  const mismatched = customerScript("check_customer_reader.py", [inventoryPath, "--reader-command",
    `python3 -I ${reader} --model other-model`, "--model", "fixture-model", "--output", path.join(evidence, "b2.json")], env);
  assert.equal(mismatched.status, 2);
  assert.match(mismatched.stderr, /Reader command --model must match the reported model/);

  // Final notes are mandatory: qualify cannot finalize evidence without them.
  const noNotes = customerScript("finalize_release_text.py", [evidence]);
  assert.notEqual(noNotes.status, 0);
  assert.match(noNotes.stderr, /release-notes\.md/);
});
