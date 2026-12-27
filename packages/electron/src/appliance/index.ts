import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addAbortSignal } from "node:stream";
import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  compositorPaneIdForSurface,
  nativePaneInstanceIdsForCompositor,
  nativePaneWindowGroupsFromCompositorStatus,
  requestForCompositor,
  type CompositorControlResponse,
  type CompositorOverlayRegion,
  type NativePaneMaterialization,
} from "../native-pane-bridge.js";
import {
  panePresentationRequest,
  type ObservedPresentationHost,
  type PresentationWindowRoute,
  type PanePresentationRequest,
} from "../pane-presentation.js";

export type ApplianceRect = { x: number; y: number; width: number; height: number };
export type RendererFrame = { frameId: string };

type EntryWitness = { entry_id: string | null } &
  ({ renderer_frame: RendererFrame } | { native_launch_token: string });

export type AppliancePresentation = {
  windowRef: string;
  windowIncarnation: string;
  windowTitle: string;
  revision: number;
  materialization: NativePaneMaterialization;
  panes: ReadonlyArray<{
    paneRef: string;
    entryId: string | null;
    viewport: ApplianceRect;
    rendererFrame?: RendererFrame;
    nativeBinding?: string;
  }>;
  selected: { paneId: number; paneLineageId: string; overlay: ApplianceRect; content: ApplianceRect } | null;
  overlays: readonly CompositorOverlayRegion[];
};

type CaptureInput = { windowRef: string; paneRef: string; entryId: string | null; presentationRevision: number };

type Layout = {
  panes: Record<string, ApplianceRect>;
  overlay_regions: readonly CompositorOverlayRegion[];
  entry_witnesses?: Record<string, EntryWitness>;
};

type ApplianceRoute = PresentationWindowRoute & { window_incarnation: string };
type ApplianceHost = ObservedPresentationHost & { window_incarnation?: string };

type CaptureIdentity = {
  window_id: string;
  window_incarnation: string;
  surface_epoch: string;
  host_incarnation: string;
  request_revision: number;
  focus: unknown;
};

export type ApplianceObservation = {
  phase: "pending" | "applied" | "unavailable" | "failed" | "superseded";
  revision: number | null;
  host: ObservedPresentationHost | null;
  focus: unknown;
  nativeGroups: ReturnType<typeof nativePaneWindowGroupsFromCompositorStatus>;
  overlayRegions: unknown;
  message?: string;
};

export type ApplianceCapture =
  | { ok: true; png: Buffer; entryId: string | null; revision: number; geometry: CaptureGeometry }
  | { ok: false; code: "superseded" | "capture_unavailable"; message: string };

export type CaptureGeometry = {
  presentation: CaptureIdentity;
  logicalRect: ApplianceRect;
  physicalPixelRect: ApplianceRect;
  displayScaleFactor: number;
  rotation: 0 | 90 | 180 | 270;
  outputId: string;
  rendererBufferSerial?: number;
  rendererFrameId?: string;
  nativeLaunchToken?: string;
  nativeBufferSerial?: number;
  presentedEntry: { entry_id: string | null };
};

type RawCaptureGeometry = Omit<CaptureGeometry, "rotation"> & { rotation: "deg0" | "deg90" | "deg180" | "deg270" };
const degrees = { deg0: 0, deg90: 90, deg180: 180, deg270: 270 } as const;

type Status = {
  pane_presentation_host?: ApplianceHost;
  pane_presentations?: Array<PanePresentationRequest & { layout?: Layout; window_route: ApplianceRoute }>;
  overlay_regions?: { activeRevision?: number; regions?: unknown };
  runtime?: { active_focus_target?: unknown; last_diagnostic?: string };
};

const STATUS_INTERVAL_MS = 500;
const MAX_RECONNECT_DELAY_MS = 10_000;
// The compositor answers in milliseconds, or in a second or two when it encodes a large picture.
const COMPOSITOR_LIMIT_MS = 10_000;
// A native program opens its window in its own time, like a page.
const PROGRAM_LIMIT_MS = 30_000;

class CompositorConnectionError extends Error {
  constructor(message: string, readonly sent: boolean, cause?: unknown) {
    super(message, { cause });
  }
}

/** The compositor released nothing for this detach: none of its requests reached it, or the first answer refused. */
export class NativeDetachRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NativeDetachRefused";
  }
}

/** A detach request reached, or may have reached, the compositor and no acknowledgement followed. Its program may be gone. */
export class NativeDetachUncertain extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NativeDetachUncertain";
  }
}

