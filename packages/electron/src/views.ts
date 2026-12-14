import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { BrowserWindow, ipcMain, Menu, nativeImage, shell, type NativeImage, type WebContents, type Rectangle, screen, WebContentsView } from "electron";
import { current, panes, type CaptureReservation, type Entry, type PresentingSession, type State, type Tree, type LocalWindow, type Viewport } from "./model.js";
import { restoreWindowPlacement } from "./window-placement.js";
import { deliveryState, type CompletedAnnotationFrame } from "./annotations/outbox.js";
import type { ProductAppliance, NativeEvent, PresentationSnapshot } from "./appliance-host.js";
import type { EntryWitness } from "./appliance/index.js";
import type { Composition } from "@surf-ace/protocol/outbound";
import { browserContentScaleScript } from "./renderer/browser-content-scale.js";

export type LocalEdit =
  { action: "open" | "closeWindow"; windowRef: string } |
  { action: "place"; windowRef: string; bounds: Rectangle } |
  { action: "split"; windowRef: string; paneRef: string; direction?: "horizontal" | "vertical" } |
  { action: "resize"; windowRef: string; paneRef: string; splitId: string; weights: number[] } |
  { action: "scale"; windowRef: string; paneRef: string; scale: number } |
  { action: "close" | "back" | "forward" | "pdf" | "clear"; windowRef: string; paneRef: string } |
  { action: "url"; windowRef: string; paneRef: string; url: string };

const origin = "surf-view://app";
const toolbar = 47;
const header = 42;
const spacing = 4;
const drawingIdleMs = 8_000;
const drawingMaxIntervalMs = 30_000;
type RGB = readonly [number, number, number];
const markerSize = 6;
const markerInset = 2;

async function installEntryMarker(contents: WebContents): Promise<RGB[]> {
  const bytes = randomBytes(12);
  const colors: RGB[] = Array.from({ length: 4 }, (_, index) =>
    [bytes[index * 3], bytes[index * 3 + 1], bytes[index * 3 + 2]]);
  // Paint inside this guest's Chromium surface. A root chrome marker can
  // reach Wayland before a replacement guest's actual content arrives.
  await contents.executeJavaScript(`(() => {
    const host = document.createElement('span');
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;pointer-events:none;left:${markerInset}px;top:${markerInset}px;forced-color-adjust:none';
    host.setAttribute('aria-hidden', 'true');
    const root = host.attachShadow({mode:'closed'});
    for (const [index, rgb] of ${JSON.stringify(colors)}.entries()) {
      const sample = document.createElement('span');
      sample.style.cssText = 'all:initial;position:absolute;width:${markerSize}px;height:${markerSize}px;top:0;left:'+index*${markerSize}+'px;background:rgb('+rgb.join(',')+');forced-color-adjust:none';
      root.append(sample);
    }
    document.documentElement.append(host);
  })()`);
  return colors;
}

// The packaged PDF viewer reveals its canvas and changes its toolbar in
// one DOM update. Sample that toolbar in Chromium's actual captured frame.
function hasPdfPage(image: NativeImage) {
  const [blue, green, red] = image.crop({ x: 1, y: 1, width: 1, height: 1 }).toBitmap();
  return red < 170 && green > 195 && blue > 155 && green > blue;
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
  view: WebContentsView;
  entry?: Entry;
  epoch: number;
  ready: Promise<void>;
  phase: "loading" | "loaded" | "displayed" | "failed";
  message?: string;
  observing: boolean;
  pdfPaint?: Promise<void>;
  pdfFrame?: NativeImage;
  finishPdfPaint?: () => void;
  selection: string;
  scrollOffset: { x: number; y: number };
  scale: number;
  scaleRevision: number;
  marker?: RGB[];
  rendererFrame?: { revision: number; witness: EntryWitness };
};
type Frame = {
  ref: string;
  incarnation: string;
  window: BrowserWindow;
  projectedKey?: string;
  native?: NativeEvent;
  presentationRevision: number;
  geometryKey: string;
  popOut?: string;
  panes: Map<string, PaneView>;
  ready: Promise<void>;
};
type ViewEvent = {
  paneRef: string; entryId: string; presentationRevision: number;
  phase: "loading" | "loaded" | "displayed" | "failed"; message?: string; stage?: "load" | "paint";
};
type Strokes = CompletedAnnotationFrame["strokes"];
type DrawingDraft = {
  windowRef: string;
  frame: CompletedAnnotationFrame;
  pending: Strokes;
  lastFlush: number;
  lastStroke: number;
  timer?: ReturnType<typeof setTimeout>;
  closing: boolean;
};

