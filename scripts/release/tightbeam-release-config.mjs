import { publicReleaseNamesFromTags, qualificationPackageNames } from "./public-release-names.mjs";

// v0.2.5's published identities remain immutable. New releases use Surf Ace names.
const RELEASE_NAMES = process.env.SURF_ACE_QUALIFICATION_VERSION
  ? qualificationPackageNames(process.env.SURF_ACE_QUALIFICATION_VERSION)
  : publicReleaseNamesFromTags({
    productTag: process.env.PRODUCT_TAG,
    toolingTag: process.env.TOOLING_TAG,
  });

export const TIGHTBEAM_TOOLING_TAG = RELEASE_NAMES.toolingTag;

export const TIGHTBEAM_SKILL_ASSET = RELEASE_NAMES.skillAsset;
export const SURF_ACE_APPLIANCE_ASSET = `surf-ace-compositor-v${RELEASE_NAMES.version}-x86_64-unknown-linux-gnu.tar.gz`;

function requiredProductCommit() {
  const commit = process.env.PRODUCT_COMMIT;
  if (!/^[a-f0-9]{40}$/.test(commit ?? "")) {
    throw new Error("tightbeam_product_commit_missing_or_invalid");
  }
  return commit;
}

export const TOOLCHAINS = Object.freeze({
  linuxContainer: "rust:1.89.0-bookworm@sha256:948f9b08a66e7fe01b03a98ef1c7568292e07ec2e4fe90d88c07bb14563c84ff",
  macosRunner: "xcode-27",
  node: "24.3.0",
  pnpm: "10.15.1",
  postgres: "16",
  rust: "1.89.0",
  linuxRustTarget: "x86_64-unknown-linux-gnu",
  macosRustTarget: "aarch64-apple-darwin",
  xcode: "27.0",
  iosXcode: "27.2",
});

export const TIGHTBEAM = Object.freeze({
  get candidateCommit() {
    return requiredProductCommit();
  },
  sourceTag: RELEASE_NAMES.sourceTag,
  version: RELEASE_NAMES.version,
  channel: RELEASE_NAMES.channel,
  toolingTag: TIGHTBEAM_TOOLING_TAG,
  assets: Object.freeze([...RELEASE_NAMES.assets, SURF_ACE_APPLIANCE_ASSET]),
  manifest: RELEASE_NAMES.manifest,
  checksums: RELEASE_NAMES.checksums,
});

export const TIGHTBEAM_ROUTING = Object.freeze({
  clientOperations: "packaged-cli-via-fleet-service",
  fleetServiceResponsibilities: ["display-enrollment", "fleet-name-allocation", "command-forwarding", "annotation-journal"],
});

export const TIGHTBEAM_PUBLIC_FILES = Object.freeze([
  ...TIGHTBEAM.assets,
  TIGHTBEAM.manifest,
  TIGHTBEAM.checksums,
]);

export const TIGHTBEAM_PLATFORM_ASSETS = Object.freeze({
  linux: Object.freeze([...RELEASE_NAMES.assets.slice(0, 3), SURF_ACE_APPLIANCE_ASSET]),
  macos: Object.freeze(TIGHTBEAM.assets.slice(3, 5)),
  skill: Object.freeze([TIGHTBEAM_SKILL_ASSET]),
});

export function tightbeamAssetsForComponents(components) {
  if (!Array.isArray(components) || components.length === 0 ||
      new Set(components).size !== components.length ||
      components.some((component) => !Object.hasOwn(TIGHTBEAM_PLATFORM_ASSETS, component))) {
    throw new Error("tightbeam_release_components_invalid");
  }
  const selected = new Set(components);
  if ([...selected].some((component) => component !== "skill")) selected.add("skill");
  const included = new Set([...selected].flatMap((component) => TIGHTBEAM_PLATFORM_ASSETS[component]));
  return TIGHTBEAM.assets.filter((name) => included.has(name));
}