function send(socketPath: string, request: object, signal: AbortSignal): Promise<CompositorControlResponse> {
  return new Promise((resolve, reject) => {
    // Not createConnection's `signal` option: Node keeps that listener on the signal until it
    // aborts, so every status poll's socket and reply stayed reachable for the life of the
    // window. addAbortSignal removes its listener when the socket closes.
    const socket = addAbortSignal(signal, createConnection({ path: socketPath }));
    socket.setEncoding("utf8");
    let buffer = "";
    let sent = false;
    // A stopped compositor still accepts the connection.
    socket.setTimeout(COMPOSITOR_LIMIT_MS, () => socket.destroy(
      new Error(`no reply in ${COMPOSITOR_LIMIT_MS / 1000} seconds`)));
    socket.once("error", (error) => reject(new CompositorConnectionError("The compositor is not answering: " + error.message, sent, error)));
    socket.once("close", () => reject(new CompositorConnectionError("The compositor closed before sending a reply", sent)));
    socket.once("connect", () => {
      sent = true;
      socket.write(JSON.stringify(request) + "\n");
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        resolve(JSON.parse(buffer.slice(0, newline)) as CompositorControlResponse);
      } catch (error) {
        reject(error);
      } finally {
        socket.destroy();
      }
    });
  });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Per-window appliance bridge. The compositor reports device focus and actual native ownership. */
export class ApplianceBridge {
  private readonly lifetime = new AbortController();
  private readonly listeners = new Set<(state: ApplianceObservation) => void>();
  private current: AppliancePresentation | null = null;
  private applied: { snapshot: AppliancePresentation; host: ObservedPresentationHost; revision: number } | null = null;
  private wireRevision = 0;
  private route: ApplianceRoute | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private monitor: ReturnType<typeof setTimeout> | undefined;
  private retryDelay = STATUS_INTERVAL_MS;
  private observation: ApplianceObservation = {
    phase: "pending", revision: null, host: null, focus: null, nativeGroups: [], overlayRegions: null,
  };

  constructor(private readonly socketPath: string) {}

  subscribe(listener: (state: ApplianceObservation) => void): () => void {
    this.listeners.add(listener);
    listener(this.observation);
    this.schedule(0);
    return () => this.listeners.delete(listener);
  }

  applyPresentation(snapshot: AppliancePresentation): Promise<ApplianceObservation> {
    const requested = structuredClone(snapshot);
    this.current = requested;
    this.schedule(STATUS_INTERVAL_MS);
    return this.serial(async () => {
      if (this.current !== requested) return { ...this.observation, phase: "superseded", revision: requested.revision };
      return this.reconcile();
    });
  }

  async setNativeTarget(intent: {
    operationId: string;
    launch: NativePaneMaterialization;
  }): Promise<{ operationId: string; phase: "pending" | "failed" | "unknown"; message?: string }> {
    return this.serial(async () => {
      const { operationId, launch } = intent;
      let request: object | undefined;
      try {
        request = requestForCompositor({
          ...launch,
          op: "native_pane.host",
          panes: launch.panes.map((pane) => ({
            ...pane,
            binding_id: operationId,
            process: pane.process ?? (pane.nativeApp && { command: pane.nativeApp.appId, args: pane.nativeApp.args }),
            windowGroup: pane.windowGroup && {
              ...pane.windowGroup,
              launchIdentity: {
                ...pane.windowGroup.launchIdentity,
                targetId: pane.content_id,
              },
            },
          })),
        });
        const reply = await this.request(request);
        this.schedule(0);
        return reply.ok === true
          ? { operationId, phase: "pending" }
          : { operationId, phase: "failed", message: String(reply.error) };
      } catch (error) {
        this.schedule(0);
        const sent = request && !(error instanceof CompositorConnectionError && !error.sent);
        return { operationId, phase: sent ? "unknown" : "failed", message: message(error) };
      }
    });
  }

