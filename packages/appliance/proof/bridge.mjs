import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import { createHash } from "node:crypto";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [sourcePath, socketPath, output, windowPath] = process.argv.slice(2);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.includes("/packages/electron/src/") &&
        specifier.startsWith(".") && specifier.endsWith(".js")) {
      return nextResolve(specifier.slice(0, -3) + ".ts", context);
    }
    return nextResolve(specifier, context);
  },
});
const { ApplianceBridge, NativeDetachRefused } = await import(pathToFileURL(sourcePath));

const first = new ApplianceBridge(socketPath);
const replacement = new ApplianceBridge(socketPath);
const title = (incarnation) => "Surf Ace · " + incarnation;
const viewport = { x: 0, y: 0, width: 100, height: 100 };
const activate = async (window) => {
  await writeFile(join(output, "activate-" + window), "");
};

async function fixtureCheckpoint(name) {
  for (;;) {
    if (await access(join(output, name)).then(() => true, () => false)) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

function snapshot(windowRef, windowIncarnation, entryId, color, poppedOut, content = viewport) {
  const width = content.width * 2;
  const height = content.height * 2;
  const bgra = Buffer.alloc(width * height * 4, Buffer.from([...color, 0xff]));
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
      paneRef: "8", entryId, viewport: content,
      rendererFrame: { frameId: entryId + "-frame", pixelSha256, width, height, revision: 1 },
    }],
    selected: poppedOut ? { paneId: 8, paneLineageId: "8", content, overlay: content } : null,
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

async function capture(bridge, windowRef, entryId, file, revision = 1, nativeToken) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const frame = await bridge.capture({ windowRef, paneRef: "8", entryId, presentationRevision: revision });
    if (frame.ok) {
      assert.equal(frame.geometry.presentedEntry.entry_id, entryId);
      if (nativeToken) assert.equal(frame.geometry.nativeLaunchToken, nativeToken);
      else assert.equal(frame.geometry.rendererFrameId, entryId + "-frame");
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

const a = snapshot("window-a", "fixture-incarnation-a", "fixture-entry-a", [0x90, 0x3c, 0x18], true,
  { x: 0, y: 0, width: 640, height: 400 });
const b = snapshot("window-b", "fixture-incarnation-b", "fixture-entry-b", [0x63, 0xa5, 0x28], true);
await first.applyPresentation(a);
await observe(first, state => state.phase === "applied");
const original = await capture(first, a.windowRef, a.panes[0].entryId, "route-a.png");

await activate("shell-overlay");
await fixtureCheckpoint("shell-clicked");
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
const token = "proof-native-launch";
const { surfaceId, surfaceEpoch } = b.materialization.focus;
const nativePane = {
  id: "8", content_id: "fixture-native-entry", binding_id: token, revision: 2,
  geometry: { ...viewport, coordinateSpace: "compositor_logical", paneInstanceId: "8",
    topologyEpoch: 1, surfaceEpoch, geometryRevision: 2 },
};
const native = {
  ...b, revision: 2, selected: null,
  panes: [{ paneRef: nativePane.id, entryId: nativePane.content_id, viewport, nativeBinding: token }],
  materialization: {
    ...b.materialization,
    focus: { ...b.materialization.focus, geometryRevision: 2 },
    panes: [nativePane],
  },
};
await replacement.applyPresentation(native);
const requested = await replacement.setNativeTarget({
  operationId: token,
  launch: {
    ...native.materialization,
    panes: [{
      ...nativePane, target: "native_app",
      nativeApp: { appId: windowPath, args: ["proof-native", "accessory"], launchMode: "new_instance" },
      windowGroup: {
        launchIdentity: { launchToken: token, paneId: "8", paneInstanceId: "8", surfaceId },
        policy: {
          accessoryVisibility: "focused_pane_only", clipToPane: false, constrainToPane: false,
          denyForeignToplevels: true, primaryVisibility: "always", sameLaunchSecondaryToplevels: "accept",
        },
      },
    }],
  },
});
assert.equal(requested.phase, "pending", requested.message);
const attached = await observe(replacement, state => state.phase === "applied" && state.nativeGroups.some(
  group => group.launchToken === token && group.primaryWindowId != null && group.acceptedSecondaryCount > 0,
));
await activate("native-focus");
await fixtureCheckpoint("accessory-clicked");
await capture(replacement, native.windowRef, native.panes[0].entryId, "native-composed.png", 2, token);
await activate("a-under-native");
await observe(replacement, state => state.phase === "pending");
await activate("b-after-native");
await observe(replacement, state => state.phase === "applied");
await assert.rejects(replacement.releaseNativeTarget(surfaceId, "8", "future-token"),
  (error) => error instanceof NativeDetachRefused && /superseded/.test(error.message));
const nativePaneId = attached.nativeGroups.find((group) => group.launchToken === token).paneId;
await writeFile(join(output, "arm.json"), JSON.stringify({ pane_id: nativePaneId, launch_token: token }));
await replacement.releaseNativeTarget(surfaceId, "8", token);
await replacement.releaseNativeTarget(surfaceId, "8", token);
await replacement.applyPresentation({
  ...b, revision: 3, materialization: { ...b.materialization, focus: { ...b.materialization.focus, geometryRevision: 3 } },
});
await capture(replacement, b.windowRef, b.panes[0].entryId, "native-detached.png", 3);
clearInterval(alive);
replacement.dispose();
