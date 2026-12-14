#!/usr/bin/env node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  SURF_ACE_APPLIANCE_ASSET,
  TIGHTBEAM,
  TIGHTBEAM_BUILD_COMMANDS,
  TIGHTBEAM_PLATFORM_ASSETS,
  TIGHTBEAM_ROUTING,
  TIGHTBEAM_SKILL_ASSET,
  TIGHTBEAM_TEST_COMMANDS,
  TIGHTBEAM_TOOLING_TAG,
  TOOLCHAINS,
  tightbeamAssetsForComponents,
  tightbeamComponentsForAssets,
} from "./tightbeam-release-config.mjs";
import {
  assertDisjointTrees,
  assertExactPublicFiles,
  assertSourceIdentity,
  assertTrackedInputsUnchanged,
  capture,
  createDirectoryTarGz,
  createDirectoryZip,
  parseArgs,
  removeIfExists,
  requiredReleaseOutput,
  run,
  sha256,
  sourceDateEpoch,
  writeCanonicalJson,
} from "./release-lib.mjs";
import { cargoLockedPackages, workspaceProductionInventory } from "./lockfile-inventory.mjs";

const toolingRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const SERVICE_SCHEMAS = ["fleet.sql", "witness.sql", "annotation-journal.sql"];

export const TIGHTBEAM_LINUX_SERVER_FILES = Object.freeze([
  "docs/OPERATIONS.md",
  "README.md",
  "bin/surf-ace-server",
  "bin/surf-ace",
  ...SERVICE_SCHEMAS.map((name) => `server/sql/${name}`),
  "server/dist/main.mjs",
  "server/build.json",
  "server/schema.json",
  "service/surf-ace-server@.service",
]);
export const TIGHTBEAM_LINUX_RUNTIME_FILES = TIGHTBEAM_LINUX_SERVER_FILES;
export const TIGHTBEAM_CLI_FILES = Object.freeze(["README.md", "bin/surf-ace"]);

async function filesBelow(root) {
  const files = [];
  async function walk(directory, relative = "") {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const child = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) await walk(path.join(directory, entry.name), child);
      else if (entry.isFile()) files.push(child);
      else throw new Error(`tightbeam_package_entry_unsupported:${child}`);
    }
  }
  await walk(root);
  return files.sort();
}

async function verifyExactStage(stageDir, expected, errorCode) {
  const stage = path.resolve(stageDir);
  const actual = await filesBelow(stage);
  if (JSON.stringify(actual) !== JSON.stringify([...expected].sort())) {
    throw new Error(`${errorCode}:${actual.join(",")}`);
  }
  return { files: actual, stageDir: stage };
}

export async function verifyTightbeamLinuxStage(stageDir) {
  const result = await verifyExactStage(stageDir, TIGHTBEAM_LINUX_SERVER_FILES, "tightbeam_linux_runtime_closure_mismatch");
  const binary = await fs.stat(path.join(result.stageDir, "bin/surf-ace"));
  if ((binary.mode & 0o111) === 0) throw new Error("tightbeam_linux_runtime_cli_not_executable");
  const launcher = await fs.stat(path.join(result.stageDir, "bin/surf-ace-server"));
  if ((launcher.mode & 0o111) === 0) throw new Error("tightbeam_linux_server_launcher_not_executable");
  const identity = JSON.parse(await fs.readFile(path.join(result.stageDir, "server/build.json"), "utf8"));
  if (identity.commit !== TIGHTBEAM.candidateCommit || identity.version !== TIGHTBEAM.version) {
    throw new Error("surf_ace_server_build_identity_mismatch");
  }
  const unit = await fs.readFile(path.join(result.stageDir, "service/surf-ace-server@.service"), "utf8");
  for (const line of [
    "Type=notify",
    "NotifyAccess=all",
    "Restart=on-failure",
    "KillSignal=SIGTERM",
    "TimeoutStopSec=30s",
    "UMask=0077",
    "RuntimeDirectoryMode=0750",
    "Environment=SURF_ACE_CLIENT_DIAGNOSTIC_LOG=/run/surf-ace-server/client-flight-recorder.log",
  ]) {
    if (!unit.split("\n").includes(line)) throw new Error(`tightbeam_linux_unit_contract_missing:${line}`);
  }
  if (!/ExecStart=.*bin\/surf-ace-server start --config /.test(unit)) {
    throw new Error("tightbeam_linux_unit_launcher_missing");
  }
  if (/^(?:ExecStartPre|ExecStartPost)=.*(?:systemctl|initdb|createdb|pg_restore)/m.test(unit)) {
    throw new Error("tightbeam_linux_unit_performs_provisioning");
  }
  return result;
}

