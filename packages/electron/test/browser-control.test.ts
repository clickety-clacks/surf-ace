import assert from "node:assert/strict";
import test from "node:test";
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
  type BrowserBlockedState,
  type CdpDebuggerLike,
  type PaneWebContentsLike,
  type ViewProvider,
} from "../src/browser-control.js";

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

  // 2. Click inside OOPIF enables & disables focus emulation on BOTH sessions, descends hit test, dispatches mouse on root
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
  const mousePressed = commands.find((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed");
  assert.equal(mousePressed?.sessionId, undefined);
  assert.equal(mousePressed?.params?.x, 90);
  assert.equal(mousePressed?.params?.y, 140);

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
        if (fn.includes("HTMLTextAreaElement") && fn.includes("nonText")) return { result: { value: editable } };
        if (fn.includes("HTMLSelectElement")) return { result: { value: selectOutcome } };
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