export class Views {
  private frames = new Map<string, Frame>();
  private status = "Looking for fleet";
  private error = "";
  private updateNumber = 0;
  private painting = Promise.resolve();
  private lastTrace = "";
  private presenting?: PresentingSession;
  private badgesConfirmed = false;
  private drawings = new Map<string, DrawingDraft>();
  quitting = false;

  constructor(
    private state: () => State,
    private local: (edit: LocalEdit) => Promise<void>,
    private commitDrawing: (windowRef: string, paneRef: string, frame: CompletedAnnotationFrame, done: boolean, delta: Strokes) => Promise<void>,
    private appliance: { configured: boolean; bridge?: ProductAppliance },
    private observation: (event: ViewEvent) => void,
  ) {
    this.appliance.bridge?.subscribe((event) => {
      const frame = this.frames.get(event.windowRef);
      if (!frame || (event.windowIncarnation && event.windowIncarnation !== frame.incarnation)) return;
      frame.native = event;
      if (event.message) this.setError(event.message);
      this.redraw();
    });
    ipcMain.handle("surf-ace-local-edit", async (event, edit: LocalEdit) => {
      const frame = this.frames.get(edit.windowRef);
      if (frame?.window.webContents !== event.sender) return;
      await this.local(edit).catch((error) => this.setError(String(error)));
    });
    ipcMain.on("surf-ace-pop-out", (event, { windowRef, paneRef }: { windowRef: string; paneRef: string }) => {
      const frame = this.frames.get(windowRef);
      if (frame?.window.webContents !== event.sender || !frame.panes.has(paneRef)) return;
      frame.popOut = frame.popOut === paneRef ? undefined : paneRef;
      this.redraw();
    });
    ipcMain.handle("surf-ace-drawing", async (event, input: {
      action: "begin" | "stroke" | "done" | "cancel"; windowRef: string; paneRef: string; strokes?: CompletedAnnotationFrame["strokes"];
    }) => {
      const frame = this.frames.get(input.windowRef);
      if (frame?.window.webContents !== event.sender) return false;
      try {
        if (input.action === "begin") return await this.beginDrawing(frame, input.paneRef);
        const draft = this.drawings.get(input.paneRef);
        if (!draft || draft.windowRef !== input.windowRef || draft.closing) return false;
        if (input.action === "stroke") {
          draft.pending.push(...input.strokes ?? []);
          draft.lastStroke = Date.now();
          draft.lastFlush ||= draft.lastStroke;
          this.armDrawingFlush(input.paneRef, draft);
          return true;
        }
        if (input.action === "done") {
          draft.closing = true;
          clearTimeout(draft.timer);
          try {
            await this.commitDrawing(input.windowRef, input.paneRef, {
              ...draft.frame, strokes: input.strokes ?? [], updatedAt: Date.now(),
            }, true, draft.pending);
          } catch (error) {
            draft.closing = false;
            throw error;
          }
        }
        this.dropDrawing(input.paneRef);
        this.redraw();
        frame.panes.get(input.paneRef)?.view.webContents.focus();
        return true;
      } catch (error) {
        this.setError(String(error));
        return false;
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

  private createFrame(local: LocalWindow): Frame {
    const ref = local.ref;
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
      ref, incarnation: randomUUID(), window, presentationRevision: 1, geometryKey: "", panes: new Map(), ready: Promise.resolve(),
    };
    if (this.appliance.configured) {
      window.setTitle(`Surf Ace Appliance: ${frame.incarnation}`);
      window.on("page-title-updated", (event) => event.preventDefault());
    }
    this.installInput(frame, window.webContents);
    this.frames.set(ref, frame);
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
      void this.local({ action: "place", windowRef: ref, bounds: window.getNormalBounds() })
        .catch((error) => this.setError(String(error)));
    };
    window.on("move", saveBounds);
    window.on("resize", () => {
      refresh();
      saveBounds();
    });
    window.on("show", refresh);
    const hidden = () => {
      for (const pane of frame.panes.values()) pane.finishPdfPaint?.();
      refresh();
    };
    window.on("hide", hidden);
    window.on("minimize", hidden);
    window.on("restore", refresh);
    window.on("close", (event) => {
      if (this.quitting) return;
      event.preventDefault();
      void this.local({ action: "closeWindow", windowRef: ref }).catch((error) => this.setError(String(error)));
    });
    window.webContents.on("render-process-gone", () => {
      if (this.quitting || window.isDestroyed()) return;
      for (const ref of frame.panes.keys()) this.dropDrawing(ref);
      loadChrome();
    });
    window.on("closed", () => {
      this.appliance.bridge?.dispose(ref, frame.incarnation, !this.quitting);
      for (const pane of frame.panes.values()) this.closeView(pane);
      for (const ref of frame.panes.keys()) this.dropDrawing(ref);
      frame.panes.clear();
    });
    return frame;
  }

  private closeView(pane: PaneView) {
    pane.epoch++;
    pane.finishPdfPaint?.();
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
    for (const [ref, frame] of this.frames) {
      if (state.windows.some((window) => window.ref === ref)) continue;
      this.frames.delete(ref);
      frame.window.hide();
      frame.window.destroy();
    }
    const visible: typeof state.names = [];
    const paints = state.windows.map(async (local) => {
      const frame = this.frames.get(local.ref) ?? this.createFrame(local);
      const windowName = this.badgesConfirmed ? state.names.find(({ ref }) => ref === local.ref) : undefined;
      const bounds = frame.window.getContentBounds();
      const leaves: Leaf[] = [];
      const dividers: Divider[] = [];
      const content = { x: 0, y: toolbar, width: bounds.width, height: Math.max(0, bounds.height - toolbar) };
      layout(local.tree, content, leaves, dividers);
      if (frame.popOut && !leaves.some(({ ref }) => ref === frame.popOut)) frame.popOut = undefined;
      const currentPanes = panes(local.tree);
      const geometryKey = JSON.stringify([leaves, frame.popOut, local.topologyRevision, currentPanes.map((pane) =>
        [current(pane)?.entryId, pane.scale])]);
      if (geometryKey !== frame.geometryKey) {
        frame.geometryKey = geometryKey;
        frame.presentationRevision++;
      }
      for (const [ref, pane] of frame.panes) {
        if (leaves.some((leaf) => leaf.ref === ref)) continue;
        frame.panes.delete(ref);
        this.dropDrawing(ref);
        frame.window.contentView.removeChildView(pane.view);
        this.closeView(pane);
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
          this.dropDrawing(ref);
          frame.window.contentView.removeChildView(previousPane.view);
          this.closeView(previousPane);
        }
        const pane = frame.panes.get(ref) ?? this.createPaneView(frame, ref);
        const label = windowName?.panes.find((candidate) => candidate.ref === ref)?.paneLabel;
        const height = Math.max(0, rect.height - header);
        const previous = pane.view.getBounds();
        const visible = !hidden && rect.width > 0 && height > 0;
        if (pane.pdfPaint && (previous.width !== rect.width || previous.height !== height ||
          (!pane.pdfFrame && !pane.finishPdfPaint && pane.phase !== "failed" && visible && this.visible(frame)))) {
          this.awaitPdfPaint(pane);
        }
        pane.view.setBounds({ ...rect, y: rect.y + header, height });
        const draft = this.drawings.get(ref);
        if (!visible) pane.finishPdfPaint?.();
        pane.view.setVisible(visible && !draft);
        if (pane.entry?.entryId !== entry?.entryId || pane.epoch === 0) this.navigate(frame, ref, pane, entry);
        if (pane.scale !== localPane.scale) {
          pane.scale = localPane.scale;
          this.scalePane(pane);
        }
        this.observeFrame(frame, ref, pane);
        const saved = localPane.drawings?.[entry?.entryId ?? localPane.blankEntryId];
        const delivery = saved && deliveryState(state.annotations, saved.eventId)?.phase;
        return {
          ref, rect, hidden, drawing: draft?.frame.frameId, popped: frame.popOut === ref, canPop: leaves.length > 1,
          annotation: saved ? delivery === "delivered" ? "Delivered" : delivery === "unavailable" ? "Saved locally · Delivery gap" : "Saved locally" : "",
          label: label === undefined ? "Pending name" : `${windowName!.windowLabel}${label}`,
          phase: pane.message ?? (entry && pane.phase === "loading" ? "Loading" : ""),
          source: entry && "url" in entry ? entry.url : "",
          name: localPane.name ?? (entry && "name" in entry ? entry.name : undefined),
          provenance: entry?.provenance?.controllerId, scale: localPane.scale,
          back: localPane.index > 0 || (localPane.index === -1 && localPane.history.length > 0),
          forward: localPane.index >= 0 && localPane.index + 1 < localPane.history.length,
        };
      });
      if (!this.appliance.configured) {
        const title = windowName ? `Surf Ace · ${windowName.windowLabel}` : "Surf Ace";
        if (frame.window.getTitle() !== title) frame.window.setTitle(title);
      }
      await frame.ready;
      if (this.frames.get(local.ref) !== frame || frame.window.isDestroyed()) return;
      try {
        await frame.window.webContents.executeJavaScript(
          `renderChrome(${JSON.stringify({ windowRef: local.ref, indicator: windowName?.windowLabel, status: this.error || this.status, panes: chrome, dividers: frame.popOut ? [] : dividers })})`,
        );
      } catch (error) {
        if (this.frames.get(local.ref) === frame && !frame.window.isDestroyed()) throw error;
        return;
      }
      if (update === this.updateNumber) this.projectAppliance(frame, local, leaves, dividers, bounds);
      if (windowName && this.visible(frame)) {
        visible.push({ ...windowName, panes: windowName.panes.filter(({ ref }) => {
          const leaf = visibleLeaves.find((item) => item.ref === ref);
          return !!leaf && leaf.rect.width > 0 && leaf.rect.height >= header;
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

  private projectAppliance(frame: Frame, local: LocalWindow, leaves: Leaf[], dividers: Divider[], bounds: Rectangle) {
    const bridge = this.appliance.bridge;
    const revision = frame.presentationRevision;
    if (!bridge) return;
    const eligible = (ref: string) => {
      const candidate = frame.panes.get(ref)?.rendererFrame;
      return candidate?.revision === revision ? candidate : undefined;
    };
    const key = JSON.stringify([revision, leaves.map(({ ref }) => eligible(ref)?.witness)]);
    if (frame.projectedKey === key) return;
    frame.projectedKey = key;
    const chromeLeaves = frame.popOut ? [{ ref: frame.popOut, rect: { x: 0, y: toolbar, width: bounds.width, height: Math.max(0, bounds.height - toolbar) } }] : leaves;
    const snapshot: PresentationSnapshot = {
      windowRef: frame.ref, windowIncarnation: frame.incarnation, revision, layoutRevision: local.topologyRevision,
      rootRect: { x: 0, y: 0, width: bounds.width, height: bounds.height },
      scale: screen.getDisplayMatching(frame.window.getBounds()).scaleFactor,
      panes: leaves.map(({ ref, rect }) => {
        const pane = panes(local.tree).find((candidate) => candidate.ref === ref)!;
        const entry = current(pane);
        const native = entry && "targetId" in entry ? pane.targets?.[entry.targetId] : undefined;
        return {
          paneRef: ref, entryId: entry?.entryId ?? null, nativeBinding: native?.launchToken,
          entryWitness: eligible(ref)?.witness,
          rect: { ...rect, y: rect.y + header, height: Math.max(0, rect.height - header) },
        };
      }),
      stacking: [...leaves.filter(({ ref }) => ref !== frame.popOut), ...leaves.filter(({ ref }) => ref === frame.popOut)].map(({ ref }) => ref),
      popOut: frame.popOut ? { paneRef: frame.popOut, viewport: {
        ...chromeLeaves[0].rect, y: toolbar + header, height: Math.max(0, chromeLeaves[0].rect.height - header),
      } } : null,
      chromeHitRects: [
        { x: 0, y: 0, width: bounds.width, height: toolbar },
        ...chromeLeaves.map(({ rect }) => ({ ...rect, height: Math.min(rect.height, header) })),
        ...(frame.popOut ? [] : dividers.map(({ rect }) => rect)),
      ],
    };
    void bridge.applyPresentation(snapshot).catch((error) => {
      this.setError("Appliance presentation unavailable · " + String(error));
    });
  }

  nativeStatus(windowRef: string) {
    const frame = this.frames.get(windowRef);
    return { presentationRevision: frame?.native?.presentationRevision, ...frame?.native };
  }

  private visible(frame: Frame) {
    return frame.window.isVisible() && !frame.window.isMinimized();
  }

  private createPaneView(frame: Frame, ref: string): PaneView {
    const view = new WebContentsView({ webPreferences: {
      backgroundThrottling: false, preload: join(__dirname, "viewer", "guest-preload.cjs"),
    } });
    view.setBackgroundColor("#ffffff");
    frame.window.contentView.addChildView(view);
    const pane: PaneView = {
      view, epoch: 0, ready: Promise.resolve(), phase: "loading", observing: false, selection: "", scrollOffset: { x: 0, y: 0 },
      scale: 1, scaleRevision: 0,
    };
    frame.panes.set(ref, pane);
    this.installInput(frame, view.webContents, ref);
    view.webContents.on("did-finish-load", () => this.scalePane(pane));
    view.webContents.on("render-process-gone", () => {
      if (this.quitting || frame.panes.get(ref) !== pane) return;
      frame.presentationRevision++;
      if (pane.entry) {
        this.observation({ paneRef: ref, entryId: pane.entry.entryId, phase: "failed", stage: "paint", presentationRevision: frame.presentationRevision, message: "Browser process exited" });
      }
      frame.panes.delete(ref);
      frame.window.contentView.removeChildView(view);
      this.closeView(pane);
      this.redraw();
    });
    return pane;
  }

  private awaitPdfPaint(pane: PaneView) {
    pane.finishPdfPaint?.();
    pane.pdfFrame = undefined;
    pane.rendererFrame = undefined;
    pane.pdfPaint = new Promise((resolve) => {
      pane.finishPdfPaint = () => {
        pane.finishPdfPaint = undefined;
        resolve();
      };
    });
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

  private navigate(frame: Frame, ref: string, pane: PaneView, entry?: Entry) {
    const contents = pane.view.webContents;
    if (pane.observing) contents.endFrameSubscription();
    pane.observing = false;
    pane.finishPdfPaint?.();
    pane.finishPdfPaint = undefined;
    pane.pdfPaint = undefined;
    pane.pdfFrame = undefined;
    pane.marker = undefined;
    pane.rendererFrame = undefined;
    if (entry?.kind === "pdf") this.awaitPdfPaint(pane);
    const epoch = ++pane.epoch;
    pane.entry = entry;
    pane.phase = "loading";
    pane.message = undefined;
    pane.selection = "";
    pane.scrollOffset = { x: 0, y: 0 };
    if (entry) this.observation({ paneRef: ref, entryId: entry.entryId, phase: "loading", presentationRevision: frame.presentationRevision });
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
      if (this.appliance.configured) pane.marker = await installEntryMarker(contents);
      if (pane.epoch !== epoch) return;
      pane.phase = "loaded";
      if (entry) this.observation({ paneRef: ref, entryId: entry.entryId, phase: "loaded", presentationRevision: frame.presentationRevision });
      this.observeFrame(frame, ref, pane);
      if (entry?.kind === "pdf") await contents.executeJavaScript("window.presentPDF()");
      this.redraw();
    })().catch((error) => {
      if (pane.epoch !== epoch) return;
      pane.phase = "failed";
      pane.finishPdfPaint?.();
      pane.message = error instanceof Error ? error.message : String(error);
      if (entry) this.observation({
        paneRef: ref, entryId: entry.entryId, phase: "failed", stage,
        presentationRevision: frame.presentationRevision, message: pane.message,
      });
      this.redraw();
    });
  }

  private observeFrame(frame: Frame, ref: string, pane: PaneView) {
    const { entry, epoch, view } = pane;
    const needsApplianceFrame = this.appliance.configured && pane.rendererFrame?.revision !== frame.presentationRevision;
    if (pane.observing || (pane.phase !== "loaded" && !(pane.phase === "displayed" && needsApplianceFrame)) ||
        !this.visible(frame) || !view.getVisible()) return;
    pane.observing = true;
    const recordFrame = (image: NativeImage) => {
      if (pane.epoch !== epoch || image.isEmpty() || !this.visible(frame) || !view.getVisible()) return;
      const viewport = view.getBounds();
      const { width, height } = image.getSize();
      const scale = screen.getDisplayMatching(frame.window.getBounds()).scaleFactor;
      if (width !== Math.round(viewport.width * scale) || height !== Math.round(viewport.height * scale)) return;
      if (entry?.kind === "pdf") {
        if (!hasPdfPage(image)) return;
      }
      if (this.appliance.configured && pane.rendererFrame?.revision !== frame.presentationRevision) {
        if (!pane.marker) return;
        const pixels = image.toBitmap();
        const zoom = view.webContents.getZoomFactor();
        const samples = pane.marker.map((rgb, index) => ({
          x: Math.floor((markerInset + (index + 0.5) * markerSize) * zoom),
          y: Math.floor((markerInset + markerSize / 2) * zoom), rgb,
        }));
        if (!samples.every(({ x, y, rgb }) => {
          const px = Math.floor((x + 0.5) * scale), py = Math.floor((y + 0.5) * scale);
          const at = (py * width + px) * 4;
          return px < width && py < height && pixels[at + 2] === rgb[0] && pixels[at + 1] === rgb[1] && pixels[at] === rgb[2];
        })) return;
        pane.rendererFrame = {
          revision: frame.presentationRevision,
          witness: { entryId: entry?.entryId ?? null, samples: samples.map(({ x, y, rgb }) => ({ x: viewport.x + x, y: viewport.y + y, rgb })) },
        };
        this.redraw();
      }
      if (entry?.kind === "pdf") {
        pane.pdfFrame = image;
        pane.finishPdfPaint?.();
      } else {
        view.webContents.endFrameSubscription();
        pane.observing = false;
      }
      this.markDisplayed(frame, ref, pane);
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

  private markDisplayed(frame: Frame, ref: string, pane: PaneView) {
    if (pane.phase !== "loaded") return;
    pane.phase = "displayed";
    if (pane.entry) this.observation({ paneRef: ref, entryId: pane.entry.entryId, phase: "displayed", presentationRevision: frame.presentationRevision });
  }

  private async beginDrawing(frame: Frame, ref: string) {
    const local = this.state().windows.find((window) => window.ref === frame.ref);
    const pane = local && panes(local.tree).find((item) => item.ref === ref);
    if (!pane) return false;
    const entry = current(pane);
    const image = await this.capture(ref, entry?.entryId ?? null);
    const at = Date.now();
    const frameId = randomUUID();
    const draft: CompletedAnnotationFrame = {
      frameId, contextKey: randomUUID(), entryId: entry?.entryId ?? pane.blankEntryId,
      presentationRevision: image.presentationRevision, viewport: image.viewport,
      openedAt: at, updatedAt: at, strokes: [],
      image: image.bytes.toString("base64"), url: entry && "url" in entry ? entry.url : undefined,
    };
    this.drawings.set(ref, { windowRef: frame.ref, frame: draft, pending: [], lastFlush: 0, lastStroke: at, closing: false });
    this.redraw();
    return { frameId, image: draft.image, strokes: pane.drawings?.[draft.entryId]?.frame.strokes ?? [] };
  }

  private dropDrawing(ref: string) {
    clearTimeout(this.drawings.get(ref)?.timer);
    this.drawings.delete(ref);
  }

  private armDrawingFlush(ref: string, draft: DrawingDraft) {
    clearTimeout(draft.timer);
    if (draft.closing || !draft.pending.length || this.drawings.get(ref) !== draft) return;
    const due = Math.min(draft.lastStroke + drawingIdleMs, draft.lastFlush + drawingMaxIntervalMs);
    draft.timer = setTimeout(() => {
      const delta = draft.pending.splice(0);
      const frame = { ...draft.frame, updatedAt: Date.now() };
      draft.lastFlush = frame.updatedAt;
      void this.commitDrawing(draft.windowRef, ref, frame, false, delta).catch((error) => {
        if (!draft.closing && this.drawings.get(ref) === draft) draft.pending.unshift(...delta);
        this.setError(String(error));
      });
    }, Math.max(0, due - Date.now()));
  }

  private installInput(frame: Frame, contents: WebContents, paneRef?: string) {
    contents.on("context-menu", (_event, params) => {
      const items: Electron.MenuItemConstructorOptions[] = params.isEditable ?
        [{ role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }] :
        [{ role: "copy", enabled: Boolean(params.selectionText) }, { role: "selectAll" }];
      if (paneRef) {
        items.push({ type: "separator" }, {
          label: "Page Back", enabled: contents.navigationHistory.canGoBack(), click: () => contents.navigationHistory.goBack(),
        }, {
          label: "Page Forward", enabled: contents.navigationHistory.canGoForward(), click: () => contents.navigationHistory.goForward(),
        });
      }
      Menu.buildFromTemplate(items).popup({ window: frame.window });
    });
    if (!paneRef) return;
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
      void this.local({ action, windowRef: frame.ref, paneRef }).catch((error) => this.setError(String(error)));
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

  reserveCapture(paneRef: string, entryId: string | null): CaptureReservation {
    for (const frame of this.frames.values()) {
      const pane = frame.panes.get(paneRef);
      if (!pane || (pane.entry?.entryId ?? null) !== entryId) continue;
      return {
        windowRef: frame.ref, windowIncarnation: frame.incarnation, paneRef, guestId: pane.view.webContents.id,
        epoch: pane.epoch, entryId, presentationRevision: frame.presentationRevision,
        windowBounds: frame.window.getContentBounds(), viewport: this.viewport(frame, pane),
        drawingId: this.drawings.get(paneRef)?.frame.frameId,
      };
    }
    throw new Error("The requested presentation is no longer available");
  }

  async capture(paneRef: string, entryId: string | null, includeDrawings = false, reservation = this.reserveCapture(paneRef, entryId)): Promise<{
    bytes: Buffer; width: number; height: number; viewport: Viewport; presentationRevision: number; composition?: Composition;
  }> {
    const frame = this.frames.get(reservation.windowRef);
    const pane = frame?.panes.get(paneRef);
    if (frame && pane) {
      const requireReservedPresentation = () => {
        const current = this.reserveCapture(paneRef, entryId);
        if (JSON.stringify(current) !== JSON.stringify(reservation)) throw new Error("The reserved capture presentation changed");
      };
      requireReservedPresentation();
      await pane.ready;
      requireReservedPresentation();
      if (pane.phase === "failed") throw new Error(pane.message);
      const drawing = this.drawings.get(paneRef);
      if (!this.visible(frame) || (frame.popOut && frame.popOut !== paneRef) || (!drawing && !pane.view.getVisible())) {
        throw new Error("The pane has no visible viewport");
      }
      const presentationRevision = frame.presentationRevision;
      const viewport = reservation.viewport;
      if (this.appliance.configured) {
        if (!this.appliance.bridge) throw new Error("Appliance capture is unavailable");
        const result = await this.appliance.bridge.capture({ windowRef: frame.ref, paneRef, entryId, presentationRevision });
        requireReservedPresentation();
        if (result.entryId !== entryId || result.windowIncarnation !== frame.incarnation ||
            result.presentationRevision !== presentationRevision) throw new Error("The composed frame does not match the requested presentation");
        const { png, width, height, outputId, logicalRect, pixelRect, rotation, scale } = result;
        return {
          bytes: Buffer.from(png), width, height, presentationRevision,
          viewport: { ...viewport, width: logicalRect.width, height: logicalRect.height, scale },
          composition: { outputId, logicalRect, pixelRect, rotation, scale },
        };
      }
      let image: NativeImage;
      if (drawing) {
        const drawn = includeDrawings ?
          await frame.window.webContents.executeJavaScript(`drawingPng(${JSON.stringify(paneRef)})`) as string | undefined : undefined;
        const image = Buffer.from(drawn ?? drawing.frame.image, "base64");
        requireReservedPresentation();
        const native = nativeImage.createFromBuffer(image);
        return {
          bytes: image, ...native.getSize(), viewport: drawing.frame.viewport,
          presentationRevision: drawing.frame.presentationRevision,
        };
      }
      if (pane.pdfPaint) {
        await pane.pdfPaint;
        if (!pane.pdfFrame || !this.visible(frame)) throw new Error("The PDF page was not presented in the requested viewport");
        image = pane.pdfFrame;
      } else {
        image = await pane.view.webContents.capturePage(undefined, { stayAwake: true }).catch((error: Error) => {
          throw new Error("Chromium could not copy the pane frame: " + error.message);
        });
      }
      requireReservedPresentation();
      if (image.isEmpty()) throw new Error("Chromium returned an empty frame");
      this.markDisplayed(frame, paneRef, pane);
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
      return { bytes, width, height, viewport, presentationRevision };
    }
    throw new Error("The requested presentation is no longer available");
  }
}