export async function verifyStandaloneElectronSource(sourceDir) {
  const packageJsonPath = path.join(sourceDir, "packages/electron/package.json");
  const packageJson = JSON.parse(await fs.readFile(packageJsonPath, "utf8"));
  if (packageJson.name !== "@surf-ace/electron" || !packageJson.dependencies || typeof packageJson.dependencies !== "object") {
    throw new Error("tightbeam_electron_package_identity_invalid");
  }
  return { packageJsonPath, packageName: packageJson.name };
}

export async function verifyTightbeamCliStage(stageDir) {
  const result = await verifyExactStage(stageDir, TIGHTBEAM_CLI_FILES, "tightbeam_cli_runtime_closure_mismatch");
  const binary = await fs.stat(path.join(result.stageDir, "bin/surf-ace"));
  if ((binary.mode & 0o111) === 0) throw new Error("tightbeam_cli_not_executable");
  const guide = await fs.readFile(path.join(result.stageDir, "README.md"), "utf8");
  if (!/does not start a\s+server or provision PostgreSQL/.test(guide)) {
    throw new Error("tightbeam_cli_server_boundary_missing");
  }
  return result;
}

const linuxServerReadme = `# Surf Ace standalone Linux server and CLI

Start the foreground fleet service with \`bin/surf-ace-server\`.
It uses separate PostgreSQL databases for the fleet store and its continuity
witness. Follow [OPERATIONS.md](docs/OPERATIONS.md) to prepare both databases,
configure the service and connect packaged clients. The archive also contains
the standalone CLI and an optional systemd service template.
`;

const cliReadme = (platform) => `# Surf Ace standalone ${platform} CLI

This package contains the \`surf-ace\` command. It does not start a
server or provision PostgreSQL. Use the matching Surf Ace skill from this release.

Find the fleet through service discovery. When multicast discovery is unavailable,
set the fleet service location at runtime:

\`\`\`sh
export SURF_ACE_URL='ws://<service-host>:<port>/ws'
./bin/surf-ace list
./bin/surf-ace show 1 https://example.com/
\`\`\`

Replace 1 with a pane number or full address from the directory. The selected
fleet and outstanding requests survive later invocations. Use
\`./bin/surf-ace --help\` for the command inventory.
`;

async function copyExecutable(binary, stageDir) {
  const output = path.join(stageDir, "bin/surf-ace");
  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.copyFile(binary, output);
  await fs.chmod(output, 0o755);
}

export async function assembleTightbeamLinuxStage({ sourceDir, stageDir, target }) {
  const source = path.resolve(sourceDir);
  const stage = path.resolve(stageDir);
  const inputs = {
    "bin/surf-ace-server": path.join(toolingRoot, "scripts/release/tightbeam-server-launcher.cjs"),
    "docs/OPERATIONS.md": path.join(toolingRoot, "docs/release/tightbeam-linux-operations.md"),
    ...Object.fromEntries(SERVICE_SCHEMAS.map((name) => [
      `server/sql/${name}`, path.join(source, "packages/allocator/sql", name),
    ])),
    "service/surf-ace-server@.service": path.join(toolingRoot, "scripts/release/templates/surf-ace-server@.service"),
    "server/schema.json": path.join(source, "packages/protocol/schema.json"),
  };
  await removeIfExists(stage);
  await fs.mkdir(stage, { recursive: true });
  await copyExecutable(path.join(source, "packages/cli/target", target, "release/surf-ace"), stage);
  for (const [relative, input] of Object.entries(inputs)) {
    const output = path.join(stage, relative);
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.copyFile(input, output);
  }
  // Bundle the canonical emitted service into the relocatable server archive.
  // The optional native accelerators are not part of the Node runtime closure.
  await run("pnpm", ["--dir", source, "--filter", "@surf-ace/electron", "exec", "esbuild",
    path.join(source, "packages/allocator/dist/main.js"),
    "--bundle", "--platform=node", "--format=esm", "--target=node24",
    "--banner:js=import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    "--external:pg-native", "--external:bufferutil", "--external:utf-8-validate",
    `--outfile=${path.join(stage, "server/dist/main.mjs")}`,
  ]);
  await writeCanonicalJson(path.join(stage, "server/build.json"), {
    version: TIGHTBEAM.version,
    commit: TIGHTBEAM.candidateCommit,
  });
  await fs.chmod(path.join(stage, "bin/surf-ace-server"), 0o755);
  await fs.writeFile(path.join(stage, "README.md"), linuxServerReadme);
  return verifyTightbeamLinuxStage(stage);
}

