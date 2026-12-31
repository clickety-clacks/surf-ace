import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { BrowserWindow, ImageView, ipcMain, Menu, nativeImage, shell, type NativeImage, type WebContents, type Rectangle, screen, View, WebContentsView } from "electron";
import { current, panes, windowViewId, type CaptureReservation, type Entry, type PresentingSession, type State, type Tree, type LocalWindow, type Viewport } from "./model.js";
import { restoreWindowPlacement } from "./window-placement.js";
import { noteStatus } from "./notes/outbox.js";
import { deliveryState, type CompletedAnnotationFrame } from "./annotations/outbox.js";
import type { ProductAppliance, PresentationSnapshot } from "./appliance-host.js";
import type { RendererFrame } from "./appliance/index.js";
import { isBrowserControlEnabled, type BrowserView, type Composition } from "@surf-ace/protocol/outbound";
import { browserContentScaleScript } from "./renderer/browser-content-scale.js";

export const WEB_VIEW_CONTENT_KINDS = new Set<string>([
  "url", "html", "markdown", "image", "video", "canvas", "terminal",
]);

export function isWebViewEntry(entry?: Entry): boolean {
  return !!entry && WEB_VIEW_CONTENT_KINDS.has(entry.kind);
}

export type LocalEdit =
  { action: "open" | "closeWindow"; windowRef: string } |
  { action: "place"; windowRef: string; bounds: Rectangle } |
  { action: "split"; windowRef: string; paneRef: string; direction?: "horizontal" | "vertical" } |
  { action: "resize"; windowRef: string; paneRef: string; splitId: string; weights: number[] } |
  { action: "scale"; windowRef: string; paneRef: string; scale: number } |
  { action: "newNote" | "blankNote" | "recentNotes" | "paneNotes" | "sendNote" | "retryNotes" | "close" | "back" | "forward" | "reload" | "pdf" | "clear"; windowRef: string; paneRef: string } |
  { action: "url"; windowRef: string; paneRef: string; url: string };

const origin = "surf-view://app";
const spacing = 4;
// Gap between a floating overlay and the pane edge it is anchored to.
const overlayInset = 8;
const minimizedControlsInset = 22;
// The width the open controls wrap into: the pane, less the window letter and pane number beside them in its
// bottom-right corner. A notice above them moves clear of the controls instead.
const controlsRoom = (label: { mark?: { width: number } } | undefined, rect: Rectangle) =>
  Math.max(0, rect.width - 2 * overlayInset - (label?.mark?.width ? label.mark.width + overlayInset : 0));
// The gap between the notice and the window letter and pane number (label.css).
const noticeGap = 4;
// Content scale steps (the pane controls' Font Size popover and Cmd/Ctrl +, -, 0).
const scaleStep = 0.1;
const scaleMin = 0.5;
const scaleMax = 2.25;
const scalableKinds = new Set(["url", "html", "image", "markdown", "pdf", "terminal"]);
type OverlayAction = "newNote" | "blankNote" | "recentNotes" | "paneNotes" | "send" | "retryNotes" | "back" | "forward" | "reload" | "draw" | "popOut" | "restore" | "fontSize" | "smaller" | "larger" | "actualSize" |
  "browserBack" | "browserForward" | "browserReload";
type ScaleAction = "smaller" | "larger" | "actualSize";

function nextScale(scale: number, action: ScaleAction) {
  if (action === "actualSize") return 1;
  const step = action === "larger" ? scaleStep : -scaleStep;
  return Math.min(scaleMax, Math.max(scaleMin, Math.round((scale + step) * 10) / 10));
}

// Run in a pane's page: the viewer pages scale their own content; other pages are zoomed.
const scalePage = (scale: number) => {
  const page = window as unknown as { surfAceScale?: (scale: number) => void };
  if (page.surfAceScale) return page.surfAceScale(scale);
  const root = document.documentElement;
  if (scale !== 1) {
    root.style.setProperty("zoom", String(scale), "important");
    root.dataset.surfAceZoom = "";
  } else if (root.dataset.surfAceZoom !== undefined) {
    root.style.removeProperty("zoom");
    delete root.dataset.surfAceZoom;
  }
};

// Cmd (macOS) or Ctrl with +, - or 0, as in a browser.
function scaleShortcut(input: Electron.Input): ScaleAction | undefined {
  const modifier = process.platform === "darwin" ? input.meta : input.control;
  if (input.type !== "keyDown" || !modifier || input.alt) return;
  if (input.key === "+" || input.key === "=") return "larger";
  if (input.shift) return;
  if (input.key === "-") return "smaller";
  if (input.key === "0") return "actualSize";
}
const drawingIdleMs = 8_000;
const drawingMaxIntervalMs = 30_000;
// Only time tells a slow page from one that never finishes. Thirty seconds is the wait
// browser automation tools commonly allow a page.
const pageLimitMs = 30_000;
// A window draws its own frame in milliseconds, or never while the compositor is stopped.
const windowLimitMs = 10_000;
// Run in a page: settles once the page has painted content of its own.
const firstPaint = `new Promise(resolve => {
  if (performance.getEntriesByType('paint').length) return resolve();
  const observer = new PerformanceObserver(() => { observer.disconnect(); resolve(); });
  observer.observe({type:'paint',buffered:true});
})`;

function within<T>(work: Promise<T>, limitMs: number, message: string) {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), limitMs);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

type PdfPaint = {
  key: string;
  requested: boolean;
  observing: boolean;
  failed: boolean;
  next: PromiseWithResolvers<void>;
  closed: PromiseWithResolvers<void>;
};

type Leaf = { ref: string; rect: Rectangle };
type Divider = {
  splitId: string; paneRef: string; index: number; direction: "horizontal" | "vertical";
  rect: Rectangle; extent: number; weights: number[];
};

function layout(tree: Tree, rect: Rectangle, leaves: Leaf[], dividers: Divider[]) {
  if ("ref" in tree) {
    leaves.push({ ref: tree.ref, rect });
    return;
  }
  const horizontal = tree.direction === "horizontal";
  const extent = Math.max(0, (horizontal ? rect.width : rect.height) - spacing * (tree.children.length - 1));
  const total = tree.weights.reduce((a, b) => a + b, 0);
  let weight = 0;
  let end = 0;
  for (const [index, child] of tree.children.entries()) {
    const start = end;
    weight += tree.weights[index];
    end = index + 1 === tree.children.length ? extent : Math.round(extent * weight / total);
    const offset = start + spacing * index;
    const size = Math.max(0, end - start);
    layout(child, horizontal ? { ...rect, x: rect.x + offset, width: size } :
      { ...rect, y: rect.y + offset, height: size }, leaves, dividers);
    if (index + 1 === tree.children.length) continue;
    const boundary = offset + size;
    dividers.push({
      splitId: tree.splitId, paneRef: panes(child)[0].ref, index, direction: tree.direction, extent, weights: tree.weights,
      rect: horizontal ? { ...rect, x: rect.x + boundary, width: spacing } :
        { ...rect, y: rect.y + boundary, height: spacing },
    });
  }
}

type PaneView = {
  id: string;
  ref: string;
  view: WebContentsView;
  entry?: Entry;
  epoch: number;
  documentId: string;
  unresponsive: boolean;
  ready: Promise<void>;
  phase: "loading" | "loaded" | "displayed" | "failed";
  message?: string;
  // A notice about a local action on this pane; it lasts until the pane shows other content.
  notice?: string;
  observing: boolean;
  pdfPaint?: PdfPaint;
  selection: string;
  scrollOffset: { x: number; y: number };
  scale: number;
  scaleRevision: number;
  rendererFrame?: RendererFrame & { revision: number };
};
// The pane controls: a transparent page sized to what it shows, so the rest of
// the pane stays content and stays interactive.
type Overlay = {
  view: WebContentsView;
  ready: Promise<void>;
  size: { width: number; height: number; minimized: boolean };
  sent?: string;
  latest?: string;
  queue: Promise<void>;
  bounds?: Rectangle;
};
// The window and pane label: a picture laid out by the window's own page.
// mark is the window letter and pane number alone; noticeLift raises the notice above them clear of the controls.
type Label = { view: ImageView; size: { width: number; height: number }; mark?: { width: number; height: number }; notice?: number; noticeLift: number;
  image?: string; bounds?: Rectangle };
type LabelPicture = { ref: string; width: number; height: number; mark: { width: number; height: number }; notice: number; scale: number;
  image: string };
// Floating, chrome-free pane overlays (DESIGN.md 15.1, 15.3, 15.7): the
// bottom-right identity mark and the bottom-center control pills.
type PaneOverlays = { label: Label; controls: Overlay; minimized: boolean };
type Frame = {
  id: string;
  ref: string;
  incarnation: string;
  window: BrowserWindow;
  projectedKey?: string;
  changed: PromiseWithResolvers<void>;
  closed: PromiseWithResolvers<void>;
  presentationRevision: number;
  geometryKey: string;
  popOut?: string;
  // The pane whose Font Size popover is open; one at a time.
  fontSize?: string;
  // The pane the keyboard last acted on, for shortcuts typed outside any pane's content.
  keyboard?: string;
  panes: Map<string, PaneView>;
  overlays: Map<string, PaneOverlays>;
  labels: View;
  labelled: number;
  ready: Promise<void>;
};
type ViewEvent = {
  paneRef: string; entryId: string; presentationRevision: number;
  phase: "loading" | "loaded" | "displayed" | "failed"; message?: string; stage?: "load" | "paint";
};
type Strokes = CompletedAnnotationFrame["strokes"];
type DrawingDraft = {
  windowId: string;
  frame: CompletedAnnotationFrame;
  composition?: Composition;
  initialStrokes: Strokes;
  pending: Strokes;
  lastFlush: number;
  lastStroke: number;
  timer?: ReturnType<typeof setTimeout>;
  flushing?: Promise<void>;
  closing: boolean;
};

// One update of every window: `given` once each window holds it, and by then `drawn` has, under each
// window's ref, a promise kept once that window has drawn it.
type Paint = { given: Promise<void>; drawn: Map<string, Promise<void>> };

