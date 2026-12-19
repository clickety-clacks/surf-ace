import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { BrowserWindow, ipcMain, Menu, nativeImage, shell, type NativeImage, type WebContents, type Rectangle, screen, WebContentsView } from "electron";
import { current, panes, windowViewId, type CaptureReservation, type Entry, type PresentingSession, type State, type Tree, type LocalWindow, type Viewport } from "./model.js";
import { restoreWindowPlacement } from "./window-placement.js";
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
  { action: "close" | "back" | "forward" | "pdf" | "clear"; windowRef: string; paneRef: string } |
  { action: "url"; windowRef: string; paneRef: string; url: string };

const origin = "surf-view://app";
const spacing = 4;
// Gap between a floating overlay and the pane edge it is anchored to.
const overlayInset = 8;
const drawingIdleMs = 8_000;
const drawingMaxIntervalMs = 30_000;

// Pixels the PDF viewer expects in the pane: x, y pairs and their sRGB colors.
type PdfPixels = { width: number; height: number; stretched: boolean; points: number[]; colors: number[] };
type PdfPaint = {
  key: string;
  requested: boolean;
  observing: boolean;
  failed: boolean;
  image?: NativeImage;
  next: PromiseWithResolvers<void>;
  closed: PromiseWithResolvers<void>;
};

function pngChunk(type: string, data: Buffer) {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, "latin1");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, data.length + 8)), data.length + 8);
  return chunk;
}

// Captured pixels are in the display's color space. Electron exposes that
// space only as the profile chunk of an encoded image.
function colorProfile(image: NativeImage) {
  const png = image.crop({ x: 0, y: 0, width: 1, height: 1 }).toPNG();
  for (let offset = 8; offset + 8 <= png.length;) {
    const end = offset + png.readUInt32BE(offset) + 12;
    if (["iCCP", "cICP"].includes(png.toString("latin1", offset + 4, offset + 8))) return png.subarray(offset, end);
    offset = end;
  }
}

async function showsPdfPixels(contents: WebContents, image: NativeImage, expected: PdfPixels, scaleFactor: number) {
  const { width, height } = image.getSize(scaleFactor);
  const pixels = image.toBitmap({ scaleFactor });
  if (pixels.length !== width * height * 4 || width < expected.width || height !== expected.height) return false;
  const count = expected.points.length / 2;
  const row = Buffer.alloc(1 + count * 3);
  for (let index = 0; index < count; index++) {
    const offset = (expected.points[index * 2 + 1] * width + expected.points[index * 2]) * 4;
    row[1 + index * 3] = pixels[offset + 2];
    row[2 + index * 3] = pixels[offset + 1];
    row[3 + index * 3] = pixels[offset];
  }
  const profile = colorProfile(image);
  let colors: ArrayLike<number> = row.subarray(1);
  if (profile) {
    const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
    header.writeUInt32BE(count, 0);
    const png = Buffer.concat([
      Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), pngChunk("IHDR", header), profile,
      pngChunk("IDAT", deflateSync(row)), pngChunk("IEND", Buffer.alloc(0)),
    ]);
    colors = await contents.executeJavaScript(`window.pdfColors("${png.toString("base64")}")`) as number[];
  }
  // A display that cannot show all of sRGB clips saturated colors, and
  // Chromium's stretch of a fractional-size pane blends neighboring pixels.
  const tolerance = 8 + (profile ? 56 : 0) + (expected.stretched ? 56 : 0);
  return expected.colors.every((color, index) => Math.abs(color - colors[index]) <= tolerance);
}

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
  observing: boolean;
  pdfPaint?: PdfPaint;
  selection: string;
  scrollOffset: { x: number; y: number };
  scale: number;
  scaleRevision: number;
  rendererFrame?: RendererFrame & { revision: number };
};
type OverlayPart = "identity" | "controls";
type Overlay = {
  view: WebContentsView;
  ready: Promise<void>;
  size: { width: number; height: number };
  sent?: string;
  latest?: string;
  queue: Promise<void>;
  bounds?: Rectangle;
};
// Floating, chrome-free pane overlays (DESIGN.md 15.1, 15.3, 15.7): the
// bottom-right identity mark and the bottom-center control pills. Each is its
// own transparent view sized to its content so the rest of the pane stays
// content and stays interactive.
type PaneOverlays = Record<OverlayPart, Overlay>;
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
  panes: Map<string, PaneView>;
  overlays: Map<string, PaneOverlays>;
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