export async function assembleTightbeamCliStage({ binary, stageDir, platform }) {
  const stage = path.resolve(stageDir);
  await removeIfExists(stage);
  await fs.mkdir(stage, { recursive: true });
  await copyExecutable(path.resolve(binary), stage);
  await fs.writeFile(path.join(stage, "README.md"), cliReadme(platform));
  return verifyTightbeamCliStage(stage);
}

function releaseBuildEnvironment() {
  return {
    ...process.env,
    SURF_ACE_BUILD_COMMIT: TIGHTBEAM.candidateCommit,
    SURF_ACE_BUILD_VERSION: TIGHTBEAM.version,
  };
}

async function buildTightbeamCli(source, target) {
  const toolchain = TOOLCHAINS.rust;
  const rustc = await capture("rustup", ["which", "--toolchain", toolchain, "rustc"]);
  const version = await capture(rustc, ["--version", "--verbose"]);
  if (version.match(/^release: (.+)$/m)?.[1] !== toolchain) {
    throw new Error(`release_rust_version_mismatch: expected ${toolchain}\n${version}`);
  }
  process.stdout.write(`${version}\n`);
  await run("rustup", ["run", toolchain, "cargo",
    "build", "--manifest-path", path.join(source, "packages/cli/Cargo.toml"),
    "--target-dir", path.join(source, "packages/cli/target"), "--release", "--locked", "--target", target,
  ], { env: { ...releaseBuildEnvironment(), RUSTC: rustc } });
}

export async function buildTightbeamLinuxStage({ sourceDir, stageDir, target = TOOLCHAINS.linuxRustTarget }) {
  const source = path.resolve(sourceDir);
  await verifyStandaloneElectronSource(source);
  await buildTightbeamCli(source, target);
  await run("pnpm", ["--dir", source, "--filter", "@surf-ace/protocol", "build"]);
  await run("pnpm", ["--dir", source, "--filter", "@surf-ace/allocator", "build"], { env: releaseBuildEnvironment() });
  await run("pnpm", ["--dir", source, "--filter", "@surf-ace/electron", "build"], { env: releaseBuildEnvironment() });
  return assembleTightbeamLinuxStage({ sourceDir: source, stageDir, target });
}

const TIGHTBEAM_SKILL_SOURCE = "integrations/tightbeam/skills/surf-ace/SKILL.md";

export async function copyTightbeamSkillAsset(sourceDir, outputDir) {
  const source = path.resolve(sourceDir, TIGHTBEAM_SKILL_SOURCE);
  const output = path.join(path.resolve(outputDir), TIGHTBEAM_SKILL_ASSET);
  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.copyFile(source, output);
  return output;
}

export async function verifyTightbeamSkillAsset(sourceDir, outputDir) {
  const source = await fs.readFile(path.resolve(sourceDir, TIGHTBEAM_SKILL_SOURCE));
  const output = path.join(path.resolve(outputDir), TIGHTBEAM_SKILL_ASSET);
  const packaged = await fs.readFile(output);
  if (!source.equals(packaged)) throw new Error("tightbeam_skill_asset_source_mismatch");
  return { filename: TIGHTBEAM_SKILL_ASSET, sha256: await sha256(output) };
}

export function verifyTightbeamOperatingSkillManifest(manifest) {
  const asset = Array.isArray(manifest?.assets)
    ? manifest.assets.find(({ name }) => name === TIGHTBEAM_SKILL_ASSET)
    : null;
  const operatingSkill = manifest?.operatingSkill;
  if (!asset ||
      operatingSkill?.asset !== TIGHTBEAM_SKILL_ASSET ||
      operatingSkill?.clientPlatforms?.join(",") !== "desktop,cli" ||
      operatingSkill?.publication !== "github-release-asset" ||
      operatingSkill?.sha256 !== asset.sha256 ||
      operatingSkill?.sha256 !== manifest.checksums?.[TIGHTBEAM_SKILL_ASSET] ||
      operatingSkill?.sourcePath !== TIGHTBEAM_SKILL_SOURCE ||
      operatingSkill?.version !== manifest.version) {
    throw new Error("tightbeam_operating_skill_manifest_mismatch");
  }
  return operatingSkill;
}

