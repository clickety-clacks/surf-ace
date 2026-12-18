import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import {
  BROWSER_CONTROL_ACTIONS,
  BROWSER_CONTROL_FEATURE_FLAG,
  type BrowserExpect,
  type BrowserView,
  type Capabilities,
  type Target,
} from "@surf-ace/protocol/outbound";
import {
  BrowserActionError,
  BrowserLedger,
  BrowserRefSpace,
  BrowserRefSpaceManager,
  PaneCdpAdapter,
  PerPaneBrowserQueue,
  buildTypeSteps,
  cssRectToViewportRect,
  filterInteractiveNodes,
  paneAssignmentKeyOf,
  parsePressKey,
  resolveAvailableActions,
  viewportPointToCssPoint,
  withInFlightWindowSeam,
  type BrowserBlockedState,
  type CdpDebuggerLike,
  type PaneWebContentsLike,
  type ViewProvider,
} from "../src/browser-control.js";
import { sameTarget } from "../src/model.js";

const BASE_ACTIONS: Capabilities["actions"] = [
  "show", "split", "open", "close", "inspect", "capture", "resize", "rename",
  "history", "history.move", "clear", "read", "annotations.remove",
];

function makeTarget(paneId = "p1", paneGeneration = 1): Target {
  return {
    fleetId: "fleet-a",
    installationId: "inst-1",
    windowId: "w1",
    windowGeneration: 1,
    paneId,
    paneGeneration,
  };
}

function makeView(overrides: Partial<BrowserView> = {}): BrowserView {
  return {
    browserEpoch: "epoch-1",
    entryId: "entry-1",
    contentRevision: 1,
    documentId: "epoch-1:1",
    url: "https://example.test/page",
    title: "Test Page",
    loading: false,
    drawingMode: false,
    viewport: {
      x: 0,
      y: 0,
      width: 800,
      height: 600,
      scale: 2,
      scrollOffset: { x: 0, y: 0 },
    },
    ...overrides,
  };
}

// --- 1. Feature-flag OFF / ON gating ---

test("feature flag OFF excludes all browser.* actions and ON includes all 10", () => {
  const offDefault = resolveAvailableActions(BASE_ACTIONS, false, {});
  const offFalse = resolveAvailableActions(BASE_ACTIONS, true, { [BROWSER_CONTROL_FEATURE_FLAG]: "false" });
  const offZero = resolveAvailableActions(BASE_ACTIONS, false, { [BROWSER_CONTROL_FEATURE_FLAG]: "0" });

  for (const list of [offDefault, offFalse, offZero]) {
    for (const action of BROWSER_CONTROL_ACTIONS) {
      assert.equal(list.includes(action), false, `expected ${action} omitted when flag is OFF`);
    }
  }
  assert.deepEqual(offDefault, BASE_ACTIONS);

  const onOne = resolveAvailableActions(BASE_ACTIONS, false, { [BROWSER_CONTROL_FEATURE_FLAG]: "1" });
  const onTrue = resolveAvailableActions(BASE_ACTIONS, true, { [BROWSER_CONTROL_FEATURE_FLAG]: "TRUE" });

  for (const list of [onOne, onTrue]) {
    for (const action of BROWSER_CONTROL_ACTIONS) {
      assert.equal(list.includes(action), true, `expected ${action} included when flag is ON`);
    }
  }
  assert.equal(onTrue.includes("native.launch"), true);
});

// --- 2. Key parsing & CDP keyboard event construction ---

test("parsePressKey handles printable chars, text keys, modifiers, macOS commands, Unicode, and invalid keys", () => {
  // Enter produces text "\r" via keyDown
  const enter = parsePressKey("Enter", "linux");
  assert.equal(enter.producesText, true);
  assert.equal(enter.down.type, "keyDown");
  assert.equal(enter.down.text, "\r");
  assert.equal(enter.down.unmodifiedText, "\r");
  assert.equal(enter.down.code, "Enter");
  assert.equal(enter.down.windowsVirtualKeyCode, 13);
  assert.equal(enter.up.type, "keyUp");

  // Space maps key to " " with text " "
  const space = parsePressKey("Space", "linux");
  assert.equal(space.producesText, true);
  assert.equal(space.down.type, "keyDown");
  assert.equal(space.down.key, " ");
  assert.equal(space.down.text, " ");
  assert.equal(space.down.code, "Space");

  // Shift+Tab uses rawKeyDown with Shift bit (8)
  const shiftTab = parsePressKey("Shift+Tab", "linux");
  assert.equal(shiftTab.producesText, false);
  assert.equal(shiftTab.modifiers, 8);
  assert.equal(shiftTab.down.type, "rawKeyDown");
  assert.equal(shiftTab.down.code, "Tab");
  assert.equal(shiftTab.down.windowsVirtualKeyCode, 9);

  // Full modifier bitmask: Alt(1) | Control(2) | Meta(4) | Shift(8) = 15
  const allMods = parsePressKey("Alt+Control+Meta+Shift+x", "linux");
  assert.equal(allMods.modifiers, 15);
  assert.equal(allMods.producesText, false);
  assert.equal(allMods.down.type, "rawKeyDown");
  assert.equal(allMods.down.commands, undefined);

  // macOS editing shortcuts pass CDP commands
  assert.deepEqual(parsePressKey("Meta+a", "darwin").down.commands, ["selectAll"]);
  assert.deepEqual(parsePressKey("Meta+c", "darwin").down.commands, ["copy"]);
  assert.deepEqual(parsePressKey("Meta+x", "darwin").down.commands, ["cut"]);
  assert.deepEqual(parsePressKey("Meta+v", "darwin").down.commands, ["paste"]);
  assert.deepEqual(parsePressKey("Meta+z", "darwin").down.commands, ["undo"]);
  assert.deepEqual(parsePressKey("Shift+Meta+z", "darwin").down.commands, ["redo"]);
  assert.equal(parsePressKey("Meta+a", "linux").down.commands, undefined);

  // Arbitrary Unicode printable char & unknown named key are accepted
  const accent = parsePressKey("é", "linux");
  assert.equal(accent.producesText, true);
  assert.equal(accent.down.type, "keyDown");
  assert.equal(accent.down.key, "é");
  assert.equal(accent.down.text, "é");
  assert.equal(accent.down.code, undefined);

  const plus = parsePressKey("+", "linux");
  assert.equal(plus.down.key, "+");
  assert.equal(plus.down.text, "+");
  assert.equal(plus.modifiers, 8);

  const shiftPlus = parsePressKey("Shift++", "linux");
  assert.equal(shiftPlus.down.key, "+");
  assert.equal(shiftPlus.modifiers, 8);

  const namedCustom = parsePressKey("AudioVolumeUp", "linux");
  assert.equal(namedCustom.producesText, false);
  assert.equal(namedCustom.down.type, "rawKeyDown");
  assert.equal(namedCustom.down.key, "AudioVolumeUp");

  // Invalid keys are refused with invalid_key
  for (const bad of ["", "Control+", "+a", "Ctrl+a", "Cmd+c", "Super+x", "++"]) {
    assert.throws(
      () => parsePressKey(bad, "linux"),
      (err: unknown) => err instanceof BrowserActionError && err.code === "invalid_key",
      `expected invalid_key for ${JSON.stringify(bad)}`,
    );
  }
});