export type BrowserLifecycleHooks = {
  onDocumentNavigate?: (contents: WebContents, paneRef: string, documentId: string) => void;
  onUnresponsiveChange?: (contents: WebContents, paneRef: string, unresponsive: boolean) => void;
  onWebContentsDisposed?: (contents: WebContents, paneRef: string) => void;
};

export class Views {
  private notesConnected = false;
  setNotesConnected(connected: boolean) { this.notesConnected = connected; this.redraw(); }
  readonly browserEpoch = randomUUID();
  private documentCounter = 0;
  private frames = new Map<string, Frame>();
  private status = "Looking for fleet";
  private error = "";
  private updateNumber = 0;
  private painting: Paint = { given: Promise.resolve(), drawn: new Map() };
  private lastTrace = "";
  private presenting?: PresentingSession;
  private badgesConfirmed = false;
  private drawings = new Map<string, DrawingDraft>();
  private drawingStarts = new Set<string>();
  private browserHooks?: BrowserLifecycleHooks;
  quitting = false;

  constructor(
    private state: () => State,
    private local: (edit: LocalEdit) => Promise<void>,
    private commitDrawing: (windowId: string, paneId: string, frame: CompletedAnnotationFrame, done: boolean, delta: Strokes, send?: boolean) => Promise<void>,
    private appliance: { configured: boolean; bridge?: ProductAppliance },
    private observation: (event: ViewEvent) => void,
  ) {
    this.appliance.bridge?.subscribe((event) => {
      const frame = this.frameForRef(event.windowRef);
      if (frame?.incarnation === event.windowIncarnation && event.message) this.setError(event.message);
    });
    ipcMain.handle("surf-ace-local-edit", async (event, edit: LocalEdit) => {
      const frame = this.frames.get(edit.windowRef);
      if (frame?.window.webContents !== event.sender) return;
      const local = this.localWindow(frame.id);
      if (!local) return;
      if ("paneRef" in edit && typeof edit.paneRef === "string") {
        const pane = panes(local.tree).find(({ blankEntryId }) => blankEntryId === edit.paneRef);
        if (!pane) return;
        await this.local({ ...edit, windowRef: local.ref, paneRef: pane.ref }).catch((error) => this.setError(String(error)));
      } else {
        await this.local({ ...edit, windowRef: local.ref }).catch((error) => this.setError(String(error)));
      }
    });
    ipcMain.handle("surf-ace-drawing", async (event, input: {
      action: "begin" | "stroke" | "done" | "send" | "cancel"; windowRef: string; paneRef: string; strokes?: CompletedAnnotationFrame["strokes"];
    }) => {
      const frame = this.frames.get(input.windowRef);
      if (frame?.window.webContents !== event.sender) return false;
      // The pane drawn on last has the window's keyboard.
      if (input.action === "begin" || input.action === "stroke") frame.keyboard = input.paneRef;
      try {
        if (input.action === "begin") {
          this.drawingStarts.add(input.paneRef);
          try { return await this.beginDrawing(frame, input.paneRef); }
          finally { this.drawingStarts.delete(input.paneRef); }
        }
        const draft = this.drawings.get(input.paneRef);
        if (!draft || draft.windowId !== frame.id || draft.closing) return false;
        if (input.action === "stroke") {
          draft.pending.push(...input.strokes ?? []);
          draft.lastStroke = Date.now();
          draft.lastFlush ||= draft.lastStroke;
          this.armDrawingFlush(frame.id, input.paneRef, draft);
          return true;
        }
        if (input.action === "done" || input.action === "send") {
          draft.closing = true;
          clearTimeout(draft.timer);
          try {
            // A settled failed flush leaves its exact prefix pending. Done
            // stages that prefix and the rest with the frame in one write.
            await draft.flushing;
            const strokes = input.strokes ?? [];
            if (strokes.length) {
              const prepared = await frame.window.webContents.executeJavaScript(
                `prepareDrawingImages(${JSON.stringify({ ...draft.frame, strokes })})`);
              await this.commitDrawing(frame.id, input.paneRef, {
                ...draft.frame, image: prepared.image, markedPreview: prepared.markedPreview,
                viewport: { ...draft.frame.viewport, scale: prepared.scale },
                strokes, updatedAt: Date.now(),
              }, true, draft.pending, input.action === "send");
            }
          } catch (error) {
            draft.closing = false;
            throw error;
          }
        }
        this.dropDrawing(input.paneRef);
        this.redraw();
        [...frame.panes.values()].find(({ id }) => id === input.paneRef)?.view.webContents.focus();
        return true;
      } catch (error) {
        this.setError(String(error));
        return false;
      }
    });
    ipcMain.on("surf-ace-overlay-size", (event, { width, height, minimized }: Overlay["size"]) => {
      const found = this.overlayFor(event.sender);
      if (!found) return;
      found.overlays.controls.size = { width: Math.ceil(width), height: Math.ceil(height), minimized };
      this.redraw();
    });
    ipcMain.on("surf-ace-overlay-action", (event, action: OverlayAction) => {
      const found = this.overlayFor(event.sender);
      if (!found) return;
      const { frame, id, overlays } = found;
      const pane = [...frame.panes.values()].find((candidate) => candidate.id === id);
      const local = this.localWindow(frame.id);
      if (!pane || !local) return;
      frame.keyboard = pane.id;
      if (action !== "fontSize" && action !== "smaller" && action !== "larger" && action !== "actualSize" && frame.fontSize) {
        frame.fontSize = undefined;
        this.redraw();
      }
      if (action === "fontSize") {
        frame.fontSize = frame.fontSize === id ? undefined : id;
        this.redraw();
      } else if (action === "smaller" || action === "larger" || action === "actualSize") {
        this.scaleContent(frame, pane, action);
      } else if (action === "back" || action === "forward" || action === "browserBack" || action === "browserForward" || action === "browserReload") {
        this.step(frame, pane, action);
      } else if (action === "restore") {
        overlays.minimized = false;
        this.redraw();
      } else if (action === "popOut") {
        frame.popOut = frame.popOut === pane.ref ? undefined : pane.ref;
        this.redraw();
      } else if (action === "send") {
        if (this.drawings.has(id)) {
          void frame.window.webContents.executeJavaScript(`toggleDrawing(${JSON.stringify(id)}, true)`).catch(error => this.setError(String(error)));
        } else {
          void this.local({ action: "sendNote", windowRef: local.ref, paneRef: pane.ref }).catch(error => this.setError(String(error)));
        }
      } else if (action === "retryNotes") {
        void this.local({ action: "retryNotes", windowRef: local.ref, paneRef: pane.ref }).catch(error => this.setError(String(error)));
      } else if (action === "draw") {
        if (this.drawings.has(id)) this.toggleDrawing(frame, id);
        else void this.local({ action: "newNote", windowRef: local.ref, paneRef: pane.ref }).catch(error => this.setError(String(error)));
      } else {
        const matching = panes(local.tree).find(({ blankEntryId }) => blankEntryId === id);
        if (matching) void this.local({ action, windowRef: local.ref, paneRef: matching.ref }).catch((error) => this.setError(String(error)));
      }
    });
    ipcMain.on("surf-ace-guest-state", (event, observation: Pick<PaneView, "selection" | "scrollOffset"> & { used: boolean }) => {
      for (const frame of this.frames.values()) {
        const pane = [...frame.panes.values()].find(({ view }) => view.webContents === event.sender);
        if (!pane) continue;
        pane.selection = observation.selection;
        pane.scrollOffset = observation.scrollOffset;
        if (observation.used) this.minimizeControls(frame, pane);
        break;
      }
    });
    ipcMain.on("surf-ace-terminal-scale", (event, result: { revision: number; mode: string }) => {
      for (const frame of this.frames.values()) {
        const pane = [...frame.panes.values()].find(({ view }) => view.webContents === event.sender);
        if (pane?.entry?.kind !== "terminal" || result.revision !== pane.scaleRevision) continue;
        pane.view.webContents.setZoomFactor(result.mode === "public-terminal-font" ? 1 : pane.scale);
        break;
      }
    });
  }

  setBrowserLifecycleHooks(hooks: BrowserLifecycleHooks) {
    this.browserHooks = hooks;
  }

  private nextDocumentId() {
    return `${this.browserEpoch}:${++this.documentCounter}`;
  }

  focus() {
    const frame = this.frames.values().next().value;
    frame?.window.show();
    frame?.window.focus();
  }

  trustBadges(presenting?: PresentingSession) {
    this.badgesConfirmed = !!presenting;
    if (presenting) this.presenting = presenting;
  }

  setStatus(status: string) {
    this.status = status;
    this.redraw();
  }

  // A non-blocking notice on one pane; the next content change clears it (DESIGN.md 15.4).
  paneNotice(paneRef: string, message: string) {
    for (const frame of this.frames.values()) {
      const pane = frame.panes.get(paneRef);
      if (pane) pane.notice = message;
    }
    this.redraw();
  }

  // Whether the pane is in annotation mode, between Draw and Done.
  drawing(paneRef: string) {
    for (const frame of this.frames.values()) {
      const pane = frame.panes.get(paneRef);
      if (pane && (this.drawings.has(pane.id) || this.drawingStarts.has(pane.id))) return true;
    }
    return false;
  }

  // Paints the visible entry again from its saved file, keeping its place in history.
  repaint(paneRef: string, entryId: string) {
    for (const frame of this.frames.values()) {
      const pane = frame.panes.get(paneRef);
      if (pane?.entry?.entryId === entryId) this.navigate(frame, pane, pane.entry);
    }
    this.redraw();
  }

  setError(error: string) {
    this.error = error;
    this.redraw();
  }

  notesViewChanged = () => {};

  redraw() {
    this.notesViewChanged();
    void this.present().catch((error) => console.error("Desktop presentation:", String(error)));
  }

  // Using a pane's content puts its controls out of the way, except while they
  // are needed to finish a drawing or to restore the pane.
  private minimizeControls(frame: Frame, pane: PaneView) {
    const overlays = frame.overlays.get(pane.id);
    if (!overlays || overlays.minimized || this.drawings.has(pane.id) || frame.popOut === pane.ref) return;
    overlays.minimized = true;
    if (frame.fontSize === pane.id) frame.fontSize = undefined;
    this.redraw();
  }

