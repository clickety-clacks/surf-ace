import fs from "node:fs/promises";
import { sha256 } from "./release-lib.mjs";

export async function verifyClientAppVersion(diagnosticLogPath, expectedVersion) {
  if (typeof expectedVersion !== "string" || !/^\d+\.\d+\.\d+(?:-rc[1-9]\d*)?$/.test(expectedVersion)) {
    throw new Error("tightbeam_client_expected_version_invalid");
  }
  const diagnostic = await fs.readFile(diagnosticLogPath, "utf8");
  const launchLines = diagnostic.split(/\r?\n/)
    .filter((line) => line.includes("[surf-ace:app] event=app_launch"));
  if (launchLines.length !== 1) throw new Error("tightbeam_client_app_launch_identity_missing_or_ambiguous");
  const match = launchLines[0].match(/(?:^|\s)app_version=([^\s]+)/);
  if (!match) throw new Error("tightbeam_client_app_version_missing");
  if (match[1] !== expectedVersion) {
    throw new Error(`tightbeam_client_app_version_mismatch:${match[1]}:${expectedVersion}`);
  }
  return {
    evidenceSha256: await sha256(diagnosticLogPath),
    source: "electron.app.getVersion",
    version: match[1],
  };
}
