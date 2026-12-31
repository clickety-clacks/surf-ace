import { app, dialog, Menu, powerMonitor, protocol, type WebContents } from "electron";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { appendFile, readFile, unlink } from "node:fs/promises";
import { join, resolve as absolute } from "node:path";
import { Fleet, type Command, type MediaLane } from "./fleet.js";
import {
  Store, type Entry, type LocalWindow, type NativeReleaseKey, type Pane, type PaneKey, type Receipt, type State, type Target,
  changeInventory, closePane, closeWindow, createWindow, current, findSplit, layoutState, locate, makeEntry, nearestSplit, paneKey,
  panes, resolve, sameTarget, split, windowViewId,
} from "./model.js";
import type { BlobDescriptor } from "./transfers.js";
import {
  isBrowserControlEnabled,
  type BrowserExpect,
  type BrowserPointTarget,
  type BrowserRefTarget,
  type Capabilities,
  type NativeSpec,
  type Point,
  type RestoreReason,
} from "@surf-ace/protocol/outbound";
import { ApplianceCaptureError, configuredAppliance, type NativeIntent, type NativeRelease, type NativeTarget } from "./appliance-host.js";
import { NativeDetachRefused, NativeDetachUncertain } from "./appliance/index.js";
import { NotesComposer } from "./notes/composer.js";
import { NotesDelivery } from "./notes/delivery.js";
import { emptyNotes, noteFingerprint, saveNote, stageLegacyNote } from "./notes/outbox.js";
import { AnnotationDelivery, AnnotationRecordRejected } from "./annotations/delivery.js";
import { deliveryState, stageDone, stageLiveDelta, type CompletedAnnotationFrame } from "./annotations/outbox.js";
import { isWebViewEntry, type LocalEdit, Views } from "./views.js";
import {
  BrowserActionError,
  BrowserLedger,
  BrowserRefSpaceManager,
  PaneCdpAdapter,
  PerPaneBrowserQueue,
  isBrowserAction,
  paneAssignmentKeyOf,
  parsePressKey,
  resolveAvailableActions,
  withInFlightWindowSeam,
  type BrowserBlockedState,
  type BrowserPaneRuntime,
  type ViewProvider,
} from "./browser-control.js";