  // The Font Size popover and its shortcuts step the pane's content scale, except while drawing.
  private toggleDrawing(frame: Frame, id: string) {
    frame.keyboard = id;
    void frame.window.webContents.executeJavaScript(`toggleDrawing(${JSON.stringify(id)})`).catch((error) => this.setError(String(error)));
  }

  // Pane history and the web page's own history. While the pane is being drawn on, the content stays and
  // the pane says why (DESIGN.md 15.4, 15.6), as Reload does.
  private step(frame: Frame, pane: PaneView, action: "back" | "forward" | "browserBack" | "browserForward" | "browserReload") {
    if (this.drawings.has(pane.id)) {
      pane.notice = "Finish annotation (Done) to navigate";
      this.redraw();
      return;
    }
    const history = pane.view.webContents.navigationHistory;
    if (action === "browserBack") {
      if (history.canGoBack()) history.goBack();
    } else if (action === "browserForward") {
      if (history.canGoForward()) history.goForward();
    } else if (action === "browserReload") {
      pane.view.webContents.reload();
    } else {
      const local = this.localWindow(frame.id);
      const matching = local && panes(local.tree).find(({ blankEntryId }) => blankEntryId === pane.id);
      if (local && matching) void this.local({ action, windowRef: local.ref, paneRef: matching.ref }).catch((error) => this.setError(String(error)));
    }
  }

  // DESIGN.md 15.2 keyboard defaults, as before the redesign: Cmd-[ and Cmd-] (Meta on every platform) go Back and
  // Forward; A enters annotation and D finishes it (Done) where the content does not own typing. The modifier with
  // Alt and an arrow also goes Back and Forward.
  private shortcut(frame: Frame, pane: PaneView | undefined, input: Electron.Input, typing: boolean) {
    if (input.type !== "keyDown" || !pane) return false;
    if (input.meta && !input.alt && !input.shift && !input.control && (input.key === "[" || input.key === "]")) {
      this.step(frame, pane, input.key === "[" ? "back" : "forward");
      return true;
    }
    const modifier = process.platform === "darwin" ? input.meta : input.control;
    if (modifier && input.alt && (input.key === "ArrowLeft" || input.key === "ArrowRight")) {
      this.step(frame, pane, input.key === "ArrowLeft" ? "back" : "forward");
      return true;
    }
    if (typing || input.meta || input.control || input.alt) return false;
    const key = input.key.toLowerCase();
    const drawing = this.drawings.has(pane.id);
    if ((key === "a" && !drawing) || (key === "d" && drawing)) {
      if (drawing) this.toggleDrawing(frame, pane.id);
      else void this.local({ action: "newNote", windowRef: frame.ref, paneRef: pane.ref }).catch(error => this.setError(String(error)));
      return true;
    }
    return false;
  }

  // Outside any pane's content: the pane the keyboard last acted on, such as the one drawn on last.
  private keyboardPane(frame: Frame) {
    const all = [...frame.panes.values()];
    return all.find((pane) => pane.id === frame.keyboard) ?? all.find((pane) => this.drawings.has(pane.id)) ??
      (all.length === 1 ? all[0] : undefined);
  }

  private scaleContent(frame: Frame, pane: PaneView, action: ScaleAction) {
    const local = this.localWindow(frame.id);
    const matching = local && panes(local.tree).find(({ blankEntryId }) => blankEntryId === pane.id);
    if (!local || !matching || this.drawings.has(pane.id) || !pane.entry || !scalableKinds.has(pane.entry.kind)) return;
    const scale = nextScale(matching.scale, action);
    if (scale === matching.scale) return;
    void this.local({ action: "scale", windowRef: local.ref, paneRef: matching.ref, scale }).catch((error) => this.setError(String(error)));
  }

  private localWindow(id: string) {
    return this.state().windows.find((window) => windowViewId(window) === id);
  }

  private frameForRef(ref: string) {
    return [...this.frames.values()].find((frame) => frame.ref === ref);
  }

  private createFrame(local: LocalWindow): Frame {
    const id = windowViewId(local);
    const placement = local.bounds && restoreWindowPlacement({ bounds: local.bounds, fullscreen: false },
      screen.getAllDisplays(), screen.getPrimaryDisplay());
    const window = new BrowserWindow({
      width: 1120, height: 780, minWidth: 320, minHeight: 200, show: false,
      ...placement?.bounds,
      title: "Surf Ace",
      backgroundColor: "#151d28",
      webPreferences: {
        preload: join(__dirname, "viewer", "preload.cjs"),
        backgroundThrottling: false,
      },
    });
    window.setMenuBarVisibility(false);
    const frame: Frame = {
      id, ref: local.ref, incarnation: randomUUID(), window, presentationRevision: 1, geometryKey: "",
      panes: new Map(), overlays: new Map(), labels: new View(), labelled: 0, changed: Promise.withResolvers<void>(), closed: Promise.withResolvers<void>(), ready: Promise.resolve(),
    };
    // Its labels are drawn outside its empty bounds, where Chromium paints them but finds
    // nothing to point at. The mouse goes to whatever is beneath a label.
    frame.labels.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    window.contentView.addChildView(frame.labels);
    if (this.appliance.configured) {
      window.setTitle(`Surf Ace · ${frame.incarnation}`);
      window.on("page-title-updated", (event) => event.preventDefault());
    }
    this.installInput(frame, window.webContents);
    this.frames.set(id, frame);
    const loadChrome = () => {
      frame.ready = window.loadURL(origin + "/chrome.html");
      this.redraw();
    };
    const refresh = () => this.redraw();
    frame.ready = window.loadURL(origin + "/chrome.html").then(() => {
      if (!window.isDestroyed()) window.show();
    });
    const saveBounds = () => {
      if (this.quitting || window.isDestroyed()) return;
      const active = this.localWindow(id);
      if (!active) return;
      void this.local({ action: "place", windowRef: active.ref, bounds: window.getNormalBounds() })
        .catch((error) => this.setError(String(error)));
    };
    window.on("move", saveBounds);
    window.on("resize", () => {
      refresh();
      saveBounds();
    });
    window.on("show", refresh);
    const hidden = () => {
      for (const pane of frame.panes.values()) this.invalidatePdf(pane);
      refresh();
    };
    window.on("hide", hidden);
    window.on("minimize", hidden);
    window.on("restore", refresh);
    window.on("close", (event) => {
      if (this.quitting) return;
      event.preventDefault();
      const active = this.localWindow(id);
      if (!active) return;
      void this.local({ action: "closeWindow", windowRef: active.ref }).catch((error) => this.setError(String(error)));
    });
    window.webContents.on("render-process-gone", () => {
      if (this.quitting || window.isDestroyed()) return;
      for (const pane of frame.panes.values()) this.dropDrawing(pane.id);
      loadChrome();
    });
    window.on("closed", () => {
      frame.closed.resolve();
      this.appliance.bridge?.dispose(frame.ref, frame.incarnation);
      for (const pane of frame.panes.values()) this.closeView(pane);
      for (const pane of frame.panes.values()) this.dropDrawing(pane.id);
      frame.panes.clear();
      for (const overlays of frame.overlays.values()) this.closeOverlays(frame, overlays);
      frame.overlays.clear();
      frame.changed.resolve();
    });
    return frame;
  }

  private closeView(pane: PaneView) {
    pane.epoch++;
    this.invalidatePdf(pane);
    this.browserHooks?.onWebContentsDisposed?.(pane.view.webContents, pane.ref);
    if (!pane.view.webContents.isDestroyed()) pane.view.webContents.close();
  }

  /**
   * Gives every window the latest presentation: its panes, labels and controls. A window draws
   * it with its next frame. The desktop gives no frame to a window it is not drawing, such as
   * one covered by another window, so the fleet session and startup do not wait for the drawing.
   */
  present() {
    return this.latest();
  }

  /**
   * present() for a request that needs one window drawn. Another window the desktop is not drawing
   * does not hold the request. The drawing goes on after the request has given up on it.
   */
  presented(windowRef: string) {
    return within(this.latest(windowRef), windowLimitMs, `The window has not been drawn in ${windowLimitMs / 1000} seconds`);
  }

  private async latest(drawnWindow?: string) {
    if (this.quitting) return;
    const update = ++this.updateNumber;
    const drawn: Paint["drawn"] = new Map();
    let painting = this.painting = { given: Promise.resolve().then(() => this.paint(update, drawn)), drawn };
    // Inventory publication needs the latest completed chrome update. An
    // overlapping resize or viewer update can supersede this paint.
    for (;;) {
      try {
        await painting.given;
        if (drawnWindow !== undefined) await painting.drawn.get(drawnWindow);
      } catch (error) {
        if (painting === this.painting) throw error;
      }
      if (painting === this.painting) return;
      painting = this.painting;
    }
  }

