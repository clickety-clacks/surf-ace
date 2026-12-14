import { fileURLToPath } from "node:url";
import { BrowserWindow, ipcMain, type NativeImage, type Rectangle, screen, WebContentsView } from "electron";
import { current, panes, type Entry, type State, type Tree } from "./model.js";

export type LocalEdit =
  { action: "open" | "closeWindow"; windowRef: string } |
  { action: "split" | "close" | "back" | "forward" | "pdf" | "url"; windowRef: string; paneRef: string; url?: string };

const origin = "surf-view://app";
const toolbar = 47;
const header = 42;
const spacing = 4;

// The packaged PDF viewer reveals its canvas and changes its toolbar in
// one DOM update. Sample that toolbar in Chromium's actual captured frame.
function hasPdfPage(image: NativeImage) {
  const [blue, green, red] = image.crop({ x: 1, y: 1, width: 1, height: 1 }).toBitmap();
  return red < 170 && green > 195 && blue > 155 && green > blue;
}

function layout(tree: Tree, rect: Rectangle): { ref: string; rect: Rectangle }[] {
  if ("ref" in tree) return [{ ref: tree.ref, rect }];
  const { x, y, width, height } = rect;
  if (tree.axis === "x") {
    const left = Math.max(0, Math.floor((width - spacing) / 2));
    return [...layout(tree.first, { x, y, width: left, height }),
      ...layout(tree.second, { x: x + left + spacing, y, width: Math.max(0, width - left - spacing), height })];
  }
  const top = Math.max(0, Math.floor((height - spacing) / 2));
  return [...layout(tree.first, { x, y, width, height: top }),
    ...layout(tree.second, { x, y: y + top + spacing, width, height: Math.max(0, height - top - spacing) })];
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
};
type Frame = {
  window: BrowserWindow;
  panes: Map<string, PaneView>;
  ready: Promise<void>;
};
type ViewEvent = { paneRef: string; entryId: string; phase: "loaded" | "displayed" | "failed"; message?: string };

export class Views {
  private frames = new Map<string, Frame>();
  private status = "Looking for fleet";
  private error = "";
  private updateNumber = 0;
  private painting = Promise.resolve();
  private lastTrace = "";
  quitting = false;