  async releaseNativeTarget(surfaceRef: string, paneRef: string, launchToken: string): Promise<void> {
    const request = {
      type: "native_pane.detach",
      pane_id: compositorPaneIdForSurface(surfaceRef, paneRef),
      launch_token: launchToken,
    };
    const deadline = performance.now() + COMPOSITOR_LIMIT_MS;
    // The compositor releases the program when it receives the request, before it answers. Once one
    // request may have arrived, no later answer or silence can say the program is still there.
    let delivered = false;
    for (;;) {
      let waiting = "The compositor has not cleared the program from the screen";
      const reply = await this.serial(() => this.request(request)).catch((error: unknown) => {
        if (!(error instanceof CompositorConnectionError) || this.lifetime.signal.aborted) throw error;
        waiting = error.message;
        delivered ||= error.sent;
        return undefined;
      });
      if (reply?.ok === true) return;
      if (reply?.ok === false && reply.pending !== true) {
        throw delivered ? new NativeDetachUncertain(String(reply.error)) : new NativeDetachRefused(String(reply.error));
      }
      if (reply && reply.pending !== true) throw new Error("compositor returned no detach disposition");
      delivered ||= !!reply;
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        const text = `${waiting}. The pane is still open, but its program may still close. Try again when the compositor is back`;
        throw delivered ? new NativeDetachUncertain(text) : new NativeDetachRefused(text);
      }
      await pause(Math.min(this.retryDelay, remaining), undefined, { signal: this.lifetime.signal });
    }
  }

  /** Throws unless the compositor answers now. */
  async answering(): Promise<void> {
    await this.request({ type: "get_status" });
  }

  private entryWitness(snapshot: AppliancePresentation, pane: AppliancePresentation["panes"][number]): EntryWitness | undefined {
    const binding = pane.nativeBinding ??
      snapshot.materialization.panes.find(({ id }) => String(id) === pane.paneRef)?.binding_id;
    if (binding) return { entry_id: pane.entryId, native_launch_token: binding };
    if (pane.rendererFrame) {
      return { entry_id: pane.entryId, renderer_frame: { frameId: pane.rendererFrame.frameId } };
    }
    return undefined;
  }

  /** Asks the compositor now whether it shows this window, so a capture never trusts an old answer. */
  async accepted(): Promise<void> {
    const deadline = performance.now() + COMPOSITOR_LIMIT_MS;
    for (;;) {
      const { phase, message } = await this.serial(() => this.reconcile());
      if (phase === "applied") return;
      if (phase === "unavailable") throw new Error(message);
      if (performance.now() >= deadline) {
        throw new Error("The compositor is not showing this window" + (message ? `: ${message}` : ""));
      }
      await pause(STATUS_INTERVAL_MS, undefined, { signal: this.lifetime.signal });
    }
  }

  async capture(input: CaptureInput): Promise<ApplianceCapture> {
    const native = this.current?.panes.some(({ paneRef, nativeBinding }) => paneRef === input.paneRef && nativeBinding);
    const deadline = performance.now() + (native ? PROGRAM_LIMIT_MS : COMPOSITOR_LIMIT_MS);
    try {
      for (;;) {
        const capture = await this.serial(() => this.captureFrame(input));
        if (capture) return capture;
        if (performance.now() >= deadline) {
          throw new Error(native ? `The native program has shown nothing after ${PROGRAM_LIMIT_MS / 1000} seconds` :
            "The compositor has not drawn this pane");
        }
        await pause(STATUS_INTERVAL_MS, undefined, { signal: this.lifetime.signal });
      }
    } catch (error) {
      return { ok: false, code: "capture_unavailable", message: message(error) };
    }
  }

  private async captureFrame(input: CaptureInput): Promise<ApplianceCapture | undefined> {
    const snapshot = this.current;
    if (!snapshot || snapshot.windowRef !== input.windowRef ||
        snapshot.revision !== input.presentationRevision) {
      return { ok: false, code: "superseded", message: "requested appliance presentation is no longer applied" };
    }
    const pane = snapshot.panes.find((candidate) => candidate.paneRef === input.paneRef);
    if (!pane || pane.entryId !== input.entryId) {
      return { ok: false, code: "superseded", message: "requested appliance entry is no longer visible" };
    }
    const applied = this.applied;
    if (applied?.snapshot !== snapshot) {
      if (this.observation.phase === "failed" || this.observation.phase === "unavailable") {
        return { ok: false, code: "capture_unavailable", message: this.observation.message ?? "appliance presentation failed" };
      }
      return undefined;
    }
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), "surf-ace-capture-"));
      const path = join(directory, "pane.png");
      const presentation: CaptureIdentity = {
        window_id: snapshot.windowRef,
        window_incarnation: applied.snapshot.windowIncarnation,
        surface_epoch: applied.snapshot.materialization.focus.surfaceEpoch,
        host_incarnation: applied.host.host_incarnation,
        request_revision: applied.revision,
        focus: this.observation.focus,
      };
      const response = await this.request({
        type: "capture_presentation_pane",
        pane_id: compositorPaneIdForSurface(applied.snapshot.materialization.focus.surfaceId, pane.paneRef),
        output_path: path,
        presentation,
        expected_entry: { entry_id: pane.entryId },
      });
      if (this.current?.windowRef !== input.windowRef || this.current.revision !== input.presentationRevision) {
        return { ok: false, code: "superseded", message: "requested appliance presentation changed" };
      }
      if (response.pending === true) return undefined;
      if (response.ok !== true) throw new Error(String(response.error));
      const frame = response.geometry as RawCaptureGeometry | undefined;
      const witness = this.entryWitness(applied.snapshot, pane);
      const witnessed = witness && frame && ("native_launch_token" in witness
        ? frame.nativeLaunchToken === witness.native_launch_token && Number.isSafeInteger(frame.nativeBufferSerial)
        : frame.rendererFrameId === witness.renderer_frame.frameId && Number.isSafeInteger(frame.rendererBufferSerial));
      if (!witnessed || !frame || !isDeepStrictEqual(frame.presentation, presentation) ||
          frame.presentedEntry?.entry_id !== pane.entryId || !frame.outputId ||
          degrees[frame.rotation] === undefined) {
        throw new Error("compositor returned no matching entry, output and presentation evidence");
      }
      const geometry = { ...frame, rotation: degrees[frame.rotation] };
      return {
        ok: true, png: await readFile(path), entryId: frame.presentedEntry.entry_id,
        revision: applied.snapshot.revision, geometry,
      };
    } catch (error) {
      return { ok: false, code: "capture_unavailable", message: message(error) };
    } finally {
      if (directory !== undefined) await rm(directory, { force: true, recursive: true });
    }
  }

  async dispose(): Promise<void> {
    this.lifetime.abort();
    clearTimeout(this.monitor);
    this.listeners.clear();
    if (this.route) {
      await send(this.socketPath, {
        type: "pane_presentation.retire_window", route: this.route,
      }, new AbortController().signal).catch(() => {});
    }
  }

  private schedule(delay: number): void {
    if (this.lifetime.signal.aborted) return;
    clearTimeout(this.monitor);
    this.monitor = setTimeout(() => void this.serial(async () => {
      await this.reconcile();
      this.schedule(this.retryDelay === STATUS_INTERVAL_MS ? this.retryDelay : Math.random() * this.retryDelay);
    }), delay);
    this.monitor.unref();
  }

  private serial<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action);
    this.queue = result.catch(() => {});
    return result;
  }

  private request(request: object): Promise<CompositorControlResponse> {
    return send(this.socketPath, request, this.lifetime.signal);
  }

  private publish(state: ApplianceObservation): ApplianceObservation {
    if (isDeepStrictEqual(state, this.observation)) return this.observation;
    this.observation = state;
    for (const listener of this.listeners) listener(state);
    return state;
  }

  private async reconcile(): Promise<ApplianceObservation> {
    const snapshot = this.current;
    try {
      const result = await this.request({ type: "get_status" });
      if (result.ok !== true) throw new Error(String(result.error));
      let status = result.status as Status;
      const host = status.pane_presentation_host ?? null;
      this.retryDelay = STATUS_INTERVAL_MS;
      if (!host || !snapshot || host.window_incarnation !== snapshot.windowIncarnation ||
          host.source_rect.width <= 0 || host.source_rect.height <= 0) {
        this.applied = null;
        return this.observe(result, snapshot, host, "pending");
      }
      const groups = nativePaneWindowGroupsFromCompositorStatus(result);
      const selectedPane = snapshot.selected && snapshot.materialization.panes.find(
        (pane) => String(pane.id) === String(snapshot.selected?.paneId),
      );
      const selectedNative = selectedPane && compositorPaneIdForSurface(snapshot.materialization.focus.surfaceId, selectedPane.id);
      const selectedHostIsAttached = groups.some((group) =>
        group.paneId === selectedNative && group.primaryWindowId !== null);
      const selectionHost = snapshot.selected ? (selectedHostIsAttached ? "native" : "renderer") : undefined;
      const accepted = status.pane_presentations?.some((item) =>
        item.request_revision === this.applied?.revision &&
        item.window_route.window_id === snapshot.windowRef &&
        item.window_route.window_incarnation === snapshot.windowIncarnation &&
        item.window_route.host.host_incarnation === host.host_incarnation &&
        item.selected?.host === selectionHost);
      if (!accepted || this.applied?.snapshot !== snapshot || !isDeepStrictEqual(this.applied?.host, host)) {
        const surfaceRef = snapshot.materialization.focus.surfaceId;
        const route: ApplianceRoute = {
          window_id: snapshot.windowRef,
          window_incarnation: snapshot.windowIncarnation,
          renderer_surface_id: String(surfaceRef),
          host,
        };
        // The existing pop-out builder validates the geometry apart from the local window identity.
        const hostGeometry: ObservedPresentationHost = {
          host_surface_id: host.host_surface_id, host_incarnation: host.host_incarnation,
          root_geometry_generation: host.root_geometry_generation,
          source_rect: host.source_rect, logical_rect: host.logical_rect,
        };
        const control = panePresentationRequest(
          snapshot.materialization, ++this.wireRevision, snapshot.selected,
          snapshot.selected?.overlay ?? null, snapshot.selected?.content ?? null,
          { window_id: route.window_id, renderer_surface_id: route.renderer_surface_id, host: hostGeometry },
        );
        const instances = nativePaneInstanceIdsForCompositor(snapshot.materialization);
        const entryWitnesses = Object.fromEntries(snapshot.panes.flatMap((pane) => {
          const witness = this.entryWitness(snapshot, pane);
          return witness ? [[compositorPaneIdForSurface(surfaceRef, pane.paneRef), witness]] : [];
        }));
        const layout: Layout = {
          ...(Object.keys(entryWitnesses).length ? { entry_witnesses: entryWitnesses } : {}),
          panes: Object.fromEntries(snapshot.panes.map((pane) =>
            [compositorPaneIdForSurface(surfaceRef, pane.paneRef), pane.viewport])),
          overlay_regions: snapshot.overlays.map(({ zIndex, ...region }) => ({
            ...region,
            ...(zIndex === undefined ? {} : { zIndex }),
            paneId: compositorPaneIdForSurface(surfaceRef, region.paneId),
            paneInstanceId: instances.get(String(region.paneId)) ?? region.paneInstanceId,
          })),
        };
        const selection = control.request.selected;
        const selected = selection?.host === "native" && selectionHost === "renderer"
          ? {
            host: "renderer" as const, renderer_pane_id: selection.renderer_pane_id,
            pane_lineage_id: selection.pane_lineage_id,
          }
          : selection;
        const request = { ...control.request, selected, layout, window_route: route };
        this.route = route;
        const reply = await this.request({ type: control.type, request });
        if (reply.ok !== true || !isDeepStrictEqual(reply.pane_presentation, request)) {
          this.applied = null;
          return this.observe(result, snapshot, host, "failed", String(reply.error ?? "presentation acknowledgement mismatch"));
        }
        this.applied = { snapshot, host, revision: request.request_revision };
        if (this.current !== snapshot) {
          return { ...this.observation, phase: "superseded", revision: snapshot.revision };
        }
        status = reply.status as Status;
        return this.observe(reply, snapshot, status.pane_presentation_host ?? host, "applied");
      }
      return this.observe(result, snapshot, host, "applied");
    } catch (error) {
      this.applied = null;
      this.retryDelay = Math.min(this.retryDelay * 2, MAX_RECONNECT_DELAY_MS);
      return this.publish({
        phase: "unavailable", revision: snapshot?.revision ?? null, host: null, focus: null,
        nativeGroups: [], overlayRegions: null, message: message(error),
      });
    }
  }

  private observe(
    result: CompositorControlResponse, snapshot: AppliancePresentation | null, host: ObservedPresentationHost | null,
    phase: ApplianceObservation["phase"], diagnostic?: string,
  ): ApplianceObservation {
    const status = result.status as Status;
    const focus = status.runtime?.active_focus_target ?? null;
    const hardwareOverlays = status.overlay_regions;
    diagnostic ??= status.runtime?.last_diagnostic;
    return this.publish({
      phase, revision: snapshot?.revision ?? null, host, focus,
      nativeGroups: nativePaneWindowGroupsFromCompositorStatus(result),
      overlayRegions: phase === "applied" ? hardwareOverlays?.regions ?? [] : null,
      ...(diagnostic ? { message: diagnostic } : {}),
    });
  }
}

export function createApplianceBridge(): ApplianceBridge | null {
  const socket = process.env.SURF_ACE_COMPOSITOR_SOCKET;
  return process.platform === "linux" && socket ? new ApplianceBridge(socket) : null;
}