  private async paint(update: number, drawn: Paint["drawn"]) {
    if (this.quitting || update !== this.updateNumber) return;
    const state = this.state();
    for (const [id, frame] of this.frames) {
      if (state.windows.some((window) => windowViewId(window) === id)) continue;
      this.frames.delete(id);
      frame.window.hide();
      frame.window.destroy();
    }
    const visible: typeof state.names = [];
    const paints = state.windows.map(async (local) => {
      const frame = this.frames.get(windowViewId(local)) ?? this.createFrame(local);
      if (frame.ref !== local.ref) {
        this.appliance.bridge?.dispose(frame.ref, frame.incarnation);
        frame.ref = local.ref;
        frame.projectedKey = undefined;
      }
      const currentPanes = panes(local.tree);
      this.reconcilePaneViews(frame, currentPanes);
      const windowName = this.badgesConfirmed ? state.names.find(({ ref }) => ref === local.ref) : undefined;
      const bounds = frame.window.getContentBounds();
      const leaves: Leaf[] = [];
      const dividers: Divider[] = [];
      const content = { x: 0, y: 0, width: bounds.width, height: bounds.height };
      layout(local.tree, content, leaves, dividers);
      if (frame.popOut && !leaves.some(({ ref }) => ref === frame.popOut)) frame.popOut = undefined;
      const displayScale = screen.getDisplayMatching(frame.window.getBounds()).scaleFactor;
      const presented = currentPanes.map((pane) => {
        const entry = current(pane);
        const native = entry && "targetId" in entry ? pane.targets?.[entry.targetId]?.launchToken : undefined;
        return [entry?.entryId, pane.scale, native];
      });
      const geometryKey = JSON.stringify([leaves, frame.popOut, local.topologyRevision, displayScale, this.visible(frame), presented]);
      if (geometryKey !== frame.geometryKey) {
        frame.geometryKey = geometryKey;
        frame.presentationRevision++;
      }
      const visibleLeaves = frame.popOut ? [{ ref: frame.popOut, rect: content }] : leaves;
      const chrome = leaves.map(({ ref, rect: normal }) => {
        const hidden = !!frame.popOut && frame.popOut !== ref;
        const rect = frame.popOut === ref ? content : normal;
        const localPane = currentPanes.find((candidate) => candidate.ref === ref)!;
        const entry = current(localPane);
        const previousPane = frame.panes.get(ref);
        // A different PDF gets its own surface so its first frame cannot be
        // confused with the previous document's ready frame.
        if (previousPane && previousPane.epoch > 0 && previousPane.entry?.entryId !== entry?.entryId) {
          frame.panes.delete(ref);
          this.dropDrawing(previousPane.id);
          frame.window.contentView.removeChildView(previousPane.view);
          this.closeView(previousPane);
        }
        const pane = frame.panes.get(ref) ?? this.createPaneView(frame, ref, localPane.blankEntryId);
        const label = windowName?.panes.find((candidate) => candidate.ref === ref)?.paneLabel;
        const visible = !hidden && rect.width > 0 && rect.height > 0;
        pane.view.setBounds(rect);
        const draft = this.drawings.get(pane.id);
        if (!visible || draft) this.invalidatePdf(pane);
        pane.view.setVisible(visible && !draft);
        if (pane.entry?.entryId !== entry?.entryId || pane.epoch === 0) this.navigate(frame, pane, entry);
        if (pane.scale !== localPane.scale) {
          pane.scale = localPane.scale;
          this.scalePane(pane);
        }
        if (visible && !draft && this.visible(frame)) this.requestPdfPaint(frame, pane);
        this.observeFrame(frame, pane);
        const saved = localPane.drawings?.[entry?.entryId ?? localPane.blankEntryId];
        const savedDelivery = saved && deliveryState(state.annotations, saved.eventId);
        const delivery = savedDelivery?.phase;
        const note = state.notes?.records.findLast(note => note.revision.views.some(view =>
          view.origin.paneRef === ref && view.origin.windowRef === local.ref)) ??
          (saved && state.notes?.records.findLast(note => note.sourceKey.endsWith(`/${saved.frame.frameId}`)));
        const migrationFailure = saved && state.notesMigrationFailures?.[saved.eventId];
        const noteText = migrationFailure ? `Saved on device · ${migrationFailure} · Retry` : note && noteStatus(note) + (!this.notesConnected &&
          (!note.saveReceipt || (note.requestId && !note.sendReceipt)) ? " · Notes sync unavailable" : "");
        // Overlay page titles name the pane they belong to; they are not shown.
        const title = windowName && label !== undefined ? `${windowName.windowLabel}${label}` : "Pending name";
        const minimized = !!frame.overlays.get(pane.id)?.minimized && !draft && frame.popOut !== ref;
        if (draft && frame.fontSize === pane.id) frame.fontSize = undefined;
        const history = pane.view.webContents.navigationHistory;
        const web = entry?.kind === "url";
        this.placeOverlays(frame, pane.id, rect, visible, {
          title, minimized, drawing: !!draft, popped: frame.popOut === ref, canPop: leaves.length > 1,
          hasNotes: !!note,
          noteReplies: note?.history?.replies.map(reply => reply.text) ?? [],
          annotation: noteText ?? (saved ? delivery === "delivered" ? "Delivered" : delivery === "unavailable" ? "Saved locally · Delivery gap" : savedDelivery?.phase === "saved" && savedDelivery.deferred ? "Saved locally · Delivery deferred" : "Saved locally" : ""),
          // Who pushed the visible entry, snapshotted when it was shown; the controls supply the Unknown fallbacks.
          provenance: entry?.provenance ? { entry: entry.entryId, chat: entry.provenance.friendlyChatName ?? "", provider: entry.provenance.providerName ?? "" } : null,
          scale: localPane.scale, fontSize: frame.fontSize === pane.id, room: controlsRoom(frame.overlays.get(pane.id)?.label, rect),
          browser: web ? { back: history.canGoBack(), forward: history.canGoForward() } : null,
          back: localPane.index > 0 || (localPane.index === -1 && localPane.history.length > 0),
          forward: localPane.index >= 0 && localPane.index + 1 < localPane.history.length,
          reload: !!entry && "sourcePath" in entry && entry.sourcePath !== undefined,
        });
        const identity = {
          windowLabel: windowName?.windowLabel, paneLabel: label, fontSize: Math.min(rect.width, rect.height) / 4,
          noticeLift: frame.overlays.get(pane.id)?.label.noticeLift ?? 0,
          connection: this.connection(), notice: [this.error || (this.connection() === "ok" ? "" : this.status), pane.message, pane.notice]
            .filter(Boolean).join(" · "),
        };
        return { ref: pane.id, rect, hidden, drawing: draft?.frame.frameId, label: identity };
      });
      for (const [id, overlays] of frame.overlays) {
        if (chrome.some(({ ref }) => ref === id)) continue;
        this.closeOverlays(frame, overlays);
        frame.overlays.delete(id);
      }
      this.raiseOverlays(frame);
      if (!this.appliance.configured) {
        const title = windowName ? `Surf Ace · ${windowName.windowLabel}` : "Surf Ace";
        if (frame.window.getTitle() !== title) frame.window.setTitle(title);
      }
      const chromeDividers = frame.popOut ? [] : dividers.map((divider) => ({
        ...divider, paneRef: frame.panes.get(divider.paneRef)!.id,
      }));
      await Promise.race([frame.ready, frame.closed.promise]);
      if (update !== this.updateNumber || this.frames.get(frame.id) !== frame || frame.window.isDestroyed()) return;
      try {
        const render = frame.window.webContents.executeJavaScript(
          `renderChrome(${JSON.stringify({ windowRef: frame.id, panes: chrome, dividers: chromeDividers, inset: overlayInset })})`,
        ) as Promise<LabelPicture[]>;
        // The window's closing promise keeps what its races settle with, so the pictures stay out of it.
        let labels: LabelPicture[] | undefined;
        await Promise.race([render.then((value) => { labels = value; }), frame.closed.promise]);
        if (!labels || this.frames.get(frame.id) !== frame || frame.window.isDestroyed()) return;
        if (update > frame.labelled) {
          frame.labelled = update;
          for (const { ref, width, height, mark, notice, scale, image } of labels) {
            const label = frame.overlays.get(ref)?.label;
            const rect = chrome.find((pane) => pane.ref === ref)?.rect;
            if (!label || !rect) continue;
            if (label.image !== image) {
              label.image = image;
              label.view.setImage(nativeImage.createFromBuffer(Buffer.from(image, "base64"), { scaleFactor: scale }));
            }
            // The controls wrap into the room beside the label, so a label of another width lays them out again.
            const room = controlsRoom(label, rect);
            label.size = { width, height };
            label.mark = mark;
            label.notice = notice;
            if (controlsRoom(label, rect) !== room) this.redraw();
            if (update === this.updateNumber) {
              this.placeLabel(label, rect, label.view.getVisible());
              this.placeControls(frame.overlays.get(ref)!, rect, label.view.getVisible());
            }
          }
        }
      } catch (error) {
        if (this.frames.get(frame.id) === frame && !frame.window.isDestroyed()) throw error;
        return;
      }
      const drawing = Promise.race([frame.window.webContents.executeJavaScript("chromeDrawn()"), frame.closed.promise]).then(() => {
        if (update !== this.updateNumber || this.frames.get(frame.id) !== frame || frame.window.isDestroyed()) return;
        this.projectAppliance(frame, local, leaves, dividers, bounds);
        const changed = frame.changed;
        frame.changed = Promise.withResolvers<void>();
        changed.resolve();
      }, (error) => {
        if (this.frames.get(frame.id) === frame && !frame.window.isDestroyed()) throw error;
      });
      // A request waiting for this window gets the failure too; often none is.
      drawing.catch((error) => console.error("Desktop presentation:", String(error)));
      drawn.set(local.ref, drawing);
      if (windowName && this.visible(frame)) {
        visible.push({ ...windowName, panes: windowName.panes.filter(({ ref }) => {
          const leaf = visibleLeaves.find((item) => item.ref === ref);
          return !!leaf && leaf.rect.width > 0 && leaf.rect.height > 0;
        }) });
      }
    });
    await Promise.all(paints);
    if (update !== this.updateNumber) return;
    visible.sort((a, b) => a.ref.localeCompare(b.ref));
    const presenting = this.presenting ?? state.presentingSession;
    const fleetId = presenting?.fleetId ?? state.binding?.fleetId ?? null;
    const installationId = presenting?.installationId ?? state.binding?.installationId ?? null;
    const sessionId = presenting?.sessionId ?? null;
    const badgeState = JSON.stringify([fleetId, installationId, sessionId, state.revision, visible]);
    if (badgeState !== this.lastTrace) {
      this.lastTrace = badgeState;
      console.error(JSON.stringify({
        type: "badgeTrace", fleetId, installationId, sessionId,
        revision: state.revision, windows: visible,
      }));
    }
  }

  // DESIGN.md 15.7: connection state is the window-ID outline/text color.
  private connection(): "ok" | "warn" | "destructive" {
    if (this.status === "Joined fleet") return "ok";
    if (this.status.startsWith("Fleet disconnected") || this.status.startsWith("Fleet mismatch")) return "destructive";
    return "warn";
  }

