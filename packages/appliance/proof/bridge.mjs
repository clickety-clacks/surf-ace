import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [sourcePath, socketPath, output] = process.argv.slice(2);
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
const viewport = { x: 0, y: 0, width: 100, height: 100 };
const activate = async (window) => {
  await writeFile(join(output, "activate-" + window), "");
};

function snapshot(windowRef, windowIncarnation, entryId, color, poppedOut) {
  const bgra = Buffer.alloc(200 * 200 * 4, Buffer.from([...color, 0xff]));
  const pixelSha256 = createHash("sha256").update(bgra).digest("hex");
  return {
    windowRef, windowIncarnation, windowTitle: title(windowIncarnation), revision: 1,
    materialization: {
      panes: [], op: "native_pane.update",
      focus: {
        surfaceId: windowRef + "/" + windowIncarnation, surfaceEpoch: windowIncarnation,
        geometryRevision: 1, topologyEpoch: 1, focusedPaneId: null, focusedPaneInstanceId: null,
      },
    },
    panes: [{
      paneRef: "8", entryId, viewport,
      rendererFrame: { frameId: entryId + "-frame", pixelSha256, width: 200, height: 200 },
    }],
    selected: poppedOut ? { paneId: 8, paneLineageId: "8", content: viewport, overlay: viewport } : null,
    overlays: [],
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

const a = snapshot("window-a", "fixture-incarnation-a", "fixture-entry-a", [0x90, 0x3c, 0x18], false);
const b = snapshot("window-b", "fixture-incarnation-b", "fixture-entry-b", [0x63, 0xa5, 0x28], true);
await first.applyPresentation(a);
await observe(first, state => state.phase === "applied");
const original = await capture(first, a.windowRef, a.panes[0].entryId, "route-a.png");

await replacement.applyPresentation(b);
const enteringB = observe(replacement, state => state.phase === "applied");
await activate("b");
const bHost = (await enteringB).host;
const next = await capture(replacement, b.windowRef, b.panes[0].entryId, "route-b.png");
assert.notEqual(next.window_incarnation, original.window_incarnation);

const enteringA = observe(first, state => state.phase === "applied" && state.host.host_surface_id !== bHost.host_surface_id);
await activate("a");
await enteringA;
await capture(first, a.windowRef, a.panes[0].entryId, "route-a-return.png");

const returningB = observe(replacement, state => state.phase === "applied" && state.host.host_surface_id === bHost.host_surface_id);
await activate("b-again");
await returningB;
await first.dispose();
await capture(replacement, b.windowRef, b.panes[0].entryId, "route-b-after-dispose.png");
const disconnected = observe(replacement, state => state.phase === "unavailable");
await writeFile(join(output, "restart-ready"), "");
await disconnected;
await writeFile(join(output, "disconnected"), "");
await observe(replacement, state => state.phase === "pending");
await activate("b-after-restart");
await observe(replacement, state => state.phase === "applied");
const recovered = await capture(replacement, b.windowRef, b.panes[0].entryId, "route-b-after-restart.png");
assert.notEqual(recovered.host_incarnation, next.host_incarnation);
assert.equal(recovered.window_incarnation, next.window_incarnation);
clearInterval(alive);
replacement.dispose();