  constructor(
    private state: () => State,
    private local: (edit: LocalEdit) => Promise<void>,
    private observation: (event: ViewEvent) => void,
  ) {
    ipcMain.handle("demo-local-edit", async (event, edit: LocalEdit) => {
      const frame = this.frames.get(edit.windowRef);
      if (frame?.window.webContents !== event.sender) return;
      await this.local(edit).catch((error) => this.setError(String(error)));
    });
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

  private createFrame(ref: string): Frame {
    const window = new BrowserWindow({
      width: 1120, height: 780, minWidth: 320, minHeight: 200, show: false,
      title: "Surf Ace",
      backgroundColor: "#151d28",
      webPreferences: {
        preload: fileURLToPath(new URL("../ui/preload.cjs", import.meta.url)),
        backgroundThrottling: false,
      },
    });
    window.setMenuBarVisibility(false);
    const frame = { window, panes: new Map<string, PaneView>(), ready: Promise.resolve() };
    this.frames.set(ref, frame);
    const loadChrome = () => {
      frame.ready = window.loadURL(origin + "/chrome.html");
      this.redraw();
    };
    const refresh = () => this.redraw();
    frame.ready = window.loadURL(origin + "/chrome.html").then(() => {
      if (!window.isDestroyed()) window.show();
    });
    window.on("resize", refresh);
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
      if (!this.quitting && !window.isDestroyed()) loadChrome();
    });
    window.on("closed", () => {
      for (const pane of frame.panes.values()) this.closeView(pane);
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
      const frame = this.frames.get(local.ref) ?? this.createFrame(local.ref);
      const windowName = state.names.find(({ ref }) => ref === local.ref);
      const bounds = frame.window.getContentBounds();
      const leaves = layout(local.tree, { x: 0, y: toolbar, width: bounds.width, height: Math.max(0, bounds.height - toolbar) });
      const currentPanes = panes(local.tree);
      for (const [ref, pane] of frame.panes) {
        if (leaves.some((leaf) => leaf.ref === ref)) continue;
        frame.panes.delete(ref);
        frame.window.contentView.removeChildView(pane.view);
        this.closeView(pane);
      }
      const chrome = leaves.map(({ ref, rect }) => {
        const localPane = currentPanes.find((candidate) => candidate.ref === ref)!;
        const entry = current(localPane);
        const previousPane = frame.panes.get(ref);
        // A different PDF gets its own surface so its first frame cannot be
        // confused with the previous document's ready frame.
        if (entry?.kind === "pdf" && previousPane?.entry && previousPane.entry.entryId !== entry.entryId) {
          frame.panes.delete(ref);
          frame.window.contentView.removeChildView(previousPane.view);
          this.closeView(previousPane);
        }
        const pane = frame.panes.get(ref) ?? this.createPaneView(frame, ref);
        const label = windowName?.panes.find((candidate) => candidate.ref === ref)?.paneLabel;
        const height = Math.max(0, rect.height - header);
        const previous = pane.view.getBounds();
        if (pane.pdfPaint && (previous.width !== rect.width || previous.height !== height)) this.awaitPdfPaint(pane);
        pane.view.setBounds({ ...rect, y: rect.y + header, height });
        pane.view.setVisible(rect.width > 0 && height > 0);
        if (pane.entry?.entryId !== entry?.entryId || pane.epoch === 0) this.navigate(frame, ref, pane, entry);
        this.observeFrame(frame, ref, pane);
        return {
          ref, rect, label: label === undefined ? "Pending name" : `${windowName!.windowLabel}${label}`,
          phase: pane.message ?? (entry && pane.phase === "loading" ? "Loading" : ""),
          source: entry?.kind === "pdf" ? "PDF" : entry?.url ?? "",
          back: localPane.index > 0, forward: localPane.index + 1 < localPane.history.length,
        };
      });
      frame.window.setTitle(windowName ? `Surf Ace · ${windowName.windowLabel}` : "Surf Ace");
      await frame.ready;
      if (this.frames.get(local.ref) !== frame || frame.window.isDestroyed()) return;
      try {
        await frame.window.webContents.executeJavaScript(
          `renderChrome(${JSON.stringify({ windowRef: local.ref, indicator: windowName?.windowLabel, status: this.error || this.status, panes: chrome })})`,
        );
      } catch (error) {
        if (this.frames.get(local.ref) === frame && !frame.window.isDestroyed()) throw error;
        return;
      }
      if (windowName && this.visible(frame)) {
        visible.push({ ...windowName, panes: windowName.panes.filter(({ ref }) => {
          const leaf = leaves.find((item) => item.ref === ref);
          return !!leaf && leaf.rect.width > 0 && leaf.rect.height >= header;
        }) });
      }
    });
    await Promise.all(paints);
    if (update !== this.updateNumber) return;
    visible.sort((a, b) => a.ref.localeCompare(b.ref));
    const fleetId = state.binding?.fleetId ?? null;
    const installationId = state.binding?.installationId ?? null;
    const badgeState = JSON.stringify([fleetId, installationId, state.revision, visible]);
    if (badgeState !== this.lastTrace) {
      this.lastTrace = badgeState;
      console.error(JSON.stringify({
        type: "badgeTrace", fleetId, installationId,
        revision: state.revision, windows: visible,
      }));
    }
  }

  private visible(frame: Frame) {
    return frame.window.isVisible() && !frame.window.isMinimized();
  }

  private createPaneView(frame: Frame, ref: string): PaneView {
    const view = new WebContentsView({ webPreferences: { backgroundThrottling: false } });
    view.setBackgroundColor("#ffffff");
    frame.window.contentView.addChildView(view);
    const pane: PaneView = {
      view, epoch: 0, ready: Promise.resolve(), phase: "loading", observing: false,
    };
    frame.panes.set(ref, pane);
    view.webContents.on("render-process-gone", () => {
      if (this.quitting || frame.panes.get(ref) !== pane) return;
      if (pane.entry) {
        this.observation({ paneRef: ref, entryId: pane.entry.entryId, phase: "failed", message: "Browser process exited" });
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
    pane.pdfPaint = new Promise((resolve) => { pane.finishPdfPaint = resolve; });
  }

  private navigate(frame: Frame, ref: string, pane: PaneView, entry?: Entry) {
    const contents = pane.view.webContents;
    if (pane.observing) contents.endFrameSubscription();
    pane.observing = false;
    pane.finishPdfPaint?.();
    pane.finishPdfPaint = undefined;
    pane.pdfPaint = undefined;
    pane.pdfFrame = undefined;
    if (entry?.kind === "pdf") this.awaitPdfPaint(pane);
    const epoch = ++pane.epoch;
    pane.entry = entry;
    pane.phase = "loading";
    pane.message = undefined;
    let url = origin + "/empty.html";
    if (entry?.kind === "url") url = entry.url;
    if (entry?.kind === "pdf") url = origin + "/pdf.html?id=" + encodeURIComponent(entry.entryId);
    pane.ready = (async () => {
      await contents.loadURL(url);
      if (entry?.kind === "pdf") await contents.executeJavaScript("window.pdfReady");
      if (pane.epoch !== epoch) return;
      pane.phase = "loaded";
      if (entry) this.observation({ paneRef: ref, entryId: entry.entryId, phase: "loaded" });
      this.observeFrame(frame, ref, pane);
      if (entry?.kind === "pdf") await contents.executeJavaScript("window.presentPDF()");
      this.redraw();
    })().catch((error) => {
      if (pane.epoch !== epoch) return;
      pane.phase = "failed";
        pane.message = error instanceof Error ? error.message : String(error);
      if (entry) this.observation({ paneRef: ref, entryId: entry.entryId, phase: "failed", message: pane.message });
      this.redraw();
    });
  }

  private observeFrame(frame: Frame, ref: string, pane: PaneView) {
    const { entry, epoch, view } = pane;
    if (pane.observing || pane.phase !== "loaded" || !this.visible(frame) || !view.getVisible()) return;
    pane.observing = true;
    view.webContents.beginFrameSubscription(false, (image) => {
      if (pane.epoch !== epoch || image.isEmpty() || !this.visible(frame) || !view.getVisible()) return;
      if (entry?.kind === "pdf") {
        if (!hasPdfPage(image)) return;
        const viewport = view.getBounds();
        const { width, height } = image.getSize();
        const scale = screen.getDisplayMatching(frame.window.getBounds()).scaleFactor;
        if (width !== Math.round(viewport.width * scale) || height !== Math.round(viewport.height * scale)) return;
        pane.pdfFrame = image;
        pane.finishPdfPaint?.();
      } else {
        view.webContents.endFrameSubscription();
        pane.observing = false;
      }
      if (pane.phase !== "loaded") return;
      pane.phase = "displayed";
      if (entry) this.observation({ paneRef: ref, entryId: entry.entryId, phase: "displayed" });
    });
  }

  async capture(paneRef: string, entryId: string | null) {
    for (const frame of this.frames.values()) {
      const pane = frame.panes.get(paneRef);
      if (!pane || (pane.entry?.entryId ?? null) !== entryId) continue;
      const epoch = pane.epoch;
      await pane.ready;
      if (pane.epoch !== epoch) throw new Error("The pane changed before capture");
      if (pane.phase === "failed") throw new Error(pane.message);
      if (!this.visible(frame) || !pane.view.getVisible()) throw new Error("The pane has no visible viewport");
      const bounds = pane.view.getBounds();
      let image: NativeImage;
      if (pane.pdfPaint) {
        await pane.pdfPaint;
        if (!pane.pdfFrame || !this.visible(frame)) throw new Error("The PDF page was not presented in the requested viewport");
        image = pane.pdfFrame;
      } else {
        image = await pane.view.webContents.capturePage(undefined, { stayAwake: true }).catch((error: Error) => {
          throw new Error("Chromium could not copy the pane frame: " + error.message);
        });
      }
      const currentBounds = pane.view.getBounds();
      if (pane.epoch !== epoch || bounds.width !== currentBounds.width || bounds.height !== currentBounds.height) {
        throw new Error("The presentation changed during capture");
      }
      if (image.isEmpty()) throw new Error("Chromium returned an empty frame");
      const { width, height } = image.getSize();
      return { bytes: image.toPNG(), width, height };
    }
    throw new Error("The requested presentation is no longer available");
  }
}