  private createOverlays(frame: Frame, id: string): PaneOverlays {
    const label: Label = { view: new ImageView(), size: { width: 0, height: 0 }, noticeLift: 0 };
    frame.labels.addChildView(label.view);
    // An animated change gives the view a layer of its own, which is what draws it above the pages.
    label.view.setBounds({ x: 0, y: 0, width: 0, height: 0 }, { animate: { duration: 0 } });
    const view = new WebContentsView({ webPreferences: {
      backgroundThrottling: false, preload: join(__dirname, "viewer", "preload.cjs"),
    } });
    view.setBackgroundColor("#00000000");
    view.setVisible(false);
    frame.window.contentView.addChildView(view);
    // After a press on a control, the controls have the keyboard; the scale shortcuts still reach the pane.
    view.webContents.on("before-input-event", (event, input) => {
      const pane = [...frame.panes.values()].find((candidate) => candidate.id === id);
      if (!pane) return;
      frame.keyboard = pane.id;
      const scale = scaleShortcut(input);
      if (scale) {
        event.preventDefault();
        this.scaleContent(frame, pane, scale);
      } else if (this.shortcut(frame, pane, input, false)) {
        event.preventDefault();
      }
    });
    const controls: Overlay = {
      view, size: { width: 0, height: 0, minimized: false }, queue: Promise.resolve(), ready: Promise.resolve(),
    };
    const load = () => {
      controls.sent = undefined;
      controls.ready = view.webContents.loadURL(`${origin}/overlay.html?part=controls&pane=${encodeURIComponent(id)}`).catch(() => undefined);
      this.sendOverlay(controls);
    };
    view.webContents.on("render-process-gone", () => {
      if (!this.quitting && !view.webContents.isDestroyed()) load();
    });
    load();
    return { label, controls, minimized: false };
  }

  private closeOverlays(frame: Frame, { label, controls: { view } }: PaneOverlays) {
    if (!frame.window.isDestroyed()) {
      frame.labels.removeChildView(label.view);
      frame.window.contentView.removeChildView(view);
    }
    if (!view.webContents.isDestroyed()) view.webContents.close();
  }

  private sendOverlay(overlay: Overlay) {
    overlay.queue = overlay.queue.then(() => overlay.ready).then(async () => {
      const latest = overlay.latest;
      if (latest === undefined || latest === overlay.sent || overlay.view.webContents.isDestroyed()) return;
      overlay.sent = latest;
      await overlay.view.webContents.executeJavaScript(`renderOverlay(${latest})`);
    }).catch(() => undefined);
  }

  private placeOverlays(frame: Frame, id: string, rect: Rectangle, visible: boolean, state: object) {
    let overlays = frame.overlays.get(id);
    if (!overlays) {
      overlays = this.createOverlays(frame, id);
      frame.overlays.set(id, overlays);
    }
    const { label, controls } = overlays;
    this.placeLabel(label, rect, visible);
    controls.latest = JSON.stringify(state);
    this.sendOverlay(controls);
    this.placeControls(overlays, rect, visible);
  }

  private placeControls({ label, controls }: PaneOverlays, rect: Rectangle, visible: boolean) {
    const { size } = controls;
    const inset = size.minimized ? minimizedControlsInset : overlayInset;
    const width = Math.min(size.width, Math.max(0, rect.width - 2 * inset));
    let x = size.minimized ? rect.x + inset : Math.round(rect.x + (rect.width - width) / 2);
    // The controls stay at the bottom of the pane (DESIGN.md 15.3), and the label is always shown (DESIGN.md 15.1):
    // open controls that would reach the label move left of it, as far as the pane allows.
    const mark = label.bounds && label.mark && { x: rect.x + rect.width - overlayInset - label.mark.width,
      y: rect.y + rect.height - overlayInset - label.mark.height };
    if (!size.minimized && mark && x + width > mark.x - overlayInset) {
      x = Math.max(rect.x + inset, mark.x - overlayInset - width);
    }
    const bottom = rect.y + rect.height - inset;
    const height = Math.min(size.height, Math.max(0, rect.height - 2 * inset));
    const shown = visible && width > 0 && height > 0;
    controls.bounds = shown ? { x, y: bottom - height, width, height } : undefined;
    // A notice the controls would cover sits directly above them, so it stays readable, and inside the pane.
    const notice = label.bounds && label.notice;
    const lift = notice && mark && controls.bounds && x + width > label.bounds!.x
      ? Math.max(0, Math.min(mark.y - noticeGap - (controls.bounds.y - overlayInset), mark.y - noticeGap - notice - (rect.y + overlayInset)))
      : 0;
    if (lift !== label.noticeLift) {
      label.noticeLift = lift;
      this.redraw();
    }
    // Keep the view laid out while hidden so it can measure its content.
    controls.view.setBounds(controls.bounds ?? { x: rect.x, y: rect.y, width: 0, height: 0 });
    controls.view.setVisible(shown);
  }

  private placeLabel(label: Label, rect: Rectangle, visible: boolean) {
    const { width, height } = label.size;
    const bounds = { x: rect.x + rect.width - overlayInset - width, y: rect.y + rect.height - overlayInset - height, width, height };
    label.bounds = visible && width > 0 && height > 0 ? bounds : undefined;
    label.view.setBounds(bounds);
    label.view.setVisible(visible);
  }

  // Pane content views are created over time; floating overlays always stay above them.
  private raiseOverlays(frame: Frame) {
    const overlays = [frame.labels, ...[...frame.overlays.values()].map(({ controls }) => controls.view)];
    const children = frame.window.contentView.children;
    const tail = children.slice(children.length - overlays.length);
    if (tail.length === overlays.length && overlays.every((view) => tail.includes(view))) return;
    for (const view of overlays) frame.window.contentView.addChildView(view);
  }

  private overlayFor(sender: WebContents) {
    for (const frame of this.frames.values()) {
      for (const [id, overlays] of frame.overlays) {
        if (overlays.controls.view.webContents === sender) return { frame, id, overlays };
      }
    }
  }

  private projectAppliance(frame: Frame, local: LocalWindow, leaves: Leaf[], dividers: Divider[], bounds: Rectangle) {
    const bridge = this.appliance.bridge;
    const revision = frame.presentationRevision;
    if (!bridge) return;
    const eligible = (ref: string) => {
      const pane = frame.panes.get(ref);
      if (pane?.entry && "targetId" in pane.entry) return;
      const candidate = pane?.rendererFrame;
      return candidate?.revision === revision ? candidate : undefined;
    };
    const chromeLeaves = frame.popOut ? [{ ref: frame.popOut, rect: { x: 0, y: 0, width: bounds.width, height: bounds.height } }] : leaves;
    const chromeHitRects = [
      ...chromeLeaves.flatMap(({ ref }) => {
        const overlays = frame.overlays.get(frame.panes.get(ref)?.id ?? "");
        return [
          ...(overlays?.label.bounds ? [{ paneRef: ref, rect: overlays.label.bounds, takesMouse: false }] : []),
          ...(overlays?.controls.bounds ? [{ paneRef: ref, rect: overlays.controls.bounds, takesMouse: true }] : []),
        ];
      }),
      ...(frame.popOut ? [] : dividers.map(({ paneRef, rect }) => ({ paneRef, rect, takesMouse: true }))),
    ];
    const key = JSON.stringify([revision, leaves.map(({ ref }) => eligible(ref)?.frameId), chromeHitRects]);
    if (frame.projectedKey === key) return;
    frame.projectedKey = key;
    const snapshot: PresentationSnapshot = {
      windowRef: frame.ref, windowIncarnation: frame.incarnation, windowTitle: frame.window.getTitle(), revision, layoutRevision: local.topologyRevision,
      rootRect: { x: 0, y: 0, width: bounds.width, height: bounds.height },
      scale: screen.getDisplayMatching(frame.window.getBounds()).scaleFactor,
      panes: leaves.map(({ ref, rect }) => {
        const pane = panes(local.tree).find((candidate) => candidate.ref === ref)!;
        const entry = current(pane);
        const native = entry && "targetId" in entry ? pane.targets?.[entry.targetId] : undefined;
        const currentSurface = `${frame.ref}/${frame.incarnation}`;
        const nativeBinding = !native?.detachPending || native.detachPending.surfaceRef === currentSurface ? native?.launchToken : undefined;
        return {
          paneRef: ref, entryId: entry?.entryId ?? null, nativeBinding,
          rendererFrame: eligible(ref),
          rect,
        };
      }),
      stacking: [...leaves.filter(({ ref }) => ref !== frame.popOut), ...leaves.filter(({ ref }) => ref === frame.popOut)].map(({ ref }) => ref),
      popOut: frame.popOut ? { paneRef: frame.popOut, viewport: chromeLeaves[0].rect } : null,
      chromeHitRects,
    };
    void bridge.applyPresentation(snapshot).catch((error) => {
      this.setError("Appliance presentation unavailable · " + String(error));
    });
  }

  private visible(frame: Frame) {
    return frame.window.isVisible() && !frame.window.isMinimized();
  }

  private reconcilePaneViews(frame: Frame, current: { ref: string; blankEntryId: string }[]) {
    const byId = new Map(current.map((pane) => [pane.blankEntryId, pane.ref]));
    const retained = new Map<string, PaneView>();
    for (const pane of frame.panes.values()) {
      const ref = byId.get(pane.id);
      if (!ref) {
        this.dropDrawing(pane.id);
        frame.window.contentView.removeChildView(pane.view);
        this.closeView(pane);
        continue;
      }
      if (frame.popOut === pane.ref) frame.popOut = ref;
      pane.ref = ref;
      retained.set(ref, pane);
    }
    frame.panes = retained;
  }