export async function verifyTightbeamSkillDescribesCli(binaryPath, skillSourceDir, version = TIGHTBEAM.version) {
  let help;
  try {
    help = JSON.parse(await capture(path.resolve(binaryPath), ["--help"]));
  } catch {
    throw new Error("tightbeam_cli_help_invalid");
  }
  const commands = help?.result?.commands;
  if (help?.ok !== true || !Array.isArray(commands) || commands.length === 0 ||
      commands.some((command) => typeof command?.name !== "string" || !command.name.trim())) {
    throw new Error("tightbeam_cli_help_command_list_missing");
  }
  if (help.result.global?.version !== version) throw new Error("surf_ace_cli_build_version_mismatch");

  const skill = await fs.readFile(path.resolve(skillSourceDir, TIGHTBEAM_SKILL_SOURCE), "utf8");
  const examples = [...skill.matchAll(/^surf-ace (.+)$/gm)].map(([, example]) =>
    example.replace(/^--state-root "\$STATE" /, ""));
  const names = commands.map(({ name }) => name);
  for (const command of ["list", "show", "status", "capture", "annotations watch"]) {
    if (!names.includes(command) || !examples.some((example) => example === command || example.startsWith(`${command} `))) {
      throw new Error(`surf_ace_skill_example_missing_from_guide_or_cli:${command}`);
    }
  }
  if (!examples.some((example) => /^show \S+ --(?:html|markdown) \S+/.test(example))) {
    throw new Error("surf_ace_skill_authored_content_example_missing");
  }
  return names;
}

const APPLIANCE_PROVENANCE = ".receipts/surf-ace-compositor-provenance.json";

async function applianceBinarySha256(archive) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "surf-ace-appliance-check-"));
  const binary = path.posix.join(path.basename(archive, ".tar.gz"), "surf-ace-compositor");
  try {
    await capture("tar", ["-xzf", archive, "-C", directory, "--", binary]);
    return await sha256(path.join(directory, binary));
  } finally {
    await removeIfExists(directory);
  }
}

async function readApplianceProvenance(source, output, asset) {
  const packageRoot = path.join(source, "packages/appliance");
  const upstream = Object.fromEntries(
    (await fs.readFile(path.join(packageRoot, "upstream.env"), "utf8")).trim().split("\n")
      .map((line) => line.split("=")),
  );
  const expected = {
    surfAceCommit: TIGHTBEAM.candidateCommit,
    upstreamRepository: upstream.UPSTREAM_REPOSITORY,
    upstreamRevision: upstream.UPSTREAM_REVISION,
    patchSha256: await sha256(path.join(packageRoot, "compositor.patch")),
    target: TOOLCHAINS.linuxRustTarget,
    archive: asset.name,
    archiveSha256: asset.sha256,
    binarySha256: await applianceBinarySha256(path.join(output, asset.name)),
  };
  const provenance = JSON.parse(await fs.readFile(path.join(output, APPLIANCE_PROVENANCE), "utf8"));
  for (const [name, value] of Object.entries(expected)) {
    if (!value || provenance[name] !== value) throw new Error(`surf_ace_appliance_provenance_mismatch:${name}`);
  }
  if (!/^[0-9a-f]{64}$/.test(provenance.cargoLockSha256 ?? "") || !provenance.compiler?.startsWith("rustc ")) {
    throw new Error("surf_ace_appliance_dependency_provenance_missing");
  }
  return provenance;
}

async function buildAppliance(source, output) {
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), "surf-ace-compositor-"));
  try {
    await run("bash", ["packages/appliance/build.sh", `v${TIGHTBEAM.version}`, stage], { cwd: source });
    await fs.copyFile(path.join(stage, SURF_ACE_APPLIANCE_ASSET), path.join(output, SURF_ACE_APPLIANCE_ASSET));
    await fs.mkdir(path.join(output, ".receipts"), { recursive: true });
    await fs.copyFile(path.join(stage, "surf-ace-compositor-provenance.json"), path.join(output, APPLIANCE_PROVENANCE));
  } finally {
    await removeIfExists(stage);
  }
}