export function tightbeamComponentsForAssets(assetNames) {
  if (!Array.isArray(assetNames) || assetNames.length === 0 || new Set(assetNames).size !== assetNames.length) {
    throw new Error("tightbeam_release_asset_set_invalid");
  }
  const components = Object.keys(TIGHTBEAM_PLATFORM_ASSETS).filter((component) =>
    TIGHTBEAM_PLATFORM_ASSETS[component].every((name) => assetNames.includes(name)));
  const expected = tightbeamAssetsForComponents(components);
  if (JSON.stringify([...assetNames].sort()) !== JSON.stringify([...expected].sort())) {
    throw new Error("tightbeam_release_asset_set_invalid");
  }
  return components;
}

export const TIGHTBEAM_TEST_COMMANDS = Object.freeze([
  "pnpm --dir source --filter @surf-ace/protocol build",
  "pnpm --dir source --filter @surf-ace/allocator build",
  "pnpm --dir source --filter @surf-ace/electron build",
  "pnpm --dir source --filter @surf-ace/protocol test",
  "cargo test --manifest-path source/packages/cli/Cargo.toml --locked",
  "pnpm --dir source --filter @surf-ace/electron test",
  "xcodebuild test -project source/packages/ios/SurfAce.xcodeproj -scheme SurfAce -configuration Release -derivedDataPath ./DerivedData ENABLE_TESTABILITY=YES -parallel-testing-enabled NO -test-timeouts-enabled YES -default-test-execution-time-allowance 180 -destination 'platform=iOS Simulator,id=$SIMULATOR_UUID' -resultBundlePath '$RESULT_BUNDLE'",
]);

export function tightbeamBuildIdentity() {
  return {
    SURF_ACE_BUILD_COMMIT: TIGHTBEAM.candidateCommit,
    SURF_ACE_BUILD_VERSION: TIGHTBEAM.version,
  };
}

export function tightbeamCliBuildArgs(source, target) {
  return [
    "run", TOOLCHAINS.rust, "cargo", "build", "--manifest-path", `${source}/packages/cli/Cargo.toml`,
    "--target-dir", `${source}/packages/cli/target`, "--release", "--locked", "--target", target,
  ];
}

export function tightbeamElectronBuildArgs(source, platform) {
  return [
    "--dir", source, "--filter", "@surf-ace/electron", "exec", "electron-builder",
    ...(platform === "linux" ? ["--linux", "dir", "--x64"] : ["--mac", "dir", "--arm64"]),
    "--publish", "never", "--config.extraMetadata.version", TIGHTBEAM.version,
    ...(platform === "linux" ? ["--config.executableName", "surf-ace"] : []),
  ];
}

export function tightbeamBuildCommands(components) {
  const identity = Object.entries(tightbeamBuildIdentity()).map(([name, value]) => `${name}=${value}`).join(" ");
  const cargo = (target) =>
    `${identity} RUSTC="$(rustup which --toolchain ${TOOLCHAINS.rust} rustc)" rustup ${tightbeamCliBuildArgs("source", target).join(" ")}`;
  const electron = (platform) => `pnpm ${tightbeamElectronBuildArgs("source", platform).join(" ")}`;
  const buildProtocol = "pnpm --dir source --filter @surf-ace/protocol build";
  const buildDesktop = `${identity} pnpm --dir source --filter @surf-ace/electron build`;

  return [
    "pnpm --dir source fetch --frozen-lockfile",
    "pnpm --dir source install --offline --frozen-lockfile",
    ...(components.includes("linux") ? [
      cargo(TOOLCHAINS.linuxRustTarget),
      buildProtocol,
      `${identity} pnpm --dir source --filter @surf-ace/allocator build`,
      buildDesktop,
      electron("linux"),
      '(cd source && bash packages/appliance/build.sh "v$PRODUCT_VERSION" "$OUTPUT_DIR")',
    ] : []),
    ...(components.includes("macos") ? [
      cargo(TOOLCHAINS.macosRustTarget),
      buildProtocol,
      buildDesktop,
      electron("macos"),
    ] : []),
  ];
}