  private createPaneView(frame: Frame, ref: string, id: string): PaneView {
    const view = new WebContentsView({ webPreferences: {
      backgroundThrottling: false, preload: join(__dirname, "viewer", "guest-preload.cjs"),
    } });
    view.setBackgroundColor("#ffffff");
    frame.window.contentView.addChildView(view);
    const pane: PaneView = {
      id, ref, view, epoch: 0, documentId: this.nextDocumentId(), unresponsive: false,
      ready: Promise.resolve(), phase: "loading", observing: false, selection: "", scrollOffset: { x: 0, y: 0 },
      scale: 1, scaleRevision: 0,
    };
    frame.panes.set(ref, pane);
    this.installInput(frame, view.webContents, pane);
    view.webContents.on("dom-ready", () => {
      if (pane.entry?.kind !== "terminal") this.scalePane(pane);
    });
    view.webContents.on("did-finish-load", () => {
      if (pane.entry?.kind === "terminal") this.scalePane(pane);
    });
    view.webContents.on("did-navigate", () => {
      if (frame.panes.get(pane.ref) !== pane) return;
      pane.documentId = this.nextDocumentId();
      this.browserHooks?.onDocumentNavigate?.(view.webContents, pane.ref, pane.documentId);
      this.redraw();
    });
    // Browser Back and Forward follow the page's own history.
    view.webContents.on("did-navigate-in-page", () => {
      if (frame.panes.get(pane.ref) === pane) this.redraw();
    });
    view.webContents.on("unresponsive", () => {
      if (frame.panes.get(pane.ref) !== pane) return;
      pane.unresponsive = true;
      this.browserHooks?.onUnresponsiveChange?.(view.webContents, pane.ref, true);
    });
    view.webContents.on("responsive", () => {
      if (frame.panes.get(pane.ref) !== pane) return;
      pane.unresponsive = false;
      this.browserHooks?.onUnresponsiveChange?.(view.webContents, pane.ref, false);
    });
    view.webContents.on("render-process-gone", () => {
      if (this.quitting || frame.panes.get(pane.ref) !== pane) return;
      frame.presentationRevision++;
      if (pane.entry) {
        this.observation({ paneRef: pane.ref, entryId: pane.entry.entryId, phase: "failed", stage: "paint", presentationRevision: frame.presentationRevision, message: "Browser process exited" });
      }
      frame.panes.delete(pane.ref);
      frame.window.contentView.removeChildView(view);
      this.closeView(pane);
      this.redraw();
    });
    return pane;
  }

  private invalidatePdf(pane: PaneView) {
    pane.pdfPaint?.closed.resolve();
    pane.pdfPaint = undefined;
  }

  private requestPdfPaint(frame: Frame, pane: PaneView) {
    if (pane.entry?.kind !== "pdf" || pane.phase === "failed") return;
    const { width, height, scale } = this.viewport(frame, pane);
    const zoom = pane.view.webContents.getZoomFactor();
    const key = JSON.stringify([width, height, scale, zoom]);
    if (pane.pdfPaint?.key !== key) {
      this.invalidatePdf(pane);
      pane.rendererFrame = undefined;
      pane.pdfPaint = { key, requested: false, observing: false, failed: false, next: Promise.withResolvers(), closed: Promise.withResolvers() };
    }
    const paint = pane.pdfPaint;
    if (pane.phase === "loading") return;
    const needsApplianceFrame = this.appliance.configured && pane.rendererFrame?.revision !== frame.presentationRevision;
    if (paint.observing || (paint.requested && !needsApplianceFrame)) return;
    paint.requested = true;
    this.observePdf(frame, pane, paint);
  }

  private observePdf(frame: Frame, pane: PaneView, paint: PdfPaint) {
    paint.observing = true;
    void this.pdfImage(frame, pane, paint).then((image) => {
      paint.observing = false;
      if (!image || pane.pdfPaint !== paint) return;
      if (this.appliance.configured && pane.rendererFrame?.revision !== frame.presentationRevision) {
        this.recordRendererFrame(frame, pane);
        this.redraw();
      }
      this.markDisplayed(frame, pane);
    });
  }

  // Returns a frame captured after the viewer has drawn every visible page,
  // or nothing once this paint is superseded or fails.
  private async pdfImage(frame: Frame, pane: PaneView, paint: PdfPaint): Promise<NativeImage | undefined> {
    const contents = pane.view.webContents;
    const current = () => pane.pdfPaint === paint && !paint.failed && pane.view.getVisible() && this.visible(frame);
    const closed = paint.closed.promise.then(() => undefined);
    const { width, height, scale } = this.viewport(frame, pane);
    const zoom = contents.getZoomFactor();
    const requested = { width: width / zoom, height: height / zoom, pixels: scale * zoom };
    try {
      while (current()) {
        const next = paint.next.promise;
        await Promise.race([contents.executeJavaScript(`window.presentPDF(${JSON.stringify(requested)})`), closed]);
        if (!current()) return;
        const image = await Promise.race([contents.capturePage(undefined, { stayAwake: true }).catch(() => undefined), closed]);
        if (!current()) return;
        if (image && this.fillsPane(frame, pane, image)) return image;
        // Look again once the pane has painted another frame.
        await Promise.race([next, closed]);
      }
    } catch (error) {
      if (pane.pdfPaint !== paint) return;
      pane.message = String(error);
      paint.failed = true;
      paint.closed.resolve();
    }
  }

  private fillsPane(frame: Frame, pane: PaneView, image: NativeImage) {
    if (image.isEmpty()) return false;
    const viewport = this.viewport(frame, pane);
    const { width, height } = image.getSize(viewport.scale);
    // Chromium may round a fractional device size either way.
    return Math.abs(width - viewport.width * viewport.scale) < 1 && Math.abs(height - viewport.height * viewport.scale) < 1;
  }

  // Each pane scales its own page. Chromium's zoom is shared by every page of an origin,
  // which would also scale other panes, and the pane controls and labels.
  private scalePane(pane: PaneView) {
    const contents = pane.view.webContents;
    if (pane.entry?.kind !== "terminal") {
      void contents.executeJavaScript(`(${scalePage})(${JSON.stringify(pane.scale)})`).catch(() => undefined);
      return;
    }
    if (contents.isLoadingMainFrame()) return;
    const revision = ++pane.scaleRevision;
    void contents.executeJavaScript(browserContentScaleScript(pane.scale, "terminal", revision)).catch((error) => {
      if (!contents.isDestroyed() && pane.scaleRevision === revision) console.error("Terminal font scale:", String(error));
    });
  }

  private navigate(frame: Frame, pane: PaneView, entry?: Entry) {
    const contents = pane.view.webContents;
    if (pane.observing) contents.endFrameSubscription();
    pane.observing = false;
    this.invalidatePdf(pane);
    pane.rendererFrame = undefined;
    const epoch = ++pane.epoch;
    pane.entry = entry;
    pane.documentId = this.nextDocumentId();
    pane.unresponsive = false;
    pane.phase = "loading";
    pane.message = undefined;
    pane.notice = undefined;
    pane.selection = "";
    pane.scrollOffset = { x: 0, y: 0 };
    this.browserHooks?.onDocumentNavigate?.(contents, pane.ref, pane.documentId);
    if (entry) this.observation({ paneRef: pane.ref, entryId: entry.entryId, phase: "loading", presentationRevision: frame.presentationRevision });
    let url = origin + "/empty.html";
    if (entry && "url" in entry) url = entry.url;
    else if (entry?.kind === "pdf") url = origin + "/pdf.html?id=" + encodeURIComponent(entry.entryId);
    else if (entry?.kind === "html") url = `surf-view://document/assets/${entry.entryId}`;
    else if (entry && ["image", "video", "canvas", "markdown"].includes(entry.kind)) {
      url = `${origin}/content.html?id=${encodeURIComponent(entry.entryId)}&kind=${entry.kind}`;
    }
    let stage: "load" | "paint" = "load";
    const viewer = url.startsWith(origin);
    const ready = Promise.withResolvers<void>();
    pane.ready = ready.promise;
    const loaded = () => {
      if (pane.epoch !== epoch || pane.phase === "loaded" || pane.phase === "displayed") return;
      pane.phase = "loaded";
      pane.message = undefined;
      if (entry) this.observation({ paneRef: pane.ref, entryId: entry.entryId, phase: "loaded", presentationRevision: frame.presentationRevision });
      this.redraw();
    };
    const failed = (error: unknown) => {
      if (pane.epoch !== epoch || pane.phase === "loaded" || pane.phase === "displayed") return;
      pane.phase = "failed";
      this.invalidatePdf(pane);
      pane.message = error instanceof Error ? error.message : String(error);
      if (entry) this.observation({
        paneRef: pane.ref, entryId: entry.entryId, phase: "failed", stage,
        presentationRevision: frame.presentationRevision, message: pane.message,
      });
      this.redraw();
    };
    // A page can show its content and still wait for something that never arrives. Once it is
    // overdue, a page that has painted counts as loaded. One that has shown nothing fails, and
    // still recovers if it paints or finishes later.
    let painted = false;
    let overdue = false;
    const watchPaint = () => {
      painted = false;
      void contents.mainFrame.executeJavaScript(firstPaint).then(() => {
        painted = true;
        if (overdue) loaded();
      }).catch(() => {});
    };
    if (!viewer) contents.on("did-navigate", watchPaint);
    const timer = setTimeout(() => {
      overdue = true;
      if (painted) loaded();
      else failed(new Error(`The page has shown nothing after ${pageLimitMs / 1000} seconds and is still loading`));
      ready.resolve();
    }, pageLimitMs);
    void (async () => {
      await contents.loadURL(url);
      if (entry?.kind === "pdf") {
        stage = "paint";
        await contents.executeJavaScript("window.pdfReady");
      }
      if (url.startsWith(origin + "/content.html")) await contents.executeJavaScript("window.fileReady");
    })().then(loaded, failed).finally(() => {
      clearTimeout(timer);
      contents.off("did-navigate", watchPaint);
      ready.resolve();
    });
  }