export async function buildTightbeamLinuxPackages({ sourceDir, outputDir, target = TOOLCHAINS.linuxRustTarget, includeSkillAsset = true }) {
  const source = path.resolve(sourceDir);
  const output = path.resolve(outputDir);
  const epoch = await sourceDateEpoch(source);
  await verifyStandaloneElectronSource(source);

  const serverStage = path.join(output, ".linux-server-stage");
  await buildTightbeamLinuxStage({ sourceDir: source, stageDir: serverStage, target });
  const binary = path.join(source, "packages/cli/target", target, "release/surf-ace");
  const cliStage = path.join(output, ".linux-cli-stage");
  const serverArchive = path.join(output, TIGHTBEAM.assets[0]);
  const cliArchive = path.join(output, TIGHTBEAM.assets[1]);
  const electronArchive = path.join(output, TIGHTBEAM.assets[2]);
  await createDirectoryTarGz(serverStage, "surf-ace-server", serverArchive, epoch);
  await assembleTightbeamCliStage({ binary, stageDir: cliStage, platform: "Linux x86_64" });
  await verifyTightbeamSkillDescribesCli(path.join(cliStage, "bin/surf-ace"), source);
  await createDirectoryTarGz(cliStage, "surf-ace-cli", cliArchive, epoch);
  await removeIfExists(serverStage);
  await removeIfExists(cliStage);

  await removeIfExists(path.join(source, "packages/electron/dist/package"));
  await run("pnpm", ["--dir", source, "--filter", "@surf-ace/electron", "exec", "electron-builder", "--linux", "dir", "--x64", "--publish", "never", "--config.executableName", "surf-ace", "--config.extraMetadata.version", TIGHTBEAM.version]);
  const electronRoot = path.join(source, "packages/electron/dist/package/linux-unpacked");
  await fs.access(path.join(electronRoot, "resources/app.asar"));
  await installLinuxElectronLauncher(electronRoot);
  await createDirectoryZip(electronRoot, "Surf Ace", electronArchive, epoch);
  await buildAppliance(source, output);
  if (includeSkillAsset) await copyTightbeamSkillAsset(source, output);
  await assertTrackedInputsUnchanged(source);
  return {
    files: includeSkillAsset ? [...TIGHTBEAM_PLATFORM_ASSETS.linux, TIGHTBEAM_SKILL_ASSET] : [...TIGHTBEAM_PLATFORM_ASSETS.linux],
    outputDir: output,
  };
}

export async function buildTightbeamMacosPackages({ sourceDir, outputDir, unsigned = false }) {
  const source = path.resolve(sourceDir);
  const output = path.resolve(outputDir);
  const epoch = await sourceDateEpoch(source);
  const target = TOOLCHAINS.macosRustTarget;
  await verifyStandaloneElectronSource(source);
  await buildTightbeamCli(source, target);
  await run("pnpm", ["--dir", source, "--filter", "@surf-ace/protocol", "build"]);
  await run("pnpm", ["--dir", source, "--filter", "@surf-ace/electron", "build"], { env: releaseBuildEnvironment() });
  const cliStage = path.join(output, ".macos-cli-stage");
  const cliArchive = path.join(output, TIGHTBEAM.assets[3]);
  const electronArchive = path.join(output, TIGHTBEAM.assets[4]);
  await assembleTightbeamCliStage({
    binary: path.join(source, "packages/cli/target", target, "release/surf-ace"),
    stageDir: cliStage,
    platform: "macOS arm64",
  });
  await verifyTightbeamSkillDescribesCli(path.join(cliStage, "bin/surf-ace"), source);
  await createDirectoryTarGz(cliStage, "surf-ace-cli", cliArchive, epoch);
  await removeIfExists(cliStage);
  await removeIfExists(path.join(source, "packages/electron/dist/package"));
  const electronArgs = ["--dir", source, "--filter", "@surf-ace/electron", "exec", "electron-builder",
    "--mac", "dir", "--arm64", "--publish", "never", "--config.extraMetadata.version", TIGHTBEAM.version];
  if (unsigned) electronArgs.push("--config.mac.identity=null");
  await run("pnpm", electronArgs);
  const app = path.join(source, "packages/electron/dist/package/mac-arm64/Surf Ace.app");
  await fs.access(path.join(app, "Contents/Resources/app.asar"));
  await createDirectoryZip(app, "Surf Ace.app", electronArchive, epoch);
  await assertTrackedInputsUnchanged(source);
  return { files: TIGHTBEAM.assets.slice(3, 5), outputDir: output };
}

const LINUX_ELECTRON_LAUNCHER = `#!/bin/sh
set -eu
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec "$script_dir/surf-ace-bin" --no-sandbox "$@"
`;