test("buildTypeSteps uses key events for mapped keys and insertText for unmapped Unicode", () => {
  const steps = buildTypeSteps("Aé\n");
  assert.equal(steps.length, 3);
  assert.equal(steps[0].kind, "key");
  if (steps[0].kind === "key") {
    assert.equal(steps[0].down.key, "A");
    assert.equal(steps[0].down.code, "KeyA");
    assert.equal(steps[0].down.modifiers, 8);
    assert.equal(steps[0].down.text, "A");
  }
  assert.deepEqual(steps[1], { kind: "insertText", text: "é" });
  assert.equal(steps[2].kind, "key");
  if (steps[2].kind === "key") {
    assert.equal(steps[2].down.key, "Enter");
    assert.equal(steps[2].down.text, "\r");
  }
});

// --- 3. Ref space lifecycle & range invalidation ---

test("BrowserRefSpace preserves refs across snapshots, never reuses numbers, and distinguishes stale reasons", () => {
  const space = new BrowserRefSpace();
  const r1 = space.assign("main", "L1", 10, "button", "Save");
  const r2 = space.assign("main", "L1", 11, "textbox", "Name");
  const r3 = space.assign("sub1", "S1", 20, "checkbox", "Agree");
  assert.deepEqual([r1, r2, r3], ["@e1", "@e2", "@e3"]);

  // Re-assigning same nodes returns identical refs and updates metadata
  assert.equal(space.assign("main", "L1", 10, "button", "Save now"), "@e1");
  const found1 = space.lookup("@e1");
  assert.equal(found1.status, "found");
  if (found1.status === "found") assert.equal(found1.entry.name, "Save now");

  // Dynamic node in main gets next monotonic number
  const r4 = space.assign("main", "L1", 12, "button", "Dynamic");
  assert.equal(r4, "@e4");

  // Detaching @e2 marks it detached without disturbing others
  space.markDetached("@e2");
  assert.deepEqual(space.lookup("@e2"), { status: "stale", reason: "detached" });
  assert.deepEqual(space.lookup("@e99"), { status: "stale", reason: "unknown" });

  // Replacing main frame's document drops @e1/@e4 (and supersedes detached @e2), keeps subframe @e3 live
  space.replaceFrameDocument("main", "L2");
  assert.deepEqual(space.lookup("@e1"), { status: "stale", reason: "document_replaced" });
  assert.deepEqual(space.lookup("@e2"), { status: "stale", reason: "document_replaced" });
  assert.deepEqual(space.lookup("@e4"), { status: "stale", reason: "document_replaced" });
  assert.equal(space.lookup("@e3").status, "found");

  // New snapshot in main gets higher ref numbers (never reuses @e1..@e4)
  const r5 = space.assign("main", "L2", 10, "button", "Save");
  assert.equal(r5, "@e5");
});

test("BrowserRefSpaceManager shares space per (assignment, entryId) and discards on entry change or assignment end", () => {
  const manager = new BrowserRefSpaceManager();
  const k1 = paneAssignmentKeyOf(makeTarget("p1", 1));
  const k2 = paneAssignmentKeyOf(makeTarget("p2", 1));

  const s1a = manager.getOrCreate(k1, "entry-1");
  const s1b = manager.getOrCreate(k1, "entry-1");
  assert.equal(s1a, s1b);
  s1a.assign("main", "L1", 1, "button", "OK");

  manager.getOrCreate(k2, "entry-9");

  // Entry changes from entry-1 to entry-2 -> old entry space discarded
  manager.discardOtherEntries(k1, "entry-2");
  assert.equal(manager.get(k1, "entry-1"), undefined);
  assert.notEqual(manager.get(k2, "entry-9"), undefined);

  // Assignment k2 ends -> pruned
  manager.getOrCreate(k1, "entry-2");
  manager.pruneAssignments(new Set([k1]));
  assert.equal(manager.get(k2, "entry-9"), undefined);
  assert.notEqual(manager.get(k1, "entry-2"), undefined);
});

// --- 4. In-memory browser ledger ---

test("BrowserLedger deduplicates retries, flags conflicts, and prunes ended assignments", () => {
  const ledger = new BrowserLedger();
  const targetA = makeTarget("p1", 1);
  const targetB = makeTarget("p2", 1);
  const kA = paneAssignmentKeyOf(targetA);
  const kB = paneAssignmentKeyOf(targetB);

  ledger.set("req-1", {
    target: targetA,
    paneAssignmentKey: kA,
    fingerprint: "fp-click-1",
    result: { state: "pending" },
  });

  // Same target + same fingerprint returns recorded result
  assert.deepEqual(ledger.lookup("req-1", targetA, "fp-click-1"), {
    conflict: false,
    result: { state: "pending" },
  });

  // Different fingerprint or different target -> conflict
  assert.deepEqual(ledger.lookup("req-1", targetA, "fp-click-2"), { conflict: true });
  assert.deepEqual(ledger.lookup("req-1", targetB, "fp-click-1"), { conflict: true });

  // Update result to dispatched
  ledger.updateResult("req-1", { state: "dispatched" });
  assert.deepEqual(ledger.lookup("req-1", targetA), {
    conflict: false,
    result: { state: "dispatched" },
  });

  // Prune ended assignment drops its ledger entries
  ledger.pruneAssignments(new Set([kB]));
  assert.equal(ledger.get("req-1"), undefined);
});

// --- 5. Blocked-state & window seam non-blocking ---

test("window seam releases before per-pane queue; blocked acts return pending immediately and finish after unblock", async () => {
  const queue = new PerPaneBrowserQueue();
  const ledger = new BrowserLedger();
  const target = makeTarget("p1", 1);
  const assignmentKey = paneAssignmentKeyOf(target);

  // Simulated windowEdit queue
  let windowSeam = Promise.resolve();
  const windowEdit = <T>(op: () => Promise<T>): Promise<T> => {
    const res = windowSeam.then(op);
    windowSeam = res.then(() => {}, () => {});
    return res;
  };

  const act1EnteredCdp = Promise.withResolvers<void>();
  const act1DialogDismissed = Promise.withResolvers<void>();
  const order: string[] = [];

  // Act 1 enters seam, records pending, enqueues on per-pane queue, releases seam immediately.
  const { responsePromise: act1Seam } = await windowEdit(async () => {
    order.push("seam:act1");
    ledger.set("act1", { target, paneAssignmentKey: assignmentKey, fingerprint: "fp1", result: { state: "pending" } });
    const responsePromise = queue.enqueueAct<Record<string, unknown>>({
      onBlockedReply: (blocked) => {
        const reply = { state: "pending", blockedBy: blocked.blockedBy, dialog: blocked.dialog };
        ledger.updateResult("act1", reply);
        return reply;
      },
      run: async () => {
        order.push("cdp:act1:start");
        act1EnteredCdp.resolve();
        await act1DialogDismissed.promise;
        order.push("cdp:act1:done");
        const final = { state: "dispatched", act: 1 };
        ledger.updateResult("act1", final);
        return final;
      },
    });
    return { responsePromise };
  });

  await act1EnteredCdp.promise;

  // Page opens an alert() while act1 is in flight!
  const dialogBlock: BrowserBlockedState = {
    blockedBy: "dialog",
    dialog: { kind: "alert", message: "Blocked!" },
  };
  queue.setBlocked(dialogBlock);

  // Act 1 caller resolves immediately with pending + blockedBy/dialog!
  const act1Reply = await act1Seam;
  assert.deepEqual(act1Reply, {
    state: "pending",
    blockedBy: "dialog",
    dialog: { kind: "alert", message: "Blocked!" },
  });

  // While pane is blocked, another edit on the SAME window seam commits immediately!
  const otherPaneEdit = await windowEdit(async () => {
    order.push("seam:show-other-pane");
    return "committed";
  });
  assert.equal(otherPaneEdit, "committed");

  // Snapshot on blocked pane fails immediately with page_blocked without waiting on the queue!
  const snapReply = await queue.enqueueSnapshot({
    onBlockedReply: (blocked) => ({ state: "failed", code: "page_blocked", blockedBy: blocked.blockedBy }),
    run: async () => ({ state: "committed" }),
  });
  assert.deepEqual(snapReply, { state: "failed", code: "page_blocked", blockedBy: "dialog" });

  // Second act on blocked pane also returns pending immediately and queues behind act 1.
  ledger.set("act2", { target, paneAssignmentKey: assignmentKey, fingerprint: "fp2", result: { state: "pending" } });
  const act2Reply = await queue.enqueueAct<Record<string, unknown>>({
    onBlockedReply: (blocked) => {
      const reply = { state: "pending", blockedBy: blocked.blockedBy, dialog: blocked.dialog };
      ledger.updateResult("act2", reply);
      return reply;
    },
    run: async () => {
      order.push("cdp:act2:done");
      const final = { state: "dispatched", act: 2 };
      ledger.updateResult("act2", final);
      return final;
    },
  });
  assert.deepEqual(act2Reply, {
    state: "pending",
    blockedBy: "dialog",
    dialog: { kind: "alert", message: "Blocked!" },
  });

  // Dismiss dialog: act1 finishes, then act2 runs, and ledger holds dispatched for both!
  queue.setBlocked(undefined);
  act1DialogDismissed.resolve();

  // Wait for queued tasks to drain.
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(ledger.get("act1")?.result, { state: "dispatched", act: 1 });
  assert.deepEqual(ledger.get("act2")?.result, { state: "dispatched", act: 2 });
  assert.deepEqual(order, [
    "seam:act1",
    "cdp:act1:start",
    "seam:show-other-pane",
    "cdp:act1:done",
    "cdp:act2:done",
  ]);
});

