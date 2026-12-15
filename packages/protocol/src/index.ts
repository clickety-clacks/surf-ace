type Brand<T, TName extends string> = T & {
  readonly __brand: TName;
};

export type SurfaceId = Brand<string, "SurfaceId">;
export type Revision = Brand<number, "Revision">;
export type EpochMs = Brand<number, "EpochMs">;
export type TopologyRevision = Brand<number, "TopologyRevision">;

export type RuntimeAppBindingDiagnostics = {
  acknowledgement: "accepted" | "failed" | "not_configured" | "pending";
  bindingAuthority: "trusted" | "degraded" | "blocked";
  bindingBlockReason?: string;
  bindingDegradedReasons: string[];
  checkedAt?: EpochMs;
  diagnosticDrift: string[];
  expectedBundleId: string | null;
  expectedPackageName: string | null;
  expectedRuntimeId: string;
  failureMessage?: string;
  launchTokenStatus: "matched" | "missing" | "mismatched";
  observedUiLabel: string | null;
  observedWaylandAppId: string | null;
  observedWindowTitle: string | null;
  processLineageStatus: "matched" | "missing" | "mismatched";
  ready: boolean;
  reportedBundleId: string | null;
  reportedPackageName: string | null;
  reportedRuntimeId: string;
};

export type Rect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type SurfaceViewport = {
  width: number;
  height: number;
  scale: number;
};

export type NativePaneWindowGroupLifecycle = "live" | "closing" | "closed" | "disappeared" | "unknown";
export type NativePaneWindowGroupVisibility = "visible" | "focus_hidden" | "hidden" | "unknown";
export type NativePaneWindowGroupRestoration = "preserved" | "removed" | "not_applicable" | "unknown";
export type NativePaneSurfaceFocus = "surf_ace" | "native_primary" | "native_accessory" | "unknown";
export type NativePaneInteractionState = "idle" | "active" | "cancelled" | "unknown";

// Raw compositor-level status stays separate from pane-group status because
// the active input target and last diagnostic may describe the whole surface.
export type NativePaneCompositorFocusGeneration = {
  focusRevision: number;
  focusedPaneId: string | null;
  focusedPaneInstanceId: string | null;
  geometryRevision: number;
  surfaceEpoch: string;
  surfaceId: string;
  topologyEpoch: number;
};

export type NativePaneCompositorRuntimeStatus = {
  activeFocusTarget?: unknown;
  activeFocusGeneration?: NativePaneCompositorFocusGeneration | null;
  lastDiagnostic?: unknown;
};
