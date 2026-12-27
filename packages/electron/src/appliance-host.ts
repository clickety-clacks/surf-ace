import { nativeImage } from "electron";
import type { Composition, NativeObservation, NativeSpec, Rect, RestoreReason } from "@surf-ace/protocol/outbound";
import type { Revision, TopologyRevision } from "../../protocol/src/index.js";
import { createApplianceBridge, type ApplianceBridge, type ApplianceObservation, type RendererFrame } from "./appliance/index.js";
import {
  compositorPaneIdForSurface,
  type CompositorOverlayRegion,
  type NativePaneMaterialization,
  type NativePaneMaterializationPane,
} from "./native-pane-bridge.js";

type NativeRoute = { surfaceRef: string; paneRef: string };

/**
 * How far a launch binding's release from the compositor has gone. A window close completes only when
 * every binding it holds is confirmed, and stays recorded while any is still releasing.
 * - held (no `detachPending`): the pane owns the program named by `launchToken`.
 * - pending: the release route is saved and no detach request for it has been sent.
 * - uncertain: a detach request was, or may have been, sent and was not acknowledged. The program may
 *   already be gone, so only a later acknowledgement settles it, never a refusal.
 * - confirmed: the compositor acknowledged; `launchToken` and its routes are removed together.
 */
export type NativeRelease = "pending" | "uncertain";

export type NativeTarget = {
  targetId: string;
  targetEpoch: number;
  registrationState: "before_attach" | "attached";
  spec: NativeSpec;
  launchToken?: string;
  detachPending?: NativeRoute;
  /** Set with `detachPending`. A route saved without it may already have been sent and counts as uncertain. */
  release?: NativeRelease;
  ownedRoute?: NativeRoute;
};

export type PresentationSnapshot = {
  windowRef: string;
  windowIncarnation: string;
  revision: number;
  layoutRevision: number;
  rootRect: Rect;
  scale: number;
  windowTitle: string;
  panes: Array<{ paneRef: string; entryId: string | null; rect: Rect; nativeBinding?: string; rendererFrame?: RendererFrame }>;
  stacking: string[];
  popOut: { paneRef: string; viewport: Rect } | null;
  chromeHitRects: Array<{ paneRef: string; rect: Rect; takesMouse: boolean }>;
};


export type NativeIntent = {
  windowRef: string;
  paneRef: string;
  entryId: string;
  operationId: string;
  target: NativeSpec;
  restoreReason?: RestoreReason;
  reconcileOnly?: boolean;
};

export type NativeResult = {
  status: "requested" | "attached" | "failed" | "unknown";
  nativeHost: NativeObservation;
  overlayRegions: NativeObservation;
  message?: string;
};

type NativeEvent = { windowRef: string; windowIncarnation: string; message?: string };

type WindowBridge = {
  bridge: ApplianceBridge;
  snapshot: PresentationSnapshot;
  updating?: Promise<unknown>;
  observed?: ApplianceObservation;
  detached: Set<string>;
};

function paneInstance(snapshot: PresentationSnapshot, ref: string) {
  return `${snapshot.windowIncarnation}/${ref}`;
}

function surfaceIdentity(snapshot: PresentationSnapshot) {
  return `${snapshot.windowRef}/${snapshot.windowIncarnation}`;
}

function materialization(snapshot: PresentationSnapshot, intent?: NativeIntent): NativePaneMaterialization {
  const { revision, layoutRevision, windowIncarnation } = snapshot;
  const surfaceId = surfaceIdentity(snapshot);
  return {
    op: intent ? "native_pane.host" : "native_pane.update",
    focus: {
      surfaceId, focusedPaneId: null, focusedPaneInstanceId: null,
      geometryRevision: revision as Revision, topologyEpoch: layoutRevision as TopologyRevision, surfaceEpoch: windowIncarnation,
    },
    panes: snapshot.panes.filter((pane) => !intent || intent.paneRef === pane.paneRef).map((pane) => {
      const geometry = {
        ...pane.rect, coordinateSpace: "compositor_logical" as const, paneInstanceId: paneInstance(snapshot, pane.paneRef),
        topologyEpoch: layoutRevision as TopologyRevision, surfaceEpoch: windowIncarnation, geometryRevision: revision as Revision,
      };
      const result: NativePaneMaterializationPane = { id: pane.paneRef, content_id: pane.entryId ?? undefined, geometry, revision: revision as Revision };
      if (!intent) return { ...result, binding_id: pane.nativeBinding };
      const { appId, args, cwd, env, launchMode } = intent.target;
      return {
        ...result, target: "native_app", nativeApp: { appId, args, launchMode },
        process: cwd || env ? { command: appId, args, cwd, env } : undefined,
        windowGroup: {
          launchIdentity: { launchToken: intent.operationId, paneId: pane.paneRef, paneInstanceId: geometry.paneInstanceId, surfaceId },
          policy: {
            accessoryVisibility: "focused_pane_only", clipToPane: false, constrainToPane: false,
            denyForeignToplevels: true, primaryVisibility: "always", sameLaunchSecondaryToplevels: "accept",
          },
        },
      };
    }),
  };
}