// --- 6. Geometry zoom math & PaneCdpAdapter fake-CDP integration ---

test("viewport zoom math multiplies css->viewport and divides viewport->css", () => {
  // Element at document (120, 260, 80, 40) in frame offset (40, 100) with scroll (0, 60) at zoom 1.5
  // Frame-viewport CSS: x = 40 + (120 - 0) = 160, y = 100 + (260 - 60) = 300
  // Viewport points (* 1.5): x = 240, y = 450, w = 120, h = 60
  const rect = cssRectToViewportRect([120, 260, 80, 40], { x: 40, y: 100 }, { x: 0, y: 60 }, 1.5);
  assert.deepEqual(rect, { x: 240, y: 450, width: 120, height: 60 });

  // Inverse conversion for dispatch divides by zoom
  const cssPt = viewportPointToCssPoint({ x: 300, y: 480 }, 1.5);
  assert.deepEqual(cssPt, { x: 200, y: 320 });
});

test("PaneCdpAdapter snapshot, OOPIF stitching, focus emulation, hit descent, and loaderId re-check", async () => {
  type Listener = (...args: any[]) => void;
  const listeners = new Map<string, Set<Listener>>();
  const commands: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
  let attached = false;
  let mainLoaderId = "L-main-1";
  let childLoaderId = "L-child-1";
  let zoom = 2;

  const emit = (event: string, ...args: unknown[]) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
  };

  const fakeDebugger: CdpDebuggerLike = {
    isAttached: () => attached,
    attach: (version) => {
      assert.equal(version, "1.3");
      attached = true;
    },
    detach: () => {
      attached = false;
    },
    on: (event, listener) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    removeListener: (event, listener) => {
      listeners.get(event)?.delete(listener);
    },
    sendCommand: async (method, params = {}, sessionId) => {
      commands.push({ method, params, sessionId });
      if (method === "Target.setAutoAttach" && sessionId === undefined) {
        emit(
          "message",
          {},
          "Target.attachedToTarget",
          { sessionId: "oopif-1", targetInfo: { targetId: "t-child", type: "iframe", url: "http://localhost:9001/sub" } },
          undefined,
        );
        return {};
      }
      if (method === "Page.getFrameTree") {
        if (sessionId === undefined) {
          return {
            frameTree: {
              frame: {
                id: "frame-main",
                loaderId: mainLoaderId,
                url: "http://127.0.0.1:9000/page",
                securityOrigin: "http://127.0.0.1:9000",
              },
              childFrames: [
                {
                  frame: {
                    id: "frame-child",
                    parentId: "frame-main",
                    loaderId: childLoaderId,
                    url: "http://localhost:9001/sub",
                    securityOrigin: "http://localhost:9001",
                  },
                },
              ],
            },
          };
        }
        return {
          frameTree: {
            frame: {
              id: "frame-child",
              parentId: "frame-main",
              loaderId: childLoaderId,
              url: "http://localhost:9001/sub",
              securityOrigin: "http://localhost:9001",
            },
          },
        };
      }
      if (method === "DOM.getFrameOwner") {
        return { backendNodeId: 200 };
      }
      if (method === "DOM.getBoxModel") {
        // Iframe content box in main frame CSS pixels: (50, 100), size 200x100
        return { model: { content: [50, 100, 250, 100, 250, 200, 50, 200] } };
      }
      if (method === "DOMSnapshot.captureSnapshot") {
        if (sessionId === undefined) {
          return {
            strings: ["frame-main"],
            documents: [
              {
                frameId: 0,
                scrollOffsetX: 0,
                scrollOffsetY: 10,
                nodes: { backendNodeId: [100, 200] },
                layout: {
                  nodeIndex: [0, 1],
                  bounds: [
                    [10, 30, 80, 20],
                    [50, 110, 200, 100],
                  ],
                },
              },
            ],
          };
        }
        return {
          strings: ["frame-child"],
          documents: [
            {
              frameId: 0,
              scrollOffsetX: 0,
              scrollOffsetY: 0,
              nodes: { backendNodeId: [300] },
              layout: {
                nodeIndex: [0],
                bounds: [[20, 30, 40, 20]],
              },
            },
          ],
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        if (params.frameId === "frame-main") {
          return {
            nodes: [
              { nodeId: "r", role: { value: "RootWebArea" }, childIds: ["g", "if"] },
              { nodeId: "g", role: { value: "generic" }, childIds: ["b"] },
              {
                nodeId: "b",
                role: { value: "button" },
                name: { value: "Main Save" },
                backendDOMNodeId: 100,
                properties: [{ name: "focusable", value: { value: true } }],
              },
              {
                nodeId: "if",
                role: { value: "Iframe" },
                name: { value: "Child Frame" },
                backendDOMNodeId: 200,
              },
            ],
          };
        }
        return {
          nodes: [
            { nodeId: "cr", role: { value: "RootWebArea" }, childIds: ["cb"] },
            {
              nodeId: "cb",
              role: { value: "checkbox" },
              name: { value: "Inner Check" },
              backendDOMNodeId: 300,
              properties: [
                { name: "focusable", value: { value: true } },
                { name: "checked", value: { value: "true" } },
              ],
            },
          ],
        };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: `obj-${sessionId ?? "root"}-${params.backendNodeId}` } };
      }
      if (method === "Runtime.callFunctionOn") {
        if (String(params.functionDeclaration).includes("isConnected")) {
          return { result: { value: true } };
        }
        return { result: { value: null } };
      }
      if (method === "DOM.getContentQuads") {
        // Checkbox in child frame local CSS pixels: (20, 30, 40x20) -> center (40, 40)
        return { quads: [[20, 30, 60, 30, 60, 50, 20, 50]] };
      }
      if (method === "DOM.getNodeForLocation") {
        if (sessionId === undefined) {
          // Hit iframe owner (200) in main frame
          return { backendNodeId: 200, frameId: "frame-main" };
        }
        // Descended into child session: translated x = 90 - 50 = 40, y = 140 - 100 = 40
        assert.equal(params.x, 40);
        assert.equal(params.y, 40);
        return { backendNodeId: 300, frameId: "frame-child" };
      }
      if (method === "Runtime.evaluate") {
        return { result: {} };
      }
      return {};
    },
  };

  let backAvailable = false;
  let forwardAvailable = false;
  let reloaded = false;
  const fakeContents: PaneWebContentsLike = {
    debugger: fakeDebugger,
    isDestroyed: () => false,
    getZoomFactor: () => zoom,
    reload: () => { reloaded = true; },
    navigationHistory: {
      canGoBack: () => backAvailable,
      canGoForward: () => forwardAvailable,
      goBack: () => {},
      goForward: () => {},
    },
  };

  let view = makeView({
    url: "http://127.0.0.1:9000/page",
    viewport: { x: 0, y: 0, width: 800, height: 600, scale: 2, scrollOffset: { x: 0, y: 0 } },
  });
  const viewProvider: ViewProvider = {
    currentView: () => view,
    currentDocumentId: () => view.documentId,
    updateScrollOffset: (offset) => {
      view = { ...view, viewport: { ...view.viewport, scrollOffset: offset } };
    },
  };

  const refSpace = new BrowserRefSpace();
  let discarded = false;
  const adapter = new PaneCdpAdapter(fakeContents, {
    onBlockedChange: () => {},
    onFrameDocumentReplaced: (frameId, loaderId) => refSpace.replaceFrameDocument(frameId, loaderId),
    onDiscarded: () => { discarded = true; },
  });

  // 1. Snapshot attaches lazily, enables/disables Accessibility, composes OOPIF geometry with zoom=2
  const snap = await adapter.snapshot(refSpace, false, viewProvider, view.entryId, view.documentId);
  assert.equal(attached, true);
  assert.equal(snap.frames?.length, 2);
  assert.equal(snap.frames?.[0].frame, "f1");
  assert.equal(snap.frames?.[1].frame, "f2");
  assert.equal(snap.frames?.[1].owner, "@e2");
  assert.equal(snap.frames?.[1].origin, "http://localhost:9001");

  // Main button hoisted out of RootWebArea + generic, rect = (10, 30-10=20, 80, 20) * zoom 2
  assert.equal(snap.nodes?.length, 2);
  assert.equal(snap.nodes?.[0].ref, "@e1");
  assert.equal(snap.nodes?.[0].role, "button");
  assert.deepEqual(snap.nodes?.[0].rect, { x: 20, y: 40, width: 160, height: 40 });

  // Iframe normalized to "iframe" with stitched child checkbox @e3 at (50+20=70, 100+30=130) * zoom 2
  const iframeNode = snap.nodes?.[1];
  assert.equal(iframeNode?.role, "iframe");
  assert.equal(iframeNode?.ref, "@e2");
  const childNode = iframeNode?.children?.[0];
  assert.equal(childNode?.ref, "@e3");
  assert.equal(childNode?.role, "checkbox");
  assert.deepEqual(childNode?.rect, { x: 140, y: 260, width: 80, height: 40 });
  assert.equal(childNode?.states.includes("checked"), true);

  // Interactive filter produces flat list without iframe container
  const flatInteractive = filterInteractiveNodes(snap.nodes ?? []);
  assert.deepEqual(flatInteractive.map((n) => n.ref), ["@e1", "@e3"]);
  assert.equal(flatInteractive.every((n) => n.children === undefined), true);

  // Accessibility was disabled in finally
  assert.equal(commands.some((c) => c.method === "Accessibility.disable" && c.sessionId === undefined), true);
  assert.equal(commands.some((c) => c.method === "Accessibility.disable" && c.sessionId === "oopif-1"), true);

  // 2. Click inside OOPIF enables & disables focus emulation on BOTH sessions, descends hit test, dispatches mouse on the child session
  commands.length = 0;
  const expect: BrowserExpect = {
    browserEpoch: view.browserEpoch,
    entryId: view.entryId,
    documentId: view.documentId,
  };
  const clickRes = await adapter.click(refSpace, { ref: "@e3" }, viewProvider, expect);
  assert.deepEqual(clickRes.hit, { ref: "@e3", role: "checkbox", name: "Inner Check", matched: true });
  // Child center CSS (50+40=90, 100+40=140) -> viewport points (* zoom 2) = (180, 280)
  assert.deepEqual(clickRes.dispatched?.point, { x: 180, y: 280 });
  assert.equal(
    commands.some((c) => c.method === "Emulation.setFocusEmulationEnabled" && c.params?.enabled === true && c.sessionId === "oopif-1"),
    true,
  );
  assert.equal(
    commands.some((c) => c.method === "Emulation.setFocusEmulationEnabled" && c.params?.enabled === false && c.sessionId === "oopif-1"),
    true,
  );
  // Trusted input for an OOPIF target goes to the child session in its own viewport points (90-50, 140-100).
  const mousePressed = commands.find((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed");
  assert.equal(mousePressed?.sessionId, "oopif-1");
  assert.equal(mousePressed?.params?.x, 40);
  assert.equal(mousePressed?.params?.y, 40);

  // 3. In-engine subframe loaderId race fails stale_ref document_replaced
  childLoaderId = "L-child-2";
  await assert.rejects(
    () => adapter.click(refSpace, { ref: "@e3" }, viewProvider, expect),
    (err: unknown) =>
      err instanceof BrowserActionError &&
      err.code === "stale_ref" &&
      err.details?.reason === "document_replaced",
  );

  // 4. In-engine main-frame loaderId race fails stale_view
  mainLoaderId = "L-main-2";
  await assert.rejects(
    () => adapter.click(refSpace, { point: { x: 100, y: 100 } }, viewProvider, expect),
    (err: unknown) => err instanceof BrowserActionError && err.code === "stale_view",
  );

  // 5. Reset mainLoaderId and verify back/forward no_page_history and reload
  mainLoaderId = "L-main-1";
  await assert.rejects(
    () => adapter.back(viewProvider, expect),
    (err: unknown) => err instanceof BrowserActionError && err.code === "no_page_history",
  );
  await assert.rejects(
    () => adapter.forward(viewProvider, expect),
    (err: unknown) => err instanceof BrowserActionError && err.code === "no_page_history",
  );
  await adapter.reload(viewProvider, expect);
  assert.equal(reloaded, true);

  // 6. debugger detach discards adapter
  emit("detach", {}, "target_closed");
  assert.equal(discarded, true);
  assert.equal(adapter.isDiscarded, true);
});

