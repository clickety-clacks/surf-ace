// Supply the shipped surf-ace executable and the JSON emitted by TV_INTEROP_READY.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [cli, readyJSON] = process.argv.slice(2);
const { serviceURL, paneLabel, completionPath, fleetId } = JSON.parse(readyJSON);
const root = dirname(completionPath);
const state = join(root, "companion-state");

function command(...args) {
  const result = spawnSync(cli, ["--service", serviceURL, "--state-root", state, ...args], { encoding: "utf8" });
  if (result.error) throw result.error;
  const report = JSON.parse(result.stdout);
  return report;
}

function committed(receipt) {
  while (["pending", "loading"].includes(receipt.state)) {
    receipt = command("status", receipt.requestId);
  }
  assert(["committed", "loaded", "displayed"].includes(receipt.state), JSON.stringify(receipt));
  return receipt;
}

function report(value) {
  const staging = completionPath + ".tmp";
  writeFileSync(staging, JSON.stringify(value));
  renameSync(staging, completionPath);
}

try {
  const before = command("list");
  assert.equal(before.fleetId, fleetId);
  const window = before.windows.find(candidate => candidate.panes.some(pane => pane.paneLabel === paneLabel));
  assert(window);
  const known = new Set(window.panes.map(pane => pane.paneId));
  committed(command("split", String(paneLabel), "--direction", "horizontal", "--count", "2"));

  let added;
  while (!added) {
    const directory = command("list");
    assert.equal(directory.fleetId, fleetId);
    const current = directory.windows.find(candidate => candidate.windowId === window.windowId);
    assert(current?.panes.some(pane => pane.paneLabel === paneLabel));
    added = current.panes.find(pane => !known.has(pane.paneId));
  }
  const address = String(added.paneLabel);
  const entryIDs = [];
  for (const [kind, sample] of [["image", "sample.png"], ["markdown", "sample.md"], ["pdf", "sample.pdf"]]) {
    const result = committed(command("show", address, "--" + kind, join(root, sample)));
    assert.equal(typeof result.entryId, "string");
    entryIDs.push(result.entryId);
  }
  const refused = command("show", address, "https://example.com/");
  assert.equal(refused.code, "unsupported_content_kind");
  const history = command("history", address);
  assert.deepEqual(history.history.map(entry => entry.entryId), entryIDs);
  report({ ok: true, entryIDs, refusedCode: refused.code });
} catch (error) {
  report({ ok: false, error: String(error) });
  process.exitCode = 1;
}