export class ApplianceCaptureError extends Error {
  constructor(readonly code: "superseded" | "capture_unavailable", message: string) {
    super(message);
  }
}

export class ProductAppliance {
  private windows = new Map<string, WindowBridge>();
  private listener?: (event: NativeEvent) => void;

  constructor(private first: ApplianceBridge | null) {}

  subscribe(listener: (event: NativeEvent) => void) {
    this.listener = listener;
  }

  async applyPresentation(snapshot: PresentationSnapshot) {
    let window = this.windows.get(snapshot.windowRef);
    if (window && window.snapshot.windowIncarnation !== snapshot.windowIncarnation) {
      this.dispose(window.snapshot.windowRef, window.snapshot.windowIncarnation);
      window = undefined;
    }
    if (!window) {
      const bridge = this.first ?? createApplianceBridge();
      this.first = null;
      if (!bridge) throw new Error("Appliance socket is unavailable");
      window = { bridge, snapshot, detached: new Set() };
      this.windows.set(snapshot.windowRef, window);
      bridge.subscribe((event) => this.report(window!, event));
    }
    window.snapshot = snapshot;
    for (const token of window.detached) {
      if (!snapshot.panes.some(({ nativeBinding }) => nativeBinding === token)) window.detached.delete(token);
    }
    const source = materialization(snapshot);
    const selected = snapshot.popOut;
    const bridge = window.bridge;
    const projection = {
      windowRef: snapshot.windowRef, windowIncarnation: snapshot.windowIncarnation, revision: snapshot.revision,
      windowTitle: snapshot.windowTitle,
      materialization: source,
      panes: snapshot.panes.map(({ paneRef, entryId, rect, rendererFrame, nativeBinding }) => ({
        paneRef, entryId, rendererFrame, nativeBinding, viewport: selected?.paneRef === paneRef ? selected.viewport : rect,
      })),
      selected: selected ? {
        paneId: Number(selected.paneRef), paneLineageId: paneInstance(snapshot, selected.paneRef), content: selected.viewport, overlay: selected.viewport,
      } : null,
      overlays: snapshot.chromeHitRects.map(({ paneRef, rect, takesMouse }, index): CompositorOverlayRegion => ({
        // A region must name an input. "touch" draws a label over a native program and leaves the program the mouse.
        captures: takesMouse ? ["pointer_axis", "pointer_button", "pointer_hover"] : ["touch"],
        kind: "other", paneId: paneRef, paneInstanceId: paneInstance(snapshot, paneRef),
        rect, regionId: "chrome-" + index, zIndex: index,
      })),
    };
    window.updating = bridge.applyPresentation(projection);
    return window.updating;
  }

  async answering(windowRef: string) {
    await (this.windows.get(windowRef)?.bridge ?? this.first)?.answering();
  }

  async preflightNativeDetach(windowRef: string, bindings: ReadonlyArray<{ ref: string; token: string }>) {
    const window = this.windows.get(windowRef);
    if (!window) throw new Error("Native window presentation is unavailable");
    await window.updating;
    const { snapshot, observed } = window;
    if (this.windows.get(windowRef) !== window) throw new Error("The active native window changed before detach");
    for (const binding of bindings) {
      if (!snapshot.panes.some((pane) => pane.paneRef === binding.ref && pane.nativeBinding === binding.token)) {
        throw new Error("The active native binding changed before detach");
      }
      const paneId = compositorPaneIdForSurface(surfaceIdentity(snapshot), binding.ref);
      const active = observed?.revision === snapshot.revision && observed.nativeGroups.find((group) =>
        group.paneId === paneId && group.primaryWindowId != null);
      if (active && active.launchToken && active.launchToken !== binding.token) {
        throw new Error("The compositor reports a different active native binding");
      }
    }
    return surfaceIdentity(snapshot);
  }

  async detachNativeTarget(windowRef: string, route: NativeRoute, launchToken: string) {
    const window = this.windows.get(windowRef);
    if (!window) throw new Error("Native window presentation is unavailable");
    if (window.detached.has(launchToken)) return;
    await window.bridge.releaseNativeTarget(route.surfaceRef, route.paneRef, launchToken);
    window.detached.add(launchToken);
  }

  private report(window: WindowBridge, value: ApplianceObservation) {
    window.observed = value;
    const { windowRef, windowIncarnation } = window.snapshot;
    this.listener?.({ windowRef, windowIncarnation, message: value.message });
  }

