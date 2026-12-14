import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [sourcePath, socketPath, output, titlePath] = process.argv.slice(2);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.includes("/packages/electron/src/") &&
        specifier.startsWith(".") && specifier.endsWith(".js")) {
      return nextResolve(specifier.slice(0, -3) + ".ts", context);
    }
    return nextResolve(specifier, context);
  },
});
const { ApplianceBridge } = await import(pathToFileURL(sourcePath));

const first = new ApplianceBridge(socketPath);
const replacement = new ApplianceBridge(socketPath);
const title = (incarnation) => "Surf Ace · " + incarnation;
const activate = (incarnation) => writeFile(titlePath, title(incarnation) + "\n");
const bgra = Buffer.alloc(200 * 200 * 4, Buffer.from([0x90, 0x3c, 0x18, 0xff]));
const pixelSha256 = createHash("sha256").update(bgra).digest("hex");

function snapshot(windowRef, windowIncarnation, entryId) {
  return {
    windowRef, windowIncarnation, windowTitle: title(windowIncarnation), revision: 1,
    materialization: {
      panes: [], op: "native_pane.update",
      focus: {
        surfaceId: "fixture-surface", surfaceEpoch: windowIncarnation,
        geometryRevision: 1, topologyEpoch: 1, focusedPaneId: null, focusedPaneInstanceId: null,
      },
    },
    panes: [{
      paneRef: "8", entryId, viewport: { x: 0, y: 0, width: 100, height: 100 },
      rendererFrame: { frameId: entryId + "-frame", pixelSha256, width: 200, height: 200 },
    }],
    selected: null, overlays: [],
  };
}

function observe(bridge, wanted) {
  return new Promise((resolve) => {
    const unsubscribe = bridge.subscribe((state) => {
      if (wanted(state)) queueMicrotask(() => { unsubscribe(); resolve(state); });
    });
  });
}

async function capture(bridge, windowRef, entryId, file) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const frame = await bridge.capture({ windowRef, paneRef: "8", entryId, presentationRevision: 1 });
    if (frame.ok) {
      assert.equal(frame.geometry.presentedEntry.entry_id, entryId);
      assert.equal(frame.geometry.rendererFrameId, entryId + "-frame");
      assert.equal(frame.geometry.rotation, 0);
      assert.ok(frame.geometry.outputId);
      await writeFile(join(output, file), frame.png);
      return frame.geometry.presentation;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("matching bridge capture did not arrive");
}

const alive = setInterval(() => {}, 1000);
process.on("SIGTERM", () => { clearInterval(alive); first.dispose(); replacement.dispose(); });

await activate("fixture-incarnation-a");
await first.applyPresentation(snapshot("fixture-window", "fixture-incarnation-a", "fixture-entry-a"));
await observe(first, state => state.phase === "applied");
const original = await capture(first, "fixture-window", "fixture-entry-a", "route-a.png");

await activate("fixture-incarnation-b");
await replacement.applyPresentation(snapshot("fixture-window", "fixture-incarnation-b", "fixture-entry-b"));
await observe(replacement, state => state.phase === "applied");
const next = await capture(replacement, "fixture-window", "fixture-entry-b", "route-b.png");
assert.equal(next.host_incarnation, original.host_incarnation);
assert.notEqual(next.window_incarnation, original.window_incarnation);

await first.dispose();
await capture(replacement, "fixture-window", "fixture-entry-b", "route-b-after-dispose.png");
const disconnected = observe(replacement, state => state.phase === "unavailable");
await writeFile(join(output, "restart-ready"), "");
await disconnected;
await writeFile(join(output, "disconnected"), "");
await observe(replacement, state => state.phase === "applied");
const recovered = await capture(replacement, "fixture-window", "fixture-entry-b", "route-b-after-restart.png");
assert.notEqual(recovered.host_incarnation, next.host_incarnation);
assert.equal(recovered.window_incarnation, next.window_incarnation);
clearInterval(alive);
replacement.dispose();