export type BrowserLifecycleHooks = {
  onDocumentNavigate?: (contents: WebContents, paneRef: string, documentId: string) => void;
  onUnresponsiveChange?: (contents: WebContents, paneRef: string, unresponsive: boolean) => void;
  onWebContentsDisposed?: (contents: WebContents, paneRef: string) => void;
};

export class Views {
  readonly browserEpoch = randomUUID();
  private documentCounter = 0;
  private frames = new Map<string, Frame>();
  private status = "Looking for fleet";
  private error = "";
  private updateNumber = 0;
  private painting = Promise.resolve();
  private lastTrace = "";
  private presenting?: PresentingSession;
  private badgesConfirmed = false;
  private drawings = new Map<string, DrawingDraft>();
  private browserHooks?: BrowserLifecycleHooks;
  quitting = false;

  constructor(
    private state: () => State,
    private local: (edit: LocalEdit) => Promise<void>,
    private commitDrawing: (windowId: string, paneId: string, frame: CompletedAnnotationFrame, done: boolean, delta: Strokes) => Promise<void>,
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
      action: "begin" | "stroke" | "done" | "cancel"; windowRef: string; paneRef: string; strokes?: CompletedAnnotationFrame["strokes"];
    }) => {
      const frame = this.frames.get(input.windowRef);
      if (frame?.window.webContents !== event.sender) return false;
      try {
        if (input.action === "begin") return await this.beginDrawing(frame, input.paneRef);
        const draft = this.drawings.get(input.paneRef);
        if (!draft || draft.windowId !== frame.id || draft.closing) return false;
        if (input.action === "stroke") {
          draft.pending.push(...input.strokes ?? []);
          draft.lastStroke = Date.now();
          draft.lastFlush ||= draft.lastStroke;
          this.armDrawingFlush(frame.id, input.paneRef, draft);
          return true;
        }
        if (input.action === "done") {
          draft.closing = true;
          clearTimeout(draft.timer);
          try {
            // A settled failed flush leaves its exact prefix pending. Done
            // stages that prefix and the rest with the frame in one write.
            await draft.flushing;
            await this.commitDrawing(frame.id, input.paneRef, {
              ...draft.frame, strokes: input.strokes ?? [], updatedAt: Date.now(),
            }, true, draft.pending);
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
    ipcMain.on("surf-ace-overlay-size", (event, size: { width: number; height: number }) => {
      const found = this.overlayFor(event.sender);
      if (!found) return;
      const width = Math.ceil(size.width), height = Math.ceil(size.height);
      if (found.overlay.size.width === width && found.overlay.size.height === height) return;
      found.overlay.size = { width, height };
      this.redraw();
    });
    ipcMain.on("surf-ace-overlay-action", (event, action: "back" | "forward" | "draw" | "popOut") => {
      const found = this.overlayFor(event.sender);
      if (!found) return;
      const { frame, id } = found;
      const pane = [...frame.panes.values()].find((candidate) => candidate.id === id);
      const local = this.localWindow(frame.id);
      if (!pane || !local) return;
      if (action === "popOut") {
        frame.popOut = frame.popOut === pane.ref ? undefined : pane.ref;
        this.redraw();
      } else if (action === "draw") {
        void frame.window.webContents.executeJavaScript(`toggleDrawing(${JSON.stringify(id)})`).catch((error) => this.setError(String(error)));
      } else {
        const matching = panes(local.tree).find(({ blankEntryId }) => blankEntryId === id);
        if (matching) void this.local({ action, windowRef: local.ref, paneRef: matching.ref }).catch((error) => this.setError(String(error)));
      }
    });
    ipcMain.on("surf-ace-guest-state", (event, observation: Pick<PaneView, "selection" | "scrollOffset">) => {
      for (const frame of this.frames.values()) {
        const pane = [...frame.panes.values()].find(({ view }) => view.webContents === event.sender);
        if (!pane) continue;
        pane.selection = observation.selection;
        pane.scrollOffset = observation.scrollOffset;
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

  setError(error: string) {
    this.error = error;
    this.redraw();
  }

  redraw() {
    void this.present().catch((error) => console.error("Desktop presentation:", String(error)));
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
      panes: new Map(), overlays: new Map(), changed: Promise.withResolvers<void>(), closed: Promise.withResolvers<void>(), ready: Promise.resolve(),
    };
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

  async present() {
    if (this.quitting) return;
    const update = ++this.updateNumber;
    let painting = this.painting = Promise.resolve().then(() => this.paint(update));
    // Inventory publication needs the latest completed chrome update. An
    // overlapping resize or viewer update can supersede this paint.
    for (;;) {
      try {
        await painting;
      } catch (error) {
        if (painting === this.painting) throw error;
      }
      if (painting === this.painting) return;
      painting = this.painting;
    }
  }

  private async paint(update: number) {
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
      // Overlay sizes move the overlay rectangles that renderer frames mask.
      const overlaySizes = [...frame.overlays].map(([id, { identity, controls }]) => [id, identity.size, controls.size]);
      const geometryKey = JSON.stringify([leaves, frame.popOut, local.topologyRevision, displayScale, this.visible(frame), presented, overlaySizes]);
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
        const delivery = saved && deliveryState(state.annotations, saved.eventId)?.phase;
        // Overlay page titles name the pane they belong to; they are not shown.
        const title = windowName && label !== undefined ? `${windowName.windowLabel}${label}` : "Pending name";
        this.placeOverlays(frame, pane.id, rect, visible, {
          identity: {
            title,
            windowLabel: windowName?.windowLabel, paneLabel: label, fontSize: Math.min(rect.width, rect.height) / 4,
            connection: this.connection(), notice: [this.error || (this.connection() === "ok" ? "" : this.status), pane.message]
              .filter(Boolean).join(" · "),
          },
          controls: {
            title, drawing: !!draft, popped: frame.popOut === ref, canPop: leaves.length > 1,
            annotation: saved ? delivery === "delivered" ? "Delivered" : delivery === "unavailable" ? "Saved locally · Delivery gap" : "Saved locally" : "",
            provenance: entry?.provenance?.controllerId ?? "",
            back: localPane.index > 0 || (localPane.index === -1 && localPane.history.length > 0),
            forward: localPane.index >= 0 && localPane.index + 1 < localPane.history.length,
          },
        });
        return { ref: pane.id, rect, hidden, drawing: draft?.frame.frameId };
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
          `renderChrome(${JSON.stringify({ windowRef: frame.id, panes: chrome, dividers: chromeDividers })})`,
        );
        await Promise.race([render, frame.closed.promise]);
        if (this.frames.get(frame.id) !== frame || frame.window.isDestroyed()) return;
      } catch (error) {
        if (this.frames.get(frame.id) === frame && !frame.window.isDestroyed()) throw error;
        return;
      }
      if (update === this.updateNumber) {
        this.projectAppliance(frame, local, leaves, dividers, bounds);
        const changed = frame.changed;
        frame.changed = Promise.withResolvers<void>();
        changed.resolve();
      }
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
    const create = (part: OverlayPart): Overlay => {
      const view = new WebContentsView({ webPreferences: {
        backgroundThrottling: false, preload: join(__dirname, "viewer", "preload.cjs"),
      } });
      view.setBackgroundColor("#00000000");
      view.setVisible(false);
      frame.window.contentView.addChildView(view);
      const overlay: Overlay = { view, size: { width: 0, height: 0 }, queue: Promise.resolve(), ready: Promise.resolve() };
      const load = () => {
        overlay.sent = undefined;
        overlay.ready = view.webContents.loadURL(`${origin}/overlay.html?part=${part}&pane=${encodeURIComponent(id)}`).catch(() => undefined);
        this.sendOverlay(overlay);
      };
      view.webContents.on("render-process-gone", () => {
        if (!this.quitting && !view.webContents.isDestroyed()) load();
      });
      load();
      return overlay;
    };
    return { identity: create("identity"), controls: create("controls") };
  }

  private closeOverlays(frame: Frame, overlays: PaneOverlays) {
    for (const { view } of Object.values(overlays)) {
      if (!frame.window.isDestroyed()) frame.window.contentView.removeChildView(view);
      if (!view.webContents.isDestroyed()) view.webContents.close();
    }
  }

  private sendOverlay(overlay: Overlay) {
    overlay.queue = overlay.queue.then(() => overlay.ready).then(async () => {
      const latest = overlay.latest;
      if (latest === undefined || latest === overlay.sent || overlay.view.webContents.isDestroyed()) return;
      overlay.sent = latest;
      await overlay.view.webContents.executeJavaScript(`renderOverlay(${latest})`);
    }).catch(() => undefined);
  }

  private placeOverlays(frame: Frame, id: string, rect: Rectangle, visible: boolean, state: Record<OverlayPart, object>) {
    let overlays = frame.overlays.get(id);
    if (!overlays) {
      overlays = this.createOverlays(frame, id);
      frame.overlays.set(id, overlays);
    }
    const right = rect.x + rect.width - overlayInset;
    const bottom = rect.y + rect.height - overlayInset;
    for (const part of ["identity", "controls"] as const) {
      const overlay = overlays[part];
      overlay.latest = JSON.stringify(state[part]);
      this.sendOverlay(overlay);
      const width = Math.min(overlay.size.width, Math.max(0, rect.width - 2 * overlayInset));
      const height = Math.min(overlay.size.height, Math.max(0, rect.height - 2 * overlayInset));
      const shown = visible && width > 0 && height > 0;
      const x = part === "identity" ? right - width : Math.round(rect.x + (rect.width - width) / 2);
      overlay.bounds = shown ? { x, y: bottom - height, width, height } : undefined;
      // Keep the view laid out while hidden so it can measure its content.
      overlay.view.setBounds(overlay.bounds ?? { x: rect.x, y: rect.y, width: 0, height: 0 });
      overlay.view.setVisible(shown);
    }
  }

  // Pane content views are created over time; floating overlays always stay above them.
  private raiseOverlays(frame: Frame) {
    const overlays = [...frame.overlays.values()].flatMap(({ identity, controls }) => [identity.view, controls.view]);
    const children = frame.window.contentView.children;
    const tail = children.slice(children.length - overlays.length);
    if (tail.length === overlays.length && overlays.every((view) => tail.includes(view))) return;
    for (const view of overlays) frame.window.contentView.addChildView(view);
  }

  private overlayFor(sender: WebContents) {
    for (const frame of this.frames.values()) {
      for (const [id, overlays] of frame.overlays) {
        for (const part of ["identity", "controls"] as const) {
          if (overlays[part].view.webContents === sender) return { frame, id, overlay: overlays[part] };
        }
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
        return overlays ? [overlays.identity.bounds, overlays.controls.bounds]
          .filter((rect): rect is Rectangle => !!rect).map((rect) => ({ paneRef: ref, rect })) : [];
      }),
      ...(frame.popOut ? [] : dividers.map(({ paneRef, rect }) => ({ paneRef, rect }))),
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
    view.webContents.on("did-finish-load", () => this.scalePane(pane));
    view.webContents.on("did-navigate", () => {
      if (frame.panes.get(pane.ref) !== pane) return;
      pane.documentId = this.nextDocumentId();
      this.browserHooks?.onDocumentNavigate?.(view.webContents, pane.ref, pane.documentId);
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
        this.observeRendererPixels(frame, pane, image);
        this.redraw();
      }
      this.markDisplayed(frame, pane);
    });
  }

  // Returns a frame whose pixels are the pages the viewer has drawn at its
  // current scroll position, or nothing once this paint is superseded or fails.
  private async pdfImage(frame: Frame, pane: PaneView, paint: PdfPaint): Promise<NativeImage | undefined> {
    const contents = pane.view.webContents;
    const current = () => pane.pdfPaint === paint && !paint.failed && pane.view.getVisible() && this.visible(frame);
    const closed = paint.closed.promise.then(() => undefined);
    const { width, height, scale } = this.viewport(frame, pane);
    const zoom = contents.getZoomFactor();
    const requested = { width: width / zoom, pixels: scale * zoom, scrollbar: 16 / zoom };
    try {
      await Promise.race([contents.executeJavaScript(`window.presentPDF(${JSON.stringify(requested)})`), closed]);
      if (!current()) return;
      while (current()) {
        // The frame subscription says when to look again. Its own frames can be
        // offset after a resize, so they stand in only if readback is unavailable.
        const next = paint.next.promise;
        const captured = await Promise.race([contents.capturePage(undefined, { stayAwake: true }).catch(() => undefined), closed]);
        const image = captured && !captured.isEmpty() ? captured : paint.image;
        const sizes = image && this.fillsPane(frame, pane, image) &&
          [{ width: Math.round(width * scale), height: Math.round(height * scale) }, image.getSize(scale)];
        const expected: PdfPixels | undefined = sizes ?
          await Promise.race([contents.executeJavaScript(`window.pdfPaint(...${JSON.stringify(sizes)})`), closed]) : undefined;
        if (!current()) return;
        if (image && expected &&
            await Promise.race([showsPdfPixels(contents, image, expected, scale), closed]) && current()) return image;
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

  private scalePane(pane: PaneView) {
    const contents = pane.view.webContents;
    contents.setZoomFactor(pane.scale);
    if (pane.entry?.kind !== "terminal" || contents.isLoadingMainFrame()) return;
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
    pane.ready = (async () => {
      await contents.loadURL(url);
      if (entry?.kind === "pdf") {
        stage = "paint";
        await contents.executeJavaScript("window.pdfReady");
      }
      if (url.startsWith(origin + "/content.html")) await contents.executeJavaScript("window.fileReady");
      if (pane.epoch !== epoch) return;
      pane.phase = "loaded";
      if (entry) this.observation({ paneRef: pane.ref, entryId: entry.entryId, phase: "loaded", presentationRevision: frame.presentationRevision });
      this.redraw();
    })().catch((error) => {
      if (pane.epoch !== epoch) return;
      pane.phase = "failed";
      this.invalidatePdf(pane);
      pane.message = error instanceof Error ? error.message : String(error);
      if (entry) this.observation({
        paneRef: pane.ref, entryId: entry.entryId, phase: "failed", stage,
        presentationRevision: frame.presentationRevision, message: pane.message,
      });
      this.redraw();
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
      const viewport = view.getBounds();
      const { width, height } = image.getSize();
      const scale = screen.getDisplayMatching(frame.window.getBounds()).scaleFactor;
      if (width !== Math.round(viewport.width * scale) || height !== Math.round(viewport.height * scale)) return;
      if (entry?.kind === "pdf") {
        const paint = pane.pdfPaint;
        if (!paint) return;
        paint.image = image;
        paint.next.resolve();
        paint.next = Promise.withResolvers();
        return;
      }
      if (this.appliance.configured && pane.rendererFrame?.revision !== frame.presentationRevision) {
        this.observeRendererPixels(frame, pane, image);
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
      void view.webContents.executeJavaScript(`new Promise(resolve => {
        if (performance.getEntriesByType('paint').length) return resolve();
        const observer = new PerformanceObserver(() => { observer.disconnect(); resolve(); });
        observer.observe({type:'paint',buffered:true});
      })`).then(async () => {
        if (pane.observing && pane.epoch === epoch && this.visible(frame) && view.getVisible()) {
          recordFrame(await view.webContents.capturePage(undefined, { stayAwake: true }));
        }
      }).catch(() => {});
    }
  }

  private observeRendererPixels(frame: Frame, pane: PaneView, image: NativeImage) {
    const scaleFactor = screen.getDisplayMatching(frame.window.getBounds()).scaleFactor;
    const { width, height } = image.getSize(scaleFactor);
    const pixels = image.toBitmap({ scaleFactor });
    if (pixels.length !== width * height * 4) return;
    // The compositor sees the pane's floating overlays composited over its content.
    // Both sides blank their pane-relative rectangles before hashing.
    const viewport = pane.view.getBounds();
    const overlays = frame.overlays.get(pane.id);
    const masks = (overlays ? [overlays.identity.bounds, overlays.controls.bounds] : [])
      .filter((rect): rect is Rectangle => !!rect)
      .map((rect) => ({ x: rect.x - viewport.x, y: rect.y - viewport.y, width: rect.width, height: rect.height }));
    for (const mask of masks) {
      const clamp = (value: number, limit: number) => Math.min(limit, Math.max(0, value));
      const left = clamp(Math.floor(mask.x * scaleFactor), width), right = clamp(Math.ceil((mask.x + mask.width) * scaleFactor), width);
      const top = clamp(Math.floor(mask.y * scaleFactor), height), bottom = clamp(Math.ceil((mask.y + mask.height) * scaleFactor), height);
      for (let row = top; row < bottom; row++) pixels.fill(0, (row * width + left) * 4, (row * width + Math.max(left, right)) * 4);
    }
    for (let offset = 3; offset < pixels.length; offset += 4) pixels[offset] = 255;
    const pixelSha256 = createHash("sha256").update(pixels).digest("hex");
    if (pane.rendererFrame?.revision === frame.presentationRevision && pane.rendererFrame.pixelSha256 === pixelSha256) return;
    pane.rendererFrame = { frameId: randomUUID(), pixelSha256, width, height, masks, revision: frame.presentationRevision };
  }

  private markDisplayed(frame: Frame, pane: PaneView) {
    if (pane.phase !== "loaded") return;
    pane.phase = "displayed";
    if (pane.entry) this.observation({ paneRef: pane.ref, entryId: pane.entry.entryId, phase: "displayed", presentationRevision: frame.presentationRevision });
  }

  private async beginDrawing(frame: Frame, id: string) {
    const local = this.localWindow(frame.id);
    const pane = local && panes(local.tree).find(({ blankEntryId }) => blankEntryId === id);
    if (!pane) return false;
    const entry = current(pane);
    const image = await this.capture(pane.ref, entry?.entryId ?? null);
    const at = Date.now();
    const frameId = randomUUID();
    const draft: CompletedAnnotationFrame = {
      frameId, contextKey: randomUUID(), entryId: entry?.entryId ?? pane.blankEntryId,
      presentationRevision: image.presentationRevision, viewport: image.viewport,
      openedAt: at, updatedAt: at, strokes: [],
      image: image.bytes.toString("base64"), url: entry && "url" in entry ? entry.url : undefined,
    };
    const initialStrokes = pane.drawings?.[draft.entryId]?.frame.strokes ?? [];
    this.drawings.set(id, {
      windowId: frame.id, frame: draft, composition: image.composition, initialStrokes,
      pending: [], lastFlush: 0, lastStroke: at, closing: false,
    });
    this.redraw();
    return { frameId, image: draft.image, strokes: initialStrokes };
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
    if (!pane) return;
    contents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith("https://") || url.startsWith("http://")) void shell.openExternal(url);
      return { action: "deny" };
    });
    contents.on("before-input-event", (event, input) => {
      const modifier = process.platform === "darwin" ? input.meta : input.control;
      if (!modifier || !input.alt || input.type !== "keyDown") return;
      const action = input.key === "ArrowLeft" ? "back" : input.key === "ArrowRight" ? "forward" : undefined;
      if (!action) return;
      event.preventDefault();
      const local = this.localWindow(frame.id);
      const matching = local && panes(local.tree).find(({ blankEntryId }) => blankEntryId === pane.id);
      if (local && matching) void this.local({ action, windowRef: local.ref, paneRef: matching.ref }).catch((error) => this.setError(String(error)));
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
        drawingMode: drawingMode ?? this.drawings.has(pane.id),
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
    browserView?: BrowserView;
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
      const livePdf = pane.entry?.kind === "pdf";
      const pdf = livePdf ? pane.pdfPaint : undefined;
      let pdfImage: NativeImage | undefined;
      if (livePdf) {
        if (!pdf) throw new Error("The PDF page has no visible presentation");
        pdfImage = await this.pdfImage(frame, pane, pdf);
        requireReservedPresentation();
        if (!pdfImage || pane.pdfPaint !== pdf || !this.visible(frame)) {
          throw new Error(pane.message ?? "The PDF page was not presented in the requested viewport");
        }
      }
      if (this.appliance.configured) {
        if (!this.appliance.bridge) throw new Error("Appliance capture is unavailable");
        if (!(pane.entry && "targetId" in pane.entry)) {
          if (!pdf) {
            while (pane.rendererFrame?.revision !== presentationRevision) {
              await frame.changed.promise;
              requireReservedPresentation();
              if (!this.visible(frame) || !pane.view.getVisible()) throw new Error("The pane has no visible viewport");
            }
          }
          const pixels = pdfImage ?? await pane.view.webContents.capturePage(undefined, { stayAwake: true });
          requireReservedPresentation();
          if (!pixels.isEmpty()) this.observeRendererPixels(frame, pane, pixels);
          await this.present();
          requireReservedPresentation();
        }
        const result = await this.appliance.bridge.capture({ windowRef: frame.ref, paneRef, entryId, presentationRevision });
        requireReservedPresentation();
        if (result.entryId !== entryId || result.windowIncarnation !== frame.incarnation ||
            result.presentationRevision !== presentationRevision) throw new Error("The composed frame does not match the requested presentation");
        const { png, width, height, outputId, logicalRect, pixelRect, rotation, scale } = result;
        const composedViewport = { ...viewport, width: logicalRect.width, height: logicalRect.height, scale };
        const browserView = this.captureBrowserView(frame, pane, composedViewport, false);
        return {
          bytes: Buffer.from(png), width, height, presentationRevision,
          viewport: composedViewport,
          composition: { outputId, logicalRect, pixelRect, rotation, scale },
          ...(browserView ? { browserView } : {}),
        };
      }
      let image: NativeImage;
      if (pdfImage) {
        image = pdfImage;
      } else {
        image = await pane.view.webContents.capturePage(undefined, { stayAwake: true }).catch((error: Error) => {
          throw new Error("Chromium could not copy the pane frame: " + error.message);
        });
      }
      requireReservedPresentation();
      if (image.isEmpty()) throw new Error("Chromium returned an empty frame");
      this.markDisplayed(frame, pane);
      const { width, height } = image.getSize();
      let bytes = image.toPNG();
      if (includeDrawings) {
        const window = this.state().windows.find(({ ref }) => ref === frame.ref);
        const localPane = window && panes(window.tree).find(({ ref }) => ref === paneRef);
        const strokes = localPane?.drawings?.[entryId ?? localPane.blankEntryId]?.frame.strokes;
        if (strokes?.length) {
          const encoded = await frame.window.webContents.executeJavaScript(
            `renderAnnotatedPng(${JSON.stringify({ image: bytes.toString("base64"), strokes })})`,
          ) as string;
          bytes = Buffer.from(encoded, "base64");
          requireReservedPresentation();
        }
      }
      const browserView = this.captureBrowserView(frame, pane, viewport, false);
      return { bytes, width, height, viewport, presentationRevision, ...(browserView ? { browserView } : {}) };
    }
    throw new Error("The requested presentation is no longer available");
  }
}