  nativeStatus(windowRef: string, paneRef: string, launchToken?: string) {
    const window = this.windows.get(windowRef);
    if (!window) return;
    const { snapshot, observed, detached } = window;
    const current = observed?.revision === snapshot.revision ? observed : undefined;
    const paneId = compositorPaneIdForSurface(surfaceIdentity(snapshot), paneRef);
    const matches = launchToken && !detached.has(launchToken) &&
      snapshot.panes.some((pane) => pane.paneRef === paneRef && pane.nativeBinding === launchToken);
    const attached = matches && current?.phase === "applied" && current.nativeGroups.find((group) =>
      group.paneId === paneId && group.launchToken === launchToken && group.primaryWindowId != null);
    const nativeHost: NativeObservation = attached ? "applied" : !launchToken || detached.has(launchToken) ? "unavailable" :
      current?.phase === "unavailable" ? "unavailable" : "pending";
    const overlayRegions: NativeObservation = attached ?
      current?.overlayRegions != null ? "applied" : "pending" : nativeHost;
    return {
      nativeHost, overlayRegions,
      presentationRevision: current?.revision ?? undefined,
      focused: !!(attached && attached.paneFocused),
      accessoryCount: attached ? attached.acceptedSecondaryCount : 0,
    };
  }

  async setNativeTarget(intent: NativeIntent): Promise<NativeResult> {
    const window = this.windows.get(intent.windowRef);
    // A launch that was never sent has failed. One asked about again may be running.
    const unsent = intent.reconcileOnly ? "unknown" : "failed";
    if (!window || !window.snapshot.panes.some((pane) => pane.paneRef === intent.paneRef)) {
      return { status: unsent, nativeHost: "unavailable", overlayRegions: "unavailable" };
    }
    await window.updating;
    if (this.windows.get(intent.windowRef) !== window || window.detached.has(intent.operationId) ||
        !window.snapshot.panes.some((pane) => pane.paneRef === intent.paneRef && pane.entryId === intent.entryId)) {
      return { status: unsent, nativeHost: "unavailable", overlayRegions: "unavailable", message: "Native target presentation was replaced" };
    }
    if (intent.reconcileOnly) {
      const status = this.nativeStatus(intent.windowRef, intent.paneRef, intent.operationId)!;
      return { status: status.nativeHost === "applied" ? "attached" : "unknown",
        nativeHost: status.nativeHost, overlayRegions: status.overlayRegions };
    }
    const reply = await window.bridge.setNativeTarget({
      operationId: intent.operationId, launch: materialization(window.snapshot, intent),
    });
    const status = reply.phase === "pending" ? "requested" : reply.phase;
    return { status, nativeHost: reply.phase === "failed" ? "failed" : "pending", overlayRegions: "pending", message: reply.message };
  }

  async accepted(windowRef: string) {
    const window = this.windows.get(windowRef);
    if (!window) throw new Error("Appliance presentation is unavailable");
    await window.bridge.accepted();
  }

  async capture(input: { windowRef: string; paneRef: string; entryId: string | null; presentationRevision: number }) {
    const window = this.windows.get(input.windowRef);
    if (!window) throw new Error("Appliance presentation is unavailable");
    const projection = window.snapshot;
    const pane = projection.panes.find(({ paneRef }) => paneRef === input.paneRef);
    if (!pane || (!pane.nativeBinding && !pane.rendererFrame)) throw new Error("Chromium has not submitted a frame for this presentation");
    await window.updating;
    const capture = await window.bridge.capture(input);
    if (!capture.ok) throw new ApplianceCaptureError(capture.code, capture.message);
    const { geometry } = capture;
    if (this.windows.get(input.windowRef) !== window || window.snapshot.revision !== projection.revision) {
      throw new ApplianceCaptureError("superseded", "The appliance presentation changed during capture");
    }
    const png = nativeImage.createFromBuffer(capture.png);
    const { width, height } = png.getSize();
    const composition: Composition = {
      outputId: geometry.outputId, logicalRect: geometry.logicalRect, pixelRect: geometry.physicalPixelRect,
      rotation: geometry.rotation, scale: geometry.displayScaleFactor,
    };
    return {
      ...composition, png: capture.png, width, height, entryId: capture.entryId,
      windowIncarnation: geometry.presentation.surface_epoch, presentationRevision: capture.revision,
    };
  }

  dispose(windowRef: string, windowIncarnation: string) {
    const window = this.windows.get(windowRef);
    if (!window || window.snapshot.windowIncarnation !== windowIncarnation) return;
    this.windows.delete(windowRef);
    void window.bridge.dispose();
  }
}

export function configuredAppliance() {
  const first = createApplianceBridge();
  return { configured: !!first, bridge: first ? new ProductAppliance(first) : undefined };
}