declare const SURF_ACE_COMMIT: string;
const profile = app.commandLine.getSwitchValue("user-data-dir");
if (profile) {
  const path = absolute(profile);
  mkdirSync(path, { recursive: true });
  app.setPath("userData", path);
}
const root = join(app.getPath("userData"), "outbound");
protocol.registerSchemesAsPrivileged([
  { scheme: "surf-view", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

const actions: Capabilities["actions"] = ["show", "split", "open", "close", "inspect", "capture", "resize", "rename", "history", "history.move", "clear", "read", "annotations.remove"];
const contentKinds: Capabilities["contentKinds"] = ["url", "html", "pdf", "image", "video", "canvas", "markdown", "terminal"];
let store: Store;
let views: Views;
let fleet: Fleet;
let annotations: AnnotationDelivery;
let notes: NotesDelivery;
let composer: NotesComposer;
let appliance: ReturnType<typeof configuredAppliance>;
let quitting = false;
const inFlight = new Map<string, { target: Target; fingerprint: string }>();
const windowQueues = new Map<string, Promise<void>>();
const browserLedger = new BrowserLedger();
const browserRefSpaces = new BrowserRefSpaceManager();
const browserRuntimes = new Map<string, BrowserPaneRuntime>();
const adapterByWebContents = new WeakMap<WebContents, { paneRef: string; adapter: PaneCdpAdapter }>();

type Fields = Record<string, unknown>;

class EditError extends Error {
  constructor(readonly code: string, message: string, readonly details?: Fields) {
    super(message);
  }
}

function windowEdit<T>(ref: string, operation: () => Promise<T>) {
  const result = (windowQueues.get(ref) ?? Promise.resolve()).then(operation);
  const tail = result.then(() => {}, () => {});
  windowQueues.set(ref, tail);
  void tail.then(() => {
    if (windowQueues.get(ref) === tail) windowQueues.delete(ref);
  });
  return result;
}

function editHistory(state: State, pane: Pane, entry?: Entry, delta?: number) {
  if (entry) {
    pane.history.push(entry);
    pane.index = pane.history.length - 1;
  } else if (delta !== undefined) {
    const next = historyIndex(pane, delta);
    if (next === pane.index) return;
    pane.index = next;
  } else {
    if (pane.index === -1) return;
    pane.index = -1;
  }
  pane.contentRevision++;
  for (const receipt of Object.values(state.receipts)) {
    if (receipt.paneRef !== pane.ref || receipt.entryId === current(pane)?.entryId) continue;
    if ((receipt.action === "show" || receipt.action === "capture") &&
        ["pending", "committed", "loading", "loaded"].includes(receipt.state)) receipt.state = "superseded";
  }
}

function historyIndex(pane: Pane, delta: number) {
  const index = pane.index === -1 && delta < 0 ? pane.history.length - 1 : pane.index + delta;
  return index >= 0 && index < pane.history.length ? index : pane.index;
}

function activeNativeTarget(pane: Pane) {
  const entry = current(pane);
  return entry && "targetId" in entry ? pane.targets?.[entry.targetId] : undefined;
}

// The release state of a launch binding (NativeRelease in appliance-host.ts).
function releaseOf(target: NativeTarget): "held" | NativeRelease {
  return target.detachPending ? target.release ?? "uncertain" : "held";
}

function recorded(releases: readonly NativeReleaseKey[], paneId: string, token: string) {
  return releases.some((release) => release.paneId === paneId && release.token === token);
}

// With `releases`, only the launches a close set out to release; a later launch is never one of them.
function nativeBindings(candidates: readonly Pane[], releases?: readonly NativeReleaseKey[]) {
  return candidates.flatMap((pane) => {
    const target = activeNativeTarget(pane);
    return target?.launchToken && (!releases || recorded(releases, pane.blankEntryId, target.launchToken)) ? [{
      paneId: pane.blankEntryId, ref: pane.ref, token: target.launchToken,
      release: releaseOf(target), ownedRoute: target.ownedRoute,
    }] : [];
  });
}

// A release stopped before every binding it set out to release was confirmed.
class NativeReleaseStopped extends EditError {
  constructor(message: string, protected readonly windowId: string, protected readonly bindings: ReturnType<typeof nativeBindings>) {
    super("native_detach_failed", message);
  }

  protected targets(state: State) {
    const window = state.windows.find((item) => windowViewId(item) === this.windowId);
    return (window ? panes(window.tree) : []).flatMap((pane) => {
      const target = activeNativeTarget(pane);
      const binding = target?.launchToken && this.bindings.find(({ paneId, token }) =>
        paneId === pane.blankEntryId && token === target.launchToken);
      return binding ? [{ binding, target: target! }] : [];
    });
  }

  // A close completes only when all of its bindings are confirmed. It stays recorded, and resumes,
  // while any binding is still pending or uncertain.
  releasing(state: State) {
    return this.targets(state).some(({ target }) => !!target.detachPending);
  }
}

// An unsent or still attached token keeps its owner, and its route.
function returnToHolder(target: NativeTarget) {
  target.ownedRoute ??= target.detachPending;
  delete target.detachPending;
  delete target.release;
}

// The compositor released nothing in this attempt.
class NativeHandoffRefused extends NativeReleaseStopped {
  clearPending(state: State) {
    for (const { binding, target } of this.targets(state)) {
      // A binding uncertain before this attempt may already be gone; this refusal cannot settle it.
      if (binding.release !== "uncertain") returnToHolder(target);
    }
  }
}

// A detach went unacknowledged. Its binding stays uncertain until an acknowledgement confirms it.
class NativeReleaseUncertain extends NativeReleaseStopped {}

// A pane the close covers now holds a launch the close did not set out to release. The close ends
// without detaching that program or removing its pane.
class NativeCloseSuperseded extends EditError {
  constructor() {
    super("native_detach_failed", "A native program was launched in this window after the close began, so the close did not finish");
  }
}

// The recorded releases still held by a pane, wherever the close's window now is.
function recordedTargets(state: State, releases: readonly NativeReleaseKey[]) {
  return state.windows.flatMap((window) => panes(window.tree).flatMap((pane) => {
    const target = activeNativeTarget(pane);
    return target?.launchToken && recorded(releases, pane.blankEntryId, target.launchToken) ? [{ window, pane, target }] : [];
  }));
}

// The recorded releases that were sent without an answer, and the window that holds them. They are
// settled before anything else about the close, even when the pane it was addressed through is gone.
function uncertainReleases(state: State, releases: readonly NativeReleaseKey[]) {
  const uncertain = recordedTargets(state, releases).filter(({ target }) => releaseOf(target) === "uncertain");
  return uncertain.length ? { windowRef: uncertain[0].window.ref, panes: uncertain.map(({ pane }) => pane) } : undefined;
}

// A close that ends without closing sends nothing more: releases it never sent return to their panes.
function returnUnsent(state: State, releases: readonly NativeReleaseKey[]) {
  for (const { target } of recordedTargets(state, releases)) if (releaseOf(target) === "pending") returnToHolder(target);
}

function supersedes(affected: readonly Pane[], releases: readonly NativeReleaseKey[]) {
  return affected.some((pane) => {
    const token = activeNativeTarget(pane)?.launchToken;
    return !!token && !recorded(releases, pane.blankEntryId, token);
  });
}

async function detachNative(
  windowRef: string, candidates: readonly Pane[],
  recordClose?: (state: State, window: LocalWindow, releases: NativeReleaseKey[]) => void,
  releases?: readonly NativeReleaseKey[],
) {
  const bridge = appliance.bridge;
  const bindings = nativeBindings(candidates, releases);
  if (!bridge || !bindings.length) return;
  const owner = store.state.windows.find(({ ref }) => ref === windowRef);
  if (!owner) return;
  const id = windowViewId(owner);
  const bindingTarget = (state: State, paneId: string, token: string) => {
    const window = state.windows.find((item) => windowViewId(item) === id);
    const pane = window && panes(window.tree).find(({ blankEntryId }) => blankEntryId === paneId);
    const target = pane && activeNativeTarget(pane);
    if (!window || target?.launchToken !== token) throw new EditError("native_detach_failed", "The active native binding changed before detach");
    return { window, target };
  };
  try {
    await bridge.answering(windowRef);
    await views.presented(windowRef);
  } catch (error) {
    if (views.quitting) throw error;
    throw new NativeHandoffRefused(`${(error as Error).message}. Nothing was closed. Try again when the compositor is back`, id, bindings);
  }
  const fresh = bindings.filter(({ release }) => release === "held");
  if (fresh.length || recordClose) {
    let surfaceRef: string | undefined;
    try {
      const unrouted = fresh.filter(({ ownedRoute }) => !ownedRoute);
      if (unrouted.length) surfaceRef = await bridge.preflightNativeDetach(windowRef, unrouted);
    } catch (error) {
      if (views.quitting) throw error;
      throw new EditError("native_detach_failed", String(error));
    }
    // Keep the whole close intent and every route in one durable edit before any detach.
    await store.order(async () => {
      const state = structuredClone(store.state);
      for (const { paneId, ref, token, ownedRoute } of fresh) {
        const { target } = bindingTarget(state, paneId, token);
        target.detachPending = ownedRoute ?? { surfaceRef: surfaceRef!, paneRef: ref };
        target.release = "pending";
      }
      const { paneId, token } = bindings[0];
      recordClose?.(state, bindingTarget(state, paneId, token).window, bindings.map(({ paneId, token }) => ({ paneId, token })));
      await store.save(state);
    });
  }
  for (const { paneId, token } of bindings) {
    const saved = releaseOf(bindingTarget(store.state, paneId, token).target);
    if (saved === "held") throw new Error("The persisted native detach route is missing");
    if (saved === "pending") {
      // pending -> uncertain: saved before the request, which can release the program without an answer.
      await store.order(async () => {
        const state = structuredClone(store.state);
        bindingTarget(state, paneId, token).target.release = "uncertain";
        await store.save(state);
      });
    }
    const { window, target } = bindingTarget(store.state, paneId, token);
    try {
      await bridge.detachNativeTarget(window.ref, target.detachPending!, token);
    } catch (error) {
      if (views.quitting) throw error;
      if (error instanceof NativeDetachRefused) throw new NativeHandoffRefused(error.message, id, bindings);
      if (error instanceof NativeDetachUncertain) throw new NativeReleaseUncertain(error.message, id, bindings);
      throw error;
    }
    // uncertain -> confirmed: the compositor acknowledged this exact token.
    await store.order(async () => {
      const state = structuredClone(store.state);
      const { target } = bindingTarget(state, paneId, token);
      delete target.launchToken;
      delete target.detachPending;
      delete target.release;
      delete target.ownedRoute;
      await store.save(state);
    });
    views.redraw();
  }
}

function savedDrawing(pane: Pane) {
  return pane.drawings?.[current(pane)?.entryId ?? pane.blankEntryId];
}

async function commitDrawing(windowId: string, paneId: string, frame: CompletedAnnotationFrame,
  done: boolean, delta: CompletedAnnotationFrame["strokes"], send = false) {
  const local = store.state.windows.find((window) => windowViewId(window) === windowId);
  await windowEdit(local?.ref ?? windowId, () => store.order(async () => {
    const state = structuredClone(store.state);
    const local = state.windows.find((window) => windowViewId(window) === windowId);
    const livePane = local && panes(local.tree).find(({ blankEntryId }) => blankEntryId === paneId);
    if (!local || !livePane || (current(livePane)?.entryId ?? livePane.blankEntryId) !== frame.entryId) {
      throw new Error("The drawing's content is no longer current");
    }
    const windowRef = local.ref;
    const paneRef = livePane.ref;
    const window = state.names.find(({ ref }) => ref === windowRef);
    const pane = window?.panes.find(({ ref }) => ref === paneRef);
    const source = {
      fleetId: state.binding?.fleetId ?? state.selectedFleet ?? null, windowRef, paneRef,
      windowAssignment: window && { id: window.windowId, generation: window.windowGeneration },
      paneAssignment: pane && { id: pane.paneId, generation: pane.paneGeneration },
    };
    const alreadySaved = done && state.notes?.records.find(note => note.fingerprint === noteFingerprint(frame) &&
      note.revision.views.some(view => view.origin.frameId === frame.frameId));
    if (alreadySaved) {
      // Reconcile an uncertain local commit before staging another journal identity.
      saveNote(state.notes!, frame, source, alreadySaved.revision.views[0]?.origin ?? {}, send);
      await store.save(state);
      views.redraw();
      notes.wake();
      annotations.wake();
      return;
    }
    if (delta.length) {
      stageLiveDelta(state.annotations, {
        formatVersion: frame.formatVersion, coordinateSpace: frame.coordinateSpace,
        presentationRevision: frame.presentationRevision, conversationRef: frame.conversationRef,
        entryId: frame.entryId, frameId: frame.frameId, viewport: frame.viewport, strokes: delta,
        sourceTimestamp: new Date(frame.updatedAt).toISOString(),
      }, source);
    }
    if (done) {
      const eventId = stageDone(state.annotations, frame, source);
      livePane.drawings ??= {};
      livePane.drawings[frame.entryId] = { eventId, frame };
      const journal = state.annotations.windows.find(window => window.pending.some(pending => pending.sourceEventId === eventId))!;
      const pending = journal.pending.find(pending => pending.sourceEventId === eventId)!;
      const origin = { installationId: state.binding?.installationId, sourceEpoch: journal.sourceEpoch,
        sourceEventId: eventId, sourceSequence: pending.sourceSequence };
      (state.notesMigration ??= []).push({ frame: structuredClone(frame), source: structuredClone(source), origin });
      saveNote(state.notes ??= emptyNotes(), frame, source, origin, send);
    }
    await store.save(state);
    if (done) {
      views.setError("");
      views.redraw();
    }
    annotations.wake();
    notes.wake();
  }));
}

async function migrateLocalNotes() {
  // Copy the original ordered journal prefix before its independent delivery driver can drain it.
  const snapshot = structuredClone(store.state);
  const candidates: import("./notes/outbox.js").NoteMigration[] = [];
  for (const window of snapshot.annotations.windows) {
    for (const pending of window.pending) {
      if (pending.kind !== "frame_commit") continue;
      candidates.push({ frame: pending.frame, source: { fleetId: window.fleetId, windowRef: window.windowRef,
        paneRef: pending.paneRef, windowAssignment: window.windowAssignment, paneAssignment: pending.paneAssignment },
        origin: { sourceEpoch: window.sourceEpoch, sourceEventId: pending.sourceEventId, sourceSequence: pending.sourceSequence } });
    }
  }
  for (const window of snapshot.windows) for (const pane of panes(window.tree)) {
    for (const saved of Object.values(pane.drawings ?? {})) candidates.push({ frame: saved.frame,
      source: { fleetId: snapshot.binding?.fleetId ?? snapshot.selectedFleet ?? null, windowRef: window.ref, paneRef: pane.ref },
      origin: { sourceEventId: saved.eventId } });
  }
  await store.order(async () => {
    const state = structuredClone(store.state);
    const archive = state.notesMigration ??= [];
    for (const candidate of candidates) {
      const identity = candidate.origin.sourceEventId ?? candidate.frame.frameId;
      if (!archive.some(saved => (saved.origin.sourceEventId ?? saved.frame.frameId) === identity)) archive.push(candidate);
    }
    await store.save(state);
  });
  for (const candidate of store.state.notesMigration ?? []) {
    const identity = String(candidate.origin.sourceEventId ?? candidate.frame.frameId);
    try {
      await store.order(async () => {
        const state = structuredClone(store.state);
        stageLegacyNote(state.notes ??= emptyNotes(), candidate);
        if (state.notesMigrationFailures) delete state.notesMigrationFailures[identity];
        await store.save(state);
      });
    } catch (error) {
      await store.order(async () => {
        const state = structuredClone(store.state);
        (state.notesMigrationFailures ??= {})[identity] = String(error);
        await store.save(state);
      });
    }
  }
}

function refresh() {
  pruneBrowserState(store.state);
  views.redraw();
  fleet.changed();
  annotations.wake();
}

function paneAssignmentKeyForPaneRef(state: State, paneRef: string): string | undefined {
  if (!state.binding) return undefined;
  for (const win of state.names) {
    const pane = win.panes.find((candidate) => candidate.ref === paneRef);
    if (pane) {
      return paneAssignmentKeyOf({
        fleetId: state.binding.fleetId,
        installationId: state.binding.installationId,
        windowId: win.windowId,
        windowGeneration: win.windowGeneration,
        paneId: pane.paneId,
        paneGeneration: pane.paneGeneration,
      });
    }
  }
  return undefined;
}

function pruneBrowserState(state: State) {
  if (!isBrowserControlEnabled()) return;
  const activePaneMap = new Map<string, Pane>();
  for (const window of state.windows) {
    for (const pane of panes(window.tree)) activePaneMap.set(pane.ref, pane);
  }
  const liveAssignments = new Set<string>();
  if (state.binding) {
    for (const win of state.names) {
      for (const paneName of win.panes) {
        const livePane = activePaneMap.get(paneName.ref);
        if (!livePane) continue;
        const assignmentKey = paneAssignmentKeyOf({
          fleetId: state.binding.fleetId,
          installationId: state.binding.installationId,
          windowId: win.windowId,
          windowGeneration: win.windowGeneration,
          paneId: paneName.paneId,
          paneGeneration: paneName.paneGeneration,
        });
        liveAssignments.add(assignmentKey);
        browserRefSpaces.discardOtherEntries(assignmentKey, current(livePane)?.entryId);
      }
    }
  }
  browserLedger.pruneAssignments(liveAssignments);
  browserRefSpaces.pruneAssignments(liveAssignments);
  for (const [paneRef, runtime] of browserRuntimes) {
    if (!activePaneMap.has(paneRef)) {
      runtime.adapter?.discard();
      runtime.queue.dispose();
      browserRuntimes.delete(paneRef);
    }
  }
}

function getBrowserRuntime(paneRef: string): BrowserPaneRuntime {
  let runtime = browserRuntimes.get(paneRef);
  if (!runtime) {
    runtime = { queue: new PerPaneBrowserQueue() };
    browserRuntimes.set(paneRef, runtime);
  }
  return runtime;
}

function getOrCreateCdpAdapter(paneRef: string, contents: WebContents, initialUnresponsive: boolean): PaneCdpAdapter {
  const runtime = getBrowserRuntime(paneRef);
  if (runtime.adapter && !runtime.adapter.isDiscarded && runtime.webContents === contents) {
    runtime.adapter.setUnresponsive(initialUnresponsive);
    return runtime.adapter;
  }
  if (runtime.adapter) runtime.adapter.discard();
  const adapter = new PaneCdpAdapter(
    contents,
    {
      onBlockedChange: (blocked?: BrowserBlockedState) => {
        runtime.queue.setBlocked(blocked);
      },
      onFrameDocumentReplaced: (frameId: string, newLoaderId?: string) => {
        const assignmentKey = paneAssignmentKeyForPaneRef(store.state, paneRef);
        if (!assignmentKey) return;
        const liveWindow = store.state.windows.find((w) => panes(w.tree).some((p) => p.ref === paneRef));
        const livePane = liveWindow && panes(liveWindow.tree).find((p) => p.ref === paneRef);
        const entryId = livePane && current(livePane)?.entryId;
        if (!entryId) return;
        browserRefSpaces.get(assignmentKey, entryId)?.replaceFrameDocument(frameId, newLoaderId);
      },
      onDiscarded: () => {
        if (runtime.adapter === adapter) {
          runtime.adapter = undefined;
          runtime.webContents = undefined;
        }
      },
    },
    initialUnresponsive,
  );
  runtime.adapter = adapter;
  runtime.webContents = contents;
  adapterByWebContents.set(contents, { paneRef, adapter });
  runtime.queue.setBlocked(adapter.blockedState);
  return adapter;
}

function finishClosedWork(state: State) {
  const activePanes = new Set(state.windows.flatMap(({ tree }) => panes(tree).map(({ ref }) => ref)));
  for (const receipt of Object.values(state.receipts)) {
    if (receipt.paneRef && !activePanes.has(receipt.paneRef) &&
        (receipt.action === "show" || receipt.action === "capture") &&
        ["pending", "committed", "loading", "loaded"].includes(receipt.state)) receipt.state = "superseded";
  }
}

function savedLocalNativeClose(window: LocalWindow): LocalEdit | undefined {
  const pending = window.localNativeClose;
  if (!pending) return;
  if (!pending.paneId) return { action: "closeWindow", windowRef: window.ref };
  const pane = panes(window.tree).find(({ blankEntryId }) => blankEntryId === pending.paneId);
  if (pane) return { action: "close", windowRef: window.ref, paneRef: pane.ref };
}

// DESIGN.md surf_ace_push sourcePath: Reload re-reads the file a visible entry was shown from and
// repaints it in place. It adds no history entry. A file the display cannot read leaves the content
// as it was and says so on the pane (DESIGN.md 15.4).
async function reloadFromSource(windowRef: string, paneRef: string) {
  const found = locate(store.state, windowRef, paneRef);
  const entry = found && current(found.pane);
  if (!entry || !("sourcePath" in entry) || entry.sourcePath === undefined) return;
  // Content replacement waits for Done while the pane is being drawn on (DESIGN.md 15.4, 15.6).
  const blocked = () => views.drawing(paneRef) && (views.paneNotice(paneRef, "Finish annotation (Done) to navigate"), true);
  if (blocked()) return;
  let bytes: Buffer;
  try {
    bytes = await readFile(entry.sourcePath);
  } catch (error) {
    views.paneNotice(paneRef, `Could not reload ${entry.sourcePath} · ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const written = await windowEdit(windowRef, () => store.order(async () => {
    const now = locate(store.state, windowRef, paneRef);
    if (!now || current(now.pane)?.entryId !== entry.entryId || blocked()) return false;
    await store.writeAsset(entry.entryId, bytes);
    return true;
  }));
  if (written) views.repaint(paneRef, entry.entryId);
}

async function localEdit(edit: LocalEdit) {
  if (edit.action === "newNote" || edit.action === "blankNote" || edit.action === "recentNotes" || edit.action === "paneNotes") {
    await composer.open(edit.action, edit.windowRef, edit.paneRef);
    return;
  }
  if (edit.action === "sendNote") {
    const { windowRef, paneRef } = edit;
    const location = locate(store.state, edit.windowRef, edit.paneRef);
    const saved = location && savedDrawing(location.pane);
    if (!saved) throw new Error("The original saved drawing is unavailable locally; retry after recovering its store revision");
    const frame = saved.frame;
    await store.order(async () => {
      const state = structuredClone(store.state);
      stageLegacyNote(state.notes ??= emptyNotes(), { frame, source: {
        fleetId: state.binding?.fleetId ?? state.selectedFleet ?? null, windowRef, paneRef },
        origin: { sourceEventId: saved.eventId } }, true);
      await store.save(state);
    });
    views.redraw();
    notes.wake();
    return;
  }
  if (edit.action === "retryNotes") { await migrateLocalNotes(); notes.wake(); views.redraw(); return; }
  if (edit.action === "reload") return reloadFromSource(edit.windowRef, edit.paneRef);
  const requested = edit;
  let resumeBeforeRequested = false;
  let entry: Entry | undefined;
  let bytes: Buffer | undefined;
  if (edit.action === "url") entry = makeEntry({ kind: "url", url: edit.url });
  if (edit.action === "pdf") {
    const picked = await dialog.showOpenDialog({
      properties: ["openFile"], filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (picked.canceled) return;
    entry = { kind: "pdf", entryId: randomUUID(), mediaType: "application/pdf" };
    bytes = await readFile(picked.filePaths[0]);
  }
  await windowEdit(edit.windowRef, async () => {
    const active = store.state.windows.find(({ ref }) => ref === edit.windowRef);
    const closing = edit.action === "closeWindow" || edit.action === "close";
    const saved = closing && active && savedLocalNativeClose(active);
    if (saved) {
      resumeBeforeRequested = saved.action !== edit.action ||
        ("paneRef" in saved && "paneRef" in edit && saved.paneRef !== edit.paneRef);
      edit = saved;
    }
    const found = "paneRef" in edit ? locate(store.state, edit.windowRef, edit.paneRef) : undefined;
    let affected: Pane[] = [];
    if (edit.action === "closeWindow" && active) affected = panes(active.tree);
    else if (found && (closing || entry || edit.action === "clear" ||
        (edit.action === "back" && historyIndex(found.pane, -1) !== found.pane.index) ||
        (edit.action === "forward" && historyIndex(found.pane, 1) !== found.pane.index))) affected = [found.pane];
    const releases = closing ? active?.localNativeClose?.releases : undefined;
    try {
      const uncertain = releases && uncertainReleases(store.state, releases);
      if (uncertain) await detachNative(uncertain.windowRef, uncertain.panes, undefined, releases);
      if (releases) {
        affected = affected.flatMap(({ ref }) => locate(store.state, edit.windowRef, ref)?.pane ?? []);
        if (supersedes(affected, releases)) throw new NativeCloseSuperseded();
      }
      await detachNative(edit.windowRef, affected, closing && !active?.localNativeClose ? (_state, window, releases) => {
        window.localNativeClose ??= { paneId: found?.pane.blankEntryId, releases };
      } : undefined, releases);
    } catch (error) {
      if (!views.quitting && error instanceof NativeCloseSuperseded) {
        await store.order(async () => {
          const state = structuredClone(store.state);
          const window = state.windows.find(({ ref }) => ref === edit.windowRef);
          if (window) delete window.localNativeClose;
          returnUnsent(state, releases!);
          await store.save(state);
        });
      }
      if (!views.quitting && error instanceof NativeHandoffRefused) {
        await store.order(async () => {
          const state = structuredClone(store.state);
          const window = state.windows.find(({ ref }) => ref === edit.windowRef);
          error.clearPending(state);
          if (closing && window && !error.releasing(state)) delete window.localNativeClose;
          await store.save(state);
        });
      }
      throw error;
    }
    await store.order(async () => {
      const state = structuredClone(store.state);
      if (edit.action === "open") {
        changeInventory(state);
        createWindow(state);
      } else if (edit.action === "closeWindow") {
        const window = state.windows.find(({ ref }) => ref === edit.windowRef);
        if (!window) return;
        closeWindow(state, window);
        finishClosedWork(state);
      } else if (edit.action === "place") {
        const window = state.windows.find(({ ref }) => ref === edit.windowRef);
        if (!window || JSON.stringify(window.bounds) === JSON.stringify(edit.bounds)) return;
        window.bounds = edit.bounds;
      } else if ("paneRef" in edit) {
        const target = locate(state, edit.windowRef, edit.paneRef);
        if (!target) return;
        const { window, pane } = target;
        if (edit.action === "close") {
          delete window.localNativeClose;
          closePane(state, window, pane);
          finishClosedWork(state);
        } else if (edit.action === "split") {
          changeInventory(state);
          window.tree = split(state, window.tree, pane.ref, edit.direction ?? "horizontal", 2);
          window.topologyRevision++;
        } else if (edit.action === "resize") {
          const node = findSplit(window.tree, edit.splitId);
          if (!node || edit.weights.length !== node.children.length ||
              edit.weights.some((weight) => !Number.isFinite(weight) || weight <= 0)) return;
          node.weights = edit.weights;
          window.topologyRevision++;
          changeInventory(state);
        } else if (edit.action === "scale") {
          pane.scale = edit.scale;
        } else if (edit.action === "clear") {
          editHistory(state, pane);
        } else {
          if (entry && bytes) await store.writeAsset(entry.entryId, bytes);
          editHistory(state, pane, entry, edit.action === "back" ? -1 : 1);
        }
      }
      await store.save(state);
      views.setError("");
      refresh();
    });
  }).catch((error) => {
    const pending = store.state.windows.find(({ ref }) => ref === edit.windowRef)?.localNativeClose;
    if (!views.quitting && pending && (edit.action === "closeWindow" || edit.action === "close")) {
      views.setError("Native close pending · " + String(error));
      return;
    }
    throw error;
  });
  if (resumeBeforeRequested && store.state.windows.some(({ ref, localNativeClose }) =>
    ref === requested.windowRef && !localNativeClose)) {
    await localEdit(requested);
  }
}

function keyOf(command: Command) {
  return JSON.stringify([command.target.fleetId, command.controllerId, command.requestId]);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => [key, canonical(value)]));
}

function fingerprint(message: Command) {
  const args = { ...message.args };
  if (message.action === "show" && args.file && typeof args.file === "object") {
    const { transferId: _id, ...file } = args.file as BlobDescriptor;
    args.file = file;
  }
  return JSON.stringify(canonical([message.action, args]));
}

function resultFor(message: Command, state: "failed" | "pending" | "not_committed", fields: Fields = {}) {
  return { controllerId: message.controllerId, requestId: message.requestId, state, ...fields };
}

function conflict(message: Command) {
  return resultFor(message, "failed", { code: "request_conflict", message: "Request belongs to a different action or target" });
}

function wireReceipt(message: Command, receipt: Receipt, media: MediaLane, requestFingerprint?: string) {
  if (!sameTarget(receipt.target, message.target) || (requestFingerprint && requestFingerprint !== receipt.fingerprint)) {
    return conflict(message);
  }
  const {
    target: _target, paneRef: _pane, action: _action, capture, fields,
    fingerprint: _fingerprint, includeDrawings: _includeDrawings, captureReservation: _reservation, nativeClose: _nativeClose,
    nativeCloseReleases: _nativeCloseReleases, nativeIntent, ...result
  } = receipt;
  if (!capture) {
    if (!nativeIntent || receipt.state === "failed") return { ...result, ...fields };
    const { windowRef, paneRef, operationId } = nativeIntent;
    const current = locate(store.state, windowRef, paneRef);
    const active = current && activeNativeTarget(current.pane);
    const matching = active?.launchToken === operationId;
    const observed = matching && !active.detachPending ? appliance.bridge?.nativeStatus(windowRef, paneRef, operationId) : undefined;
    const fallback = matching ? "pending" : "unavailable";
    return { ...result, ...fields, nativeHost: observed?.nativeHost ?? fallback, overlayRegions: observed?.overlayRegions ?? fallback };
  }
  const { width, height, viewport, composition, browser } = capture;
  const png = media.offer(store.assetPath(capture.asset), capture.blob);
  return { ...result, ...fields, png, width, height, viewport, composition, ...(browser ? { browser } : {}) };
}

function contentFields(pane: Pane) {
  return { entryId: current(pane)?.entryId ?? null, contentRevision: pane.contentRevision };
}

function inspect(message: Command) {
  const state = store.state;
  const found = resolve(state, message.target);
  if (!found) return resultFor(message, "failed", { code: "stale_target", message: "The resolved assignment is no longer live" });
  const { window, pane } = found;
  const fields = contentFields(pane);
  const result = { controllerId: message.controllerId, requestId: message.requestId, state: "committed", ...fields };
  if (message.action === "read") {
    const drawing = savedDrawing(pane);
    const delivery = drawing && deliveryState(state.annotations, drawing.eventId);
    return {
      ...result, content: publicEntry(current(pane)), ...views.read(pane.ref, fields.entryId),
      annotation: { saved: !!drawing, delivery: delivery?.phase === "delivered" ? "delivered" :
        delivery?.phase === "unavailable" ? "gap" : drawing ? "pending" : "none" },
    };
  }
  const history = pane.history.map(publicEntry);
  if (message.action === "history") return { ...result, history };
  return { ...result, history, inventoryRevision: state.revision, topologyRevision: window.topologyRevision, layout: layoutState(state, window) };
}

function publicEntry(entry?: Entry) {
  if (!entry) return null;
  const { provenance: _provenance, ...value } = entry;
  return value;
}

async function command(message: Command, media: MediaLane) {
  const key = keyOf(message);
  const signature = message.type === "invoke" ? fingerprint(message) : undefined;
  const existing = store.state.receipts[key];
  if (existing) {
    const reply = wireReceipt(message, existing, media, signature);
    if (reply.state === "pending") resumeNativeClose(key, existing);
    return reply;
  }
  if (isBrowserControlEnabled()) {
    const ledgerHit = browserLedger.lookup(key, message.target, signature);
    if (ledgerHit) return ledgerHit.conflict ? conflict(message) : ledgerHit.result;
  }
  const pending = () => {
    const active = inFlight.get(key);
    if (!active) return;
    return sameTarget(active.target, message.target) && (!signature || signature === active.fingerprint) ?
      resultFor(message, "pending") : conflict(message);
  };
  const active = pending();
  if (active) return active;

  if (message.type === "status") {
    return store.order(() => {
      const receipt = store.state.receipts[key];
      if (receipt) return wireReceipt(message, receipt, media);
      if (isBrowserControlEnabled()) {
        const ledgerHit = browserLedger.lookup(key, message.target);
        if (ledgerHit) return ledgerHit.conflict ? conflict(message) : ledgerHit.result;
      }
      const activePending = pending();
      if (activePending) return activePending;
      return isBrowserControlEnabled()
        ? resultFor(message, "not_committed", { details: { browserEpoch: views.browserEpoch } })
        : resultFor(message, "not_committed");
    });
  }

  if (!availableActions().some((action) => action === message.action)) {
    return resultFor(message, "failed", { code: "unsupported_action", message: "This display does not support the requested action" });
  }
  if (isBrowserControlEnabled() && isBrowserAction(message.action)) {
    return invokeBrowserCommand(message, key, signature!);
  }
  if (["inspect", "history", "read"].includes(message.action)) return inspect(message);
  if (message.action === "native.list" || message.action === "native.status") return readNative(message);
  if (message.action === "show" && !contentKinds.some((kind) => kind === message.args.kind)) {
    return resultFor(message, "failed", { code: "unsupported_content_kind", message: "This display does not support the requested content" });
  }

  inFlight.set(key, { target: message.target, fingerprint: signature! });
  const windowRef = resolve(store.state, message.target)?.window.ref ?? message.target.windowId;
  const transfer = message.action === "show" && message.args.file ?
    media.accept(message.args.file as BlobDescriptor) : undefined;
  void transfer?.catch(() => {});
  const execution = windowEdit(windowRef, async () => {
    let staged: string | undefined;
    try {
      staged = await transfer;
      return await executeCommand(message, key, signature!, staged);
    } finally {
      if (staged) await unlink(staged).catch(() => {});
    }
  }).finally(() => inFlight.delete(key));
  if (message.action === "capture") {
    void execution.catch((error) => views.setError("Could not save capture receipt · " + String(error)));
    return resultFor(message, "pending", { entryId: message.args.entryId });
  }
  try {
    return wireReceipt(message, await execution, media);
  } catch (error) {
    const receipt = store.state.receipts[key];
    if (receipt?.nativeClose || (message.action === "close" && receipt)) {
      return wireReceipt(message, receipt, media);
    }
    throw error;
  }
}

const contentReplacementActions = new Set(["show", "clear", "history.move", "native.launch", "target.apply"]);

function drawingBlocksCommand(message: Command, pane: Pane): boolean {
  return contentReplacementActions.has(message.action) && views.drawing(pane.ref);
}

async function executeCommand(message: Command, key: string, signature: string, staged?: string) {
  let detachFailure: EditError | undefined;
  const selected = resolve(store.state, message.target);
  if (selected && drawingBlocksCommand(message, selected.pane)) {
    return store.order(() => commitCommand(message, key, signature, staged));
  }
  if (appliance.bridge) {
    try {
      const resuming = !!store.state.receipts[key]?.nativeClose;
      const releases = resuming ? store.state.receipts[key].nativeCloseReleases : undefined;
      // A close under way first settles the releases it sent without an answer, whatever has changed since.
      const uncertain = releases && uncertainReleases(store.state, releases);
      if (uncertain) await detachNative(uncertain.windowRef, uncertain.panes, undefined, releases);
      const found = resolve(store.state, message.target);
      const affected = found ? nativeHandoffPanes(store.state, found.window, found.pane, message, staged, resuming) : [];
      if (releases && supersedes(affected, releases)) throw new NativeCloseSuperseded();
      if (found) await detachNative(found.window.ref, affected, message.action === "close" && !store.state.receipts[key] ? (state, _window, releases) => {
        if (state.receipts[key]) return;
        const { controllerId, requestId, target, action } = message;
        state.receipts[key] = { controllerId, requestId, target, action, fingerprint: signature,
          state: "pending", nativeClose: message, nativeCloseReleases: releases };
      } : undefined, releases);
    } catch (error) {
      if (!(error instanceof EditError)) throw error;
      detachFailure = error;
    }
  }
  return store.order(() => commitCommand(message, key, signature, staged, detachFailure));
}

// The window a pending close works in: through the pane it was addressed to, or, once that pane is gone,
// through the releases it recorded.
function closeWindowRef(receipt: Receipt) {
  const message = receipt.nativeClose;
  if (!message) return;
  return resolve(store.state, message.target)?.window.ref ??
    (receipt.nativeCloseReleases && recordedTargets(store.state, receipt.nativeCloseReleases)[0]?.window.ref);
}

function resumeNativeClose(key: string, receipt: Receipt) {
  const message = receipt.nativeClose;
  if (!appliance.bridge || !message || !receipt.fingerprint || inFlight.has(key)) return;
  const signature = receipt.fingerprint;
  const windowRef = closeWindowRef(receipt) ?? message.target.windowId;
  inFlight.set(key, { target: message.target, fingerprint: signature });
  void windowEdit(windowRef, () => executeCommand(message, key, signature))
    .catch((error) => { if (!views.quitting) views.setError(String(error)); })
    .finally(() => inFlight.delete(key));
}

function availableActions(): Capabilities["actions"] {
  return resolveAvailableActions(actions, Boolean(appliance.bridge));
}

function parseBrowserExpect(value: unknown): BrowserExpect | undefined {
  if (!value || typeof value !== "object") return undefined;
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.browserEpoch !== "string" || !obj.browserEpoch ||
    typeof obj.entryId !== "string" || !obj.entryId ||
    typeof obj.documentId !== "string" || !obj.documentId
  ) return undefined;
  return { browserEpoch: obj.browserEpoch, entryId: obj.entryId, documentId: obj.documentId };
}

function parseRefTarget(value: unknown): BrowserRefTarget | undefined {
  if (!value || typeof value !== "object") return undefined;
  const obj = value as Record<string, unknown>;
  if (typeof obj.ref !== "string" || !obj.ref) return undefined;
  return { ref: obj.ref };
}

function parsePointTarget(value: unknown): BrowserPointTarget | undefined {
  if (!value || typeof value !== "object") return undefined;
  const obj = value as Record<string, unknown>;
  const pt = obj.point as Record<string, unknown> | undefined;
  if (!pt || typeof pt !== "object" || typeof pt.x !== "number" || typeof pt.y !== "number") return undefined;
  return { point: { x: pt.x, y: pt.y } };
}

function parsePoint(value: unknown): Point | undefined {
  if (!value || typeof value !== "object") return undefined;
  const pt = value as Record<string, unknown>;
  if (typeof pt.x !== "number" || typeof pt.y !== "number") return undefined;
  return { x: pt.x, y: pt.y };
}

function browserErrorReply(message: Command, error: unknown, fallbackView?: unknown) {
  if (error instanceof BrowserActionError) {
    return resultFor(message, "failed", {
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    });
  }
  return resultFor(message, "failed", {
    code: "browser_unavailable",
    message: error instanceof Error ? error.message : String(error),
    ...(fallbackView ? { details: { view: fallbackView } } : {}),
  });
}

function makeViewProvider(target: Target): ViewProvider {
  return {
    currentView: () => {
      const found = resolve(store.state, target);
      if (!found) return undefined;
      const entry = current(found.pane);
      if (!entry || !isWebViewEntry(entry)) return undefined;
      return views.viewFor(found.pane.ref, entry, found.pane.contentRevision);
    },
    currentDocumentId: () => {
      const found = resolve(store.state, target);
      if (!found) return undefined;
      const entry = current(found.pane);
      if (!entry || !isWebViewEntry(entry)) return undefined;
      return views.webContentsFor(found.pane.ref, entry.entryId)?.documentId;
    },
    updateScrollOffset: (offset: Point) => {
      const found = resolve(store.state, target);
      if (!found) return;
      const entry = current(found.pane);
      if (!entry) return;
      views.updateScrollOffset(found.pane.ref, entry.entryId, offset);
    },
  };
}

function currentBlockedState(paneRef: string, entryId: string): BrowserBlockedState | undefined {
  const runtime = browserRuntimes.get(paneRef);
  const info = views.webContentsFor(paneRef, entryId);
  if (info?.unresponsive && runtime && !runtime.queue.blockedState) {
    runtime.queue.setBlocked({ blockedBy: "unresponsive" });
  }
  if (runtime?.queue.blockedState) return runtime.queue.blockedState;
  if (info?.unresponsive) return { blockedBy: "unresponsive" };
  return undefined;
}

async function invokeBrowserCommand(message: Command, key: string, signature: string): Promise<Record<string, unknown>> {
  const windowRef = resolve(store.state, message.target)?.window.ref ?? message.target.windowId;
  const paneAssignmentKey = paneAssignmentKeyOf(message.target);

  if (message.action === "browser.snapshot") {
    const interactive = message.args.interactive === true;
    const seam = await windowEdit(windowRef, async () => {
      const found = resolve(store.state, message.target);
      if (!found) {
        return { error: resultFor(message, "failed", { code: "stale_target", message: "The resolved assignment is no longer live" }) };
      }
      const entry = current(found.pane);
      if (!entry || !isWebViewEntry(entry)) {
        return {
          error: resultFor(message, "failed", {
            code: "unsupported_content",
            message: "Browser control requires a web-view content entry",
            details: { kind: entry?.kind ?? "empty" },
          }),
        };
      }
      let view = views.viewFor(found.pane.ref, entry, found.pane.contentRevision);
      if (!view) {
        await views.presented(found.window.ref);
        view = views.viewFor(found.pane.ref, entry, found.pane.contentRevision);
      }
      if (!view) {
        return {
          error: resultFor(message, "failed", {
            code: "browser_unavailable",
            message: "The pane browser process is unavailable",
          }),
        };
      }
      const blocked = currentBlockedState(found.pane.ref, entry.entryId);
      if (blocked) {
        return {
          error: resultFor(message, "failed", {
            code: "page_blocked",
            message: blocked.blockedBy === "dialog" ? "The page is blocked by a JavaScript dialog" : "The page renderer is unresponsive",
            details: {
              blockedBy: blocked.blockedBy,
              ...(blocked.dialog ? { dialog: blocked.dialog } : {}),
              view,
            },
          }),
        };
      }
      return {
        paneRef: found.pane.ref,
      };
    });

    if ("error" in seam && seam.error) return seam.error;

    const runtime = getBrowserRuntime(seam.paneRef);
    const viewProvider = makeViewProvider(message.target);

    return runtime.queue.enqueueSnapshot({
      onBlockedReply: (blocked) => {
        const view = viewProvider.currentView();
        return resultFor(message, "failed", {
          code: "page_blocked",
          message: blocked.blockedBy === "dialog" ? "The page is blocked by a JavaScript dialog" : "The page renderer is unresponsive",
          details: {
            blockedBy: blocked.blockedBy,
            ...(blocked.dialog ? { dialog: blocked.dialog } : {}),
            ...(view ? { view } : {}),
          },
        });
      },
      run: async () => {
        const found = resolve(store.state, message.target);
        if (!found) {
          return resultFor(message, "failed", { code: "stale_target", message: "The resolved assignment is no longer live" });
        }
        const entry = current(found.pane);
        if (!entry || !isWebViewEntry(entry)) {
          return resultFor(message, "failed", {
            code: "unsupported_content",
            message: "Browser control requires a web-view content entry",
            details: { kind: entry?.kind ?? "empty" },
          });
        }
        const wcInfo = views.webContentsFor(found.pane.ref, entry.entryId);
        const view = views.viewFor(found.pane.ref, entry, found.pane.contentRevision);
        if (!wcInfo || !view) {
          return resultFor(message, "failed", { code: "browser_unavailable", message: "The pane browser process is unavailable" });
        }
        const startEntryId = entry.entryId;
        const startDocumentId = view.documentId;
        const adapter = getOrCreateCdpAdapter(found.pane.ref, wcInfo.contents, wcInfo.unresponsive);
        const refSpace = browserRefSpaces.getOrCreate(paneAssignmentKey, startEntryId);
        try {
          const browser = await adapter.snapshot(refSpace, interactive, viewProvider, startEntryId, startDocumentId);
          return {
            controllerId: message.controllerId,
            requestId: message.requestId,
            state: "committed",
            browser,
          };
        } catch (error) {
          return browserErrorReply(message, error, viewProvider.currentView());
        }
      },
    });
  }

  // Browser acts: register synchronously in inFlight before awaiting windowEdit, check display-side state ONLY on
  // windowEdit, insert pending ledger entry synchronously, enqueue onto per-pane browser queue, and release
  // windowEdit immediately without awaiting CDP/renderer.
  const seamResult = await withInFlightWindowSeam<
    { immediate: Record<string, unknown> } | { responsePromise: Promise<Record<string, unknown>> }
  >(
    inFlight,
    key,
    { target: message.target, fingerprint: signature },
    (op) => windowEdit(windowRef, op),
    async () => {
    const existingLedger = browserLedger.lookup(key, message.target, signature);
    if (existingLedger) {
      return { immediate: existingLedger.conflict ? conflict(message) : existingLedger.result };
    }

    const found = resolve(store.state, message.target);
    if (!found) {
      return { immediate: resultFor(message, "failed", { code: "stale_target", message: "The resolved assignment is no longer live" }) };
    }

    const recordImmediateFailure = (failed: Record<string, unknown>) => {
      browserLedger.set(key, {
        target: message.target,
        paneAssignmentKey,
        fingerprint: signature,
        result: failed,
      });
      return { immediate: failed };
    };

    const entry = current(found.pane);
    if (!entry || !isWebViewEntry(entry)) {
      return recordImmediateFailure(resultFor(message, "failed", {
        code: "unsupported_content",
        message: "Browser control requires a web-view content entry",
        details: { kind: entry?.kind ?? "empty" },
      }));
    }

    let view = views.viewFor(found.pane.ref, entry, found.pane.contentRevision);
    if (!view) {
      await views.presented(found.window.ref);
      view = views.viewFor(found.pane.ref, entry, found.pane.contentRevision);
    }
    if (!view) {
      return recordImmediateFailure(resultFor(message, "failed", {
        code: "browser_unavailable",
        message: "The pane browser process is unavailable",
      }));
    }

    if (view.drawingMode) {
      return recordImmediateFailure(resultFor(message, "failed", {
        code: "drawing_mode",
        message: "Browser acts are refused while the pane is in drawing mode",
        details: { view },
      }));
    }

    const expect = parseBrowserExpect(message.args.expect);
    if (!expect) {
      return recordImmediateFailure(resultFor(message, "failed", {
        code: "invalid_arguments",
        message: "Browser acts require an expect object with browserEpoch, entryId, and documentId",
      }));
    }

    if (
      expect.browserEpoch !== view.browserEpoch ||
      expect.entryId !== view.entryId ||
      expect.documentId !== view.documentId
    ) {
      return recordImmediateFailure(resultFor(message, "failed", {
        code: "stale_view",
        message: "The page view has changed since the last observation",
        details: { view },
      }));
    }

    // Validate static action arguments before accepting onto the per-pane queue.
    if (message.action === "browser.press") {
      try {
        parsePressKey(String(message.args.key ?? ""));
      } catch (error) {
        return recordImmediateFailure(browserErrorReply(message, error));
      }
    }

    const runtime = getBrowserRuntime(found.pane.ref);
    const blocked = currentBlockedState(found.pane.ref, entry.entryId);
    const pendingResult: Record<string, unknown> = {
      controllerId: message.controllerId,
      requestId: message.requestId,
      state: "pending",
      browser: blocked
        ? { view, blockedBy: blocked.blockedBy, ...(blocked.dialog ? { dialog: blocked.dialog } : {}) }
        : { view },
    };

    browserLedger.set(key, {
      target: message.target,
      paneAssignmentKey,
      fingerprint: signature,
      result: pendingResult,
    });

    const viewProvider = makeViewProvider(message.target);
    const paneRef = found.pane.ref;

    const responsePromise = runtime.queue.enqueueAct({
      onBlockedReply: (activeBlock) => {
        const latestView = viewProvider.currentView() ?? view;
        const blockedReply: Record<string, unknown> = {
          controllerId: message.controllerId,
          requestId: message.requestId,
          state: "pending",
          browser: {
            view: latestView,
            blockedBy: activeBlock.blockedBy,
            ...(activeBlock.dialog ? { dialog: activeBlock.dialog } : {}),
          },
        };
        browserLedger.updateResult(key, blockedReply);
        return blockedReply;
      },
      run: async () => {
        const finish = (finalResult: Record<string, unknown>) => {
          browserLedger.updateResult(key, finalResult);
          return finalResult;
        };

        // Re-check display-side state when the act reaches the head of the per-pane queue (e.g. after unblock).
        const live = resolve(store.state, message.target);
        if (!live) {
          return finish(resultFor(message, "failed", {
            code: "stale_target",
            message: "The resolved assignment is no longer live",
          }));
        }
        const liveEntry = current(live.pane);
        if (!liveEntry || !isWebViewEntry(liveEntry)) {
          return finish(resultFor(message, "failed", {
            code: "unsupported_content",
            message: "Browser control requires a web-view content entry",
            details: { kind: liveEntry?.kind ?? "empty" },
          }));
        }
        const liveView = views.viewFor(live.pane.ref, liveEntry, live.pane.contentRevision);
        const wcInfo = views.webContentsFor(live.pane.ref, liveEntry.entryId);
        if (!liveView || !wcInfo) {
          return finish(resultFor(message, "failed", {
            code: "browser_unavailable",
            message: "The pane browser process is unavailable",
          }));
        }
        if (liveView.drawingMode) {
          views.paneNotice(paneRef, "Finish annotation (Done) to navigate");
          return finish(resultFor(message, "failed", {
            code: "drawing_mode",
            message: "Browser acts are refused while the pane is in drawing mode",
            details: { view: liveView },
          }));
        }
        if (
          expect.browserEpoch !== liveView.browserEpoch ||
          expect.entryId !== liveView.entryId ||
          expect.documentId !== liveView.documentId
        ) {
          return finish(resultFor(message, "failed", {
            code: "stale_view",
            message: "The page view has changed since the last observation",
            details: { view: liveView },
          }));
        }

        const adapter = getOrCreateCdpAdapter(paneRef, wcInfo.contents, wcInfo.unresponsive);
        const refSpace = browserRefSpaces.getOrCreate(paneAssignmentKey, liveEntry.entryId);

        try {
          let browserResult;
          switch (message.action) {
            case "browser.click": {
              const target = parseRefTarget(message.args.target) ?? parsePointTarget(message.args.target);
              if (!target) throw new BrowserActionError("invalid_arguments", "click requires a ref or point target");
              browserResult = await adapter.click(refSpace, target, viewProvider, expect);
              break;
            }
            case "browser.type": {
              const target = message.args.target === null ? null : parseRefTarget(message.args.target);
              if (target === undefined) {
                throw new BrowserActionError("invalid_arguments", "type requires a ref target or null");
              }
              if (typeof message.args.text !== "string") {
                throw new BrowserActionError("invalid_arguments", "type requires string text");
              }
              browserResult = await adapter.type(refSpace, target, message.args.text, viewProvider, expect);
              break;
            }
            case "browser.fill": {
              const target = parseRefTarget(message.args.target);
              if (!target || typeof message.args.text !== "string") {
                throw new BrowserActionError("invalid_arguments", "fill requires a ref target and string text");
              }
              browserResult = await adapter.fill(refSpace, target, message.args.text, viewProvider, expect);
              break;
            }
            case "browser.press": {
              const target = message.args.target === null ? null : parseRefTarget(message.args.target);
              if (target === undefined) {
                throw new BrowserActionError("invalid_arguments", "press requires a ref target or null");
              }
              if (typeof message.args.key !== "string") {
                throw new BrowserActionError("invalid_key", "Key expression must be a string", { key: message.args.key });
              }
              browserResult = await adapter.press(refSpace, target, message.args.key, viewProvider, expect);
              break;
            }
            case "browser.scroll": {
              const mode = message.args.mode;
              if (mode !== "by" && mode !== "into_view") {
                throw new BrowserActionError("invalid_arguments", "scroll mode must be 'by' or 'into_view'");
              }
              const target =
                message.args.target === null
                  ? null
                  : parseRefTarget(message.args.target) ?? parsePointTarget(message.args.target);
              if (target === undefined) {
                throw new BrowserActionError("invalid_arguments", "scroll target must be a ref, point, or null");
              }
              const delta = message.args.delta === null ? null : parsePoint(message.args.delta);
              if (delta === undefined) {
                throw new BrowserActionError("invalid_arguments", "scroll delta must be a point or null");
              }
              browserResult = await adapter.scroll(refSpace, target, mode, delta, viewProvider, expect);
              break;
            }
            case "browser.select": {
              const target = parseRefTarget(message.args.target);
              const values = message.args.values;
              if (!target || !Array.isArray(values) || !values.every((v) => typeof v === "string")) {
                throw new BrowserActionError("invalid_arguments", "select requires a ref target and string values");
              }
              browserResult = await adapter.select(refSpace, target, values, viewProvider, expect);
              break;
            }
            case "browser.back":
              browserResult = await adapter.back(viewProvider, expect);
              break;
            case "browser.forward":
              browserResult = await adapter.forward(viewProvider, expect);
              break;
            case "browser.reload":
              browserResult = await adapter.reload(viewProvider, expect);
              break;
            default:
              throw new BrowserActionError("unsupported_action", "Unsupported browser action");
          }

          return finish({
            controllerId: message.controllerId,
            requestId: message.requestId,
            state: "dispatched",
            browser: browserResult,
          });
        } catch (error) {
          if (adapter.notAnswering) {
            return finish({
              controllerId: message.controllerId, requestId: message.requestId, state: "unknown", code: "outcome_unknown",
              message: adapter.notAnswering.message + ". Whether the action took effect is not known",
              details: adapter.notAnswering.details,
            });
          }
          return finish(browserErrorReply(message, error, viewProvider.currentView()));
        }
      },
    });

      return { responsePromise };
    },
  );

  if ("immediate" in seamResult) return seamResult.immediate;
  return seamResult.responsePromise;
}

async function readNative(message: Command) {
  const found = resolve(store.state, message.target);
  if (!found) return resultFor(message, "failed", { code: "stale_target", message: "The resolved assignment is no longer live" });
  const result = { controllerId: message.controllerId, requestId: message.requestId, state: "committed" };
  if (message.action === "native.list") {
    const targets = Object.values(found.pane.targets ?? {}).map(({ spec }) => ({
      appId: spec.appId, kind: spec.kind, launchModes: ["new_instance", "attach_or_launch"],
    }));
    return { ...result, targets };
  }
  const { window, pane } = found;
  const entry = current(pane);
  const active = activeNativeTarget(pane);
  const targetId = message.args.targetId;
  const target = typeof targetId === "string" ? pane.targets?.[targetId] : active;
  if (typeof targetId === "string" && !target) {
    return resultFor(message, "failed", { code: "stale_target_epoch", message: "The registered native target is unavailable" });
  }
  const launchToken = target === active ? target?.launchToken : undefined;
  const status = target?.detachPending ? undefined : appliance.bridge?.nativeStatus(window.ref, pane.ref, launchToken);
  const failed = launchFailed(store.state, launchToken);
  return {
    ...result, entryId: entry?.entryId ?? null, targetId: target?.targetId, targetEpoch: target?.targetEpoch,
    registrationState: target?.registrationState, launchToken: target?.launchToken,
    nativeHost: failed ? "failed" : status?.nativeHost ?? (launchToken ? "pending" : "unavailable"),
    overlayRegions: failed ? "unavailable" : status?.overlayRegions ?? (launchToken ? "pending" : "unavailable"),
    presentationRevision: status?.presentationRevision, focused: status?.focused ?? false,
    accessoryCount: status?.accessoryCount ?? 0,
  };
}

function nativeSpec(value: unknown): NativeSpec {
  const spec = value as Partial<NativeSpec> | undefined;
  if (!spec || (spec.kind !== "native_app" && spec.kind !== "compositor_app") || typeof spec.appId !== "string" ||
      spec.confirmed !== true || !Array.isArray(spec.args) || !spec.args.every((argument) => typeof argument === "string") ||
      (spec.launchMode !== "new_instance" && spec.launchMode !== "attach_or_launch")) {
    throw new EditError("invalid_arguments", "A supported and confirmed native descriptor is required");
  }
  return spec as NativeSpec;
}

function registerNative(pane: Pane, spec: NativeSpec, registrationState: NativeTarget["registrationState"]) {
  const targetEpoch = (pane.targetEpoch ?? 0) + 1;
  pane.targetEpoch = targetEpoch;
  const target = { targetId: randomUUID(), targetEpoch, spec, registrationState };
  pane.targets ??= {};
  pane.targets[target.targetId] = target;
  return target;
}

function launchFailed(state: State, launchToken?: string) {
  return !!launchToken && Object.values(state.receipts).some((receipt) =>
    receipt.nativeIntent?.operationId === launchToken && receipt.code === "native_launch_failed");
}

function stageNative(
  state: State, window: LocalWindow, pane: Pane, target: NativeTarget, receipt: Receipt, restoreReason?: RestoreReason,
) {
  if (launchFailed(state, target.launchToken)) {
    delete target.launchToken;
    delete target.detachPending;
    delete target.release;
    delete target.ownedRoute;
  }
  const reconcileOnly = !!target.launchToken;
  target.launchToken ??= randomUUID();
  let entry = current(pane);
  if (!entry || !("targetId" in entry) || entry.targetId !== target.targetId) {
    entry = { kind: target.spec.kind, targetId: target.targetId, entryId: randomUUID() };
    editHistory(state, pane, entry);
  }
  receipt.entryId = entry.entryId;
  receipt.contentRevision = pane.contentRevision;
  receipt.nativeIntent = {
    windowRef: window.ref, paneRef: pane.ref, entryId: entry.entryId,
    operationId: target.launchToken, target: target.spec, restoreReason, reconcileOnly,
  };
  receipt.fields = {
    targetId: target.targetId, launchToken: target.launchToken, nativeHost: "pending", overlayRegions: "pending",
  };
}

// A close under way was admitted against the inventory when it began. Edits elsewhere since then do
// not undo it; its own window's layout and panes must still match.
function requireTopology(state: State, window: LocalWindow, args: Fields, closeUnderWay = false) {
  if (window.topologyRevision !== args.expectedTopologyRevision || (!closeUnderWay &&
      Object.hasOwn(args, "expectedInventoryRevision") && state.revision !== args.expectedInventoryRevision)) {
    throw new EditError("stale_topology", "The pane layout has changed", {
      topologyRevision: window.topologyRevision, layout: layoutState(state, window),
    });
  }
}

function requirePanes(state: State, window: LocalWindow, affected: Pane[], keys: unknown) {
  const expected = affected.map(({ ref }) => paneKey(state, window, ref));
  const matching = Array.isArray(keys) && keys.length === expected.length &&
    expected.every((pane, index) => pane && pane.paneId === keys[index]?.paneId && pane.paneGeneration === keys[index]?.paneGeneration);
  if (!matching) {
    throw new EditError("stale_topology", "The affected pane identities have changed", {
      topologyRevision: window.topologyRevision, layout: layoutState(state, window),
    });
  }
  return expected as PaneKey[];
}

function topologyFields(state: State, window: LocalWindow, newPanes: Pane[]) {
  const assignment = state.names.find(({ ref }) => ref === window.ref);
  return {
    inventoryRevision: state.revision, topologyRevision: window.topologyRevision,
    window: { ref: window.ref, assignment: assignment ? {
      windowId: assignment.windowId, windowGeneration: assignment.windowGeneration,
    } : null },
    panes: newPanes.map(({ ref }) => ({ ref, assignment: paneKey(state, window, ref) })),
  };
}

function nativeHandoffPanes(state: State, window: LocalWindow, pane: Pane, message: Command, staged?: string, closeUnderWay = false): Pane[] {
  const { action, args } = message;
  const entry = current(pane);
  if (action === "close") {
    requireTopology(state, window, args, closeUnderWay);
    if (args.scope !== "pane" && args.scope !== "window") return [];
    const affected = args.scope === "window" ? panes(window.tree) : [pane];
    requirePanes(state, window, affected, args.affected);
    return affected;
  }
  if (!entry || !("targetId" in entry)) return [];
  if (action === "show") {
    const replacement = makeEntry({ kind: String(args.kind), url: typeof args.url === "string" ? args.url : undefined,
      file: args.file as BlobDescriptor | undefined });
    return !("mediaType" in replacement) || staged ? [pane] : [];
  }
  if (action === "clear" && pane.contentRevision === args.expectedContentRevision) return [pane];
  if (action === "history.move" && pane.contentRevision === args.expectedContentRevision &&
    (args.direction === "back" || args.direction === "forward")) {
    return historyIndex(pane, args.direction === "back" ? -1 : 1) !== pane.index ? [pane] : [];
  }
  if (action === "native.launch") {
    nativeSpec({ kind: "compositor_app", ...args });
    return [pane];
  }
  if (action === "target.apply" && typeof args.targetId === "string" && entry.targetId !== args.targetId &&
    pane.targets?.[args.targetId]?.targetEpoch === args.targetEpoch) return [pane];
  return [];
}

async function commitCommand(message: Command, key: string, signature: string, staged?: string, detachFailure?: EditError) {
  const { controllerId, requestId, target, action, args } = message;
  const state = structuredClone(store.state);
  const releases = state.receipts[key]?.nativeClose ? state.receipts[key].nativeCloseReleases : undefined;
  if (detachFailure instanceof NativeHandoffRefused) detachFailure.clearPending(state);
  if (detachFailure instanceof NativeReleaseStopped && state.receipts[key]?.nativeClose && detachFailure.releasing(state)) {
    // The close stays pending while any of its bindings is releasing. A status request or a restart resumes it.
    await store.save(state);
    throw detachFailure;
  }
  const found = resolve(state, target);
  const receipt: Receipt = { controllerId, requestId, target, action, fingerprint: signature, state: "committed" };
  if (!found) {
    receipt.state = "failed";
    receipt.code = "stale_target";
    receipt.message = "The resolved assignment is no longer live";
  } else {
    const { pane, window } = found;
    receipt.paneRef = pane.ref;
    try {
      if (detachFailure) throw detachFailure;
      if (drawingBlocksCommand(message, pane)) {
        views.paneNotice(pane.ref, "Finish annotation (Done) to navigate");
        throw new EditError("annotation_mode_active", "Finish annotation (Done) to navigate");
      }
      switch (action) {
        case "target.register": {
          if (args.expectedTargetEpoch !== (pane.targetEpoch ?? null)) {
            throw new EditError("stale_target_epoch", "The registered native targets have changed", { targetEpoch: pane.targetEpoch });
          }
          const registrationState = args.registrationState;
          if (registrationState !== "before_attach" && registrationState !== "attached") {
            throw new EditError("invalid_arguments", "Invalid native registration state");
          }
          const target = registerNative(pane, nativeSpec(args.spec), registrationState);
          receipt.fields = { targetId: target.targetId, targetEpoch: target.targetEpoch, registrationState };
          break;
        }
        case "native.launch": {
          const target = registerNative(pane, nativeSpec({ kind: "compositor_app", ...args }), "before_attach");
          stageNative(state, window, pane, target, receipt);
          break;
        }
        case "target.apply": {
          const target = typeof args.targetId === "string" ? pane.targets?.[args.targetId] : undefined;
          if (!target || target.targetEpoch !== args.targetEpoch) throw new EditError("stale_target_epoch", "The native target is no longer current");
          stageNative(state, window, pane, target, receipt, args.restoreReason as RestoreReason);
          break;
        }
        case "show": {
          const entry = makeEntry({
            kind: String(args.kind), url: typeof args.url === "string" ? args.url : undefined,
            file: args.file as BlobDescriptor | undefined,
            sourcePath: typeof args.sourcePath === "string" ? args.sourcePath : undefined,
          });
          if ("mediaType" in entry) {
            if (!staged) throw new EditError("transfer_interrupted", "Complete file bytes are unavailable");
            await store.adoptAsset(entry.entryId, staged);
          }
          const name = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;
          const friendlyChatName = name(args.friendlyChatName);
          const providerName = name(args.providerName);
          const conversationRef = typeof args.conversationRef === "string" ? args.conversationRef : undefined;
          entry.provenance = { controllerId, requestId, ...(conversationRef !== undefined ? { conversationRef } : {}), ...(friendlyChatName !== undefined ? { friendlyChatName } : {}),
            ...(providerName !== undefined ? { providerName } : {}) };
          editHistory(state, pane, entry);
          Object.assign(receipt, contentFields(pane));
          break;
        }
        case "open": {
          if (state.revision !== args.expectedInventoryRevision) {
            throw new EditError("stale_topology", "The display inventory has changed", {
              topologyRevision: window.topologyRevision, layout: layoutState(state, window),
            });
          }
          changeInventory(state);
          const newWindow = createWindow(state);
          receipt.fields = topologyFields(state, newWindow, panes(newWindow.tree));
          break;
        }
        case "split": {
          requireTopology(state, window, args);
          const { direction, count } = args;
          if ((direction !== "horizontal" && direction !== "vertical") || typeof count !== "number" ||
              !Number.isSafeInteger(count) || count < 2) throw new EditError("invalid_arguments", "Invalid split direction or count");
          const previous = new Set(panes(window.tree).map(({ ref }) => ref));
          window.tree = split(state, window.tree, pane.ref, direction, count);
          window.topologyRevision++;
          changeInventory(state);
          const added = panes(window.tree).filter(({ ref }) => ref === pane.ref || !previous.has(ref));
          receipt.fields = topologyFields(state, window, added);
          break;
        }
        case "resize": {
          requireTopology(state, window, args);
          const node = nearestSplit(window.tree, pane.ref);
          const weights = args.weights;
          if (!node || node.splitId !== args.splitId || !Array.isArray(weights) ||
              weights.length !== node.children.length || weights.some((weight) => !Number.isFinite(weight) || weight <= 0)) {
            throw new EditError("invalid_arguments", "Invalid split or weights");
          }
          requirePanes(state, window, panes(node), args.children);
          node.weights = weights;
          window.topologyRevision++;
          changeInventory(state);
          receipt.fields = { topologyRevision: window.topologyRevision, layout: layoutState(state, window) };
          break;
        }
        case "rename": {
          requireTopology(state, window, args);
          if (typeof args.name !== "string" && args.name !== null) throw new EditError("invalid_arguments", "Invalid pane title");
          pane.name = args.name;
          window.topologyRevision++;
          changeInventory(state);
          receipt.fields = { topologyRevision: window.topologyRevision, name: pane.name };
          break;
        }
        case "close": {
          requireTopology(state, window, args, !!state.receipts[key]?.nativeClose);
          if (args.scope !== "pane" && args.scope !== "window") throw new EditError("invalid_arguments", "Invalid close scope");
          const closed = requirePanes(state, window, args.scope === "window" ? panes(window.tree) : [pane], args.affected);
          if (args.scope === "window") {
            window.topologyRevision++;
            closeWindow(state, window);
          } else {
            const before = window.topologyRevision;
            closePane(state, window, pane);
            if (window.topologyRevision === before) window.topologyRevision++;
          }
          finishClosedWork(state);
          receipt.fields = { inventoryRevision: state.revision, topologyRevision: window.topologyRevision, closed };
          break;
        }
        case "history.move":
        case "clear":
          if (pane.contentRevision !== args.expectedContentRevision) {
            throw new EditError("stale_content", "The pane content has changed", contentFields(pane));
          }
          if (action === "clear") editHistory(state, pane);
          else {
            if (args.direction !== "back" && args.direction !== "forward") throw new EditError("invalid_arguments", "Invalid history direction");
            editHistory(state, pane, undefined, args.direction === "back" ? -1 : 1);
          }
          Object.assign(receipt, contentFields(pane));
          break;
        case "annotations.remove": {
          const frameId = args.frameId;
          const ids = args.strokeIds;
          if (typeof frameId !== "string" || !Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
            throw new EditError("invalid_arguments", "Invalid annotation frame or stroke IDs");
          }
          const drawing = Object.values(pane.drawings ?? {}).find(({ frame }) => frame.frameId === frameId);
          if (!drawing) throw new EditError("annotation_not_found", "The annotation frame is unavailable");
          const requested = new Set(ids);
          const removedStrokeIds = drawing.frame.strokes.filter(({ strokeId }) => requested.has(strokeId)).map(({ strokeId }) => strokeId);
          drawing.frame.strokes = drawing.frame.strokes.filter(({ strokeId }) => !requested.has(strokeId));
          receipt.fields = { frameId, removedStrokeIds };
          break;
        }
        case "capture": {
          receipt.includeDrawings = args.includeDrawings === true;
          receipt.entryId = current(pane)?.entryId ?? null;
          if (receipt.entryId !== args.entryId) throw new EditError("stale_content", "The requested entry is no longer current", contentFields(pane));
          try {
            await views.presented(window.ref);
            receipt.captureReservation = views.reserveCapture(pane.ref, receipt.entryId);
          } catch (error) {
            throw new EditError("capture_unavailable", String(error));
          }
          receipt.state = "pending";
          break;
        }
      }
    } catch (error) {
      receipt.state = "failed";
      receipt.code = error instanceof EditError ? error.code : "save_failed";
      receipt.message = error instanceof Error ? error.message : String(error);
      if (error instanceof EditError && error.details) receipt.fields = { details: error.details };
      else receipt.stage = receipt.code === "capture_unavailable" ? "capture" : "save";
    }
  }
  if (receipt.state === "failed" && releases) returnUnsent(state, releases);
  state.receipts[key] = receipt;
  await store.save(state);
  refresh();
  if (receipt.action === "capture" && receipt.state === "pending") void finishCapture(key, receipt);
  if (receipt.nativeIntent) {
    const intent = receipt.nativeIntent;
    void windowEdit(intent.windowRef, () => finishNative(key, intent));
  }
  return receipt;
}

async function finishNative(key: string, intent: NativeIntent) {
  const bridge = appliance.bridge;
  if (!bridge) return;
  let observation: Fields;
  let failure: string | undefined;
  try {
    await views.presented(intent.windowRef);
    const outcome = await bridge.setNativeTarget(intent);
    observation = { nativeHost: outcome.nativeHost, overlayRegions: outcome.overlayRegions };
    if (outcome.status === "failed") failure = outcome.message ?? "Native target could not launch";
    if (outcome.status === "unknown") observation.message = outcome.message ?? "Native launch outcome is unknown";
  } catch (error) {
    observation = { nativeHost: "unavailable", overlayRegions: "unavailable", message: String(error) };
    // Nothing is thrown once the launch has been sent.
    if (!intent.reconcileOnly) observation.message = failure = `The program was not launched: ${(error as Error).message}`;
  }
  await store.order(async () => {
    const state = structuredClone(store.state);
    const receipt = state.receipts[key];
    if (!receipt?.nativeIntent || receipt.nativeIntent.operationId !== intent.operationId) return;
    Object.assign(receipt.fields!, observation);
    if (failure) Object.assign(receipt, { state: "failed", code: "native_launch_failed", stage: "launch", message: failure });
    await store.save(state);
  }).catch((error) => views.setError("Could not save native receipt · " + String(error)));
}

async function finishCapture(key: string, receipt: Receipt, restored = false) {
  let update: Partial<Receipt>;
  try {
    if (restored || !receipt.captureReservation) throw new Error("The original capture frame is unavailable after relaunch");
    const image = await views.capture(receipt.paneRef!, receipt.entryId ?? null, receipt.includeDrawings, receipt.captureReservation);
    const asset = randomUUID();
    await store.writeAsset(asset, image.bytes);
    update = {
      state: "displayed", presentationRevision: image.presentationRevision,
      capture: {
        asset, width: image.width, height: image.height, viewport: image.viewport, composition: image.composition,
        blob: { mediaType: "image/png", byteLength: String(image.bytes.length), sha256: createHash("sha256").update(image.bytes).digest("hex") },
        ...(image.browserView ? { browser: { view: image.browserView } } : {}),
      },
    };
  } catch (error) {
    update = error instanceof ApplianceCaptureError && error.code === "superseded" ?
      { state: "superseded", message: error.message } :
      { state: "failed", code: "capture_unavailable", stage: "capture", message: String(error) };
  }
  await store.order(async () => {
    const state = structuredClone(store.state);
    if (state.receipts[key]?.state !== "pending") return;
    Object.assign(state.receipts[key], update);
    await store.save(state);
  }).catch((error) => views.setError("Could not save capture receipt · " + String(error)));
}

function handleAssets() {
  const packaged = new Set(["notes.html", "notes.js", "notes.css","chrome.html", "chrome.css", "chrome.js", "label.css", "label.js", "empty.html", "pdf.html", "pdf.js",
    "content.html", "content.js", "content.css", "overlay.html", "overlay.css", "overlay.js"]);
  const mime: Record<string, string> = { html: "text/html", css: "text/css", js: "text/javascript", mjs: "text/javascript", wasm: "application/wasm" };
  protocol.handle("surf-view", async (request) => {
    const path = new URL(request.url).pathname.slice(1);
    try {
      if (/^assets\/[0-9a-f-]+$/.test(path)) {
        const id = path.slice(7);
        const entry = store.state.windows.flatMap(({ tree }) => panes(tree))
          .flatMap(({ history }) => history).find(({ entryId }) => entryId === id);
        if (!entry || !("mediaType" in entry)) return new Response("Saved file unavailable", { status: 404 });
        return new Response(Uint8Array.from(await readFile(store.assetPath(id))), {
          headers: { "content-type": entry.mediaType },
        });
      }
      let file;
      if (packaged.has(path) || (/^(pdfjs|fonts|cmaps|wasm)\/[\w.-]+$/.test(path) && !path.endsWith("/.."))) {
        file = join(__dirname, "viewer", path);
      } else {
        return new Response("Viewer resource unavailable", { status: 404 });
      }
      return new Response(Uint8Array.from(await readFile(file)), {
        headers: { "content-type": mime[file.split(".").at(-1)!] ?? "application/octet-stream" },
      });
    } catch {
      return new Response("Viewer resource unavailable", { status: 404 });
    }
  });
}

app.on("window-all-closed", () => {
  // Retired windows leave their installation reachable for confirmation and status.
});
app.on("activate", () => {
  if (!store) return;
  if (store.state.windows.length) {
    views.focus();
    fleet?.resume();
  } else {
    void localEdit({ action: "open", windowRef: "" }).catch((error) => views.setError(String(error)));
  }
});
app.on("before-quit", () => {
  quitting = true;
  // Stopping a service signals every process of the app at once. The GPU
  // process is then gone before this one has quit, and Chromium would count
  // the failed relaunches and abort with "GPU process isn't usable".
  app.commandLine.appendSwitch("disable-gpu-process-crash-limit");
  if (views) views.quitting = true;
  fleet?.stop();
});

async function start() {
  await app.whenReady();
  const diagnosticLog = process.env.SURF_ACE_CLIENT_DIAGNOSTIC_LOG;
  if (diagnosticLog) await appendFile(diagnosticLog, JSON.stringify({
    event: "app_launch", version: app.getVersion(), commit: SURF_ACE_COMMIT,
  }) + "\n").catch((error) => console.error("App launch diagnostic:", String(error)));
  store = await Store.restore(root);
  // A window opened after the quit would keep the app running.
  if (quitting) return;
  appliance = configuredAppliance();
  handleAssets();
  annotations = new AnnotationDelivery(
    () => store.state.annotations,
    (edit) => store.order(async () => {
      const state = structuredClone(store.state);
      edit(state.annotations);
      await store.save(state);
      views.redraw();
    }),
    (error) => views.setError(error instanceof AnnotationRecordRejected ?
      "Annotation saved locally · Delivery gap" : "Annotation delivery pending · " + String(error)),
  );
  notes = new NotesDelivery(
    () => store.state.notes ?? emptyNotes(),
    edit => store.order(async () => {
      const state = structuredClone(store.state);
      edit(state.notes ??= emptyNotes());
      await store.save(state);
      views.redraw();
      composer?.refresh();
    }),
  );
  composer = new NotesComposer(store, (windowRef, paneRef) => views.captureNote(windowRef, paneRef), () => {
    notes.wake(); views.redraw();
  }, draft => views.noteViewChanged(draft));
  views = new Views(() => store.state, localEdit, commitDrawing, appliance, (event) => {
    void store.order(async () => {
      const state = structuredClone(store.state);
      let changed = false;
      for (const receipt of Object.values(state.receipts)) {
        if (receipt.action !== "show" || receipt.paneRef !== event.paneRef || receipt.entryId !== event.entryId ||
            receipt.state === "superseded") continue;
        if (receipt.presentationRevision !== undefined && event.presentationRevision < receipt.presentationRevision) continue;
        if (receipt.state === "displayed" && event.presentationRevision === receipt.presentationRevision && event.phase !== "displayed") continue;
        receipt.state = event.phase;
        receipt.presentationRevision = event.presentationRevision;
        receipt.message = event.message;
        receipt.stage = event.stage;
        receipt.code = event.phase === "failed" ? "viewer_failed" : undefined;
        changed = true;
      }
      if (changed) await store.save(state);
    }).catch((error) => views.setError("Could not save viewer receipt · " + String(error)));
  });

  views.notesViewChanged = () => composer.refresh();

  if (isBrowserControlEnabled()) {
    views.setBrowserLifecycleHooks({
      onDocumentNavigate: (contents, _paneRef, documentId) => {
        adapterByWebContents.get(contents)?.adapter.onMainDocumentNavigated(documentId);
      },
      onUnresponsiveChange: (contents, paneRef, unresponsive) => {
        const entry = adapterByWebContents.get(contents);
        if (entry) {
          entry.adapter.setUnresponsive(unresponsive);
        } else {
          const runtime = browserRuntimes.get(paneRef);
          if (runtime) runtime.queue.setBlocked(unresponsive ? { blockedBy: "unresponsive" } : undefined);
        }
      },
      onWebContentsDisposed: (contents, paneRef) => {
        const entry = adapterByWebContents.get(contents);
        if (entry) {
          entry.adapter.discard();
          adapterByWebContents.delete(contents);
        }
        const assignmentKey = paneAssignmentKeyForPaneRef(store.state, paneRef);
        if (assignmentKey) {
          browserRefSpaces.replaceDocumentsForPane(assignmentKey);
        }
        browserRuntimes.get(paneRef)?.queue.setBlocked(undefined);
      },
    });
  }

  const menu = Menu.buildFromTemplate([
    { label: "Surf Ace", submenu: [
      { label: "New Window", accelerator: "CommandOrControl+N", click: () => {
        void localEdit({ action: "open", windowRef: "" }).catch((error) => views.setError(String(error)));
      } },
      { role: "quit" },
    ] },
    { label: "Notes", submenu: [
      { label: "Blank sheet", click: () => { void composer.open("blankNote", "", "").catch(error => views.setError(String(error))); } },
      { label: "Recent notes and private drafts", click: () => { void composer.open("recentNotes", "", "").catch(error => views.setError(String(error))); } },
    ] },
    { role: "editMenu" },
  ]);
  Menu.setApplicationMenu(menu);
  const moveTo = app.commandLine.getSwitchValue("move-to");
  const expectedFleet = app.commandLine.getSwitchValue("expect-fleet");
  fleet = new Fleet(store, process.env.SURF_ACE_URL, {
    version: app.getVersion(), commit: SURF_ACE_COMMIT,
    platform: process.platform === "darwin" ? "macos" : process.platform,
  }, { actions: availableActions(), contentKinds, annotations: ["append"], binaryParts: true }, {
    command, status: (status) => views.setStatus(status), present: () => views.present(),
    trustBadges: (presenting) => views.trustBadges(presenting),
    annotations: (session) => annotations.setSession(session),
    notes: session => { notes.setSession(session); views.setNotesConnected(!!session); }, notesChanged: () => notes.wake(), notesSaved: () => annotations.wake(), onAssignment: () => {
      pruneBrowserState(store.state);
      annotations.wake();
    },
  }, moveTo && expectedFleet ? { url: new URL(moveTo).href, fleetId: expectedFleet } : undefined);
  await views.present();
  if (quitting) return;
  if (moveTo && !expectedFleet) views.setError("A deliberate fleet move requires the expected fleet ID");
  // A pending close owns the release work in its window, so its window is not recovered separately.
  const remoteCloses = new Set(Object.values(store.state.receipts).flatMap((receipt) => {
    const ref = closeWindowRef(receipt);
    return ref ? [ref] : [];
  }));
  if (appliance.bridge) {
    for (const window of store.state.windows) {
      const { ref, localNativeClose } = window;
      const leaves = panes(window.tree);
      if (localNativeClose) {
        const edit = savedLocalNativeClose(window);
        if (edit) void localEdit(edit).catch((error) => { if (!views.quitting) views.setError(String(error)); });
      } else if (!remoteCloses.has(ref)) {
        const releasing = leaves.filter((pane) => activeNativeTarget(pane)?.detachPending);
        if (releasing.length) void windowEdit(ref, async () => {
          try {
            await detachNative(ref, releasing);
          } catch (error) {
            if (!views.quitting && error instanceof NativeHandoffRefused) await store.order(async () => {
              const state = structuredClone(store.state);
              error.clearPending(state);
              await store.save(state);
            });
            throw error;
          }
        }).catch((error) => { if (!views.quitting) views.setError(String(error)); });
      }
    }
  }
  for (const [key, receipt] of Object.entries(store.state.receipts)) {
    if (receipt.action === "capture" && receipt.state === "pending") await finishCapture(key, receipt, true);
    if (receipt.nativeClose) resumeNativeClose(key, receipt);
    if (receipt.nativeIntent && receipt.state !== "failed") {
      const { nativeIntent } = receipt;
      const pane = locate(store.state, nativeIntent.windowRef, nativeIntent.paneRef)?.pane;
      const active = pane && activeNativeTarget(pane);
      if (pane && active?.launchToken === nativeIntent.operationId && !active.detachPending &&
          current(pane)?.entryId === nativeIntent.entryId) {
        void finishNative(key, { ...nativeIntent, reconcileOnly: true });
      }
    }
  }
  await migrateLocalNotes().catch(error => views.setError("Notes migration pending · " + String(error)));
  fleet.start();
  powerMonitor.on("resume", () => fleet.resume());
  process.on("SIGTERM", () => app.quit());
}

if (app.requestSingleInstanceLock()) {
  void start().catch((error: unknown) => {
    // The quit has taken the window from under the startup.
    if (quitting) return;
    console.error(error);
    app.exit(1);
  });
} else {
  app.quit();
}
