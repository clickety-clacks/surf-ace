import fs from "node:fs/promises";
import { sha256 } from "./release-lib.mjs";

export async function verifyClientAppIdentity(diagnosticLogPath, expected) {
  const diagnostic = await fs.readFile(diagnosticLogPath, "utf8");
  const launches = diagnostic.split(/\r?\n/).flatMap((line) => {
    try {
      const record = JSON.parse(line);
      return record.event === "app_launch" ? [record] : [];
    } catch {
      return [];
    }
  });
  if (launches.length !== 1) throw new Error("surf_ace_client_app_launch_identity_missing_or_ambiguous");
  const { version, commit } = launches[0];
  if (version !== expected.version || commit !== expected.commit) throw new Error("surf_ace_client_app_identity_mismatch");
  return { source: "app_launch", version, commit, evidenceSha256: await sha256(diagnosticLogPath) };
}