test("PaneCdpAdapter fill, select, scroll zoom conversion, and outside_viewport validation", async () => {
  const commands: Array<{ method: string; params?: Record<string, unknown> }> = [];
  let attached = false;
  let editable = true;
  let selectOutcome: Record<string, unknown> = { ok: true, selected: ["ca"] };

  const fakeDebugger: CdpDebuggerLike = {
    isAttached: () => attached,
    attach: () => { attached = true; },
    detach: () => { attached = false; },
    on: () => {},
    removeListener: () => {},
    sendCommand: async (method, params = {}) => {
      commands.push({ method, params });
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "f-main", loaderId: "L1", url: "http://127.0.0.1/form", securityOrigin: "http://127.0.0.1" },
          },
        };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: `obj-${params.backendNodeId}` } };
      }
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params.functionDeclaration ?? "");
        if (fn.includes("isConnected")) return { result: { value: true } };
        if (fn.includes('"TEXTAREA"') && fn.includes("nonText")) return { result: { value: editable } };
        if (fn.includes('"SELECT"') && fn.includes("option_not_found")) return { result: { value: selectOutcome } };
        return { result: { value: null } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { x: 0, y: 120 } } };
      }
      return {};
    },
  };

  const fakeContents: PaneWebContentsLike = {
    debugger: fakeDebugger,
    isDestroyed: () => false,
    getZoomFactor: () => 2,
    reload: () => {},
    navigationHistory: {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: () => {},
      goForward: () => {},
    },
  };

  const view = makeView({ viewport: { x: 0, y: 0, width: 800, height: 600, scale: 2, scrollOffset: { x: 0, y: 0 } } });
  const expect: BrowserExpect = { browserEpoch: view.browserEpoch, entryId: view.entryId, documentId: view.documentId };
  const viewProvider: ViewProvider = { currentView: () => view, currentDocumentId: () => view.documentId };
  const refSpace = new BrowserRefSpace();
  const inputRef = refSpace.assign("f-main", "L1", 10, "textbox", "Name");
  const selectRef = refSpace.assign("f-main", "L1", 20, "combobox", "Country");
  const adapter = new PaneCdpAdapter(fakeContents, {
    onBlockedChange: () => {},
    onFrameDocumentReplaced: () => {},
    onDiscarded: () => {},
  });

  // fill non-empty uses DOM.focus + select + Input.insertText
  commands.length = 0;
  await adapter.fill(refSpace, { ref: inputRef }, "Ada", viewProvider, expect);
  assert.equal(commands.some((c) => c.method === "DOM.focus"), true);
  assert.equal(commands.some((c) => c.method === "Input.insertText" && c.params?.text === "Ada"), true);

  // fill empty dispatches Delete key event instead of insertText
  commands.length = 0;
  await adapter.fill(refSpace, { ref: inputRef }, "", viewProvider, expect);
  assert.equal(commands.some((c) => c.method === "Input.insertText"), false);
  assert.equal(commands.some((c) => c.method === "Input.dispatchKeyEvent" && c.params?.key === "Delete"), true);

  // fill on non-editable fails with not_editable
  editable = false;
  await assert.rejects(
    () => adapter.fill(refSpace, { ref: inputRef }, "Nope", viewProvider, expect),
    (err: unknown) => err instanceof BrowserActionError && err.code === "not_editable",
  );
  editable = true;

  // select returns selected values; option_not_found and not_select surface exact error codes
  const selRes = await adapter.select(refSpace, { ref: selectRef }, ["Canada"], viewProvider, expect);
  assert.deepEqual(selRes.selected, ["ca"]);

  selectOutcome = { ok: false, error: "option_not_found", missing: ["Atlantis"] };
  await assert.rejects(
    () => adapter.select(refSpace, { ref: selectRef }, ["Atlantis"], viewProvider, expect),
    (err: unknown) =>
      err instanceof BrowserActionError &&
      err.code === "option_not_found" &&
      Array.isArray(err.details?.missing) &&
      err.details.missing[0] === "Atlantis",
  );

  selectOutcome = { ok: false, error: "not_select" };
  await assert.rejects(
    () => adapter.select(refSpace, { ref: selectRef }, ["Canada"], viewProvider, expect),
    (err: unknown) => err instanceof BrowserActionError && err.code === "not_select",
  );

  // scroll by divides point and delta by zoom=2
  commands.length = 0;
  await adapter.scroll(refSpace, { point: { x: 400, y: 300 } }, "by", { x: 0, y: 240 }, viewProvider, expect);
  const wheel = commands.find((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mouseWheel");
  assert.equal(wheel?.params?.x, 200);
  assert.equal(wheel?.params?.y, 150);
  assert.equal(wheel?.params?.deltaY, 120);

  // click and scroll outside viewport fail outside_viewport
  await assert.rejects(
    () => adapter.click(refSpace, { point: { x: 900, y: 100 } }, viewProvider, expect),
    (err: unknown) => err instanceof BrowserActionError && err.code === "outside_viewport",
  );
  await assert.rejects(
    () => adapter.scroll(refSpace, { point: { x: -5, y: 100 } }, "by", { x: 0, y: 100 }, viewProvider, expect),
    (err: unknown) => err instanceof BrowserActionError && err.code === "outside_viewport",
  );
});