  private observeFrame(frame: Frame, pane: PaneView) {
    const { entry, epoch, view } = pane;
    if (this.appliance.configured && entry && "targetId" in entry) return;
    const needsApplianceFrame = this.appliance.configured && pane.rendererFrame?.revision !== frame.presentationRevision;
    if (pane.observing || (pane.phase !== "loaded" && !(pane.phase === "displayed" && (needsApplianceFrame || entry?.kind === "pdf"))) ||
        !this.visible(frame) || !view.getVisible()) return;
    pane.observing = true;
    const recordFrame = (image: NativeImage) => {
      if (pane.epoch !== epoch || image.isEmpty() || !this.visible(frame) || !view.getVisible()) return;
      if (entry?.kind === "pdf") {
        pane.pdfPaint?.next.resolve();
        if (pane.pdfPaint) pane.pdfPaint.next = Promise.withResolvers();
        return;
      }
      if (!this.fillsPane(frame, pane, image)) return;
      if (this.appliance.configured && pane.rendererFrame?.revision !== frame.presentationRevision) {
        this.recordRendererFrame(frame, pane);
        this.redraw();
      }
      view.webContents.endFrameSubscription();
      pane.observing = false;
      this.markDisplayed(frame, pane);
    };
    view.webContents.beginFrameSubscription(false, recordFrame);
    if (entry?.kind !== "pdf") {
      // A static document may have painted before Chromium installs the
      // subscription. Read its actual pixels after the browser's paint event.
      // Asked of the frame, because WebContents would hold the script until loading stops.
      void view.webContents.mainFrame.executeJavaScript(firstPaint).then(async () => {
        if (pane.observing && pane.epoch === epoch && this.visible(frame) && view.getVisible()) {
          recordFrame(await view.webContents.capturePage(undefined, { stayAwake: true }));
        }
      }).catch(() => {});
    }
  }

  // Names a frame for the compositor. Call this only with a picture that fills the pane:
  // it was taken from the window as drawn with this entry at this geometry.
  private recordRendererFrame(frame: Frame, pane: PaneView) {
    pane.rendererFrame = { frameId: randomUUID(), revision: frame.presentationRevision };
  }

  private markDisplayed(frame: Frame, pane: PaneView) {
    if (pane.phase !== "loaded") return;
    pane.phase = "displayed";
    if (pane.entry) this.observation({ paneRef: pane.ref, entryId: pane.entry.entryId, phase: "displayed", presentationRevision: frame.presentationRevision });
  }

  noteViewChanged(draft: import("./notes/composer.js").NoteDraft) {
    const local = this.state().windows.find(window => window.ref === draft.source.windowRef);
    const pane = local && panes(local.tree).find(pane => pane.ref === draft.source.paneRef);
    const view = this.frameForRef(draft.source.windowRef)?.panes.get(draft.source.paneRef);
    return !!pane && ((current(pane)?.entryId ?? pane.blankEntryId) !== draft.frame.entryId ||
      pane.contentRevision !== draft.frame.notesContext?.contentRevision ||
      (!!view && view.documentId !== draft.frame.notesContext?.documentId));
  }

  async captureNote(windowRef: string, paneRef: string): Promise<CompletedAnnotationFrame> {
    const frame = this.frameForRef(windowRef);
    if (!frame) throw new Error("The source window is unavailable");
    const localPane = this.state().windows.find(window => window.ref === windowRef);
    const id = localPane && panes(localPane.tree).find(pane => pane.ref === paneRef)?.blankEntryId;
    const local = this.localWindow(frame.id);
    const pane = local && panes(local.tree).find(({ blankEntryId }) => blankEntryId === id);
    if (!pane) throw new Error("The source pane is unavailable");
    const entry = current(pane);
    const image = await this.capture(pane.ref, entry?.entryId ?? null);
    const at = Date.now();
    const frameId = randomUUID();
    const prepared = await frame.window.webContents.executeJavaScript(
      `prepareDrawingImages(${JSON.stringify({ image: (image.page?.toPNG() ?? image.bytes).toString("base64"), strokes: [], viewport: image.viewport })})`);
    const draft: CompletedAnnotationFrame = {
      formatVersion: 1, coordinateSpace: "viewport-points", conversationRef: entry?.provenance?.conversationRef,
      notesContext: { selection: this.read(pane.ref, entry?.entryId ?? null).selection, provenance: entry?.provenance,
        contentRevision: pane.contentRevision, documentId: frame.panes.get(pane.ref)?.documentId, scrollOffset: image.viewport.scrollOffset },
      frameId, contextKey: randomUUID(), entryId: entry?.entryId ?? pane.blankEntryId,
      presentationRevision: image.presentationRevision, viewport: { ...image.viewport, scale: prepared.scale },
      openedAt: at, updatedAt: at, strokes: [],
      // The composed picture also holds the pane's controls and pointer. Draw on the page alone.
      image: prepared.image, url: image.browserView?.url ?? (entry && "url" in entry ? entry.url : undefined),
    };
    return draft;
  }

  private async beginDrawing(frame: Frame, id: string) {
    const local = this.localWindow(frame.id);
    const pane = local && panes(local.tree).find(({ blankEntryId }) => blankEntryId === id);
    if (!pane) return false;
    const entry = current(pane);
    const image = await this.capture(pane.ref, entry?.entryId ?? null);
    const at = Date.now();
    const frameId = randomUUID();
    const prepared = await frame.window.webContents.executeJavaScript(
      `prepareDrawingImages(${JSON.stringify({ image: (image.page?.toPNG() ?? image.bytes).toString("base64"), strokes: [], viewport: image.viewport })})`);
    const draft: CompletedAnnotationFrame = {
      formatVersion: 1, coordinateSpace: "viewport-points", conversationRef: entry?.provenance?.conversationRef,
      notesContext: { selection: this.read(pane.ref, entry?.entryId ?? null).selection, provenance: entry?.provenance,
        contentRevision: pane.contentRevision, scrollOffset: image.viewport.scrollOffset },
      frameId, contextKey: randomUUID(), entryId: entry?.entryId ?? pane.blankEntryId,
      presentationRevision: image.presentationRevision, viewport: { ...image.viewport, scale: prepared.scale },
      openedAt: at, updatedAt: at, strokes: [],
      // The composed picture also holds the pane's controls and pointer. Draw on the page alone.
      image: prepared.image, url: entry && "url" in entry ? entry.url : undefined,
    };
    const initialStrokes: CompletedAnnotationFrame["strokes"] = [];
    const overlays = frame.overlays.get(id);
    if (overlays) overlays.minimized = false;
    this.drawings.set(id, {
      windowId: frame.id, frame: draft, composition: image.composition, initialStrokes,
      pending: [], lastFlush: 0, lastStroke: at, closing: false,
    });
    this.redraw();
    return { frameId, image: draft.image, strokes: initialStrokes, viewport: draft.viewport };
  }

  async prepareSavedNote(frame: CompletedAnnotationFrame): Promise<CompletedAnnotationFrame> {
    // Migration must never re-encode the original or invent geometry/preview data.
    if (frame.formatVersion === 1 && frame.coordinateSpace === "viewport-points" && frame.markedPreview) return frame;
    throw new Error("Legacy drawing retained with its original bytes and geometry · Waiting to recover its store revision");
  }

  private dropDrawing(ref: string) {
    clearTimeout(this.drawings.get(ref)?.timer);
    this.drawings.delete(ref);
  }

  private armDrawingFlush(windowId: string, ref: string, draft: DrawingDraft) {
    clearTimeout(draft.timer);
    if (draft.closing || draft.flushing || !draft.pending.length || this.drawings.get(ref) !== draft) return;
    const due = Math.min(draft.lastStroke + drawingIdleMs, draft.lastFlush + drawingMaxIntervalMs);
    draft.timer = setTimeout(() => {
      const delta = draft.pending.slice();
      const frame = { ...draft.frame, updatedAt: Date.now() };
      let saved = false;
      draft.flushing = this.commitDrawing(windowId, ref, frame, false, delta).then(() => {
        draft.pending.splice(0, delta.length);
        draft.lastFlush = Date.now();
        saved = true;
      }, (error) => this.setError(String(error))).finally(() => {
        draft.flushing = undefined;
        if (saved) this.armDrawingFlush(windowId, ref, draft);
      });
    }, Math.max(0, due - Date.now()));
  }

