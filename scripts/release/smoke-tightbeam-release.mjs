import fs from "node:fs/promises";
import path from "node:path";
import { sha256 } from "./release-lib.mjs";
import { TIGHTBEAM, tightbeamComponentsForAssets } from "./tightbeam-release-config.mjs";

export async function verifyTightbeamChecksums(manifestPath) {
  const directory = path.dirname(path.resolve(manifestPath));
  const checksumPath = path.join(directory, TIGHTBEAM.checksums);
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  const assetNames = manifest.assets?.map(({ name }) => name);
  const components = tightbeamComponentsForAssets(assetNames);
  if (JSON.stringify(manifest.components) !== JSON.stringify(components) ||
      JSON.stringify(Object.keys(manifest.checksums ?? {}).sort()) !== JSON.stringify([...assetNames].sort())) {
    throw new Error("tightbeam_manifest_asset_set_mismatch");
  }
  const lines = (await fs.readFile(checksumPath, "utf8")).trimEnd().split("\n");
  const expectedNames = [...assetNames, TIGHTBEAM.manifest].sort();
  const parsed = lines.map((line) => {
    const match = line.match(/^([a-f0-9]{64})  ([^/]+)$/);
    if (!match) throw new Error("tightbeam_checksum_line_invalid");
    return { digest: match[1], name: match[2] };
  });
  if (JSON.stringify(parsed.map(({ name }) => name)) !== JSON.stringify(expectedNames)) {
    throw new Error("tightbeam_checksum_file_set_mismatch");
  }
  for (const { digest, name } of parsed) {
    if (await sha256(path.join(directory, name)) !== digest) throw new Error(`tightbeam_checksum_mismatch:${name}`);
  }
  return { files: expectedNames, status: "verified" };
}