// --- 7. Regression tests for review findings ---

test("onMainDocumentNavigated invalidates stale loaderId when did-navigate precedes Page.frameNavigated", async () => {
  type Listener = (...args: any[]) => void;
  const listeners = new Map<string, Set<Listener>>();
  let attached = false;
  let liveLoaderId = "L1";

  const emit = (event: string, ...args: unknown[]) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
  };

  const fakeDebugger: CdpDebuggerLike = {
    isAttached: () => attached,
    attach: () => { attached = true; },
    detach: () => { attached = false; },
    on: (event, listener) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    removeListener: (event, listener) => {
      listeners.get(event)?.delete(listener);
    },
    sendCommand: async (method) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: {
              id: "frame-main",
              loaderId: liveLoaderId,
              url: "https://example.test/page",
              securityOrigin: "https://example.test",
            },
          },
        };
      }
      if (method === "DOM.getNodeForLocation") {
        return { backendNodeId: 10, frameId: "frame-main" };
      }
      return {};
    },
  };

  const fakeContents: PaneWebContentsLike = {
    debugger: fakeDebugger,
    isDestroyed: () => false,
    getZoomFactor: () => 1,
    reload: () => {},
    navigationHistory: {
      canGoBack: () => true,
      canGoForward: () => false,
      goBack: () => {},
      goForward: () => {},
    },
  };

  let view = makeView({ documentId: "epoch-1:1" });
  const viewProvider: ViewProvider = {
    currentView: () => view,
    currentDocumentId: () => view.documentId,
  };
  const refSpace = new BrowserRefSpace();
  const adapter = new PaneCdpAdapter(fakeContents, {
    onBlockedChange: () => {},
    onFrameDocumentReplaced: (frameId, loaderId) => refSpace.replaceFrameDocument(frameId, loaderId),
    onDiscarded: () => {},
  });

  // Initial act binds epoch-1:1 -> L1.
  await adapter.click(
    refSpace,
    { point: { x: 100, y: 100 } },
    viewProvider,
    { browserEpoch: view.browserEpoch, entryId: view.entryId, documentId: "epoch-1:1" },
  );

  // Case 1: did-navigate fires BEFORE CDP Page.frameNavigated.
  view = makeView({ documentId: "epoch-1:2" });
  adapter.onMainDocumentNavigated("epoch-1:2");

  // Page.frameNavigated arrives with L2; must bind epoch-1:2 -> L2 instead of keeping stale L1.
  liveLoaderId = "L2";
  emit(
    "message",
    {},
    "Page.frameNavigated",
    {
      frame: {
        id: "frame-main",
        loaderId: "L2",
        url: "https://example.test/page-2",
        securityOrigin: "https://example.test",
      },
    },
    undefined,
  );

  // Non-snapshot act (capture-only workflow) must succeed without false stale_view.
  const clickAfterNav = await adapter.click(
    refSpace,
    { point: { x: 100, y: 100 } },
    viewProvider,
    { browserEpoch: view.browserEpoch, entryId: view.entryId, documentId: "epoch-1:2" },
  );
  assert.equal(clickAfterNav.view.documentId, "epoch-1:2");

  // Case 2: did-navigate fires and a non-snapshot act runs BEFORE Page.frameNavigated arrives.
  view = makeView({ documentId: "epoch-1:3" });
  adapter.onMainDocumentNavigated("epoch-1:3");
  liveLoaderId = "L3";
  await adapter.click(
    refSpace,
    { point: { x: 120, y: 120 } },
    viewProvider,
    { browserEpoch: view.browserEpoch, entryId: view.entryId, documentId: "epoch-1:3" },
  );

  // If the page then navigates to L4 before did-navigate arrives, expecting epoch-1:3 must fail stale_view.
  liveLoaderId = "L4";
  emit(
    "message",
    {},
    "Page.frameNavigated",
    {
      frame: {
        id: "frame-main",
        loaderId: "L4",
        url: "https://example.test/page-4",
        securityOrigin: "https://example.test",
      },
    },
    undefined,
  );
  await assert.rejects(
    () =>
      adapter.click(
        refSpace,
        { point: { x: 120, y: 120 } },
        viewProvider,
        { browserEpoch: view.browserEpoch, entryId: view.entryId, documentId: "epoch-1:3" },
      ),
    (err: unknown) => err instanceof BrowserActionError && err.code === "stale_view",
  );

  // Case 3: did-navigate arrives AFTER Page.frameNavigated(L4); binds L4 immediately and succeeds.
  view = makeView({ documentId: "epoch-1:4" });
  adapter.onMainDocumentNavigated("epoch-1:4");
  const clickAfterLateDidNav = await adapter.click(
    refSpace,
    { point: { x: 120, y: 120 } },
    viewProvider,
    { browserEpoch: view.browserEpoch, entryId: view.entryId, documentId: "epoch-1:4" },
  );
  assert.equal(clickAfterLateDidNav.view.documentId, "epoch-1:4");
});

