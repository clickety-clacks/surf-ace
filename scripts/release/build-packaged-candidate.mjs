#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  buildTightbeamLinuxPackages,
  buildTightbeamMacosPackages,
  writeTightbeamManifest,
} from "./build-tightbeam-release.mjs";
import {
  assertDisjointTrees,
  assertTrackedInputsUnchanged,
  capture,
  parseArgs,
  sha256,
} from "./release-lib.mjs";
import { TIGHTBEAM, TIGHTBEAM_PLATFORM_ASSETS } from "./tightbeam-release-config.mjs";

const args = parseArgs(process.argv.slice(2), ["source-dir", "output-dir", "component"], ["linux-dir", "macos-dir"]);
const sourceDir = path.resolve(args["source-dir"]);
const outputDir = path.resolve(args["output-dir"]);
const toolingDir = path.resolve(import.meta.dirname, "../..");
const expectedSource = TIGHTBEAM.candidateCommit;
const actualSource = await capture("git", ["-C", sourceDir, "rev-parse", "HEAD"]);
const toolingCommit = await capture("git", ["-C", toolingDir, "rev-parse", "HEAD"]);
assert.equal(actualSource, expectedSource);
assertDisjointTrees(toolingDir, sourceDir);
assertDisjointTrees(sourceDir, outputDir);
await assertTrackedInputsUnchanged(sourceDir);
await fs.mkdir(outputDir);
switch (args.component) {
  case "linux":
    await buildTightbeamLinuxPackages({ sourceDir, outputDir });
    break;
  case "macos":
    await buildTightbeamMacosPackages({ sourceDir, outputDir, unsigned: true });
    break;
  case "complete": {
    const linux = path.resolve(args["linux-dir"]);
    const macos = path.resolve(args["macos-dir"]);
    for (const [component, directory] of [["linux", linux], ["macos", macos]]) {
      const manifestFile = path.join(directory, TIGHTBEAM.manifest);
      const manifest = JSON.parse(await fs.readFile(manifestFile, "utf8"));
      assert.equal(manifest.source.commit, expectedSource, `${component} source`);
      assert.equal(manifest.tooling.commit, toolingCommit, `${component} tooling`);
      assert.equal(manifest.version, TIGHTBEAM.version, `${component} version`);
      for (const name of TIGHTBEAM_PLATFORM_ASSETS[component]) {
        const asset = path.join(directory, name);
        assert.equal(await sha256(asset), manifest.checksums[name], name);
        await fs.copyFile(asset, path.join(outputDir, name));
      }
    }
    const receiptPath = ".receipts/surf-ace-compositor-provenance.json";
    await fs.mkdir(path.join(outputDir, ".receipts"));
    await fs.copyFile(path.join(linux, receiptPath), path.join(outputDir, receiptPath));
    break;
  }
  default:
    throw new Error(`unsupported qualification component: ${args.component}`);
}
await assertTrackedInputsUnchanged(sourceDir);
assert.equal(await capture("git", ["-C", sourceDir, "rev-parse", "HEAD"]), expectedSource);
const components = args.component === "complete" ? ["linux", "macos"] : [args.component];
const options = {
  sourceDir, outputDir, toolingCommit, qualification: true,
  qualificationBuildCommands: [
    "pnpm --dir source install --frozen-lockfile",
    ...components.map((component) =>
      `node tooling/scripts/release/build-packaged-candidate.mjs --source-dir source --output-dir candidate-${component} --component ${component}`),
  ],
};
if (args.component !== "complete") options.components = [args.component];
const result = await writeTightbeamManifest(options);
console.log(JSON.stringify({ ...result, sourceCommit: expectedSource, toolingCommit, qualificationOnly: true }));