  private installInput(frame: Frame, contents: WebContents, pane?: PaneView) {
    contents.on("context-menu", (_event, params) => {
      const items: Electron.MenuItemConstructorOptions[] = params.isEditable ?
        [{ role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }] :
        [{ role: "copy", enabled: Boolean(params.selectionText) }, { role: "selectAll" }];
      if (pane) {
        items.push({ type: "separator" }, {
          label: "Page Back", enabled: contents.navigationHistory.canGoBack(), click: () => contents.navigationHistory.goBack(),
        }, {
          label: "Page Forward", enabled: contents.navigationHistory.canGoForward(), click: () => contents.navigationHistory.goForward(),
        });
      }
      Menu.buildFromTemplate(items).popup({ window: frame.window });
    });
    if (!pane) {
      // The window itself has the keyboard while a pane is drawn on.
      contents.on("before-input-event", (event, input) => {
        if (this.shortcut(frame, this.keyboardPane(frame), input, false)) event.preventDefault();
      });
      return;
    }
    contents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith("https://") || url.startsWith("http://")) void shell.openExternal(url);
      return { action: "deny" };
    });
    contents.on("before-input-event", (event, input) => {
      frame.keyboard = pane.id;
      const scale = scaleShortcut(input);
      if (scale) {
        event.preventDefault();
        this.scaleContent(frame, pane, scale);
        return;
      }
      // The page owns ordinary typing, so only the modified shortcuts apply here.
      if (this.shortcut(frame, pane, input, true)) event.preventDefault();
    });
  }

  private viewport(frame: Frame, pane: PaneView): Viewport {
    const bounds = pane.view.getBounds();
    return {
      x: 0, y: 0, width: bounds.width, height: bounds.height,
      scale: screen.getDisplayMatching(frame.window.getBounds()).scaleFactor,
      scrollOffset: pane.scrollOffset,
    };
  }

  read(paneRef: string, entryId: string | null) {
    for (const frame of this.frames.values()) {
      const pane = frame.panes.get(paneRef);
      if (pane && (pane.entry?.entryId ?? null) === entryId) {
        return { selection: pane.selection || null, viewport: this.viewport(frame, pane) };
      }
    }
    return { selection: null, viewport: null };
  }

  viewFor(paneRef: string, entry: Entry, contentRevision: number, drawingMode?: boolean): BrowserView | undefined {
    for (const frame of this.frames.values()) {
      const pane = frame.panes.get(paneRef);
      if (!pane || (pane.entry?.entryId ?? null) !== entry.entryId) continue;
      const contents = pane.view.webContents;
      if (contents.isDestroyed()) return undefined;
      const url = contents.getURL() || ("url" in entry ? entry.url : "");
      return {
        browserEpoch: this.browserEpoch,
        entryId: entry.entryId,
        contentRevision,
        documentId: pane.documentId,
        url,
        title: contents.getTitle(),
        loading: contents.isLoadingMainFrame(),
        drawingMode: drawingMode ?? (this.drawings.has(pane.id) || this.drawingStarts.has(pane.id)),
        viewport: this.viewport(frame, pane),
      };
    }
    return undefined;
  }

  webContentsFor(paneRef: string, entryId: string): {
    contents: WebContents;
    documentId: string;
    unresponsive: boolean;
    viewport: Viewport;
  } | undefined {
    for (const frame of this.frames.values()) {
      const pane = frame.panes.get(paneRef);
      if (!pane || (pane.entry?.entryId ?? null) !== entryId) continue;
      const contents = pane.view.webContents;
      if (contents.isDestroyed()) return undefined;
      return {
        contents,
        documentId: pane.documentId,
        unresponsive: pane.unresponsive,
        viewport: this.viewport(frame, pane),
      };
    }
    return undefined;
  }

  updateScrollOffset(paneRef: string, entryId: string, scrollOffset: { x: number; y: number }) {
    for (const frame of this.frames.values()) {
      const pane = frame.panes.get(paneRef);
      if (pane && (pane.entry?.entryId ?? null) === entryId) {
        pane.scrollOffset = { x: scrollOffset.x, y: scrollOffset.y };
        return;
      }
    }
  }

  private captureBrowserView(frame: Frame, pane: PaneView, viewport: Viewport, drawingMode: boolean): BrowserView | undefined {
    const entry = pane.entry;
    if (!isBrowserControlEnabled() || !entry || !isWebViewEntry(entry)) return undefined;
    const contents = pane.view.webContents;
    if (contents.isDestroyed()) return undefined;
    const localWindow = this.state().windows.find(({ ref }) => ref === frame.ref);
    const localPane = localWindow && panes(localWindow.tree).find(({ ref }) => ref === pane.ref);
    const contentRevision = localPane?.contentRevision ?? 1;
    const url = contents.getURL() || ("url" in entry ? entry.url : "");
    return {
      browserEpoch: this.browserEpoch,
      entryId: entry.entryId,
      contentRevision,
      documentId: pane.documentId,
      url,
      title: contents.getTitle(),
      loading: contents.isLoadingMainFrame(),
      drawingMode,
      viewport,
    };
  }

  reserveCapture(paneRef: string, entryId: string | null): CaptureReservation {
    for (const frame of this.frames.values()) {
      const pane = frame.panes.get(paneRef);
      if (!pane || (pane.entry?.entryId ?? null) !== entryId) continue;
      const includeDoc = isBrowserControlEnabled() && pane.phase !== "loading";
      return {
        windowRef: frame.ref, windowIncarnation: frame.incarnation, paneRef, guestId: pane.view.webContents.id,
        epoch: pane.epoch, entryId, presentationRevision: frame.presentationRevision,
        windowBounds: frame.window.getContentBounds(), viewport: this.viewport(frame, pane),
        drawingId: this.drawings.get(pane.id)?.frame.frameId,
        ...(includeDoc ? { documentId: pane.documentId } : {}),
      };
    }
    throw new Error("The requested presentation is no longer available");
  }

  async capture(paneRef: string, entryId: string | null, includeDrawings = false, reservation = this.reserveCapture(paneRef, entryId)): Promise<{
    bytes: Buffer; width: number; height: number; viewport: Viewport; presentationRevision: number; composition?: Composition;
    browserView?: BrowserView; page?: NativeImage;
  }> {
    const frame = this.frameForRef(reservation.windowRef);
    const pane = frame?.panes.get(paneRef);
    if (frame && pane) {
      let lockedDocumentId: string | undefined = reservation.documentId;
      const requireReservedPresentation = () => {
        const current = this.reserveCapture(paneRef, entryId);
        const { documentId: _currentDocId, ...currentBase } = current;
        const { documentId: reservedDocId, ...reservedBase } = reservation;
        if (JSON.stringify(currentBase) !== JSON.stringify(reservedBase)) {
          throw new Error("The reserved capture presentation changed");
        }
        const expectedDocId = lockedDocumentId ?? reservedDocId;
        if (expectedDocId && pane.documentId !== expectedDocId) {
          throw new Error("The reserved capture presentation changed");
        }
      };
      requireReservedPresentation();
      const drawing = this.drawings.get(pane.id);
      if (!this.visible(frame) || (frame.popOut && frame.popOut !== paneRef) || (!drawing && !pane.view.getVisible())) {
        throw new Error("The pane has no visible viewport");
      }
      if (drawing) {
        const contents = frame.window.webContents;
        let encoded = drawing.frame.image;
        if (includeDrawings) {
          const inked = await contents.executeJavaScript(`drawingPng(${JSON.stringify(pane.id)})`) as string | undefined;
          if (inked) encoded = inked;
          else if (drawing.initialStrokes.length) {
            encoded = await contents.executeJavaScript(`renderAnnotatedPng(${JSON.stringify({
              image: encoded, strokes: drawing.initialStrokes,
            })})`) as string;
          }
        }
        requireReservedPresentation();
        const bytes = Buffer.from(encoded, "base64");
        const browserView = this.captureBrowserView(frame, pane, drawing.frame.viewport, true);
        return {
          bytes, ...nativeImage.createFromBuffer(bytes).getSize(), viewport: drawing.frame.viewport,
          presentationRevision: drawing.frame.presentationRevision, composition: drawing.composition,
          ...(browserView ? { browserView } : {}),
        };
      }
      await pane.ready;
      requireReservedPresentation();
      if (isBrowserControlEnabled() && !lockedDocumentId) {
        lockedDocumentId = pane.documentId;
      }
      if (pane.phase === "failed") throw new Error(pane.message);
      const presentationRevision = frame.presentationRevision;
      const viewport = reservation.viewport;
      // A page whose script is stuck never draws itself at a new size.
      const picture = <T>(work: Promise<T>) => within(work, pageLimitMs,
        `The page is not responding: it has not drawn itself at its current size in ${pageLimitMs / 1000} seconds`);
      if (this.appliance.configured) {
        if (!this.appliance.bridge) throw new Error("Appliance capture is unavailable");
        await this.appliance.bridge.accepted(frame.ref);
        requireReservedPresentation();
      }
      const livePdf = pane.entry?.kind === "pdf";
      const pdf = livePdf ? pane.pdfPaint : undefined;
      let pdfImage: NativeImage | undefined;
      if (livePdf) {
        if (!pdf) throw new Error("The PDF page has no visible presentation");
        pdfImage = await picture(this.pdfImage(frame, pane, pdf));
        requireReservedPresentation();
        if (!pdfImage || pane.pdfPaint !== pdf || !this.visible(frame)) {
          throw new Error(pane.message ?? "The PDF page was not presented in the requested viewport");
        }
      }
      const withSavedInk = async (bytes: Buffer) => {
        if (!includeDrawings) return bytes;
        const window = this.state().windows.find(({ ref }) => ref === frame.ref);
        const localPane = window && panes(window.tree).find(({ ref }) => ref === paneRef);
        const savedFrame = localPane?.drawings?.[entryId ?? localPane.blankEntryId]?.frame;
        const strokes = savedFrame?.strokes;
        if (!strokes?.length) return bytes;
        const encoded = await frame.window.webContents.executeJavaScript(
          `renderAnnotatedPng(${JSON.stringify({ image: bytes.toString("base64"), strokes, viewport: savedFrame?.formatVersion === 1 ? savedFrame.viewport : undefined })})`,
        ) as string;
        requireReservedPresentation();
        return Buffer.from(encoded, "base64");
      };
      if (this.appliance.bridge) {
        let page: NativeImage | undefined;
        if (!(pane.entry && "targetId" in pane.entry)) {
          const pixels = pdfImage ?? await picture((async () => {
            while (pane.rendererFrame?.revision !== presentationRevision) {
              await frame.changed.promise;
              requireReservedPresentation();
              if (!this.visible(frame) || !pane.view.getVisible()) throw new Error("The pane has no visible viewport");
            }
            return pane.view.webContents.capturePage(undefined, { stayAwake: true });
          })());
          requireReservedPresentation();
          if (this.fillsPane(frame, pane, pixels)) {
            this.recordRendererFrame(frame, pane);
            page = pixels;
          }
          await this.presented(frame.ref);
          requireReservedPresentation();
        }
        const result = await this.appliance.bridge.capture({ windowRef: frame.ref, paneRef, entryId, presentationRevision });
        requireReservedPresentation();
        if (result.entryId !== entryId || result.windowIncarnation !== frame.incarnation ||
            result.presentationRevision !== presentationRevision) throw new Error("The composed frame does not match the requested presentation");
        const { png, width, height, outputId, logicalRect, pixelRect, rotation, scale } = result;
        const composedViewport = { ...viewport, width: logicalRect.width, height: logicalRect.height, scale };
        const bytes = await withSavedInk(Buffer.from(png));
        const browserView = this.captureBrowserView(frame, pane, composedViewport, false);
        return {
          bytes, width, height, presentationRevision, page,
          viewport: composedViewport,
          composition: { outputId, logicalRect, pixelRect, rotation, scale },
          ...(browserView ? { browserView } : {}),
        };
      }
      let image: NativeImage;
      if (pdfImage) {
        image = pdfImage;
      } else {
        image = await picture(pane.view.webContents.capturePage(undefined, { stayAwake: true }).catch((error: Error) => {
          throw new Error("Chromium could not copy the pane frame: " + error.message);
        }));
      }
      requireReservedPresentation();
      if (image.isEmpty()) throw new Error("Chromium returned an empty frame");
      this.markDisplayed(frame, pane);
      const { width, height } = image.getSize();
      const bytes = await withSavedInk(image.toPNG());
      const browserView = this.captureBrowserView(frame, pane, viewport, false);
      return { bytes, width, height, viewport, presentationRevision, ...(browserView ? { browserView } : {}) };
    }
    throw new Error("The requested presentation is no longer available");
  }
}