test("cross-realm iframe elements work in type(target=null), fill, select, and snapshot", async () => {
  // Build two distinct JS realms: parent window (where CDP executes) and child iframe window.
  const parentRealm = vm.createContext({
    HTMLInputElement: class ParentHTMLInputElement {},
    HTMLTextAreaElement: class ParentHTMLTextAreaElement {},
    HTMLSelectElement: class ParentHTMLSelectElement {},
    Event: class ParentEvent {
      constructor(public type: string, public init?: { bubbles?: boolean }) {}
    },
    document: {
      documentElement: { nodeType: 1, tagName: "HTML" },
      body: { nodeType: 1, tagName: "BODY" },
      createRange: () => {
        throw new Error("must use child ownerDocument.createRange, not parent document");
      },
      getSelection: () => {
        throw new Error("must use child ownerDocument.getSelection, not parent document");
      },
    },
  });

  const childRealm = vm.createContext({});
  const childObjects = vm.runInContext(
    `(() => {
      class ChildEvent {
        constructor(type, init) { this.type = type; this.init = init; }
      }
      class ChildElement {
        constructor(tagName) {
          this.nodeType = 1;
          this.tagName = tagName;
          this.isConnected = true;
          this.isContentEditable = false;
          this.disabled = false;
          this.readOnly = false;
          this.events = [];
        }
        dispatchEvent(ev) { this.events.push(ev); return true; }
      }
      class ChildHTMLInputElement extends ChildElement {
        constructor(type = "text") {
          super("INPUT");
          this.type = type;
          this.selectedCount = 0;
        }
        select() { this.selectedCount++; }
      }
      class ChildHTMLSelectElement extends ChildElement {
        constructor() {
          super("SELECT");
          this.multiple = false;
          this.options = [
            { value: "us", label: "United States", textContent: "United States", selected: true },
            { value: "ca", label: "Canada", textContent: "Canada", selected: false },
          ];
        }
        get selectedOptions() {
          return this.options.filter((o) => o.selected);
        }
      }
      let rangeSelectedNode = null;
      let selectionAddedRange = null;
      const childDoc = {
        documentElement: new ChildElement("HTML"),
        body: new ChildElement("BODY"),
        defaultView: {
          Event: ChildEvent,
          HTMLInputElement: ChildHTMLInputElement,
          HTMLSelectElement: ChildHTMLSelectElement,
        },
        createRange() {
          return {
            selectNodeContents(node) { rangeSelectedNode = node; },
          };
        },
        getSelection() {
          return {
            removeAllRanges() {},
            addRange(r) { selectionAddedRange = r; },
          };
        },
      };
      const input = new ChildHTMLInputElement("text");
      input.ownerDocument = childDoc;
      const checkbox = new ChildHTMLInputElement("checkbox");
      checkbox.ownerDocument = childDoc;
      const editableDiv = new ChildElement("DIV");
      editableDiv.isContentEditable = true;
      editableDiv.ownerDocument = childDoc;
      const select = new ChildHTMLSelectElement();
      select.ownerDocument = childDoc;
      childDoc.body.ownerDocument = childDoc;
      return {
        ChildEvent,
        childDoc,
        input,
        checkbox,
        editableDiv,
        select,
        getSelectionState: () => ({ rangeSelectedNode, selectionAddedRange }),
      };
    })()`,
    childRealm,
  );

  // Sanity check: child input is NOT instanceof parentRealm.HTMLInputElement!
  const crossRealmInstanceof = vm.runInContext(
    "(el) => el instanceof HTMLInputElement",
    parentRealm,
  )(childObjects.input);
  assert.equal(crossRealmInstanceof, false);

  const objectById = new Map<string, any>([
    ["obj-input", childObjects.input],
    ["obj-checkbox", childObjects.checkbox],
    ["obj-editable", childObjects.editableDiv],
    ["obj-select", childObjects.select],
    ["obj-body", childObjects.childDoc.body],
  ]);
  let activeObjectId = "obj-input";
  let activeBackendId = 101;
  const typedCommands: Array<{ method: string; params?: Record<string, unknown> }> = [];

  const fakeDebugger: CdpDebuggerLike = {
    isAttached: () => true,
    attach: () => {},
    detach: () => {},
    on: () => {},
    removeListener: () => {},
    sendCommand: async (method, params = {}) => {
      typedCommands.push({ method, params });
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: {
              id: "frame-main",
              loaderId: "L1",
              url: "https://example.test/page",
              securityOrigin: "https://example.test",
            },
            childFrames: [
              {
                frame: {
                  id: "frame-sub",
                  parentId: "frame-main",
                  loaderId: "LS1",
                  url: "https://example.test/sub",
                  securityOrigin: "https://example.test",
                },
              },
            ],
          },
        };
      }
      if (method === "DOM.getFrameOwner") return { backendNodeId: 50 };
      if (method === "DOM.getBoxModel") return { model: { content: [0, 0, 400, 0, 400, 300, 0, 300] } };
      if (method === "DOMSnapshot.captureSnapshot") return { strings: [], documents: [] };
      if (method === "Accessibility.getFullAXTree") {
        if (params.frameId === "frame-sub") {
          return {
            nodes: [
              { nodeId: "r", role: { value: "RootWebArea" }, childIds: ["s"] },
              { nodeId: "s", role: { value: "combobox" }, name: { value: "Country" }, backendDOMNodeId: 104 },
            ],
          };
        }
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, childIds: ["f"] },
            { nodeId: "f", role: { value: "Iframe" }, name: { value: "Sub" }, backendDOMNodeId: 50 },
          ],
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { objectId: activeObjectId } };
      }
      if (method === "DOM.describeNode") {
        const el = objectById.get(String(params.objectId));
        return { node: { backendNodeId: activeBackendId, nodeName: el?.tagName ?? "DIV" } };
      }
      if (method === "DOM.resolveNode") {
        const idMap: Record<number, string> = {
          101: "obj-input",
          102: "obj-checkbox",
          103: "obj-editable",
          104: "obj-select",
        };
        return { object: { objectId: idMap[Number(params.backendNodeId)] } };
      }
      if (method === "Runtime.callFunctionOn") {
        const targetObj = objectById.get(String(params.objectId));
        const fn = vm.runInContext(`(${String(params.functionDeclaration)})`, parentRealm);
        const args = Array.isArray(params.arguments)
          ? (params.arguments as Array<{ value?: unknown }>).map((a) => a.value)
          : [];
        const val = fn.apply(targetObj, args);
        return { result: { value: val === undefined ? undefined : JSON.parse(JSON.stringify(val)) } };
      }
      return {};
    },
  };

  const fakeContents: PaneWebContentsLike = {
    debugger: fakeDebugger,
    isDestroyed: () => false,
    getZoomFactor: () => 1,
    reload: () => {},
    navigationHistory: {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: () => {},
      goForward: () => {},
    },
  };

  const view = makeView();
  const expect: BrowserExpect = { browserEpoch: view.browserEpoch, entryId: view.entryId, documentId: view.documentId };
  const viewProvider: ViewProvider = { currentView: () => view, currentDocumentId: () => view.documentId };
  const refSpace = new BrowserRefSpace();
  const inputRef = refSpace.assign("frame-sub", "LS1", 101, "textbox", "Sub Input");
  const editableRef = refSpace.assign("frame-sub", "LS1", 103, "textbox", "Sub Editable");
  const selectRef = refSpace.assign("frame-sub", "LS1", 104, "combobox", "Country");

  const adapter = new PaneCdpAdapter(fakeContents, {
    onBlockedChange: () => {},
    onFrameDocumentReplaced: () => {},
    onDiscarded: () => {},
  });

  // 1. type(target=null) into focused cross-realm iframe <input> succeeds!
  activeObjectId = "obj-input";
  activeBackendId = 101;
  const typeRes = await adapter.type(refSpace, null, "ok", viewProvider, expect);
  assert.equal(typeRes.focused?.ref, inputRef);

  // 2. type(target=null) on cross-realm iframe body or checkbox fails not_editable
  activeObjectId = "obj-body";
  activeBackendId = 999;
  await assert.rejects(
    () => adapter.type(refSpace, null, "no", viewProvider, expect),
    (err: unknown) => err instanceof BrowserActionError && err.code === "not_editable",
  );
  activeObjectId = "obj-checkbox";
  activeBackendId = 102;
  await assert.rejects(
    () => adapter.type(refSpace, null, "no", viewProvider, expect),
    (err: unknown) => err instanceof BrowserActionError && err.code === "not_editable",
  );

  // 3. fill on cross-realm <input> invokes input.select(); fill on cross-realm contentEditable uses childDoc range/selection
  await adapter.fill(refSpace, { ref: inputRef }, "hello", viewProvider, expect);
  assert.equal(childObjects.input.selectedCount, 1);

  await adapter.fill(refSpace, { ref: editableRef }, "world", viewProvider, expect);
  assert.equal(childObjects.getSelectionState().rangeSelectedNode, childObjects.editableDiv);
  assert.notEqual(childObjects.getSelectionState().selectionAddedRange, null);

  // 4. select on cross-realm <select> selects option and dispatches child-realm events
  const selRes = await adapter.select(refSpace, { ref: selectRef }, ["Canada"], viewProvider, expect);
  assert.deepEqual(selRes.selected, ["ca"]);
  assert.equal(childObjects.select.events.length, 2);
  assert.equal(childObjects.select.events[0] instanceof childObjects.ChildEvent, true);

  // 5. snapshot reads cross-realm <select> options cleanly
  const snap = await adapter.snapshot(refSpace, false, viewProvider, view.entryId, view.documentId);
  const subSelectNode = snap.nodes?.[0]?.children?.[0];
  assert.equal(subSelectNode?.ref, selectRef);
  assert.deepEqual(subSelectNode?.options, [
    { value: "us", label: "United States", selected: false },
    { value: "ca", label: "Canada", selected: true },
  ]);
});

