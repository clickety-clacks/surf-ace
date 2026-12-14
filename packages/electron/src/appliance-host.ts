import { nativeImage } from "electron";
import type { Composition, NativeObservation, NativeSpec, Rect, RestoreReason } from "@surf-ace/protocol/outbound";
import type { Revision, TopologyRevision } from "../../protocol/src/index.js";
import { createApplianceBridge, type ApplianceBridge, type ApplianceObservation } from "./appliance/index.js";
import {
  compositorPaneIdForSurface,
  type CompositorOverlayRegion,
  type NativePaneMaterialization,
  type NativePaneMaterializationPane,
} from "./native-pane-bridge.js";

export type NativeTarget = {
  targetId: string;
  targetEpoch: number;
  registrationState: "before_attach" | "attached";
  spec: NativeSpec;
  launchToken?: string;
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
  chromeHitRects: Rect[];
};

export type RendererFrame = { frameId: string; pixelSha256: string; width: number; height: number };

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

export type NativeEvent = {
  windowRef: string;
  windowIncarnation?: string;
  paneRef?: string;
  presentationRevision?: number;
  focusPaneRef?: string | null;
  nativeHost?: NativeObservation;
  overlayRegions?: NativeObservation;
  accessoryCount?: number;
  message?: string;
};

type WindowBridge = {
  bridge: ApplianceBridge;
  snapshot: PresentationSnapshot;
  updating?: Promise<unknown>;
  observed?: ApplianceObservation;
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

function observation(value: ApplianceObservation["phase"]): NativeObservation {
  return value === "applied" || value === "failed" || value === "unavailable" ? value : "pending";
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
      this.dispose(window.snapshot.windowRef, window.snapshot.windowIncarnation, true);
      window = undefined;
    }
    const previous = window?.snapshot;
    if (!window) {
      const bridge = this.first ?? createApplianceBridge();
      this.first = null;
      if (!bridge) throw new Error("Appliance socket is unavailable");
      window = { bridge, snapshot };
      this.windows.set(snapshot.windowRef, window);
      bridge.subscribe((event) => this.report(window!, event));
    }
    window.snapshot = snapshot;
    const source = materialization(snapshot);
    const selected = snapshot.popOut;
    const retired = previous?.panes.filter(({ paneRef, nativeBinding }) => nativeBinding &&
      snapshot.panes.find((pane) => pane.paneRef === paneRef)?.nativeBinding !== nativeBinding) ?? [];
    const bridge = window.bridge;
    for (const { paneRef } of retired) {
      void bridge.releaseNativeTarget(surfaceIdentity(snapshot), paneRef).catch((error) => {
        console.error("Native pane release:", String(error));
      });
    }
    const projection = {
      windowRef: snapshot.windowRef, windowIncarnation: snapshot.windowIncarnation, revision: snapshot.revision,
      windowTitle: snapshot.windowTitle,
      materialization: source,
      panes: snapshot.panes.map(({ paneRef, entryId, rect, rendererFrame }) => ({
        paneRef, entryId, rendererFrame, viewport: selected?.paneRef === paneRef ? selected.viewport : rect,
      })),
      selected: selected ? {
        paneId: Number(selected.paneRef), paneLineageId: paneInstance(snapshot, selected.paneRef), content: selected.viewport, overlay: selected.viewport,
      } : null,
      overlays: snapshot.chromeHitRects.map((rect, index): CompositorOverlayRegion => {
        const pane = snapshot.panes.find(({ rect: bounds }) => bounds.x === rect.x && bounds.y >= rect.y) ?? snapshot.panes[0];
        return {
          captures: ["pointer_axis", "pointer_button", "pointer_hover"],
          kind: "other", paneId: pane.paneRef, paneInstanceId: paneInstance(snapshot, pane.paneRef),
          rect, regionId: "chrome-" + index, zIndex: index,
        };
      }),
    };
    window.updating = bridge.applyPresentation(projection);
    return window.updating;
  }

  private report(window: WindowBridge, value: ApplianceObservation) {
    window.observed = value;
    const { windowRef, windowIncarnation, panes } = window.snapshot;
    const group = value.nativeGroups.find((item) => item.paneFocused);
    const ref = group && panes.find((pane) => compositorPaneIdForSurface(surfaceIdentity(window.snapshot), pane.paneRef) === group.paneId)?.paneRef;
    this.listener?.({
      windowRef, windowIncarnation, focusPaneRef: ref ?? null, presentationRevision: value.revision ?? undefined,
      nativeHost: observation(value.phase), overlayRegions: observation(value.phase),
      accessoryCount: group?.acceptedSecondaryCount ?? 0, message: value.message,
    });
  }

  async setNativeTarget(intent: NativeIntent): Promise<NativeResult> {
    const window = this.windows.get(intent.windowRef);
    if (!window || !window.snapshot.panes.some((pane) => pane.paneRef === intent.paneRef)) {
      return { status: "unknown", nativeHost: "unavailable", overlayRegions: "unavailable" };
    }
    await window.updating;
    if (this.windows.get(intent.windowRef) !== window ||
        !window.snapshot.panes.some((pane) => pane.paneRef === intent.paneRef && pane.entryId === intent.entryId)) {
      return { status: "unknown", nativeHost: "unavailable", overlayRegions: "unavailable", message: "Native target presentation was replaced" };
    }
    if (intent.reconcileOnly) {
      const attached = window.observed?.nativeGroups.some((group) =>
        group.launchToken === intent.operationId && group.primaryWindowId !== null);
      return attached ? { status: "attached", nativeHost: "applied", overlayRegions: "pending" } :
        { status: "unknown", nativeHost: "pending", overlayRegions: "pending" };
    }
    const reply = await window.bridge.setNativeTarget({
      operationId: intent.operationId, launch: materialization(window.snapshot, intent),
    });
    const status = reply.phase === "pending" ? "requested" : reply.phase;
    return { status, nativeHost: reply.phase === "failed" ? "failed" : "pending", overlayRegions: "pending", message: reply.message };
  }

  async capture(input: { windowRef: string; paneRef: string; entryId: string | null; presentationRevision: number }) {
    const window = this.windows.get(input.windowRef);
    if (!window) throw new Error("Appliance presentation is unavailable");
    const projection = window.snapshot;
    const pane = projection.panes.find(({ paneRef }) => paneRef === input.paneRef);
    if (!pane || (!pane.nativeBinding && !pane.rendererFrame)) throw new Error("Chromium has not submitted a frame for this presentation");
    if (pane.nativeBinding && !window.observed?.nativeGroups.some(({ launchToken, primaryWindowId }) =>
      launchToken === pane.nativeBinding && primaryWindowId !== null)) throw new Error("The requested native target has not attached");
    const capture = await window.bridge.capture(input);
    if (!capture.ok) throw new Error(capture.message);
    const { geometry } = capture;
    if (this.windows.get(input.windowRef) !== window || window.snapshot !== projection) {
      throw new Error("The appliance presentation changed during capture");
    }
    if (!pane.nativeBinding && (!("rendererFrameId" in geometry) || geometry.rendererFrameId !== pane.rendererFrame?.frameId)) {
      throw new Error("The compositor has not verified the requested Chromium frame");
    }
    const png = nativeImage.createFromBuffer(capture.png);
    const { width, height } = png.getSize();
    const rotations: Record<string, number> = { normal: 0, "0": 0, "90": 90, "180": 180, "270": 270 };
    const rotation = rotations[String(geometry.rotation)];
    if (rotation === undefined) throw new Error("Appliance returned an unknown capture rotation");
    const outputId = "outputId" in geometry ? geometry.outputId : "output_id" in geometry ? geometry.output_id : undefined;
    if (typeof outputId !== "string") throw new Error("Appliance capture has no verified output identity");
    const composition: Composition = {
      outputId, logicalRect: geometry.logicalRect, pixelRect: geometry.physicalPixelRect,
      rotation, scale: geometry.displayScaleFactor,
    };
    return {
      ...composition, png: capture.png, width, height, entryId: capture.entryId,
      windowIncarnation: geometry.presentation.surface_epoch, presentationRevision: capture.revision,
    };
  }

  dispose(windowRef: string, windowIncarnation: string, retire: boolean) {
    const window = this.windows.get(windowRef);
    if (!window || window.snapshot.windowIncarnation !== windowIncarnation) return;
    this.windows.delete(windowRef);
    if (!retire) return window.bridge.dispose();
    const releases = window.snapshot.panes.filter(({ nativeBinding }) => nativeBinding).map(({ paneRef }) =>
      window.bridge.releaseNativeTarget(surfaceIdentity(window.snapshot), paneRef));
    void Promise.allSettled(releases).then((results) => {
      for (const result of results) if (result.status === "rejected") console.error("Native pane release:", String(result.reason));
      window.bridge.dispose();
    });
  }
}

export function configuredAppliance() {
  const first = createApplianceBridge();
  return { configured: !!first, bridge: first ? new ProductAppliance(first) : undefined };
}