export async function installLinuxElectronLauncher(electronRoot) {
  const root = path.resolve(electronRoot);
  const launcher = path.join(root, "surf-ace");
  const executable = path.join(root, "surf-ace-bin");
  const launcherStat = await fs.lstat(launcher).catch((error) => {
    if (error?.code === "ENOENT") throw new Error("tightbeam_linux_electron_executable_missing");
    throw error;
  });
  if (!launcherStat.isFile()) throw new Error("tightbeam_linux_electron_executable_invalid");
  try {
    await fs.lstat(executable);
    throw new Error("tightbeam_linux_electron_binary_collision");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  await fs.rename(launcher, executable);
  try {
    await fs.writeFile(launcher, LINUX_ELECTRON_LAUNCHER, { mode: 0o755, flag: "wx" });
    await fs.chmod(launcher, 0o755);
  } catch (error) {
    await fs.rm(launcher, { force: true });
    await fs.rename(executable, launcher);
    throw error;
  }
  return launcher;
}

export async function writeTightbeamManifest({
  sourceDir,
  outputDir,
  toolingCommit,
  iosXCTest,
  qualification = false,
  components = ["linux", "macos", "skill"],
}) {
  const source = path.resolve(sourceDir);
  const output = path.resolve(outputDir);
  const assetNames = tightbeamAssetsForComponents(components);
  const selectedComponents = tightbeamComponentsForAssets(assetNames);
  const publicFiles = [...assetNames, TIGHTBEAM.manifest, TIGHTBEAM.checksums];
  await verifyStandaloneElectronSource(source);
  if (assetNames.includes(TIGHTBEAM_SKILL_ASSET)) {
    try {
      await fs.access(path.join(output, TIGHTBEAM_SKILL_ASSET));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      await copyTightbeamSkillAsset(source, output);
    }
    await verifyTightbeamSkillAsset(source, output);
  }
  const assetDetails = [];
  for (const name of assetNames) {
    const file = path.join(output, name);
    const info = await fs.stat(file);
    if (!info.isFile() || info.size === 0) throw new Error(`tightbeam_asset_missing_or_empty:${name}`);
    assetDetails.push({ name, sha256: await sha256(file), sizeBytes: info.size });
  }
  const skillAsset = assetDetails.find(({ name }) => name === TIGHTBEAM_SKILL_ASSET);
  if (!skillAsset) throw new Error("tightbeam_skill_asset_missing_from_manifest");
  const lockfile = path.join(source, "pnpm-lock.yaml");
  const includesServer = assetNames.includes(TIGHTBEAM.assets[0]);
  const desktopDependencies = await workspaceProductionInventory(lockfile, "packages/electron");
  const serviceDependencies = includesServer ? await workspaceProductionInventory(lockfile, "packages/allocator") : [];
  const nodeDependencies = [...new Map([...desktopDependencies, ...serviceDependencies]
    .map((dependency) => [`${dependency.name}@${dependency.version}`, dependency])).values()]
    .sort((left, right) => left.name.localeCompare(right.name) || left.version.localeCompare(right.version));
  const cargoDependencies = await cargoLockedPackages(path.join(source, "packages/cli/Cargo.lock"));
  const freshSchemas = includesServer ? await Promise.all(SERVICE_SCHEMAS.map(async (name) => {
    const input = path.join(source, "packages/allocator/sql", name);
    return { path: `server/sql/${name}`, sha256: await sha256(input), sizeBytes: (await fs.stat(input)).size };
  })) : [];
  const appliance = assetDetails.find(({ name }) => name === SURF_ACE_APPLIANCE_ASSET);
  const appliancePackage = appliance ? await readApplianceProvenance(source, output, appliance) : undefined;
  const manifestPath = path.join(output, TIGHTBEAM.manifest);
  await writeCanonicalJson(manifestPath, {
    acceptance: {
      displaySession: "display-to-fleet-service",
      clientOperations: TIGHTBEAM_ROUTING.clientOperations,
      publicationEligible: false,
      fleetServiceResponsibilities: TIGHTBEAM_ROUTING.fleetServiceResponsibilities,
      status: "pending-separate-smoke-and-operator-approval",
    },
    assets: assetDetails,
    ...(appliancePackage ? { appliancePackage } : {}),
    channel: TIGHTBEAM.channel,
    checksums: Object.fromEntries(assetDetails.map(({ name, sha256: digest }) => [name, digest])),
    components: selectedComponents,
    commands: qualification ? {
      build: [
        ...(process.env.SURF_ACE_QUALIFICATION_VERSION ? ["pnpm --dir source install --frozen-lockfile"] : []),
        ...selectedComponents.filter((component) => component !== "skill").map((component) =>
          process.env.SURF_ACE_QUALIFICATION_VERSION
            ? `node tooling/scripts/release/build-packaged-candidate.mjs --source-dir source --output-dir candidate-${component} --component ${component}`
            : "node tooling/scripts/release/build-tightbeam-release.mjs --qualification-only linux"),
      ],
      tests: [],
    } : {
      build: TIGHTBEAM_BUILD_COMMANDS,
      tests: iosXCTest
        ? [
          ...TIGHTBEAM_TEST_COMMANDS.filter((command) => !command.startsWith("xcodebuild test ")),
          ...Object.values(iosXCTest).map(({ command }) => command),
        ]
        : TIGHTBEAM_TEST_COMMANDS,
    },
    ...(iosXCTest ? { iosXCTest } : {}),
    dependencyInventory: { cargo: cargoDependencies, node: nodeDependencies },
    formatVersion: 2,
    lockfiles: {
      cargoSha256: await sha256(path.join(source, "packages/cli/Cargo.lock")),
      pnpmSha256: await sha256(path.join(source, "pnpm-lock.yaml")),
    },
    operatingSkill: {
      asset: skillAsset.name,
      clientPlatforms: ["desktop", "cli"],
      publication: qualification ? "qualification-artifact" : "github-release-asset",
      sha256: skillAsset.sha256,
      sourcePath: TIGHTBEAM_SKILL_SOURCE,
      version: TIGHTBEAM.version,
    },
    ...(qualification ? { qualificationOnly: true } : {}),
    source: qualification ? { commit: TIGHTBEAM.candidateCommit } : { commit: TIGHTBEAM.candidateCommit, tag: TIGHTBEAM.sourceTag },
    ...(includesServer ? { serverPackage: { freshSchemas } } : {}),
    toolchains: qualification ? {
      node: TOOLCHAINS.node,
      pnpm: TOOLCHAINS.pnpm,
      rust: TOOLCHAINS.rust,
      ...(selectedComponents.includes("linux") ? { linuxRustTarget: TOOLCHAINS.linuxRustTarget } : {}),
      ...(selectedComponents.includes("macos") ? { macosRustTarget: TOOLCHAINS.macosRustTarget } : {}),
    } : TOOLCHAINS,
    tooling: qualification ? { commit: toolingCommit } : { commit: toolingCommit, tag: TIGHTBEAM_TOOLING_TAG },
    version: TIGHTBEAM.version,
  });
  const checksumNames = [...assetNames, TIGHTBEAM.manifest].sort();
  const lines = [];
  for (const name of checksumNames) lines.push(`${await sha256(path.join(output, name))}  ${name}`);
  await fs.writeFile(path.join(output, TIGHTBEAM.checksums), `${lines.join("\n")}\n`);
  await assertExactPublicFiles(output, publicFiles);
  return { files: publicFiles, manifestPath };
}

export function assertTightbeamLinuxQualificationClaims({ sourceCommit, toolingCommit, version, target }) {
  if (sourceCommit !== TIGHTBEAM.candidateCommit || version !== TIGHTBEAM.version || target !== TOOLCHAINS.linuxRustTarget) {
    throw new Error("tightbeam_linux_qualification_identity_mismatch");
  }
  if (!/^[a-f0-9]{40}$/.test(toolingCommit ?? "")) {
    throw new Error("tightbeam_linux_qualification_tooling_commit_invalid");
  }
}

async function ensureEmptyQualificationOutput(outputDir) {
  try {
    const metadata = await fs.lstat(outputDir);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error(`tightbeam_linux_qualification_output_not_directory:${outputDir}`);
    }
    const entries = await fs.readdir(outputDir);
    if (entries.length > 0) throw new Error(`tightbeam_linux_qualification_output_not_empty:${outputDir}`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

export async function buildTightbeamLinuxQualification(options, dependencies = {}) {
  if (process.env.SURF_ACE_RELEASE_COMPONENT !== "linux") {
    throw new Error("tightbeam_linux_qualification_requires_linux_component");
  }
  if (!path.isAbsolute(options.outputDir ?? "")) {
    throw new Error("tightbeam_linux_qualification_output_must_be_absolute");
  }
  assertTightbeamLinuxQualificationClaims(options);

  const sourceDir = path.resolve(options.sourceDir);
  const outputDir = path.resolve(options.outputDir);
  const currentToolingRoot = path.resolve(dependencies.toolingRoot ?? toolingRoot);
  const captureCommand = dependencies.capture ?? capture;
  const cleanInputs = dependencies.assertTrackedInputsUnchanged ?? assertTrackedInputsUnchanged;
  const buildLinuxPackages = dependencies.buildLinuxPackages ?? buildTightbeamLinuxPackages;
  const writeManifest = dependencies.writeManifest ?? writeTightbeamManifest;

  assertDisjointTrees(sourceDir, outputDir);
  assertDisjointTrees(currentToolingRoot, outputDir);
  assertDisjointTrees(sourceDir, currentToolingRoot);

  const sourceHead = await captureCommand("git", ["-C", sourceDir, "rev-parse", "HEAD"]);
  if (sourceHead !== options.sourceCommit) throw new Error(`source_commit_mismatch:${sourceHead}:${options.sourceCommit}`);
  const toolingHead = await captureCommand("git", ["-C", currentToolingRoot, "rev-parse", "HEAD"]);
  if (toolingHead !== options.toolingCommit) throw new Error(`tooling_commit_mismatch:${toolingHead}:${options.toolingCommit}`);

  await cleanInputs(sourceDir);
  await cleanInputs(currentToolingRoot);
  await ensureEmptyQualificationOutput(outputDir);
  await fs.mkdir(outputDir, { recursive: true });
  await buildLinuxPackages({ sourceDir, outputDir, target: options.target, includeSkillAsset: false });
  const assets = await writeManifest({ sourceDir, outputDir, toolingCommit: toolingHead, qualification: true, components: ["linux"] });
  await cleanInputs(sourceDir);
  await cleanInputs(currentToolingRoot);
  const sourceHeadAfter = await captureCommand("git", ["-C", sourceDir, "rev-parse", "HEAD"]);
  if (sourceHeadAfter !== sourceHead) throw new Error(`source_commit_changed_during_qualification:${sourceHead}:${sourceHeadAfter}`);
  const toolingHeadAfter = await captureCommand("git", ["-C", currentToolingRoot, "rev-parse", "HEAD"]);
  if (toolingHeadAfter !== toolingHead) throw new Error(`tooling_commit_changed_during_qualification:${toolingHead}:${toolingHeadAfter}`);
  return {
    ...assets,
    qualificationOnly: true,
    releaseAdmitted: false,
    sourceCommit: sourceHead,
    toolingCommit: toolingHead,
  };
}

export async function buildTightbeamRelease(options) {
  const sourceArgument = options.sourceDir;
  const sourceDir = path.resolve(sourceArgument);
  const outputDir = requiredReleaseOutput("tightbeam", options.outputDir);
  if (options.sourceTag !== TIGHTBEAM.sourceTag || options.sourceCommit !== TIGHTBEAM.candidateCommit ||
      options.version !== TIGHTBEAM.version || (options.target && options.target !== TOOLCHAINS.linuxRustTarget)) {
    throw new Error("tightbeam_release_identity_mismatch");
  }
  assertDisjointTrees(sourceDir, outputDir);
  assertDisjointTrees(toolingRoot, outputDir);
  assertDisjointTrees(sourceDir, toolingRoot);
  await assertSourceIdentity(sourceDir, options.sourceTag, options.sourceCommit);
  await assertTrackedInputsUnchanged(sourceDir);
  const toolingCommit = await capture("git", ["-C", toolingRoot, "rev-parse", "HEAD"]);
  const toolingPeel = await capture("git", ["-C", toolingRoot, "rev-parse", `refs/tags/${TIGHTBEAM_TOOLING_TAG}^{commit}`]);
  if (toolingPeel !== toolingCommit) throw new Error(`tooling_tag_mismatch:${toolingPeel}:${toolingCommit}`);
  const component = process.env.SURF_ACE_RELEASE_COMPONENT;
  if (!["linux", "macos", "manifest"].includes(component)) {
    throw new Error(`invalid_or_missing_tightbeam_release_component:${component ?? "<missing>"}`);
  }
  await fs.mkdir(outputDir, { recursive: true });
  if (component === "linux") {
    return { ...await buildTightbeamLinuxPackages({ sourceDir: sourceArgument, outputDir, target: options.target ?? TOOLCHAINS.linuxRustTarget, includeSkillAsset: false }), sourceCommit: options.sourceCommit, toolingCommit };
  }
  if (component === "macos") {
    return { ...await buildTightbeamMacosPackages({ sourceDir: sourceArgument, outputDir }), sourceCommit: options.sourceCommit, toolingCommit };
  }
  const manifest = await writeTightbeamManifest({
    outputDir,
    sourceDir,
    toolingCommit,
    components: options.components ?? ["linux", "macos", "skill"],
    iosXCTest: process.env.IOS_XCTEST_PROVENANCE
      ? JSON.parse(process.env.IOS_XCTEST_PROVENANCE)
      : undefined,
  });
  return { ...manifest, outputDir, sourceCommit: options.sourceCommit, toolingCommit };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2), ["source-dir", "output-dir", "version"], ["qualification-only", "source-tag", "source-commit", "tooling-commit", "target", "components"]);
  let result;
  if (args["qualification-only"] !== undefined) {
    if (args["qualification-only"] !== "linux" || args["source-tag"] !== undefined) {
      throw new Error("invalid_tightbeam_qualification_arguments");
    }
    result = await buildTightbeamLinuxQualification({
      outputDir: args["output-dir"],
      sourceCommit: args["source-commit"],
      sourceDir: args["source-dir"],
      target: args.target,
      toolingCommit: args["tooling-commit"],
      version: args.version,
    });
  } else {
    if (!args["source-tag"] || !args["source-commit"] || args["tooling-commit"] !== undefined) {
      throw new Error("missing_or_invalid_tightbeam_release_identity_arguments");
    }
    result = await buildTightbeamRelease({
      outputDir: args["output-dir"],
      sourceCommit: args["source-commit"],
      sourceDir: args["source-dir"],
      sourceTag: args["source-tag"],
      target: args.target,
      version: args.version,
      components: args.components?.split(","),
    });
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