test("withInFlightWindowSeam registers browser acts synchronously before windowEdit so status stays pending and cross-window conflicts fail", async () => {
  const inFlight = new Map<string, { target: Target; fingerprint: string }>();
  const ledger = new BrowserLedger();
  const windowQueues = new Map<string, Promise<void>>();
  const windowEdit = <T>(ref: string, op: () => Promise<T>): Promise<T> => {
    const res = (windowQueues.get(ref) ?? Promise.resolve()).then(op);
    const tail = res.then(() => {}, () => {});
    windowQueues.set(ref, tail);
    return res;
  };

  const lookupStatus = (key: string, target: Target, signature?: string) => {
    const ledgerHit = ledger.lookup(key, target, signature);
    if (ledgerHit) return ledgerHit.conflict ? { state: "conflict" } : ledgerHit.result;
    const active = inFlight.get(key);
    if (active) {
      return sameTarget(active.target, target) && (!signature || signature === active.fingerprint)
        ? { state: "pending" }
        : { state: "conflict" };
    }
    return { state: "not_committed" };
  };

  const targetW1 = makeTarget("p1", 1);
  const targetW2: Target = { ...makeTarget("p2", 1), windowId: "w2" };
  const slowShowGate = Promise.withResolvers<void>();

  // Occupy w1's window seam with a slow edit (e.g. file upload).
  const slowShow = windowEdit("w1", async () => {
    await slowShowGate.promise;
    return "show-done";
  });

  // Start browser act on w1; inFlight must be populated synchronously before awaiting w1's seam.
  let seamRan = false;
  const actPromise = withInFlightWindowSeam(
    inFlight,
    "ctrl:req-1",
    { target: targetW1, fingerprint: "fp-click" },
    (op) => windowEdit("w1", op),
    async () => {
      seamRan = true;
      ledger.set("ctrl:req-1", {
        target: targetW1,
        paneAssignmentKey: paneAssignmentKeyOf(targetW1),
        fingerprint: "fp-click",
        result: { state: "pending", browser: { view: makeView() } },
      });
      return { accepted: true };
    },
  );

  // Before slowShow finishes: seam hasn't run yet, status MUST be pending (never not_committed)!
  assert.equal(seamRan, false);
  assert.deepEqual(lookupStatus("ctrl:req-1", targetW1), { state: "pending" });

  // Concurrent duplicate requestId on a DIFFERENT window MUST immediately conflict (no cross-window race)!
  assert.deepEqual(lookupStatus("ctrl:req-1", targetW2, "fp-click"), { state: "conflict" });
  // Same target with different fingerprint MUST conflict!
  assert.deepEqual(lookupStatus("ctrl:req-1", targetW1, "fp-other"), { state: "conflict" });

  // Release slowShow: seam runs, writes ledger, and finally clears inFlight with zero gap.
  slowShowGate.resolve();
  await slowShow;
  await actPromise;
  assert.equal(seamRan, true);
  assert.equal(inFlight.has("ctrl:req-1"), false);
  assert.equal(lookupStatus("ctrl:req-1", targetW1).state, "pending");

  // Failed seam callback also clears inFlight cleanly.
  await assert.rejects(
    () =>
      withInFlightWindowSeam(
        inFlight,
        "ctrl:req-fail",
        { target: targetW1, fingerprint: "fp-fail" },
        (op) => windowEdit("w1", op),
        async () => {
          throw new Error("boom");
        },
      ),
    /boom/,
  );
  assert.equal(inFlight.has("ctrl:req-fail"), false);

  // Confirm main.ts wires browser acts through withInFlightWindowSeam and reads live snapshot view on per-pane queue.
  const mainSource = await fs.readFile(new URL("../../src/main.ts", import.meta.url), "utf8");
  assert.match(mainSource, /withInFlightWindowSeam\s*</);
  assert.match(mainSource, /const startEntryId = entry\.entryId;\s*const startDocumentId = view\.documentId;/);
  assert.equal(mainSource.includes("The page view changed before snapshot collection"), false);
});

test("deep nested OOPIFs (>16 levels) descend without arbitrary depth cap and guard against cycles", async () => {
  const depth = 20;
  let attached = false;
  const listeners = new Map<string, Set<(...args: any[]) => void>>();

  const emit = (event: string, ...args: unknown[]) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
  };

  const fakeDebugger: CdpDebuggerLike = {
    isAttached: () => attached,
    attach: () => { attached = true; },
    detach: () => { attached = false; },
    on: (event, listener) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    removeListener: (event, listener) => {
      listeners.get(event)?.delete(listener);
    },
    sendCommand: async (method, params = {}, sessionId) => {
      const level = sessionId === undefined ? 0 : Number(sessionId.slice(1));
      if (method === "Target.setAutoAttach" && level < depth) {
        emit(
          "message",
          {},
          "Target.attachedToTarget",
          { sessionId: `s${level + 1}`, targetInfo: { type: "iframe" } },
          sessionId,
        );
        return {};
      }
      if (method === "Page.getFrameTree") {
        const frame = {
          id: `f${level}`,
          ...(level > 0 ? { parentId: `f${level - 1}` } : {}),
          loaderId: `L${level}`,
          url: `https://example.test/level-${level}`,
          securityOrigin: "https://example.test",
        };
        const childFrames =
          level < depth
            ? [
                {
                  frame: {
                    id: `f${level + 1}`,
                    parentId: `f${level}`,
                    loaderId: `L${level + 1}`,
                    url: `https://example.test/level-${level + 1}`,
                    securityOrigin: "https://example.test",
                  },
                },
              ]
            : [];
        return { frameTree: { frame, childFrames } };
      }
      if (method === "DOM.getFrameOwner") {
        return { backendNodeId: 1000 + level };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [1, 1, 500, 1, 500, 500, 1, 500] } };
      }
      if (method === "DOM.getNodeForLocation") {
        if (level < depth) {
          return { backendNodeId: 1000 + level, frameId: `f${level}` };
        }
        return { backendNodeId: 9999, frameId: `f${depth}` };
      }
      return {};
    },
  };

  const fakeContents: PaneWebContentsLike = {
    debugger: fakeDebugger,
    isDestroyed: () => false,
    getZoomFactor: () => 1,
    reload: () => {},
    navigationHistory: {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: () => {},
      goForward: () => {},
    },
  };

  const view = makeView();
  const expect: BrowserExpect = { browserEpoch: view.browserEpoch, entryId: view.entryId, documentId: view.documentId };
  const viewProvider: ViewProvider = { currentView: () => view, currentDocumentId: () => view.documentId };
  const refSpace = new BrowserRefSpace();
  const deepRef = refSpace.assign(`f${depth}`, `L${depth}`, 9999, "button", "Deep Button");
  const adapter = new PaneCdpAdapter(fakeContents, {
    onBlockedChange: () => {},
    onFrameDocumentReplaced: () => {},
    onDiscarded: () => {},
  });

  const clickRes = await adapter.click(refSpace, { point: { x: 100, y: 100 } }, viewProvider, expect);
  assert.equal(clickRes.hit?.ref, deepRef);
  assert.equal(clickRes.hit?.matched, true);
});

test("click scrolls clipped element inside overflow scroll container into view and attaches view on zero-geometry outside_viewport", async () => {
  let scrolledIntoView = false;
  let hasGeometry = true;

  // Inner scroll container sits at y=[50..200] inside an 800x600 viewport.
  // Before scrollIntoView, button is at y=[300..340] (inside top-level viewport, but clipped below scroller!).
  // After scrollIntoView, button moves to y=[110..150] (inside scroller!).
  const scroller = {
    nodeType: 1,
    tagName: "DIV",
    parentElement: null as any,
    clientLeft: 0,
    clientTop: 0,
    clientWidth: 300,
    clientHeight: 150,
    getBoundingClientRect: () => ({ left: 20, top: 50, right: 320, bottom: 200, width: 300, height: 150 }),
    ownerDocument: null as any,
  };
  const button = {
    nodeType: 1,
    tagName: "BUTTON",
    isConnected: true,
    parentElement: scroller,
    getBoundingClientRect: () =>
      scrolledIntoView
        ? { left: 40, top: 110, right: 140, bottom: 150, width: 100, height: 40 }
        : { left: 40, top: 300, right: 140, bottom: 340, width: 100, height: 40 },
    scrollIntoView: () => {
      scrolledIntoView = true;
    },
    ownerDocument: null as any,
  };
  const doc: any = {
    documentElement: { clientWidth: 800, clientHeight: 600 },
    body: {},
    defaultView: {
      innerWidth: 800,
      innerHeight: 600,
      getComputedStyle: (el: any) =>
        el === scroller
          ? { position: "static", overflow: "auto", overflowX: "auto", overflowY: "auto" }
          : { position: "static", overflow: "visible", overflowX: "visible", overflowY: "visible" },
    },
  };
  scroller.ownerDocument = doc;
  button.ownerDocument = doc;

  const fakeDebugger: CdpDebuggerLike = {
    isAttached: () => true,
    attach: () => {},
    detach: () => {},
    on: () => {},
    removeListener: () => {},
    sendCommand: async (method, params = {}) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "f-main", loaderId: "L1", url: "https://example.test/scroll", securityOrigin: "https://example.test" },
          },
        };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-btn" } };
      if (method === "DOM.getContentQuads") {
        if (!hasGeometry) return { quads: [] };
        return scrolledIntoView
          ? { quads: [[40, 110, 140, 110, 140, 150, 40, 150]] }
          : { quads: [[40, 300, 140, 300, 140, 340, 40, 340]] };
      }
      if (method === "DOM.getBoxModel") {
        return hasGeometry ? { model: {} } : { model: {} };
      }
      if (method === "DOM.getNodeForLocation") {
        return { backendNodeId: 77, frameId: "f-main" };
      }
      if (method === "Runtime.callFunctionOn") {
        const fn = new Function(`return (${String(params.functionDeclaration)})`)();
        return { result: { value: fn.apply(button) } };
      }
      return {};
    },
  };

  const fakeContents: PaneWebContentsLike = {
    debugger: fakeDebugger,
    isDestroyed: () => false,
    getZoomFactor: () => 1,
    reload: () => {},
    navigationHistory: {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: () => {},
      goForward: () => {},
    },
  };

  const view = makeView({ viewport: { x: 0, y: 0, width: 800, height: 600, scale: 1, scrollOffset: { x: 0, y: 0 } } });
  const expect: BrowserExpect = { browserEpoch: view.browserEpoch, entryId: view.entryId, documentId: view.documentId };
  const viewProvider: ViewProvider = { currentView: () => view, currentDocumentId: () => view.documentId };
  const refSpace = new BrowserRefSpace();
  const btnRef = refSpace.assign("f-main", "L1", 77, "button", "Clipped Button");
  const adapter = new PaneCdpAdapter(fakeContents, {
    onBlockedChange: () => {},
    onFrameDocumentReplaced: () => {},
    onDiscarded: () => {},
  });

  // 1. Clipped inside #inner-scroller -> triggers scrollIntoView and clicks at updated center (90, 130).
  const clickRes = await adapter.click(refSpace, { ref: btnRef }, viewProvider, expect);
  assert.equal(scrolledIntoView, true);
  assert.deepEqual(clickRes.dispatched?.point, { x: 90, y: 130 });

  // 2. Zero-geometry outside_viewport attaches details.view.
  hasGeometry = false;
  await assert.rejects(
    () => adapter.click(refSpace, { ref: btnRef }, viewProvider, expect),
    (err: unknown) =>
      err instanceof BrowserActionError &&
      err.code === "outside_viewport" &&
      (err.details?.view as BrowserView | undefined)?.documentId === view.documentId,
  );
});
