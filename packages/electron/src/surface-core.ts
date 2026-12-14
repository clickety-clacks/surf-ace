import { waitForApplicationQueue } from "./persistence-write-readiness.js";
import { randomBytes, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

import { parseHTML } from "linkedom";

import type {
  AnnotationCommittedEvent,
  ContentApplyRequest,
  ContentApplyResponse,
  ContentAppendRequest,
  ContentClearRequest,
  ContentPatchRequest,
  ContentReloadSource,
  ContentSetRequest,
  ContentType,
  DrawingFlushConfig,
  DrawingFlushEvent,
  EpochMs,
  HistoryNavigatedEvent,
  MutationAckResponse,
  NativePaneWindowGroupDiagnostic,
  PaneCreatedEvent,
  PaneId,
  PaneRemovedEvent,
  PaneRenamedEvent,
  PaneCurrentTargetState,
  PanesListResponse,
  PaneGeometryProjection,
  Position,
  Revision,
  Rect,
  Selection,
  SnapshotResponse,
  Stroke,
  StrokeId,
  SurfaceId,
  SurfaceViewport,
  TargetApplyRequest,
  TargetApplyResponse,
  TargetMaterializedState,
  TopologyApplyRequest,
  TopologyApplyResponse,
  TopologyRevision,
} from "../../protocol/src/index.js";
import {
  localPaneIdForSurfaceCompositorPaneId,
  type NativePaneFocusProjection,
  type NativePaneMaterialization,
  type NativePaneWindowGroupStatus,
} from "./native-pane-bridge.js";
import {
  LocklessAuthorityError,
  LocklessClientAuthority,
  createEmptyLocklessClientState,
  type PersistentLocklessClientState,
} from "./lockless-client-authority.js";
import {
  LOCKLESS_MAX_ADMISSION_REASON_CODE_LENGTH,
  LOCKLESS_MAX_ADMISSION_REASON_JSON_BYTES,
  LOCKLESS_MAX_SURFACE_ADMISSION_ATTEMPTS,
  LOCKLESS_MAX_SURFACE_ADMISSION_ATTEMPT_BYTES,
  validLocklessAdmissionReasonCode,
  validLocklessControllerInstanceId,
  validLocklessRequestId,
  validLocklessSurfaceAdmissionAttempt,
  validLocklessSurfaceId,
  locklessRecoverableSurfaceMinimumBytes,
  type ConsumableRecord,
  type LocklessContentCommit,
  type LocklessContentPush,
  type LocklessEntryProvenance,
  type LocklessSurfaceAdmissionAttempt,
} from "../../protocol/src/lockless.js";
import { cloneWindowPlacement, type WindowPlacement } from "./window-placement.js";
import {
  ANNOTATION_LOCAL_SAVE_LIMIT,
  parseAnnotationLocalSave,
  validLocalAnnotationFrameId,
  type AnnotationLocalSave,
  type ConfirmedAnnotationLocalSaveCandidate,
} from "./annotation-local-save.js";
import { AnnotationPublisherOutbox, ANNOTATION_PUBLISHER_MAX_BYTES, type PersistentAnnotationPublisher } from "./annotation-publisher-outbox.js";

type ContentPayload = ContentSetRequest["payload"]["content"];
type AuthoritativeTopologyPayload = Omit<TopologyApplyRequest["payload"], "panes"> & {
  panes: Array<TopologyApplyRequest["payload"]["panes"][number] & { paneLabel: number }>;
};
type ContentDisplay = ContentSetRequest["payload"]["display"];
type BrowserUrlPayload = { url: string };
type RenderableContentType = ContentType | "browser_url";
type RenderablePayload = ContentPayload | BrowserUrlPayload;

type HistoryEntry = {
  annotations: Stroke[];
  content: RenderablePayload | null;
  contentId: string | null;
  contentType: RenderableContentType | null;
  display?: ContentDisplay;
  historyEntryId?: string;
  lastVisibleSequence?: number;
  lastApplyEvidence?: TargetApplyResponse["payload"];
  ownerToken: string | null;
  provenance?: LocklessEntryProvenance;
  registeredTarget?: PaneCurrentTargetState & {
    idempotencyKey: string;
    launchedAt: string;
    registrationState: "before_attach" | "attached";
  };
  reloadSource?: ContentReloadSource;
  revision: number;
};

function persistedHistoryEntry(entry: HistoryEntry): HistoryEntry {
  return structuredClone(entry);
}

type PaneSnapshot = {
  bounds: { height: number; width: number; x: number; y: number } | null;
  geometryRevision: number | null;
  selection: Selection;
  surfaceEpoch: string | null;
  topologyRevision: number | null;
  viewport: SnapshotResponse["payload"]["viewport"];
};

type PaneState = {
  annotating: boolean;
  annotationFrameOpen: boolean;
  annotationLocalFrameId?: string;
  annotationLocalSave?: AnnotationLocalSave;
  deliveredClosedFrameCount: number;
  dirtyStrokeIds: string[];
  externalNative: boolean;
  firstDirtyStrokeAt: number | null;
  flushInFlight: boolean;
  history: HistoryEntry[];
  historyIndex: number;
  lastDirtyStrokeAt: number | null;
  lastSuccessfulFlushAt: number | null;
  latestContentEventAt: number;
  name: string | null;
  nextRevision: number;
  nativeHost: {
    bindingId?: string;
    contentId?: string;
    launchToken?: string;
    revision: Revision;
  } | null;
  nativeWindowGroup: NativePaneWindowGroupDiagnostic | null;
  paneId: number;
  allocationGeneration: number | null;
  paneLabel: number;
  paneLineageId: string;
  pendingAnnotationCommit: boolean;
  snapshot: PaneSnapshot;
  toast: string | null;
};

type LayoutNode =
  | {
      paneId: number;
      type: "pane";
      weight?: number;
    }
  | {
      children: LayoutNode[];
      direction: "horizontal" | "vertical";
      type: "split";
      weight?: number;
    };

type SurfaceState = {
  activeKeyboardPaneId: number | null;
  connectionBar: "connected" | "connecting" | "disconnected";
  connectionError: string | null;
  focusIntentRevision: number;
  geometryRevision: number;
  layout: LayoutNode | null;
  name: string;
  paneOrder: number[];
  panes: Map<number, PaneState>;
  providerName: string | null;
  surfaceId: string;
  surfaceEpoch: string;
  surfaceEpochRevision: number;
  topologyRevision: number;
  viewport: SurfaceViewport;
  windowPlacement: WindowPlacement | null;
  windowAllocationGeneration: number | null;
  windowLabel: string;
  windowLabelConfirmed: boolean | null;
};

export type PersistentSurfaceAdmissionAttempt = LocklessSurfaceAdmissionAttempt;
export type SurfaceAdmissionAttemptStage =
  PersistentSurfaceAdmissionAttempt["stage"];

type BrowserUrlTargetValidation =
  | {
      pane: PaneState;
      url: URL;
    }
  | {
      result: TargetApplyResponse["payload"];
    };

const TERMINAL_HOST_EXECUTABLES = new Set(["alacritty", "foot", "ghostty", "kitty", "wezterm"]);
const DIRECT_NATIVE_PANE_EXECUTABLES = new Set(["galculator", "kolourpaint", "weston-simple-egl"]);
const DIRECT_NATIVE_PANE_EXECUTABLE_ENV = new Map<string, Record<string, string>>([
  ["kolourpaint", { QT_QPA_PLATFORM: "wayland" }],
]);

export type PaneNavigationDirection = "down" | "left" | "right" | "up";

export type PersistentSurfaceState = {
  admissionAttempts?: PersistentSurfaceAdmissionAttempt[];
  annotationPublisher?: PersistentAnnotationPublisher;
  lockless?: PersistentLocklessClientState;
  nextAdmissionAttemptSequence?: number;
  primarySurfaceId: string | null;
  registryBinding?: PersistentRegistryBinding;
  registryBindingPending?: boolean;
  registryEndpointLease?: PersistentRegistryEndpointLease | null;
  registryRefusedClaims?: PersistentRegistryRefusedClaim[];
  surfaces?: PersistentSurfaceRecord[];
  version: 1;
};

export function registryRegistrationState(
  state: Pick<PersistentSurfaceState, "surfaces" | "lockless" | "registryBinding">,
) {
  return {
    binding: state.registryBinding ? { ...state.registryBinding } : null,
    pendingPaneReleases: structuredClone(state.lockless?.pendingPaneReleases ?? []),
    pendingWindowReleases: structuredClone(state.lockless?.pendingWindowReleases ?? []),
    surfaces: (state.surfaces ?? []).map((surface) => ({
      surfaceId: surface.surfaceId,
      windowLabel: surface.windowLabel,
      windowGeneration: surface.windowAllocationGeneration ?? null,
      panes: surface.panes.map((pane) => ({
        paneId: String(pane.paneId),
        paneLabel: pane.paneLabel,
        paneLineageId: pane.paneLineageId,
        allocationGeneration: pane.allocationGeneration ?? null,
      })),
    })),
  };
}

export type RegistryRegistrationState = ReturnType<typeof registryRegistrationState>;

export type PersistentSurfaceStateSnapshot = {
  annotationLocalSaveCandidates: ConfirmedAnnotationLocalSaveCandidate[];
  contents: string;
  registration: RegistryRegistrationState;
};

export type PersistentRegistryBinding = {
  allocatorId: string;
  clientId: string;
  fleetId: string;
};

export type PersistentRegistryEndpointLease = {
  leaseGeneration: number;
  registrationObservedAtMs: number;
};

export type ConfirmedRegistryClaim = {
  panes: Array<{ allocationGeneration: number | null; paneId: string; paneLabel: number; paneLineageId: string }>;
  surfaceId: string;
  windowAllocationGeneration?: number;
  windowLabel: string;
};

type PersistentRegistryRefusedClaim =
  | { kind: "surface"; surfaceId: string }
  | { kind: "pane"; paneId: string; paneLineageId: string; surfaceId: string };

type ReidentifiedRegistryClaim =
  | { kind: "surface"; newSurfaceId: string; oldSurfaceId: string }
  | { kind: "pane"; newPaneId: number; oldPaneId: number; surfaceId: string };

type PersistentSurfaceRecord = {
  activeKeyboardPaneId: number | null;
  focusIntentRevision?: number;
  geometryRevision: number;
  layout: LayoutNode | null;
  name: string;
  paneOrder: number[];
  panes: PersistentPaneRecord[];
  surfaceEpochRevision: number;
  surfaceId: string;
  topologyRevision: number;
  viewport: SurfaceViewport;
  windowPlacement?: WindowPlacement | null;
  windowAllocationGeneration?: number | null;
  windowLabel: string;
  windowLabelConfirmed?: boolean | null;
};

type PersistentPaneRecord = {
  annotating: boolean;
  annotationFrameOpen: boolean;
  annotationLocalFrameId?: string;
  annotationLocalSave?: AnnotationLocalSave;
  deliveredClosedFrameCount: number;
  dirtyStrokeIds: string[];
  externalNative: boolean;
  firstDirtyStrokeAt: number | null;
  flushInFlight: boolean;
  history: HistoryEntry[];
  historyIndex: number;
  lastDirtyStrokeAt: number | null;
  lastSuccessfulFlushAt: number | null;
  latestContentEventAt: number;
  name: string | null;
  nextRevision?: number;
  paneId: number;
  allocationGeneration?: number | null;
  paneLabel: number;
  paneLineageId: string;
  pendingAnnotationCommit: boolean;
  snapshot: PaneSnapshot;
  toast: string | null;
};

export type RendererPaneState = {
  paneLineageId: string;
  activeKeyboardPane: boolean;
  annotationBorderVisible: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  content: {
    content: RenderablePayload | null;
    contentId: string | null;
    contentType: RenderableContentType | null;
    display?: ContentDisplay;
    reloadable: boolean;
    reloadSource?: ContentReloadSource;
    renderVersion: number;
    revision: number;
  };
  drawings: Stroke[];
  externalNative: boolean;
  flushInFlight: boolean;
  label: string;
  name: string | null;
  ownerName: string | null;
  paneId: number;
  paneLineageId?: string;
  annotationDone?: import("./annotation-done-state.js").AnnotationDoneState;
  annotationDelivery?: import("./annotation-registry-publisher.js").AnnotationDeliveryStatus;
  displayId: string;
  provenanceName: string | null;
  provenance: LocklessEntryProvenance | null;
  visibleAddress: string;
  showDone: boolean;
  toast: string | null;
};

export type RendererWindowState = {
  capabilityStatus?: string;
  connectionBar: SurfaceState["connectionBar"];
  connectionError?: string;
  layout: LayoutNode | null;
  name: string;
  panes: RendererPaneState[];
  providerName: string | null;
  surfaceId: string;
  geometryRevision: number;
  surfaceEpoch: string;
  topologyRevision: number;
  viewport: SurfaceViewport;
  windowLabel: string;
};

export type ResolvedPaneGeometryIdentity = {
  geometryRevision: number;
  surfaceEpoch: string;
  topologyRevision: number;
};

export type ReloadEntryIdentity = {
  contentId: string | null;
  contentType: RenderableContentType | null;
  reloadSource: ContentReloadSource;
  renderVersion: number;
  revision: number;
};

export type CoreEvent = (
  | { type: "lockless-authority-changed" }
  | { surfaceId: string; type: "keyboard-focus-changed" }
  | { surfaceId: string; type: "surface-changed" }
  | { surfaceId: string; type: "surface-created" }
  | { recoverable?: boolean; surfaceId: string; type: "surface-removed" }
  | { paneIds: number[]; surfaceId: string; type: "pane-geometry-changed" }
  | { fromSplit: boolean; paneId: number; paneLabel: number; parentPaneId: number | null; surfaceId: string; type: "pane-created" }
  | { closedSequence?: number; paneId: number; recoverable?: boolean; surfaceId: string; tombstoneId?: string; type: "pane-removed" }
  | { name: string | null; paneId: number; surfaceId: string; type: "pane-renamed" }
  | { paneId: number; surfaceId: string; type: "annotation-committed" }
  | { contentId: string | null; direction: "back" | "forward"; paneId: number; revision: number; surfaceId: string; type: "history-navigated" }
  | { surfaceId: string; type: "topology-changed"; topology?: ReturnType<SurfaceCore["publicTopologyState"]>; admittedOccurrence?: { record: ConsumableRecord | null } }
  | { paneId: number; surfaceId: string; type: "drawing-dirty" }
) & { persistence?: "committed" };

// Committed notifications project a generation already saved by their owner.
// Local mutations outside that transaction still need their own durable write.
export function coreEventNeedsPersistence(event: CoreEvent): boolean {
  return event.persistence !== "committed" && (
    event.type === "lockless-authority-changed" ||
    event.type === "surface-changed" ||
    event.type === "surface-created" ||
    event.type === "surface-removed"
  );
}

export type PaneLabelAllocation = {
  allocationGeneration: number | null;
  paneLabel: number;
};

type CorePaneCloseResult = { closedFramesDiscarded: number; paneId: number };

export class SurfaceCoreError extends Error {
  constructor(
    readonly code:
      | "busy"
      | "content_too_large"
      | "internal_error"
      | "invalid_resume"
      | "invalid_operation"
      | "invalid_payload"
      | "missing_provider_name"
      | "not_paired"
      | "not_ready"
      | "prepair_describe_unsupported"
      | "identity_mismatch"
      | "revision_churn"
      | "surface_not_found"
      | "render_failed"
      | "stale_content"
      | "stale_revision"
      | "unsupported_content_type"
      | "unsupported_operation_for_content_type",
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SurfaceCoreError";
  }
}

export function isValidWindowLabel(windowLabel: unknown): windowLabel is string {
  return typeof windowLabel === "string" && /^[a-z]+$/.test(windowLabel);
}

export function assertValidWindowLabel(windowLabel: unknown): asserts windowLabel is string {
  if (!isValidWindowLabel(windowLabel)) {
    throw new SurfaceCoreError("invalid_payload", "windowLabel must be a lowercase alphabetic provider identity label");
  }
}

function visiblePaneAddress(windowLabel: string, paneLabel: number): string {
  return windowLabel && paneLabel > 0 ? `${windowLabel}${paneLabel}` : "";
}

function alphabeticLabel(ordinal: number): string {
  let remaining = Math.max(1, Math.trunc(ordinal));
  let result = "";
  while (remaining > 0) {
    remaining -= 1;
    result = String.fromCharCode(97 + (remaining % 26)) + result;
    remaining = Math.floor(remaining / 26);
  }
  return result;
}

function provenanceDisplayName(display: ContentDisplay | undefined): string | null {
  return display?.senderDisplayName ??
    display?.provenance?.displayName ??
    display?.provenance?.streamLabel ??
    display?.provenance?.sessionKey ??
    null;
}

const DEFAULT_VISIBLE_RECT = { height: 768, width: 1024, x: 0, y: 0 };
const MAX_HISTORY_DEPTH = 20;
const BOOTSTRAP_PANE_ID = 0;
const SUPPORTED_CONTENT_TYPES: ContentType[] = [
  "html",
  "image",
  "pdf",
  "terminal",
  "markdown",
];
const SUPPORTED_TARGET_CAPABILITIES = [
  "target.browser_url.v1",
] as const;

const ADMISSION_REASON_TRUNCATION_SUFFIX = "…[truncated]";
const ADMISSION_ATTEMPT_MAX_RESERVED_STAGE: SurfaceAdmissionAttemptStage =
  "controller_admission";

function admissionAttemptLedgerBytes(
  attempts: PersistentSurfaceAdmissionAttempt[],
): number {
  return Buffer.byteLength(JSON.stringify(attempts), "utf8");
}

function boundedAdmissionReason(reason: string): string {
  if (
    Buffer.byteLength(JSON.stringify(reason), "utf8") <=
      LOCKLESS_MAX_ADMISSION_REASON_JSON_BYTES
  ) {
    return reason;
  }
  const codePoints = [...reason];
  let low = 0;
  let high = codePoints.length;
  while (low < high) {
    const midpoint = Math.ceil((low + high) / 2);
    const candidate =
      codePoints.slice(0, midpoint).join("") +
      ADMISSION_REASON_TRUNCATION_SUFFIX;
    if (
      Buffer.byteLength(JSON.stringify(candidate), "utf8") <=
        LOCKLESS_MAX_ADMISSION_REASON_JSON_BYTES
    ) {
      low = midpoint;
    } else {
      high = midpoint - 1;
    }
  }
  return codePoints.slice(0, low).join("") +
    ADMISSION_REASON_TRUNCATION_SUFFIX;
}

function boundedAdmissionReasonCode(reasonCode: string): string {
  return validLocklessAdmissionReasonCode(reasonCode)
    ? reasonCode
    : "internal_error";
}

function admissionAttemptLedgerReservedBytes(
  attempts: PersistentSurfaceAdmissionAttempt[],
): number {
  return admissionAttemptLedgerBytes(
    attempts.map((attempt) =>
      attempt.outcome === "pending"
        ? {
          ...attempt,
          outcome: "failed",
          reason: "x".repeat(
            LOCKLESS_MAX_ADMISSION_REASON_JSON_BYTES - 2,
          ),
          reasonCode: "x".repeat(
            LOCKLESS_MAX_ADMISSION_REASON_CODE_LENGTH,
          ),
          stage: ADMISSION_ATTEMPT_MAX_RESERVED_STAGE,
          updatedAt: Number.MAX_SAFE_INTEGER,
          // "not_started" is the longer of the two witness values; reserve
          // for it so the worst case is never underestimated.
          ...(attempt.witness !== undefined
            ? { witness: "not_started" as const }
            : {}),
        }
        : attempt
    ),
  );
}

function admissionAttemptLedgerFitsWithinCapacity(
  attempts: PersistentSurfaceAdmissionAttempt[],
): boolean {
  return attempts.length <= LOCKLESS_MAX_SURFACE_ADMISSION_ATTEMPTS &&
    admissionAttemptLedgerReservedBytes(attempts) <=
      LOCKLESS_MAX_SURFACE_ADMISSION_ATTEMPT_BYTES;
}

/**
 * Terminal admission history must never brick a surface. The ledger is global:
 * a request for surface B is accounted against rows created by surface A, so
 * compaction is a global decision made once, at the admission boundary.
 *
 * Retention order is fixed and deterministic, never "whatever fits":
 *   - every pending write-ahead row is mandatory and is never evicted here.
 *     A pending row's operation outcome is unknown, so discarding it would
 *     destroy the only evidence that the operation may have happened. It may
 *     leave `pending` only through durable-evidence recovery.
 *   - the candidate row is mandatory; the caller cannot proceed without it.
 *   - terminal rows are evicted smallest-committed-sequence first, retaining
 *     the newest suffix that still fits after the mandatory rows.
 *
 * Retained rows are returned by reference and never rewritten, so every
 * retained diagnostic field stays byte-for-byte identical.
 */
function compactedAdmissionAttemptLedgerForCandidate(
  attempts: PersistentSurfaceAdmissionAttempt[],
  candidate: PersistentSurfaceAdmissionAttempt,
): PersistentSurfaceAdmissionAttempt[] {
  const mandatory = [
    ...attempts.filter((attempt) => attempt.outcome === "pending"),
    candidate,
  ];
  const terminal = attempts
    .filter((attempt) => attempt.outcome !== "pending")
    .sort((left, right) => left.attemptSequence - right.attemptSequence);

  let retainedTerminal: PersistentSurfaceAdmissionAttempt[] = [];
  for (let index = terminal.length - 1; index >= 0; index--) {
    const candidateSuffix = [terminal[index], ...retainedTerminal];
    if (
      !admissionAttemptLedgerFitsWithinCapacity([
        ...candidateSuffix,
        ...mandatory,
      ])
    ) {
      break;
    }
    retainedTerminal = candidateSuffix;
  }

  return [...retainedTerminal, ...mandatory].sort(
    (left, right) => left.attemptSequence - right.attemptSequence,
  );
}

/**
 * Exact durable evidence about one pending write-ahead admission row. To be
 * exact it must name both the row's `attemptSequence` and its `requestId`;
 * evidence that names one but not the other belongs to a different attempt and
 * is not evidence about this one.
 */
export type AdmissionRecoveryEvidence = {
  attemptSequence: number;
  requestId: string;
  outcome: "succeeded" | "failed" | "never_began" | "interrupted";
  reason?: string;
  reasonCode?: string;
};

export type AdmissionRecoveryPlan = {
  terminalize: {
    attemptSequence: number;
    outcome: "succeeded" | "failed";
    reason: string | null;
    reasonCode: string | null;
  }[];
  unresolved: number[];
};

const ADMISSION_RECOVERY_INTERRUPTED_REASON_CODE = "admission_interrupted";
const ADMISSION_RECOVERY_NEVER_BEGAN_REASON =
  "Paired operation never began before the admission attempt was interrupted";
const ADMISSION_RECOVERY_INTERRUPTED_REASON =
  "No durable successful admission commit was present when this interrupted attempt was recovered";

/**
 * Decide, for every pending row, whether durable evidence determines its
 * outcome. This is a pure function of the pending set and the evidence set so
 * that the whole plan can be computed before anything is mutated.
 *
 * Conflict is never broken by precedence. Two authoritative classes for one
 * row stay indeterminate: choosing by record order, timestamp, or arrival
 * would invent an outcome the evidence does not support. A started witness by
 * itself is not enough to infer success or failure; the caller may provide an
 * interrupted outcome only when the accepted durable state proves no
 * successful admission commit exists after reload.
 */
export function planAdmissionRecovery(
  attempts: PersistentSurfaceAdmissionAttempt[],
  evidence: AdmissionRecoveryEvidence[],
): AdmissionRecoveryPlan {
  const plan: AdmissionRecoveryPlan = { terminalize: [], unresolved: [] };
  const pending = attempts
    .filter((attempt) => attempt.outcome === "pending")
    .sort((left, right) => left.attemptSequence - right.attemptSequence);

  for (const row of pending) {
    // Exact match on BOTH identifiers, per Section 2's definition.
    const exact = evidence.filter((record) =>
      record.attemptSequence === row.attemptSequence &&
      record.requestId === row.requestId
    );
    const classes = new Set(exact.map((record) => record.outcome));
    if (classes.size !== 1) {
      // none, malformed, or two or more authoritative classes
      plan.unresolved.push(row.attemptSequence);
      continue;
    }
    const [only] = [...classes];
    if (only === "succeeded") {
      plan.terminalize.push({
        attemptSequence: row.attemptSequence,
        outcome: "succeeded",
        reason: null,
        reasonCode: null,
      });
      continue;
    }
    if (only === "failed") {
      const record = exact.find((candidate) => candidate.reason !== undefined);
      plan.terminalize.push({
        attemptSequence: row.attemptSequence,
        outcome: "failed",
        reason: boundedAdmissionReason(record?.reason ?? "operation failed"),
        reasonCode: boundedAdmissionReasonCode(
          record?.reasonCode ?? "operation_failed",
        ),
      });
      continue;
    }
    if (only === "never_began") {
      plan.terminalize.push({
        attemptSequence: row.attemptSequence,
        outcome: "failed",
        reason: ADMISSION_RECOVERY_NEVER_BEGAN_REASON,
        reasonCode: ADMISSION_RECOVERY_INTERRUPTED_REASON_CODE,
      });
      continue;
    }
    plan.terminalize.push({
      attemptSequence: row.attemptSequence,
      outcome: "failed",
      reason: ADMISSION_RECOVERY_INTERRUPTED_REASON,
      reasonCode: ADMISSION_RECOVERY_INTERRUPTED_REASON_CODE,
    });
  }
  return plan;
}

function assertAdmissionAttemptLedgerWithinCapacity(
  attempts: PersistentSurfaceAdmissionAttempt[],
): void {
  const reservedBytes = admissionAttemptLedgerReservedBytes(attempts);
  if (!admissionAttemptLedgerFitsWithinCapacity(attempts)) {
    throw new LocklessAuthorityError(
      "surface_state_capacity",
      "Surface admission attempt ledger is at bounded retention capacity",
      {
        attemptedBytes: reservedBytes,
        attemptedCount: attempts.length,
        maxBytes: LOCKLESS_MAX_SURFACE_ADMISSION_ATTEMPT_BYTES,
        maxCount: LOCKLESS_MAX_SURFACE_ADMISSION_ATTEMPTS,
      },
    );
  }
}

export class SurfaceCore {
  // Presentation is local to this incarnation and deliberately outside SurfaceState.
  private readonly panePresentations = new Map<string, {
    paneId: number;
    paneLineageId: string;
    snapshot: PaneSnapshot;
  }>();
  readonly locklessAuthority: LocklessClientAuthority;
  // Admission evidence is a write-ahead ledger. Transaction rollback restores
  // surface and authority state, but must never erase or rewind these records.
  private readonly admissionAttempts: PersistentSurfaceAdmissionAttempt[];
  private admissionQueue: Promise<unknown> = Promise.resolve();
  private admissionFailStop = false;
  /**
   * Sequences this incarnation created and has not yet terminalized. Such a
   * row is pending because its operation is still running, not because it is
   * awaiting durable-evidence recovery. Rows reloaded from durable state are
   * deliberately absent here: nobody is driving them, so they are exactly the
   * stale pending rows that must block a new candidate.
   */
  private readonly inFlightAdmissionSequences = new Set<number>();
  private readonly surfaces = new Map<string, SurfaceState>();
  private readonly confirmedPaneLabels = new Map<string, {
    allocationGeneration: number | null;
    pane: PaneState;
    paneLineageId: string;
    label: number;
  }>();
  private readonly listeners = new Set<(event: CoreEvent) => void>();
  private pendingEvents: CoreEvent[] | null = null;
  private deferredVerifiedEvents: { state: string; events: CoreEvent[] } | null = null;
  private readonly transactionContext = new AsyncLocalStorage<symbol>();
  private activeAsyncTransaction: symbol | null = null;
  private transactionTail: Promise<void> | null = null;
  private readonly logger: { warn?: (message: string) => void };
  private readonly now: () => number;
  private nextAdmissionAttemptSequence: number;
  private persistentState: PersistentSurfaceState;
  readonly annotationPublisher: AnnotationPublisherOutbox | null;

  constructor(options?: {
    annotationClientId?: string;
    clientIdentity?: string;
    logger?: { warn?: (message: string) => void };
    now?: () => number;
    persistentState?: PersistentSurfaceState;
  }) {
    this.logger = options?.logger ?? console;
    this.now = options?.now ?? (() => Date.now());
    this.persistentState = options?.persistentState ?? {
      primarySurfaceId: null,
      version: 1,
    };
    if (this.persistentState.annotationPublisher && !options?.annotationClientId) {
      throw new TypeError("persisted annotation publisher requires its client ID");
    }
    this.annotationPublisher = options?.annotationClientId
      ? new AnnotationPublisherOutbox(options.annotationClientId, this.persistentState.annotationPublisher)
      : null;
    this.admissionAttempts = structuredClone(
      this.persistentState.admissionAttempts ?? [],
    );
    if (
      !this.admissionAttempts.every(validLocklessSurfaceAdmissionAttempt)
    ) {
      throw new LocklessAuthorityError(
        "surface_state_capacity",
        "Persisted surface admission attempt ledger violates bounded field shapes",
      );
    }
    assertAdmissionAttemptLedgerWithinCapacity(this.admissionAttempts);
    const nextFromRecords = this.admissionAttempts.reduce(
      (next, attempt) => Math.max(next, attempt.attemptSequence + 1),
      1,
    );
    this.nextAdmissionAttemptSequence = Math.max(
      nextFromRecords,
      this.persistentState.nextAdmissionAttemptSequence ?? 1,
    );
    this.locklessAuthority = new LocklessClientAuthority(
      this.persistentState.lockless,
      this.now,
      options?.clientIdentity ?? null,
    );
    if (this.annotationPublisher) {
      const limits = this.locklessAuthority.limits;
      const withPublisher = {
        ...limits,
        maxAnnotationPublisherStateBytesPerSurface: ANNOTATION_PUBLISHER_MAX_BYTES,
      };
      this.locklessAuthority.configureLimits({
        ...withPublisher,
        maxRecoverableSurfaceBytes: Math.max(
          limits.maxRecoverableSurfaceBytes,
          locklessRecoverableSurfaceMinimumBytes(withPublisher),
        ),
      });
    }
    this.reconcileAnnotationTombstones();
  }

  subscribe(listener: (event: CoreEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  transaction<T>(operation: () => T): T {
    if (this.pendingEvents) {
      if (this.activeAsyncTransaction !== null &&
          this.transactionContext.getStore() !== this.activeAsyncTransaction) {
        throw new Error("Surface transaction is already in progress");
      }
      return operation();
    }
    this.pendingEvents = [];
    try {
      const result = operation();
      const events = this.pendingEvents;
      this.pendingEvents = null;
      for (const event of events) this.deliver(event);
      return result;
    } catch (error) {
      this.pendingEvents = null;
      throw error;
    }
  }

  async transactionAsync<T>(operation: () => Promise<T>, committed?: {
    retainUncertainEvents: boolean;
    onNotificationError: (error: unknown) => void;
    rollbackPane?: {
      controllerInstanceId: string;
      paneId: number;
      requestId: string;
      surfaceId: string;
    };
  }): Promise<T> {
    if (this.activeAsyncTransaction !== null &&
        this.transactionContext.getStore() === this.activeAsyncTransaction) {
      return await operation();
    }
    if (this.pendingEvents && this.activeAsyncTransaction === null) {
      throw new Error("Async surface transaction cannot nest inside a synchronous transaction");
    }
    const previous = this.transactionTail;
    let release = (): void => {};
    const current = new Promise<void>((resolve) => { release = resolve; });
    const queued = (previous ?? Promise.resolve()).catch(() => undefined).then(() => current);
    this.transactionTail = queued;
    await waitForApplicationQueue(previous, "client");
    try {
      if (this.pendingEvents) throw new Error("Surface transaction is already in progress");
      const token = Symbol("surface transaction");
      this.activeAsyncTransaction = token;
      return await this.transactionContext.run(token, () => this.transactionAsyncExclusive(operation, committed));
    } finally {
      this.activeAsyncTransaction = null;
      release();
      if (this.transactionTail === queued) this.transactionTail = null;
    }
  }

  private async transactionAsyncExclusive<T>(operation: () => Promise<T>, committed?: {
    retainUncertainEvents: boolean;
    onNotificationError: (error: unknown) => void;
    rollbackPane?: {
      controllerInstanceId: string;
      paneId: number;
      requestId: string;
      surfaceId: string;
    };
  }): Promise<T> {
    const rollback = committed?.rollbackPane &&
      this.surfaces.get(committed.rollbackPane.surfaceId)?.panes.has(committed.rollbackPane.paneId)
      ? this.captureOrdinaryPaneRollback(committed.rollbackPane)
      : (() => {
          const before = this.getPersistentState();
          return {
            commit: () => {},
            rollback: () => this.restorePersistentState(before),
          };
        })();
    this.pendingEvents = [];
    let result: T;
    try {
      result = await operation();
    } catch (error) {
      if ((error as { name?: string } | null)?.name !== "PersistentStateOutcomeUnknownError") {
        rollback.rollback();
      } else if (committed?.retainUncertainEvents) {
        rollback.commit();
        this.deferredVerifiedEvents = {
          state: this.capturePersistentStateSnapshot().contents,
          events: this.pendingEvents,
        };
      } else {
        rollback.commit();
      }
      this.pendingEvents = null;
      throw error;
    }
    // The operation has crossed its commit boundary. A subscriber exception
    // cannot undo an already durable generation.
    const events = this.pendingEvents;
    this.pendingEvents = null;
    if (committed) {
      for (const event of events) this.deliverCommitted(event, committed.onNotificationError);
    } else {
      // Preserve the legacy notification/rollback policy for other callers.
      try { for (const event of events) this.deliver(event); }
      catch (error) { rollback.rollback(); throw error; }
    }
    rollback.commit();
    return result;
  }

  publishVerifiedTransactionEvents(
    state: PersistentSurfaceState | string,
    onError: (error: unknown) => void,
  ): boolean {
    const pending = this.deferredVerifiedEvents;
    const contents = typeof state === "string" ? state : JSON.stringify(state, null, 2);
    if (!pending || pending.state !== contents) return false;
    // Retire before invoking callbacks: repeated reconciliation cannot duplicate.
    this.deferredVerifiedEvents = null;
    for (const event of pending.events) this.deliverCommitted(event, onError);
    return true;
  }

  private deliverCommitted(event: CoreEvent, onError: (error: unknown) => void): void {
    const committedEvent: CoreEvent = { ...event, persistence: "committed" };
    for (const listener of this.listeners) {
      try { listener(committedEvent); } catch (error) {
        try { onError(error); } catch { /* notification reporting cannot reject a commit */ }
      }
    }
  }

  // The caller selects this only for the ordinary commands whose write set is
  // one existing pane, a few pane flags, and the surface's geometry revisions.
  // Those commands use copy-on-write for history entries, so the checkpoint can
  // retain the old history root instead of cloning its content and annotations.
  private captureOrdinaryPaneRollback(input: {
    controllerInstanceId: string;
    paneId: number;
    requestId: string;
    surfaceId: string;
  }): { commit(): void; rollback(): void } {
    const { paneId, surfaceId } = input;
    const surface = this.getSurface(surfaceId);
    const pane = this.expectPane(surfaceId, paneId);
    const paneBefore = {
      annotationFrameOpen: pane.annotationFrameOpen,
      dirtyStrokeIds: pane.dirtyStrokeIds,
      externalNative: pane.externalNative,
      firstDirtyStrokeAt: pane.firstDirtyStrokeAt,
      flushInFlight: pane.flushInFlight,
      history: pane.history,
      historyIndex: pane.historyIndex,
      lastDirtyStrokeAt: pane.lastDirtyStrokeAt,
      name: pane.name,
      nativeHost: pane.nativeHost,
      nativeWindowGroup: pane.nativeWindowGroup,
      nextRevision: pane.nextRevision,
      pendingAnnotationCommit: pane.pendingAnnotationCommit,
      toast: pane.toast,
      latestContentEventAt: pane.latestContentEventAt,
    };
    const geometryRevision = surface.geometryRevision;
    const topologyRevision = surface.topologyRevision;
    const authority = this.locklessAuthority.captureOrdinaryMutationRollback(
      input.controllerInstanceId,
      input.requestId,
    );
    return {
      commit: () => authority.commit(),
      rollback: () => {
        Object.assign(pane, paneBefore);
        surface.geometryRevision = geometryRevision;
        surface.topologyRevision = topologyRevision;
        authority.rollback();
      },
    };
  }

  private restorePersistentState(state: PersistentSurfaceState): void {
    this.persistentState = structuredClone(state);
    if (this.annotationPublisher && state.annotationPublisher) {
      this.annotationPublisher.restore(state.annotationPublisher);
    }
    this.surfaces.clear();
    for (const record of state.surfaces ?? []) {
      const surface = deserializeSurface(record, this.now());
      if (surface) this.surfaces.set(surface.surfaceId, surface);
    }
    this.locklessAuthority.restorePersistentState(
      state.lockless ?? createEmptyLocklessClientState(),
    );
  }

  getPersistentState(): PersistentSurfaceState {
    this.reconcileAnnotationTombstones();
    // These partitions are serialized from their current owners below. Do not
    // deep-copy the stale loaded versions only to immediately overwrite them.
    const metadata = { ...this.persistentState };
    delete metadata.surfaces;
    delete metadata.lockless;
    delete metadata.admissionAttempts;
    delete metadata.nextAdmissionAttemptSequence;
    if (this.annotationPublisher) delete metadata.annotationPublisher;
    return {
      ...structuredClone(metadata),
      ...(this.annotationPublisher ? { annotationPublisher: this.annotationPublisher.snapshot() } : {}),
      admissionAttempts: structuredClone(this.admissionAttempts),
      lockless: this.locklessAuthority.exportState(),
      nextAdmissionAttemptSequence: this.nextAdmissionAttemptSequence,
      surfaces: this.listSurfaces().map((surface) => serializeSurface(surface)),
    };
  }

  /**
   * Capture the exact durable candidate bytes before the caller queues an
   * asynchronous write. Unlike getPersistentState(), this does not deep-copy
   * the owned state graph: it projects borrowed live roots and synchronously
   * encodes them, so no later mutation can change this candidate.
   */
  capturePersistentStateSnapshot(): PersistentSurfaceStateSnapshot {
    this.reconcileAnnotationTombstones();
    const metadata = { ...this.persistentState };
    delete metadata.surfaces;
    delete metadata.lockless;
    delete metadata.admissionAttempts;
    delete metadata.nextAdmissionAttemptSequence;
    if (this.annotationPublisher) delete metadata.annotationPublisher;
    const surfaces = this.listSurfaces();
    const state = {
      ...metadata,
      ...(this.annotationPublisher
        ? { annotationPublisher: this.annotationPublisher.stateForSynchronousSerialization() }
        : {}),
      admissionAttempts: this.admissionAttempts,
      lockless: this.locklessAuthority.stateForSynchronousSerialization(),
      nextAdmissionAttemptSequence: this.nextAdmissionAttemptSequence,
      surfaces: surfaces.map((surface) => serializeSurface(surface, false)),
    };
    const annotationLocalSaveCandidates = surfaces.flatMap((surface) =>
      surface.paneOrder.flatMap((paneId) => {
        const pane = surface.panes.get(paneId);
        if (!pane) return [];
        const entry = currentEntry(pane);
        return [{
          surfaceId: surface.surfaceId,
          paneId: pane.paneId,
          annotating: pane.annotating,
          frameId: pane.annotationLocalFrameId,
          localSave: pane.annotationLocalSave ? structuredClone(pane.annotationLocalSave) : undefined,
          context: entry ? {
            contentId: entry.contentId,
            paneId: pane.paneId,
            paneLineageId: pane.paneLineageId,
            renderVersion: pane.latestContentEventAt,
            revision: entry.revision,
          } : null,
        }];
      }),
    );
    return {
      annotationLocalSaveCandidates,
      contents: JSON.stringify(state, null, 2),
      registration: registryRegistrationState(state),
    };
  }

  private reconcileAnnotationTombstones(): void {
    this.locklessAuthority.reconcileAnnotationPublisherPartitions(
      this.annotationPublisher
        ? (surfaceId) => this.annotationPublisher!.partitionBytes(surfaceId)
        : null,
    );
  }

  registryBinding(): PersistentRegistryBinding | null {
    const binding = this.persistentState.registryBinding;
    if (!binding) return null;
    if (typeof binding.clientId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(binding.clientId) ||
        typeof binding.allocatorId !== "string" || !/^alloc_[A-Za-z0-9._:-]{3,64}$/.test(binding.allocatorId) ||
        typeof binding.fleetId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(binding.fleetId)) {
      return null;
    }
    return structuredClone(binding);
  }

  bindRegistryIdentity(binding: PersistentRegistryBinding): void {
    if (typeof binding.clientId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(binding.clientId) ||
        typeof binding.allocatorId !== "string" || !/^alloc_[A-Za-z0-9._:-]{3,64}$/.test(binding.allocatorId) ||
        typeof binding.fleetId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(binding.fleetId)) {
      throw new SurfaceCoreError("invalid_payload", "Proposed registry binding is invalid");
    }
    const existing = this.registryBinding();
    if (existing && (existing.clientId !== binding.clientId ||
        existing.allocatorId !== binding.allocatorId || existing.fleetId !== binding.fleetId)) {
      throw new SurfaceCoreError("invalid_payload", "Stored registry identity cannot be replaced implicitly");
    }
    this.persistentState.registryBinding = structuredClone(binding);
  }

  registryBindingPending(): boolean {
    return this.persistentState.registryBindingPending === true;
  }

  beginRegistryBinding(binding: PersistentRegistryBinding): void {
    if (typeof binding.clientId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(binding.clientId) ||
        typeof binding.allocatorId !== "string" || !/^alloc_[A-Za-z0-9._:-]{3,64}$/.test(binding.allocatorId) ||
        typeof binding.fleetId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(binding.fleetId)) {
      throw new SurfaceCoreError("invalid_payload", "Proposed registry binding is invalid");
    }
    const existing = this.registryBinding();
    if (existing && existing.clientId === binding.clientId && existing.allocatorId === binding.allocatorId &&
        existing.fleetId === binding.fleetId) return;

    if (existing) this.locklessAuthority.holdPendingRegistryReleases();
    else this.locklessAuthority.clearTombstoneAllocationClaims();
    this.persistentState.registryBinding = structuredClone(binding);
    this.persistentState.registryBindingPending = true;
    this.persistentState.registryEndpointLease = null;
    this.confirmedPaneLabels.clear();
    for (const surface of this.surfaces.values()) {
      surface.windowLabel = "";
      surface.windowLabelConfirmed = false;
      surface.windowAllocationGeneration = null;
      for (const pane of surface.panes.values()) {
        pane.paneLabel = 0;
        pane.allocationGeneration = null;
      }
      this.emit({ surfaceId: surface.surfaceId, type: "surface-changed" });
    }
  }

  completeRegistryBinding(): void {
    if (!this.registryBinding()) {
      throw new SurfaceCoreError("invalid_operation", "Cannot complete a missing registry binding");
    }
    this.persistentState.registryBindingPending = false;
  }

  isRegistryClaimRefused(surfaceId: string, paneId?: number, paneLineageId?: string): boolean {
    const refused = Array.isArray(this.persistentState.registryRefusedClaims)
      ? this.persistentState.registryRefusedClaims
      : [];
    if (refused.some((claim) => claim.kind === "surface" && claim.surfaceId === surfaceId)) return true;
    if (paneId === undefined) return false;
    return refused.some((claim) => claim.kind === "pane" && claim.surfaceId === surfaceId &&
      claim.paneId === String(paneId) && (paneLineageId === undefined || claim.paneLineageId === paneLineageId));
  }

  normalizeRefusedRegistryClaims(): boolean {
    let changed = false;
    for (const surface of [...this.surfaces.values()]) {
      if (this.isRegistryClaimRefused(surface.surfaceId)) {
        this.reidentifyRegistryClaim(surface.surfaceId);
        changed = true;
        continue;
      }
      for (const pane of [...surface.panes.values()]) {
        if (this.isRegistryClaimRefused(surface.surfaceId, pane.paneId, pane.paneLineageId)) {
          this.reidentifyRegistryClaim(surface.surfaceId, pane.paneId);
          changed = true;
        }
      }
    }
    return changed;
  }

  reidentifyRegistryClaim(surfaceId: string, paneId?: number): ReidentifiedRegistryClaim {
    const surface = this.getSurface(surfaceId);
    if (paneId !== undefined) {
      const pane = surface.panes.get(paneId);
      if (!pane) throw new SurfaceCoreError("invalid_payload", `Unknown pane: ${paneId}`);
      this.recordRefusedRegistryClaim({
        kind: "pane", paneId: String(paneId), paneLineageId: pane.paneLineageId, surfaceId,
      });
      const unavailable = new Set([
        ...surface.paneOrder,
        ...this.locklessAuthority.unavailablePaneIds(surfaceId),
      ]);
      const maximum = Math.max(0, ...unavailable);
      let newPaneId = Number.isSafeInteger(maximum + 1) ? maximum + 1 : 1;
      while (unavailable.has(newPaneId)) {
        if (newPaneId === Number.MAX_SAFE_INTEGER) newPaneId = 1;
        else newPaneId += 1;
        if (newPaneId === maximum) {
          throw new SurfaceCoreError("internal_error", "No pane identity remains available");
        }
      }
      this.confirmedPaneLabels.delete(`${surfaceId}\0${paneId}`);
      surface.panes.delete(paneId);
      pane.paneId = newPaneId;
      pane.paneLineageId = `pl_${randomUUID().replaceAll("-", "")}`;
      pane.paneLabel = 0;
      pane.allocationGeneration = null;
      invalidatePaneSnapshot(pane);
      surface.panes.set(newPaneId, pane);
      surface.paneOrder = surface.paneOrder.map((current) => current === paneId ? newPaneId : current);
      if (surface.activeKeyboardPaneId === paneId) surface.activeKeyboardPaneId = newPaneId;
      if (surface.layout) surface.layout = replacePaneIdentity(surface.layout, paneId, newPaneId);
      surface.topologyRevision = Math.max(1, surface.topologyRevision + 1);
      bumpGeometryRevision(surface);
      this.emit({ surfaceId, type: "surface-changed" });
      return { kind: "pane", newPaneId, oldPaneId: paneId, surfaceId };
    }

    this.recordRefusedRegistryClaim({ kind: "surface", surfaceId });
    const oldSurfaceId = surface.surfaceId;
    let newSurfaceId = "";
    do {
      newSurfaceId = `sf_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    } while (this.surfaces.has(newSurfaceId) ||
      this.locklessAuthority.listTombstones("surface").some((entry) => entry.surfaceId === newSurfaceId));
    for (const key of this.confirmedPaneLabels.keys()) {
      if (key.startsWith(`${oldSurfaceId}\0`)) this.confirmedPaneLabels.delete(key);
    }
    this.surfaces.delete(oldSurfaceId);
    surface.surfaceId = newSurfaceId;
    surface.surfaceEpoch = `${newSurfaceId}:${surface.surfaceEpochRevision}`;
    surface.windowLabel = "";
    surface.windowLabelConfirmed = false;
    surface.windowAllocationGeneration = null;
    for (const pane of surface.panes.values()) {
      pane.paneLineageId = `pl_${randomUUID().replaceAll("-", "")}`;
      pane.paneLabel = 0;
      pane.allocationGeneration = null;
      invalidatePaneSnapshot(pane);
    }
    if (this.persistentState.primarySurfaceId === oldSurfaceId) {
      this.persistentState.primarySurfaceId = newSurfaceId;
    }
    this.surfaces.set(newSurfaceId, surface);
    this.emit({ surfaceId: oldSurfaceId, type: "surface-removed" });
    this.emit({ surfaceId: newSurfaceId, type: "surface-created" });
    this.emit({ surfaceId: newSurfaceId, type: "surface-changed" });
    return { kind: "surface", newSurfaceId, oldSurfaceId };
  }

  private recordRefusedRegistryClaim(claim: PersistentRegistryRefusedClaim): void {
    const refused = Array.isArray(this.persistentState.registryRefusedClaims)
      ? this.persistentState.registryRefusedClaims
      : [];
    const duplicate = refused.some((candidate) => candidate.kind === claim.kind &&
      candidate.surfaceId === claim.surfaceId &&
      (candidate.kind === "surface" || (claim.kind === "pane" &&
        candidate.paneId === claim.paneId && candidate.paneLineageId === claim.paneLineageId)));
    if (!duplicate) refused.push(structuredClone(claim));
    this.persistentState.registryRefusedClaims = refused;
  }

  registryEndpointLease(): PersistentRegistryEndpointLease | null {
    const lease = this.persistentState.registryEndpointLease;
    if (!lease) return null;
    if (!Number.isSafeInteger(lease.leaseGeneration) || lease.leaseGeneration < 1 ||
        !Number.isSafeInteger(lease.registrationObservedAtMs) || lease.registrationObservedAtMs < 0) {
      throw new SurfaceCoreError("invalid_payload", "Stored registry endpoint lease is invalid");
    }
    const { leaseGeneration, registrationObservedAtMs } = lease;
    return { leaseGeneration, registrationObservedAtMs };
  }

  setRegistryEndpointLease(lease: PersistentRegistryEndpointLease | null): void {
    if (lease && (!Number.isSafeInteger(lease.leaseGeneration) || lease.leaseGeneration < 1 ||
        !Number.isSafeInteger(lease.registrationObservedAtMs) || lease.registrationObservedAtMs < 0)) {
      throw new SurfaceCoreError("invalid_payload", "Proposed registry endpoint lease is invalid");
    }
    this.persistentState.registryEndpointLease = lease ? structuredClone(lease) : null;
  }

  confirmedRegistryClaims(): ConfirmedRegistryClaim[] {
    const claims = new Map<string, ConfirmedRegistryClaim>();
    const add = (
      surfaceId: string,
      windowLabel: string,
      windowAllocationGeneration: number | null | undefined,
      windowLabelConfirmed: boolean | null | undefined,
      panes: Array<{ allocationGeneration?: number | null; paneId: number; paneLabel: number; paneLineageId: string }>,
    ) => {
      const confirmed = panes.filter((pane) => pane.paneLabel > 0);
      if ((!isValidWindowLabel(windowLabel) || windowLabelConfirmed === false) && confirmed.length === 0) return;
      const claim = claims.get(surfaceId) ?? { panes: [], surfaceId, windowLabel };
      if (Number.isSafeInteger(windowAllocationGeneration) && Number(windowAllocationGeneration) > 0) {
        claim.windowAllocationGeneration = Number(windowAllocationGeneration);
      }
      if (isValidWindowLabel(windowLabel)) claim.windowLabel = windowLabel;
      for (const pane of confirmed) {
        if (!claim.panes.some((existing) => existing.paneId === String(pane.paneId))) {
          claim.panes.push({
            allocationGeneration: pane.allocationGeneration ?? null,
            paneId: String(pane.paneId), paneLabel: pane.paneLabel, paneLineageId: pane.paneLineageId,
          });
        }
      }
      claims.set(surfaceId, claim);
    };
    for (const surface of this.listSurfaces()) {
      add(surface.surfaceId, surface.windowLabel, surface.windowAllocationGeneration,
        surface.windowLabelConfirmed, [...surface.panes.values()]);
    }
    for (const tombstone of this.locklessAuthority.listTombstones()) {
      if (tombstone.kind === "pane") {
        const pane = (tombstone.payload as { pane?: PersistentPaneRecord })?.pane;
        if (pane) add(tombstone.surfaceId, claims.get(tombstone.surfaceId)?.windowLabel ?? "",
          claims.get(tombstone.surfaceId)?.windowAllocationGeneration, null, [pane]);
        continue;
      }
      const payload = tombstone.payload as {
        paneTombstones?: Array<{ payload?: { pane?: PersistentPaneRecord } }>;
        surface?: PersistentSurfaceRecord;
      };
      if (!payload?.surface) continue;
      add(payload.surface.surfaceId, payload.surface.windowLabel, payload.surface.windowAllocationGeneration,
        payload.surface.windowLabelConfirmed, payload.surface.panes);
      for (const nested of payload.paneTombstones ?? []) {
        if (nested.payload?.pane) {
          add(payload.surface.surfaceId, payload.surface.windowLabel, payload.surface.windowAllocationGeneration,
            payload.surface.windowLabelConfirmed, [nested.payload.pane]);
        }
      }
    }
    return [...claims.values()].map((claim) => ({
      ...claim, panes: claim.panes.sort((left, right) => left.paneId.localeCompare(right.paneId)),
    })).sort((left, right) => left.surfaceId.localeCompare(right.surfaceId));
  }

  /**
   * Serialize the whole admission boundary. Recovery planning, terminal
   * compaction, provisional-sequence selection, candidate creation and the
   * durable prepare commit are one linear order for all callers, across
   * surfaces. The ledger is global, so two surfaces preparing concurrently
   * would otherwise both read the same high-water value and both believe they
   * own it.
   *
   * The queue advances on rejection as well as resolution: a caller whose
   * transition fails must not wedge every later caller.
   */
  private runExclusiveAdmission<T>(work: () => Promise<T>): Promise<T> {
    const run = this.admissionQueue.then(work, work);
    this.admissionQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Prepare one admission under the global boundary and commit it durably.
   *
   * `persist` reports the durable outcome. Resolving means committed. Throwing
   * an AdmissionPersistenceError with `outcomeKnown: true` means the durable
   * store is known to hold the exact pre-prepare state, so the provisional
   * sequence was never assigned and the next serialized prepare may reuse it.
   * Throwing with `outcomeKnown: false` means the outcome is unknown: the
   * boundary fail-stops and starts no new prepare until a reload proves which
   * of the two complete states is durable.
   */
  async prepareSurfaceAdmissionAttempt(
    input: { controllerInstanceId: string; requestId: string; surfaceId: string },
    persist: (state: PersistentSurfaceState) => Promise<void>,
  ): Promise<PersistentSurfaceAdmissionAttempt> {
    return this.runExclusiveAdmission(async () => {
      if (this.admissionFailStop) {
        throw new LocklessAuthorityError(
          "internal_error",
          "Admission boundary is fail-stopped until durable state is reloaded",
        );
      }
      const preAttempts = structuredClone(this.admissionAttempts);
      const preNextSequence = this.nextAdmissionAttemptSequence;
      const attempt = this.beginSurfaceAdmissionAttempt(input);
      try {
        await persist(this.getPersistentState());
        return attempt;
      } catch (error) {
        // The persistence layer owns this distinction and states it
        // explicitly: PersistentStateOutcomeUnknownError is raised only at the
        // selector commit, where the durable outcome is genuinely ambiguous.
        // Anything thrown before that point means the commit did not happen
        // and the pre-prepare state is intact.
        // Identified by name rather than instanceof: the bundler can emit
        // more than one copy of the class, and an identity check that depends
        // on which copy threw would silently pick the wrong branch. The
        // established error sets `name` deliberately, so it is the stable
        // discriminator.
        const outcomeUnknown = (error as { name?: string } | null)?.name ===
          "PersistentStateOutcomeUnknownError";
        if (outcomeUnknown) {
          // Neither state is proven. Touch nothing and refuse to prepare again.
          this.admissionFailStop = true;
          throw error;
        }
        // Known pre-state: roll the whole transition back together, so the
        // provisional sequence is genuinely unconsumed rather than skipped.
        this.admissionAttempts.length = 0;
        this.admissionAttempts.push(...preAttempts);
        this.nextAdmissionAttemptSequence = preNextSequence;
        throw error;
      }
    });
  }

  /**
   * Terminalize an admission row and make that terminal outcome DURABLE, under
   * the same serialized boundary that created it.
   *
   * A caller that terminalizes only in memory leaves durable state holding the
   * row as pending. On reload nobody owns it, so it reads as stale and blocks
   * admission — which means a SUCCESSFUL operation bricks the next incarnation.
   * That is the whole failure this repair exists to remove, so the terminal
   * write is not optional and is not a caller's responsibility to remember.
   */
  /**
   * Durably transition a candidate's witness from "not_started" to "started",
   * immediately before the paired operation executes, through the SAME
   * serialized admission boundary that created the row. Until this commits,
   * a crash proves the operation never began; after it commits, the witness
   * alone proves only that the operation may have begun. A reloaded pending
   * row can be resolved as uncommitted only when the accepted state generation
   * also proves no successful admission commit was persisted.
   */
  async markSurfaceAdmissionAttemptStarted(
    attemptSequence: number,
    persist: (state: PersistentSurfaceState) => Promise<void>,
  ): Promise<void> {
    return this.runExclusiveAdmission(async () => {
      if (this.admissionFailStop) {
        throw new LocklessAuthorityError(
          "internal_error",
          "Admission boundary is fail-stopped until durable state is reloaded",
        );
      }
      const attempt = this.admissionAttempts.find(
        (candidate) => candidate.attemptSequence === attemptSequence,
      );
      if (!attempt || attempt.outcome !== "pending") {
        throw new LocklessAuthorityError(
          "internal_error",
          "Cannot mark a non-pending admission attempt as started",
        );
      }
      const previousWitness = attempt.witness;
      attempt.witness = "started";
      try {
        await persist(this.getPersistentState());
      } catch (error) {
        const outcomeUnknown = (error as { name?: string } | null)?.name ===
          "PersistentStateOutcomeUnknownError";
        if (outcomeUnknown) {
          this.admissionFailStop = true;
          throw error;
        }
        // Known pre-state: the witness write never reached disk.
        attempt.witness = previousWitness;
        throw error;
      }
    });
  }

  async finalizeSurfaceAdmissionAttempt(
    attemptSequence: number,
    outcome:
      | { kind: "succeeded" }
      | { kind: "failed"; reason: string; reasonCode: string },
    persist: (state: PersistentSurfaceState) => Promise<void>,
  ): Promise<void> {
    return this.runExclusiveAdmission(async () => {
      if (this.admissionFailStop) {
        throw new LocklessAuthorityError(
          "internal_error",
          "Admission boundary is fail-stopped until durable state is reloaded",
        );
      }
      const preAttempts = structuredClone(this.admissionAttempts);
      const wasInFlight = this.inFlightAdmissionSequences.has(attemptSequence);
      if (outcome.kind === "succeeded") {
        this.succeedSurfaceAdmissionAttempt(attemptSequence);
      } else {
        this.failSurfaceAdmissionAttempt(
          attemptSequence,
          outcome.reasonCode,
          outcome.reason,
        );
      }
      try {
        await persist(this.getPersistentState());
      } catch (error) {
        const outcomeUnknown = (error as { name?: string } | null)?.name ===
          "PersistentStateOutcomeUnknownError";
        if (outcomeUnknown) {
          this.admissionFailStop = true;
          throw error;
        }
        // Known pre-state: durable state still holds the row pending, so put
        // memory back in step with it rather than drifting ahead of the disk.
        this.admissionAttempts.length = 0;
        this.admissionAttempts.push(...preAttempts);
        if (wasInFlight) {
          this.inFlightAdmissionSequences.add(attemptSequence);
        }
        throw error;
      }
    });
  }

  isAdmissionFailStopped(): boolean {
    return this.admissionFailStop;
  }

  resumeAdmissionAfterVerifiedPersistence(): void {
    this.admissionFailStop = false;
  }

  /**
   * Derive exact durable evidence for pending write-ahead rows from persisted
   * operation receipts. This is the real production source: receipts are part
   * of the durable lockless state, survive restart, and record whether an
   * operation resolved and how.
   *
   * A receipt is evidence about a row only when it names that row's
   * requestId; the row supplies its own attemptSequence, so the pair names
   * both, as the contract requires. A receipt still `pending` proves nothing
   * and deliberately yields no evidence, leaving its row indeterminate.
   */
  private deriveAdmissionRecoveryEvidence(): AdmissionRecoveryEvidence[] {
    const byRequestId = new Map<string, AdmissionRecoveryEvidence["outcome"][]>();
    const pendingReceiptRequestIds = new Set<string>();
    for (
      const controller of Object.values(
        this.locklessAuthority.exportState().controllers ?? {},
      )
    ) {
      for (
        const receipt of Object.values(controller.pendingOperationReceipts ?? {})
      ) {
        if (receipt.status === "pending") {
          pendingReceiptRequestIds.add(receipt.requestId);
          continue;
        }
        const outcome = receipt.outcome === "resolved_success"
          ? "succeeded"
          : "failed";
        const seen = byRequestId.get(receipt.requestId) ?? [];
        seen.push(outcome);
        byRequestId.set(receipt.requestId, seen);
      }
    }
    const evidence: AdmissionRecoveryEvidence[] = [];
    for (const attempt of this.admissionAttempts) {
      if (attempt.outcome !== "pending") {
        continue;
      }
      // Recovery runs during ordinary admission calls as well as after a
      // reload. An active attempt is not interrupted merely because its
      // current witness precedes the operation's durable commit.
      if (this.inFlightAdmissionSequences.has(attempt.attemptSequence)) {
        continue;
      }
      // A pending receipt is explicitly inconclusive. Do not infer an
      // interrupted admission from the absence of a terminal receipt while
      // another durable write for this request is still pending.
      if (pendingReceiptRequestIds.has(attempt.requestId)) {
        continue;
      }
      const receipts = byRequestId.get(attempt.requestId) ?? [];
      for (const outcome of receipts) {
        evidence.push({
          attemptSequence: attempt.attemptSequence,
          outcome,
          requestId: attempt.requestId,
        });
      }
      if (receipts.length > 0) {
        continue;
      }
      // Never-began evidence (B2): authoritative ONLY for an explicit
      // "not_started" witness. A row with no witness (legacy/absent state,
      // predating this field) stays indeterminate — absence of a record is
      // never treated as a record.
      if (attempt.witness === "not_started") {
        evidence.push({
          attemptSequence: attempt.attemptSequence,
          outcome: "never_began",
          requestId: attempt.requestId,
        });
        continue;
      }
      // A loaded accepted generation cannot contain a successful admission
      // while this row remains pending: the pair request persists its surface
      // admission and terminal success together in one state commit. After a
      // process restart no in-memory attempt can still own this sequence, so
      // a started row with no terminal/pending receipt is an interrupted,
      // uncommitted admission. This does not claim the operation never ran in
      // memory; it records only that no successful admission was durably
      // committed. Rows with legacy witnesses, active work, or pending receipt
      // evidence remain unresolved.
      if (attempt.witness === "started") {
        evidence.push({
          attemptSequence: attempt.attemptSequence,
          outcome: "interrupted",
          requestId: attempt.requestId,
        });
      }
    }
    return evidence;
  }

  listUnresolvedSurfaceAdmissionAttempts(): number[] {
    return this.admissionAttempts
      .filter((attempt) => attempt.outcome === "pending")
      .map((attempt) => attempt.attemptSequence)
      .sort((left, right) => left - right);
  }

  /**
   * Evaluate the entire pending set, then apply every determinate
   * terminalization in one all-or-nothing step. The plan is computed against a
   * copy and swapped in only once every row it names has been applied, so a
   * mid-plan failure cannot leave a subset committed or an unresolved row
   * modified.
   */
  recoverPendingSurfaceAdmissionAttempts(): AdmissionRecoveryPlan {
    const plan = planAdmissionRecovery(
      this.admissionAttempts,
      this.deriveAdmissionRecoveryEvidence(),
    );
    if (plan.terminalize.length === 0) {
      return plan;
    }
    const draft = structuredClone(this.admissionAttempts);
    for (const decision of plan.terminalize) {
      const row = draft.find(
        (candidate) => candidate.attemptSequence === decision.attemptSequence,
      );
      if (!row || row.outcome !== "pending") {
        throw new LocklessAuthorityError(
          "internal_error",
          "Admission recovery plan named a row that is not pending",
        );
      }
      row.outcome = decision.outcome;
      row.reason = decision.reason;
      row.reasonCode = decision.reasonCode;
      row.updatedAt = this.now();
    }
    this.admissionAttempts.length = 0;
    this.admissionAttempts.push(...draft);
    return plan;
  }

  beginSurfaceAdmissionAttempt(input: {
    controllerInstanceId: string;
    requestId: string;
    surfaceId: string;
  }): PersistentSurfaceAdmissionAttempt {
    if (
      !validLocklessControllerInstanceId(input.controllerInstanceId) ||
      !validLocklessRequestId(input.requestId) ||
      !validLocklessSurfaceId(input.surfaceId)
    ) {
      throw new LocklessAuthorityError(
        "invalid_payload",
        "Surface admission attempt identifiers violate bounded protocol shapes",
      );
    }
    const now = this.now();
    const attempt: PersistentSurfaceAdmissionAttempt = {
      attemptSequence: this.nextAdmissionAttemptSequence,
      controllerInstanceId: input.controllerInstanceId,
      outcome: "pending",
      reason: null,
      reasonCode: null,
      requestId: input.requestId,
      stage: "requested",
      startedAt: now,
      surfaceId: input.surfaceId,
      updatedAt: now,
      // Durable witness (B2): stamped at creation so a row that never gets
      // marked started durably proves, on reload, that the paired operation
      // never began.
      witness: "not_started",
    };
    // Durable-evidence recovery runs before capacity is considered at all.
    // A ledger held full by pending write-ahead rows is a recovery problem,
    // never a capacity problem: compaction may not evict a pending row, so
    // answering surface_state_capacity here would be both wrong and
    // unrecoverable.
    this.recoverPendingSurfaceAdmissionAttempts();
    const unresolved = this.admissionAttempts
      .filter((candidate) =>
        candidate.outcome === "pending" &&
        !this.inFlightAdmissionSequences.has(candidate.attemptSequence)
      )
      .map((candidate) => candidate.attemptSequence)
      .sort((left, right) => left - right);
    if (unresolved.length > 0) {
      // No candidate may prepare or run while any unresolved sequence remains,
      // whether or not the ledger is anywhere near either bound.
      throw new LocklessAuthorityError(
        "admission_recovery_pending",
        "Admission ledger holds unresolved pending attempts awaiting durable-evidence recovery",
        {
          attemptCount: this.admissionAttempts.length,
          reservedBytes: admissionAttemptLedgerReservedBytes(
            this.admissionAttempts,
          ),
          unresolvedSequences: unresolved,
        },
      );
    }

    // Compact terminal history before the capacity assert. Without this, a
    // ledger that has reached either bound rejects every subsequent
    // pair.request forever, and because pairing precedes push, capture, close
    // and cleanup alike, the surface is bricked with no in-band way out.
    const compacted = compactedAdmissionAttemptLedgerForCandidate(
      this.admissionAttempts,
      attempt,
    );
    // Still asserted: compaction is best-effort, and a ledger saturated by
    // mandatory pending rows alone cannot be relieved by evicting terminals.
    assertAdmissionAttemptLedgerWithinCapacity(compacted);
    this.nextAdmissionAttemptSequence++;
    this.admissionAttempts.length = 0;
    this.admissionAttempts.push(...compacted);
    this.inFlightAdmissionSequences.add(attempt.attemptSequence);
    return structuredClone(attempt);
  }

  advanceSurfaceAdmissionAttempt(
    attemptSequence: number,
    stage: SurfaceAdmissionAttemptStage,
  ): PersistentSurfaceAdmissionAttempt {
    const attempt = this.requirePendingSurfaceAdmissionAttempt(attemptSequence);
    attempt.stage = stage;
    attempt.updatedAt = this.now();
    return structuredClone(attempt);
  }

  failSurfaceAdmissionAttempt(
    attemptSequence: number,
    reasonCode: string,
    reason: string,
  ): PersistentSurfaceAdmissionAttempt {
    const attempt = this.requirePendingSurfaceAdmissionAttempt(attemptSequence);
    attempt.outcome = "failed";
    attempt.reason = boundedAdmissionReason(reason);
    attempt.reasonCode = boundedAdmissionReasonCode(reasonCode);
    attempt.updatedAt = this.now();
    this.inFlightAdmissionSequences.delete(attemptSequence);
    return structuredClone(attempt);
  }

  succeedSurfaceAdmissionAttempt(
    attemptSequence: number,
  ): PersistentSurfaceAdmissionAttempt {
    const attempt = this.requirePendingSurfaceAdmissionAttempt(attemptSequence);
    attempt.outcome = "succeeded";
    attempt.reason = null;
    attempt.reasonCode = null;
    attempt.updatedAt = this.now();
    this.inFlightAdmissionSequences.delete(attemptSequence);
    return structuredClone(attempt);
  }

  rollbackUnpersistedSurfaceAdmissionSuccess(
    attemptSequence: number,
  ): void {
    const attempt = this.admissionAttempts.find(
      (candidate) => candidate.attemptSequence === attemptSequence,
    );
    if (!attempt || attempt.outcome !== "succeeded") {
      throw new LocklessAuthorityError(
        "internal_error",
        `Surface admission attempt ${attemptSequence} has no unpersisted success to roll back`,
      );
    }
    attempt.outcome = "pending";
    attempt.reason = null;
    attempt.reasonCode = null;
  }

  surfaceAdmissionAttempt(
    attemptSequence: number,
  ): PersistentSurfaceAdmissionAttempt {
    const attempt = this.admissionAttempts.find(
      (candidate) => candidate.attemptSequence === attemptSequence,
    );
    if (!attempt) {
      throw new LocklessAuthorityError(
        "internal_error",
        `Unknown surface admission attempt: ${attemptSequence}`,
      );
    }
    return structuredClone(attempt);
  }

  listSurfaceAdmissionAttempts(): PersistentSurfaceAdmissionAttempt[] {
    return structuredClone(this.admissionAttempts);
  }

  private requirePendingSurfaceAdmissionAttempt(
    attemptSequence: number,
  ): PersistentSurfaceAdmissionAttempt {
    const attempt = this.admissionAttempts.find(
      (candidate) => candidate.attemptSequence === attemptSequence,
    );
    if (!attempt) {
      throw new LocklessAuthorityError(
        "internal_error",
        `Unknown surface admission attempt: ${attemptSequence}`,
      );
    }
    if (attempt.outcome !== "pending") {
      throw new LocklessAuthorityError(
        "internal_error",
        `Surface admission attempt ${attemptSequence} is already ${attempt.outcome}`,
      );
    }
    return attempt;
  }

  markLocklessAuthorityChanged(surfaceId?: string, persistence?: "committed"): void {
    this.emit({ type: "lockless-authority-changed", ...(persistence ? { persistence } : {}) });
    const targetSurfaceId =
      surfaceId ??
      this.persistentState.primarySurfaceId ??
      this.listSurfaces()[0]?.surfaceId;
    if (targetSurfaceId) {
      this.emit({ surfaceId: targetSurfaceId, type: "surface-changed", ...(persistence ? { persistence } : {}) });
    }
  }

  admitSurfaceToLockless(
    surfaceId: string,
    admissionAttemptSequence?: number,
  ): void {
    this.locklessAuthority.assertRetainedTombstoneTransition("admission");
    const surface = this.getSurface(surfaceId);
    const rollback = serializeSurface(surface);
    try {
      if (admissionAttemptSequence !== undefined) {
        this.advanceSurfaceAdmissionAttempt(
          admissionAttemptSequence,
          "surface_preflight",
        );
      }
      const bootstrapPane = surface.panes.get(BOOTSTRAP_PANE_ID);
      if (
        surface.panes.size === 1 &&
        surface.layout?.type === "pane" &&
        surface.layout.paneId === BOOTSTRAP_PANE_ID &&
        bootstrapPane &&
        // Registry allocation makes even an empty pane a stable identity.
        bootstrapPane.paneLabel === 0 &&
        bootstrapPane.allocationGeneration === null &&
        isPristineProviderBootstrapPane(bootstrapPane, true)
      ) {
        const identity = this.locklessAuthority.allocatePaneIdentity([
          ...this.locklessAuthority.retainedPaneIds(surfaceId),
          ...this.locklessAuthority.unavailablePaneIds(surfaceId),
        ]);
        this.ensureInitialPane(
          surface,
          identity.paneId,
          0,
        );
      }
      if (!isValidWindowLabel(surface.windowLabel)) {
        const usedWindowLabels = new Set(
          this.listSurfaces()
            .filter((candidate) => candidate.surfaceId !== surfaceId)
            .map((candidate) => candidate.windowLabel)
            .filter(isValidWindowLabel),
        );
        let ordinal = 1;
        let candidate = alphabeticLabel(ordinal);
        while (usedWindowLabels.has(candidate)) {
          candidate = alphabeticLabel(++ordinal);
        }
        surface.windowLabel = candidate;
        surface.windowLabelConfirmed = false;
      }
      if (admissionAttemptSequence !== undefined) {
        this.advanceSurfaceAdmissionAttempt(
          admissionAttemptSequence,
          "mode_commit",
        );
      }
      this.emit({ surfaceId, type: "surface-changed" });
    } catch (error) {
      const restored = deserializeSurface(rollback, this.now());
      if (restored) {
        this.surfaces.set(surfaceId, restored);
      }
      throw error;
    }
  }

  getWindowPlacement(surfaceId: string): WindowPlacement | null {
    return cloneWindowPlacement(this.getSurface(surfaceId).windowPlacement);
  }

  setWindowPlacement(surfaceId: string, placement: WindowPlacement | null): void {
    const surface = this.getSurface(surfaceId);
    const nextPlacement = cloneWindowPlacement(placement);
    if (JSON.stringify(surface.windowPlacement) === JSON.stringify(nextPlacement)) {
      return;
    }
    surface.windowPlacement = nextPlacement;
    this.emit({ surfaceId, type: "surface-changed" });
  }

  ensurePrimarySurface(name: string, viewport: SurfaceViewport): SurfaceState {
    const existingId = this.persistentState.primarySurfaceId;
    const existingIdIsFinallyClosed = existingId !== null &&
      this.locklessAuthority.isSurfaceFinallyClosed(existingId);
    if (existingId && !existingIdIsFinallyClosed && this.surfaces.has(existingId)) {
      const existing = this.surfaces.get(existingId)!;
      existing.name = name;
      existing.viewport = cloneViewport(viewport);
      existing.connectionBar = "disconnected";
      existing.providerName = null;
      this.emit({ surfaceId: existing.surfaceId, type: "surface-changed" });
      return existing;
    }
    if (existingIdIsFinallyClosed && existingId && this.surfaces.has(existingId)) {
      this.removeSurface(existingId);
    }

    const retainedSurfaceIds = new Set(
      this.locklessAuthority
        .listTombstones("surface")
        .map((entry) => entry.surfaceId),
    );
    const surfaceId =
      existingId && !existingIdIsFinallyClosed && !retainedSurfaceIds.has(existingId)
        ? existingId
        : `sf_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const surface = this.createSurface(surfaceId, name, viewport);
    this.persistentState.primarySurfaceId = surface.surfaceId;
    return surface;
  }

  createAdditionalSurface(name: string, viewport: SurfaceViewport): SurfaceState {
    return this.createSurface(
      `sf_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      name,
      viewport,
    );
  }

  createLocklessSurface(
    name: string,
    viewport: SurfaceViewport,
  ): SurfaceState {
    const surface = this.createAdditionalSurface(name, viewport);
    try {
      this.admitSurfaceToLockless(surface.surfaceId);
      return surface;
    } catch (error) {
      this.surfaces.delete(surface.surfaceId);
      throw error;
    }
  }

  captureSurfaceTombstonePayload(
    surfaceId: string,
  ): PersistentSurfaceRecord {
    return serializeSurface(this.getSurface(surfaceId));
  }

  captureSurfaceRecoverableBase(
    surfaceId: string,
  ): Omit<PersistentSurfaceRecord, "panes"> {
    // This work-item metadata does not contain pane history or drawings.
    // Reading it must not materialize every pane only to discard those copies.
    const surface = this.getSurface(surfaceId);
    return {
      activeKeyboardPaneId: surface.activeKeyboardPaneId,
      focusIntentRevision: surface.focusIntentRevision,
      geometryRevision: surface.geometryRevision,
      layout: surface.layout ? structuredClone(surface.layout) : null,
      name: surface.name,
      paneOrder: [...surface.paneOrder],
      surfaceEpochRevision: surface.surfaceEpochRevision,
      surfaceId: surface.surfaceId,
      topologyRevision: surface.topologyRevision,
      viewport: cloneViewport(surface.viewport),
      windowPlacement: cloneWindowPlacement(surface.windowPlacement),
      windowLabel: surface.windowLabel,
      windowLabelConfirmed: surface.windowLabelConfirmed,
    };
  }

  restoreSurfaceTombstone(
    record: PersistentSurfaceRecord,
  ): SurfaceState {
    if (this.surfaces.has(record.surfaceId)) {
      throw new SurfaceCoreError(
        "invalid_operation",
        `Surface is already live: ${record.surfaceId}`,
      );
    }
    const prospective = structuredClone(record);
    const usedWindowLabels = new Set(
      this.listSurfaces().map((surface) => surface.windowLabel),
    );
    if (
      !isValidWindowLabel(prospective.windowLabel) ||
      usedWindowLabels.has(prospective.windowLabel)
    ) {
      let ordinal = 1;
      let candidate = alphabeticLabel(ordinal);
      while (usedWindowLabels.has(candidate)) {
        candidate = alphabeticLabel(++ordinal);
      }
      prospective.windowLabel = candidate;
      prospective.windowLabelConfirmed = false;
      prospective.windowAllocationGeneration = null;
    }
    const surface = deserializeSurface(prospective, this.now());
    if (!surface) {
      throw new SurfaceCoreError(
        "invalid_payload",
        "Surface tombstone payload is invalid",
      );
    }
    this.surfaces.set(surface.surfaceId, surface);
    this.emit({ surfaceId: surface.surfaceId, type: "surface-created" });
    this.emit({ surfaceId: surface.surfaceId, type: "surface-changed" });
    return surface;
  }

  restorePersistedSurfaces(name: string, viewport: SurfaceViewport): SurfaceState[] {
    const records = Array.isArray(this.persistentState.surfaces)
      ? this.persistentState.surfaces
      : [];
    const restored: SurfaceState[] = [];
    for (const record of records) {
      if (!record || typeof record.surfaceId !== "string" || this.surfaces.has(record.surfaceId)) {
        continue;
      }
      const surface = deserializeSurface(record, this.now());
      if (!surface) {
        continue;
      }
      if (surface.surfaceId === this.persistentState.primarySurfaceId) {
        surface.name = name;
        surface.viewport = cloneViewport(viewport);
      }
      this.surfaces.set(surface.surfaceId, surface);
      restored.push(surface);
      this.emit({ surfaceId: surface.surfaceId, type: "surface-created" });
      this.emit({ surfaceId: surface.surfaceId, type: "surface-changed" });
    }
    if (
      restored.length > 0 &&
      !restored.some((surface) => surface.surfaceId === this.persistentState.primarySurfaceId)
    ) {
      this.persistentState.primarySurfaceId = restored[0]!.surfaceId;
    }
    return restored;
  }

  advanceFinalCloseTopologyRevision(surfaceId: string): number {
    const surface = this.getSurface(surfaceId);
    surface.topologyRevision = Math.max(1, surface.topologyRevision + 1);
    return surface.topologyRevision;
  }

  removeSurface(surfaceId: string, recoverable = false): void {
    if (!this.surfaces.has(surfaceId)) {
      return;
    }
    this.surfaces.delete(surfaceId);
    this.panePresentations.delete(surfaceId);
    this.emit({ recoverable, surfaceId, type: "surface-removed" });
  }

  listSurfaces(): SurfaceState[] {
    return [...this.surfaces.values()].sort((left, right) =>
      left.windowLabel.localeCompare(right.windowLabel, "en"),
    );
  }

  getSurface(surfaceId: string): SurfaceState {
    const surface = this.surfaces.get(surfaceId);
    if (!surface) {
      throw new SurfaceCoreError("invalid_payload", `Unknown surface: ${surfaceId}`);
    }
    return surface;
  }

  resolvedPaneGeometryIdentity(surfaceId: string): ResolvedPaneGeometryIdentity {
    const surface = this.getSurface(surfaceId);
    return {
      geometryRevision: surface.geometryRevision,
      surfaceEpoch: surface.surfaceEpoch,
      topologyRevision: surface.topologyRevision,
    };
  }

  captureSurfaceMutationRollback(surfaceId: string): () => void {
    const snapshot = structuredClone(this.getSurface(surfaceId));
    return () => {
      this.surfaces.set(surfaceId, structuredClone(snapshot));
    };
  }

  capturePaneMutationRollback(surfaceId: string, paneId: number): () => void {
    const surface = this.getSurface(surfaceId);
    const pane = this.expectPane(surfaceId, paneId);
    const surfaceBefore = { ...surface, panes: new Map(surface.panes) };
    const paneBefore = { ...pane };
    return () => {
      restoreOwnState(surface, surfaceBefore);
      restoreOwnState(pane, paneBefore);
      this.surfaces.set(surfaceId, surface);
    };
  }

  setConnectionBar(surfaceId: string, state: SurfaceState["connectionBar"], error?: string | null): void {
    const surface = this.getSurface(surfaceId);
    const nextError = error === undefined ? surface.connectionError : error;
    if (surface.connectionBar === state && surface.connectionError === nextError) {
      return;
    }
    surface.connectionBar = state;
    surface.connectionError = nextError;
    this.emit({ surfaceId, type: "surface-changed", persistence: "committed" });
  }

  setProviderName(surfaceId: string, providerName: string | null): void {
    const surface = this.getSurface(surfaceId);
    if (surface.providerName === providerName) {
      return;
    }
    surface.providerName = providerName;
    this.emit({ surfaceId, type: "surface-changed" });
  }

  getRendererWindowState(surfaceId: string): RendererWindowState {
    const surface = this.getSurface(surfaceId);
    this.ensureActiveKeyboardPane(surface);
    const visibleWindowLabel = surface.windowLabelConfirmed === true ? surface.windowLabel : "";
    return {
      connectionBar: surface.connectionBar,
      ...(surface.connectionError ? { connectionError: surface.connectionError } : {}),
      layout: surface.layout ? structuredClone(surface.layout) : null,
      name: surface.name,
      panes: surface.paneOrder.map((paneId) => {
        const pane = surface.panes.get(paneId)!;
        const current = currentEntry(pane);
        return {
          paneLineageId: pane.paneLineageId,
          activeKeyboardPane: surface.activeKeyboardPaneId === paneId,
          annotationBorderVisible: pane.annotating,
          canGoBack: pane.historyIndex > 0,
          canGoForward: pane.historyIndex < pane.history.length - 1,
          content: {
            content: cloneContent(current.content),
            contentId: current.contentId,
            contentType: current.contentType,
            display: current.display ? { ...current.display } : undefined,
            reloadable: isReloadableEntry(current, pane.externalNative),
            reloadSource: cloneReloadSource(current.reloadSource) ?? undefined,
            renderVersion: pane.latestContentEventAt,
            revision: current.revision,
          },
          drawings: structuredClone(current.annotations),
          externalNative: pane.externalNative,
          flushInFlight: pane.flushInFlight,
          label: this.isRegistryPaneConfirmed(surface.surfaceId, paneId, pane)
            ? String(pane.paneLabel) : "",
          name: pane.name,
          ownerName: provenanceDisplayName(current.display),
          paneId,
          paneLineageId: pane.paneLineageId,
          displayId: visibleWindowLabel && this.isRegistryPaneConfirmed(surface.surfaceId, paneId, pane)
            ? visiblePaneAddress(visibleWindowLabel, pane.paneLabel) : "",
          provenanceName: provenanceDisplayName(current.display),
          provenance: current.provenance
            ? structuredClone(current.provenance)
            : null,
          visibleAddress: visibleWindowLabel && this.isRegistryPaneConfirmed(surface.surfaceId, paneId, pane)
            ? visiblePaneAddress(visibleWindowLabel, pane.paneLabel) : "",
          showDone: pane.annotating,
          toast: pane.toast,
        };
      }),
      providerName: surface.providerName,
      surfaceId: surface.surfaceId,
      geometryRevision: surface.geometryRevision,
      surfaceEpoch: surface.surfaceEpoch,
      topologyRevision: surface.topologyRevision,
      viewport: cloneViewport(surface.viewport),
      windowLabel: visibleWindowLabel,
    };
  }

  activeKeyboardPaneId(surfaceId: string): number | null {
    const surface = this.getSurface(surfaceId);
    this.ensureActiveKeyboardPane(surface);
    return surface.activeKeyboardPaneId;
  }

  projectNativePaneFocus(surfaceId: string): NativePaneFocusProjection {
    const surface = this.getSurface(surfaceId);
    this.ensureActiveKeyboardPane(surface);
    const focusedPaneId = surface.activeKeyboardPaneId;
    const focusedPane = focusedPaneId === null
      ? undefined
      : surface.panes.get(focusedPaneId);
    if (focusedPaneId !== null && !focusedPane) {
      throw new SurfaceCoreError("invalid_payload", `focused pane ${focusedPaneId} has no current core state`);
    }
    return {
      focusedPaneId: focusedPaneId === null ? null : String(focusedPaneId),
      focusedPaneInstanceId: focusedPane?.paneLineageId ?? null,
      focusRevision: surface.focusIntentRevision,
      geometryRevision: surface.geometryRevision as Revision,
      surfaceEpoch: surface.surfaceEpoch,
      surfaceId: surface.surfaceId as SurfaceId,
      topologyEpoch: surface.topologyRevision as TopologyRevision,
    };
  }

  setActiveKeyboardPane(surfaceId: string, paneId: number): void {
    const surface = this.getSurface(surfaceId);
    if (!surface.panes.has(paneId) || !this.assignActiveKeyboardPane(surface, paneId)) {
      return;
    }
    this.emit({ surfaceId, type: "surface-changed" });
  }

  applyCompositorKeyboardPaneFocus(
    surfaceId: string,
    paneId: number,
    paneInstanceId: string,
    focusRevision: number,
    surfaceEpoch: string,
    topologyRevision: number,
    geometryRevision: number,
  ): boolean {
    const surface = this.getSurface(surfaceId);
    const pane = surface.panes.get(paneId);
    if (
      !pane ||
      pane.paneLineageId !== paneInstanceId ||
      !Number.isSafeInteger(focusRevision) ||
      focusRevision < surface.focusIntentRevision ||
      surface.surfaceEpoch !== surfaceEpoch ||
      surface.topologyRevision !== topologyRevision ||
      surface.geometryRevision !== geometryRevision
    ) {
      return false;
    }
    const paneChanged = surface.activeKeyboardPaneId !== paneId;
    const focusRevisionChanged = surface.focusIntentRevision !== focusRevision;
    surface.focusIntentRevision = focusRevision;
    if (paneChanged) {
      surface.activeKeyboardPaneId = paneId;
    }
    if (paneChanged || focusRevisionChanged) {
      this.emit({ surfaceId, type: "surface-changed" });
    }
    return true;
  }

  applyCompositorKeyboardPaneFocusFromStatus(
    surfaceId: string,
    compositorPaneId: string,
    paneInstanceId: string,
    focusRevision: number,
    surfaceEpoch: string,
    topologyRevision: number,
    geometryRevision: number,
  ): boolean {
    const paneId = numericCompositorPaneIdForSurface(surfaceId, compositorPaneId);
    if (paneId === null) {
      return false;
    }
    return this.applyCompositorKeyboardPaneFocus(
      surfaceId,
      paneId,
      paneInstanceId,
      focusRevision,
      surfaceEpoch,
      topologyRevision,
      geometryRevision,
    );
  }

  navigateActiveKeyboardPane(surfaceId: string, direction: PaneNavigationDirection): number | null {
    const surface = this.getSurface(surfaceId);
    this.ensureActiveKeyboardPane(surface);
    const activePaneId = surface.activeKeyboardPaneId;
    if (activePaneId === null) {
      return null;
    }
    const paneGeometry = this.resolveDisplayedPaneGeometrySnapshots(surface);
    const active = paneGeometry.get(activePaneId)?.paneFrame;
    if (!active) {
      return null;
    }
    const nextPaneId = nearestPaneInDirection(activePaneId, active, paneGeometry, direction);
    if (nextPaneId === null || nextPaneId === activePaneId) {
      return null;
    }
    this.setActiveKeyboardPane(surfaceId, nextPaneId);
    return nextPaneId;
  }

  clearToast(surfaceId: string, paneId: number): void {
    const pane = this.requirePane(surfaceId, paneId);
    if (!pane) {
      return;
    }
    if (!pane.toast) {
      return;
    }
    pane.toast = null;
    this.emit({ surfaceId, type: "surface-changed" });
  }

  setAnnotating(surfaceId: string, paneId: number, enabled: boolean): void {
    const surface = this.getSurface(surfaceId);
    const pane = this.requirePane(surfaceId, paneId);
    if (!pane) {
      return;
    }
    if (pane.annotating === enabled) {
      return;
    }
    if (enabled) {
      pane.pendingAnnotationCommit = false;
      pane.annotationLocalFrameId = `lf_${randomUUID().replaceAll("-", "")}`;
      delete pane.annotationLocalSave;
    } else if (pane.annotationLocalFrameId) {
      const entry = currentEntry(pane);
      pane.annotationLocalSave = parseAnnotationLocalSave({ version: 1, frameId: pane.annotationLocalFrameId,
        context: { paneId: pane.paneId, paneLineageId: pane.paneLineageId,
          contentId: entry.contentId, revision: entry.revision, renderVersion: pane.latestContentEventAt } }) ?? undefined;
      // Optional UI metadata never displaces source/history/ink. One bounded
      // record per pane, at most64 per surface; oldest pane-order proof evicts.
      const saved = surface.paneOrder.map((id) => surface.panes.get(id)!).filter((p) => p.annotationLocalSave);
      while (saved.length > ANNOTATION_LOCAL_SAVE_LIMIT) delete saved.shift()!.annotationLocalSave;
    }
    pane.annotating = enabled;
    pane.toast = null;
    bumpGeometryRevision(surface);
    this.emit({ surfaceId, type: "surface-changed" });
    if (!enabled && pane.annotationFrameOpen) {
      pane.pendingAnnotationCommit = true;
      this.emit({ paneId, surfaceId, type: "annotation-committed" });
    }
  }

  localAnnotationFrameId(surfaceId: string, paneId: number): string | undefined {
    return this.requirePane(surfaceId, paneId)?.annotationLocalFrameId;
  }

  navigateHistory(surfaceId: string, paneId: number, direction: "back" | "forward"): void {
    const pane = this.requirePane(surfaceId, paneId);
    if (!pane) {
      return;
    }
    if (pane.annotating) {
      pane.toast = "Finish annotation (Done) to navigate";
      this.emit({ surfaceId, type: "surface-changed" });
      return;
    }

    if (direction === "back" && pane.historyIndex > 0) {
      pane.historyIndex -= 1;
    } else if (direction === "forward" && pane.historyIndex < pane.history.length - 1) {
      pane.historyIndex += 1;
    } else {
      return;
    }
    if (currentEntry(pane).historyEntryId) {
      currentEntry(pane).lastVisibleSequence =
        Math.max(
          0,
          ...pane.history.map((entry) => entry.lastVisibleSequence ?? 0),
        ) + 1;
    }

    pane.toast = null;
    pane.externalNative = false;
    pane.nativeHost = null;
    pane.nativeWindowGroup = null;
    clearDirtyState(pane);
    bumpGeometryRevision(this.getSurface(surfaceId));
    this.emit({ surfaceId, type: "surface-changed" });
    this.emit({
      contentId: protocolContentId(currentEntry(pane)),
      direction,
      paneId,
      revision: currentEntry(pane).revision,
      surfaceId,
      type: "history-navigated",
    });
  }

  canNavigateHistory(surfaceId: string, paneId: number, direction: "back" | "forward"): boolean {
    const pane = this.requirePane(surfaceId, paneId);
    if (!pane || pane.annotating) {
      return false;
    }
    if (direction === "back") {
      return pane.historyIndex > 0;
    }
    return pane.historyIndex < pane.history.length - 1;
  }

  panesList(surfaceId: string): PanesListResponse["payload"] {
    const surface = this.getSurface(surfaceId);
    const paneGeometry = this.resolveDisplayedPaneGeometrySnapshots(surface);
    return {
      panes: surface.paneOrder.map((paneId) => {
        const pane = surface.panes.get(paneId)!;
        const current = currentEntry(pane);
        const geometry = paneGeometry.get(paneId);
        if (!geometry) {
          throw new SurfaceCoreError("internal_error", `Pane ${paneId} is missing resolved geometry`);
        }
        const currentTarget = currentTargetStateForEntry(pane, current);
        return {
          activeContentId: protocolContentId(current),
          contentType: protocolContentType(current),
          ...(currentTarget ? { currentTarget } : {}),
          externalNative: pane.externalNative,
          geometry,
          name: pane.name,
          ...(pane.externalNative && pane.nativeWindowGroup
            ? { nativeWindowGroup: pane.nativeWindowGroup }
            : {}),
          paneId: pane.paneId as PaneId,
          paneLabel: this.isRegistryPaneConfirmed(surfaceId, paneId, pane) ? pane.paneLabel : null,
          paneLineageId: pane.paneLineageId,
          viewport: structuredClone(geometry.protocolViewport.viewport),
        };
      }),
    };
  }

  missingResolvedPaneGeometry(
    surfaceId: string,
    paneIds: Iterable<number>,
    expectedIdentity: ResolvedPaneGeometryIdentity = this.resolvedPaneGeometryIdentity(surfaceId),
  ): number[] {
    const surface = this.getSurface(surfaceId);
    const paneGeometry = this.resolveDisplayedPaneGeometrySnapshots(surface);
    const seen = new Set<number>();
    const missing: number[] = [];
    for (const paneId of paneIds) {
      if (seen.has(paneId)) {
        continue;
      }
      seen.add(paneId);
      const geometry = paneGeometry.get(paneId);
      if (
        !geometry ||
        geometry.geometryUnavailable ||
        geometry.geometryRevision !== expectedIdentity.geometryRevision ||
        geometry.surfaceEpoch !== expectedIdentity.surfaceEpoch ||
        geometry.topologyEpoch !== expectedIdentity.topologyRevision
      ) {
        missing.push(paneId);
      }
    }
    return missing;
  }

  projectNativePaneMaterialization(
    surfaceId: string,
    payload: TargetApplyRequest["payload"],
  ): NativePaneMaterialization {
    const surface = this.getSurface(surfaceId);
    const paneGeometry = resolvePaneGeometrySnapshots(surface);
    const lineagePane = paneForLineage(surface, payload.paneLineageId);
    if (!lineagePane) {
      throw new SurfaceCoreError("invalid_payload", "target.apply pane lineage is not present on this surface");
    }
    const geometry = paneGeometry.get(lineagePane.paneId);
    if (!geometry || geometry.geometryUnavailable) {
      throw new SurfaceCoreError("invalid_payload", `native pane ${lineagePane.paneId} has no authoritative resolved Surf Ace geometry snapshot`);
    }
    const compositorViewport = compositorResolvedRect(geometry.contentViewport);
    const launchToken = nativePaneLaunchToken(surface.surfaceId, lineagePane.paneId, payload.targetId, payload.targetEpoch);
    const paneEntry: NativePaneMaterialization["panes"][number] = {
      binding_id: `${lineagePane.paneId}:${payload.targetId}`,
      content_id: payload.targetId,
      geometry: {
        coordinateSpace: "compositor_logical",
        geometryRevision: geometry.geometryRevision,
        height: compositorViewport.height,
        paneInstanceId: geometry.paneInstanceId,
        surfaceEpoch: geometry.surfaceEpoch,
        topologyEpoch: geometry.topologyEpoch,
        width: compositorViewport.width,
        x: compositorViewport.x,
        y: compositorViewport.y,
      },
      id: String(lineagePane.paneId),
      revision: payload.targetEpoch as Revision,
      windowGroup: {
        launchIdentity: {
          launchToken,
          paneId: String(lineagePane.paneId),
          paneInstanceId: geometry.paneInstanceId,
          surfaceId: surface.surfaceId as SurfaceId,
          targetId: payload.targetId,
        },
        policy: nativePaneWindowGroupPolicy(),
      },
    };
    if (payload.targetKind === "terminal_app" && isPlainRecord(payload.targetPayload)) {
      const { args, command, cwd, env } = payload.targetPayload;
      if (typeof command === "string") {
        const commandArgs = Array.isArray(args) && args.every((arg) => typeof arg === "string") ? [...args] : [];
        const executableName = command.split(/[\\/]/).pop() ?? command;
        const launchesDirectNativePaneProcess = DIRECT_NATIVE_PANE_EXECUTABLES.has(executableName);
        const isTerminalHost = TERMINAL_HOST_EXECUTABLES.has(executableName);
        const directNativeEnv = launchesDirectNativePaneProcess ? DIRECT_NATIVE_PANE_EXECUTABLE_ENV.get(executableName) : undefined;
        const processEnv = {
          ...(directNativeEnv ?? {}),
          ...(isPlainRecord(env) && isStringRecord(env) ? env : {}),
        };
        paneEntry.target = "terminal";
        paneEntry.process = {
          args: isTerminalHost || launchesDirectNativePaneProcess ? commandArgs : ["-e", command, ...commandArgs],
          command: isTerminalHost || launchesDirectNativePaneProcess ? command : "foot",
          ...(typeof cwd === "string" ? { cwd } : {}),
          ...(Object.keys(processEnv).length > 0 ? { env: processEnv } : {}),
        };
      }
    } else if (payload.targetKind === "native_app" && isPlainRecord(payload.targetPayload)) {
      const { appId, args, cwd, env, launchMode } = payload.targetPayload;
      if (typeof appId === "string") {
        const appArgs = Array.isArray(args) && args.every((arg) => typeof arg === "string") ? [...args] : [];
        const appLaunchMode = launchMode === "attach_or_launch" ? "attach_or_launch" : "new_instance";
        const directNativeEnv = DIRECT_NATIVE_PANE_EXECUTABLE_ENV.get(appId);
        const processEnv = {
          ...(directNativeEnv ?? {}),
          ...(isPlainRecord(env) && isStringRecord(env) ? env : {}),
        };
        paneEntry.target = "native_app";
        paneEntry.nativeApp = {
          appId,
          args: appArgs,
          launchMode: appLaunchMode,
        };
        paneEntry.process = {
          args: appArgs,
          command: appId,
          ...(typeof cwd === "string" ? { cwd } : {}),
          ...(Object.keys(processEnv).length > 0 ? { env: processEnv } : {}),
        };
      }
    }
    const overlayRect = {
      height: compositorViewport.height,
      width: compositorViewport.width,
      x: compositorViewport.x,
      y: compositorViewport.y,
    };
    return {
      focus: this.projectNativePaneFocus(surfaceId),
      op: "native_pane.host",
      overlaySet: {
        coordinateSpace: "surface_logical",
        regions: [{
          captures: ["pointer_hover", "pointer_button", "pointer_axis"],
          kind: "native_pane",
          paneId: String(lineagePane.paneId),
          paneInstanceId: lineagePane.paneLineageId,
          rect: overlayRect,
          regionId: `${lineagePane.paneId}:${payload.targetId}`,
          zIndex: Math.max(0, flattenLayout(surface.layout).indexOf(lineagePane.paneId)),
        }],
        revision: payload.targetEpoch as Revision,
        surfaceId: surface.surfaceId as SurfaceId,
        topologyEpoch: surface.topologyRevision as TopologyRevision,
        windowId: surface.windowLabel,
      },
      panes: [paneEntry],
    };
  }

  projectCurrentNativePaneGeometry(surfaceId: string, paneIds: number[]): NativePaneMaterialization {
    const surface = this.getSurface(surfaceId);
    return this.projectNativePaneGeometryUpdateFromSnapshots(surface, paneIds);
  }


  validateNativePaneMaterializationLayout(
    surfaceId: string,
    materialization: NativePaneMaterialization,
  ): string | null {
    const surface = this.getSurface(surfaceId);
    const paneGeometry = resolvePaneGeometrySnapshots(surface);
    for (const pane of materialization.panes) {
      const paneId = Number(pane.id);
      if (!Number.isInteger(paneId)) {
        return `native pane ${pane.id} does not map to a Surf Ace pane`;
      }
      const expected = paneGeometry.get(paneId)?.contentViewport;
      const expectedSnapshot = paneGeometry.get(paneId);
      if (!expected || !expectedSnapshot || expectedSnapshot.geometryUnavailable) {
        return `native pane ${pane.id} is not present in the resolved Surf Ace layout`;
      }
      if (
        pane.geometry.coordinateSpace !== "compositor_logical" ||
        pane.geometry.paneInstanceId !== expectedSnapshot.paneInstanceId ||
        pane.geometry.topologyEpoch !== expectedSnapshot.topologyEpoch ||
        pane.geometry.surfaceEpoch !== expectedSnapshot.surfaceEpoch ||
        pane.geometry.geometryRevision !== expectedSnapshot.geometryRevision
      ) {
        return `native pane ${pane.id} geometry identity does not match resolved Surf Ace pane geometry`;
      }
      const expectedCompositorRect = compositorResolvedRect(expected);
      if (!sameRect(pane.geometry, expectedCompositorRect)) {
        return `native pane ${pane.id} geometry ${formatRect(pane.geometry)} does not match resolved Surf Ace pane geometry ${formatRect(expectedCompositorRect)}`;
      }
    }
    return null;
  }

  markNativePaneMaterialized(
    surfaceId: string,
    materialization: NativePaneMaterialization,
  ): void {
    const surface = this.getSurface(surfaceId);
    let didChange = false;
    for (const materializedPane of materialization.panes) {
      const paneId = Number(materializedPane.id);
      const pane = Number.isInteger(paneId) ? surface.panes.get(paneId) : undefined;
      if (!pane) {
        continue;
      }
      didChange = replaceVisibleEntryForNativeMaterialization(pane, this.now()) || didChange;
      pane.nativeHost = {
        ...(materializedPane.binding_id ? { bindingId: materializedPane.binding_id } : {}),
        ...(materializedPane.content_id ? { contentId: materializedPane.content_id } : {}),
        ...(materializedPane.windowGroup?.launchIdentity.launchToken ? { launchToken: materializedPane.windowGroup.launchIdentity.launchToken } : {}),
        revision: materializedPane.revision,
      };
      pane.nativeWindowGroup = null;
      if (!pane.externalNative) {
        pane.externalNative = true;
        didChange = true;
      }
    }
    if (didChange) {
      this.emit({ surfaceId, type: "surface-changed" });
    }
  }

  markNativePaneWindowGroups(surfaceId: string, groups: NativePaneWindowGroupStatus[]): void {
    const surface = this.getSurface(surfaceId);
    const paneGeometry = this.resolveDisplayedPaneGeometrySnapshots(surface);
    let didChange = false;
    const trustedGroups = new Map<number, NativePaneWindowGroupStatus>();
    for (const group of groups) {
      const paneId = numericCompositorPaneIdForSurface(surfaceId, group.paneId);
      if (paneId === null) {
        continue;
      }
      const pane = surface.panes.get(paneId);
      if (!pane?.nativeHost?.launchToken) {
        continue;
      }
      const localGroup = {
        ...group,
        focusedPaneId: numericCompositorPaneIdForSurface(surfaceId, group.focusedPaneId)?.toString() ?? null,
        paneId: String(paneId),
      };
      if (!sameNativePaneWindowGroupIdentity(localGroup, pane, paneGeometry.get(paneId))) {
        continue;
      }
      trustedGroups.set(paneId, localGroup);
    }
    for (const [paneId, pane] of surface.panes) {
      if (!pane.externalNative || !pane.nativeHost?.launchToken) {
        continue;
      }
      const geometry = paneGeometry.get(paneId);
      if (!geometry || geometry.geometryUnavailable) {
        continue;
      }
      const trustedGroup = trustedGroups.get(paneId);
      const nextDiagnostic = trustedGroup
        ? nativePaneWindowGroupDiagnosticFromStatus(pane, geometry, trustedGroup)
        : null;
      if (!sameNativePaneWindowGroupDiagnostic(pane.nativeWindowGroup, nextDiagnostic)) {
        pane.nativeWindowGroup = nextDiagnostic;
        didChange = true;
      }
    }
    if (didChange) {
      this.emit({ surfaceId, type: "surface-changed" });
    }
  }

  private projectNativePaneGeometryUpdateFromSnapshots(
    surface: SurfaceState,
    paneIds: number[],
  ): NativePaneMaterialization {
    const resolvedGeometry = resolvePaneGeometrySnapshots(surface);
    const layoutOrder = flattenLayout(surface.layout);
    const panes = paneIds.map((paneId) => {
      const pane = surface.panes.get(paneId);
      if (!pane) {
        throw new SurfaceCoreError("invalid_payload", `Unknown pane: ${paneId}`);
      }
      if (!pane.externalNative) {
        throw new SurfaceCoreError("invalid_operation", `Pane ${paneId} is not native-hosted`);
      }
      const geometry = resolvedGeometry.get(pane.paneId);
      if (!geometry || geometry.geometryUnavailable) {
        throw new SurfaceCoreError("invalid_payload", `native pane ${pane.paneId} has no resolved Surf Ace geometry snapshot`);
      }
      const compositorViewport = compositorResolvedRect(geometry.contentViewport);
      return {
        ...(pane.nativeHost?.bindingId ? { binding_id: pane.nativeHost.bindingId } : {}),
        ...(pane.nativeHost?.contentId ? { content_id: pane.nativeHost.contentId } : {}),
        geometry: {
          coordinateSpace: "compositor_logical" as const,
          geometryRevision: geometry.geometryRevision,
          height: compositorViewport.height,
          paneInstanceId: geometry.paneInstanceId,
          surfaceEpoch: geometry.surfaceEpoch,
          topologyEpoch: geometry.topologyEpoch,
          width: compositorViewport.width,
          x: compositorViewport.x,
          y: compositorViewport.y,
        },
        id: String(pane.paneId),
        revision: pane.nativeHost?.revision ?? geometry.geometryRevision,
        ...(pane.nativeHost?.launchToken
          ? {
              windowGroup: {
                launchIdentity: {
                  launchToken: pane.nativeHost.launchToken,
                  paneId: String(pane.paneId),
                  paneInstanceId: pane.paneLineageId,
                  surfaceId: surface.surfaceId as SurfaceId,
                  ...(pane.nativeHost.contentId ? { targetId: pane.nativeHost.contentId } : {}),
                },
                policy: nativePaneWindowGroupPolicy(),
              },
            }
          : {}),
      };
    });
    return nativePaneMaterializationFromProjectedPanes(
      surface,
      panes,
      layoutOrder,
      this.projectNativePaneFocus(surface.surfaceId),
      {
        geometryRevision: surface.geometryRevision,
        topologyRevision: surface.topologyRevision,
        windowLabel: surface.windowLabel,
      },
    );
  }

  nativeHostedPaneIdForLineage(surfaceId: string, paneLineageId: string): number | null {
    const surface = this.getSurface(surfaceId);
    const pane = paneForLineage(surface, paneLineageId);
    return pane?.externalNative ? pane.paneId : null;
  }

  nativeHostedPaneIdForPaneId(surfaceId: string, paneId: number): number | null {
    const pane = this.getSurface(surfaceId).panes.get(Number(paneId));
    return pane?.externalNative ? pane.paneId : null;
  }

  nativeHostedPaneIdsExcluding(surfaceId: string, retainedPaneIds: Iterable<number>): number[] {
    const retained = new Set([...retainedPaneIds].map((paneId) => Number(paneId)));
    return [...this.getSurface(surfaceId).panes.values()]
      .filter((pane) => pane.externalNative && !retained.has(pane.paneId))
      .map((pane) => pane.paneId);
  }

  nativeHostedPaneIdsForTopologyApply(surfaceId: string, payload: TopologyApplyRequest["payload"]): number[] {
    const surface = this.getSurface(surfaceId);
    const retainedPaneIds = new Set(payload.panes.map((pane) => Number(pane.paneId)));
    return [...surface.panes.values()]
      .filter((pane) => pane.externalNative)
      .filter((pane) => !retainedPaneIds.has(pane.paneId))
      .map((pane) => pane.paneId);
  }

  nativeHostedPaneIdsForPaneSplit(
    surfaceId: string,
    payload: { count: number; newPaneIds: number[]; newPaneLabels: number[]; paneId: number },
  ): number[] {
    const surface = this.getSurface(surfaceId);
    const sourcePane = this.expectPane(surfaceId, payload.paneId);
    if (
      payload.count < 2 ||
      payload.newPaneIds.length !== payload.count - 1 ||
      payload.newPaneLabels.length !== payload.count - 1
    ) {
      throw new SurfaceCoreError("invalid_payload", "pane.split count/newPaneIds/newPaneLabels mismatch");
    }
    const newPaneIds = payload.newPaneIds.map((paneId) => Math.trunc(paneId));
    const newPaneLabels = payload.newPaneLabels.map((paneLabel) => Math.trunc(paneLabel));
    assertSingleSurfacePaneLabelPayload([
      ...[...surface.panes.values()].map((pane) => ({ paneLabel: pane.paneLabel })),
      ...newPaneLabels.map((paneLabel) => ({ paneLabel })),
    ]);
    for (const paneId of newPaneIds) {
      if (surface.panes.has(paneId)) {
        throw new SurfaceCoreError("invalid_payload", `Pane already exists: ${paneId}`);
      }
    }
    return [];
  }

  nativeHostedPaneIdsForPaneSplitGeometryUpdate(
    surfaceId: string,
    payload: { count: number; newPaneIds: number[]; newPaneLabels: number[]; paneId: number },
  ): number[] {
    const sourcePane = this.expectPane(surfaceId, payload.paneId);
    this.nativeHostedPaneIdsForPaneSplit(surfaceId, payload);
    return sourcePane.externalNative ? [sourcePane.paneId] : [];
  }

  nativeHostedPaneIdForPaneClose(surfaceId: string, paneId: number): number | null {
    const surface = this.getSurface(surfaceId);
    if (surface.panes.size <= 1) {
      throw new SurfaceCoreError("invalid_operation", "Cannot close the last pane");
    }
    const pane = surface.panes.get(paneId);
    if (!pane) {
      throw new SurfaceCoreError("invalid_payload", `Unknown pane: ${paneId}`);
    }
    return pane.externalNative ? pane.paneId : null;
  }

  nativeHostedPaneIdForContentApply(surfaceId: string, payload: ContentApplyRequest["payload"]): number | null {
    const pane = this.expectPane(surfaceId, payload.paneId);
    const current = currentEntry(pane);
    if (pane.annotating) {
      pane.toast = "Finish annotation (Done) to navigate";
      this.emit({ surfaceId, type: "surface-changed" });
      throw new SurfaceCoreError(
        "invalid_operation",
        "clear" in payload && payload.clear
          ? "Cannot clear content while annotating"
          : "Cannot replace content while annotating",
      );
    }
    if ("clear" in payload && payload.clear) {
      assertRevision(pane, payload.revision);
      return pane.externalNative ? pane.paneId : null;
    }
    assertRevision(pane, payload.revision);
    return pane.externalNative ? pane.paneId : null;
  }

  nativeHostedPaneIdForContentSet(surfaceId: string, payload: ContentSetRequest["payload"]): number | null {
    const pane = this.expectPane(surfaceId, payload.paneId);
    if (!SUPPORTED_CONTENT_TYPES.includes(payload.contentType)) {
      throw new SurfaceCoreError(
        "unsupported_content_type",
        `Unsupported content type: ${payload.contentType}`,
      );
    }
    assertRevision(pane, payload.revision);
    if (pane.annotating) {
      pane.toast = "Finish annotation (Done) to navigate";
      this.emit({ surfaceId, type: "surface-changed" });
      throw new SurfaceCoreError("invalid_operation", "Cannot replace content while annotating");
    }
    return pane.externalNative ? pane.paneId : null;
  }

  nativeHostedPaneIdForContentClear(surfaceId: string, payload: ContentClearRequest["payload"]): number | null {
    const pane = this.expectPane(surfaceId, payload.paneId);
    assertRevision(pane, payload.revision);
    if (pane.annotating) {
      pane.toast = "Finish annotation (Done) to navigate";
      this.emit({ surfaceId, type: "surface-changed" });
      throw new SurfaceCoreError("invalid_operation", "Cannot clear content while annotating");
    }
    return pane.externalNative ? pane.paneId : null;
  }

  markNativePaneReleased(surfaceId: string, paneIds: Array<number | string>): void {
    const surface = this.getSurface(surfaceId);
    let didChange = false;
    for (const candidate of paneIds) {
      const paneId = Number(candidate);
      const pane = Number.isInteger(paneId) ? surface.panes.get(paneId) : undefined;
      if (!pane?.externalNative) {
        continue;
      }
      pane.externalNative = false;
      pane.nativeHost = null;
      pane.nativeWindowGroup = null;
      didChange = true;
    }
    if (didChange) {
      this.emit({ surfaceId, type: "surface-changed" });
    }
  }

  pairState(surfaceId: string) {
    const surface = this.getSurface(surfaceId);
    return {
      layout: surfaceLayoutToTopologyLayout(collapseLayout(surface.layout)),
      panes: surface.paneOrder.map((paneId) => {
        const pane = surface.panes.get(paneId)!;
        const current = currentEntry(pane);
        const currentTarget = currentTargetStateForEntry(pane, current);
        return {
          contentType: protocolContentType(current),
          currentContentId: protocolContentId(current),
          currentRevision: current.revision as Revision,
          ...(currentTarget ? { currentTarget } : {}),
          paneId: pane.paneId as PaneId,
          paneLabel: this.isRegistryPaneConfirmed(surfaceId, paneId, pane) ? pane.paneLabel : null,
          paneLineageId: pane.paneLineageId,
        };
      }),
      topologyRevision: surface.topologyRevision as TopologyRevision,
    };
  }

  topologyState(surfaceId: string): AuthoritativeTopologyPayload {
    const surface = this.getSurface(surfaceId);
    return {
      layout: surfaceLayoutToTopologyLayout(collapseLayout(surface.layout)),
      panes: surface.paneOrder.map((paneId) => {
        const pane = surface.panes.get(paneId)!;
        return {
          name: pane.name,
          paneId: pane.paneId as PaneId,
          paneLabel: pane.paneLabel,
        };
      }),
      topologyRevision: surface.topologyRevision as TopologyRevision,
      windowLabel: surface.windowLabel,
    };
  }

  publicTopologyState(surfaceId: string) {
    const topology = this.topologyState(surfaceId);
    const surface = this.getSurface(surfaceId);
    return {
      ...topology,
      windowLabel: surface.windowLabelConfirmed === true ? surface.windowLabel : null,
      panes: topology.panes.map((entry) => {
        const pane = surface.panes.get(Number(entry.paneId))!;
        return {
          ...entry,
          paneLabel: this.isRegistryPaneConfirmed(surfaceId, pane.paneId, pane)
            ? pane.paneLabel : null,
        };
      }),
    };
  }

  visiblePaneLabel(surfaceId: string, paneId: number): number | null {
    const pane = this.getSurface(surfaceId).panes.get(paneId);
    return pane && this.isRegistryPaneConfirmed(surfaceId, paneId, pane)
      ? pane.paneLabel : null;
  }

  confirmedPaneLabelFor(
    surfaceId: string,
    saved: RegistryRegistrationState["surfaces"][number]["panes"][number],
  ): number | null {
    const paneId = Number(saved.paneId);
    const pane = this.surfaces.get(surfaceId)?.panes.get(paneId);
    if (!pane || pane.paneLineageId !== saved.paneLineageId ||
        pane.allocationGeneration !== saved.allocationGeneration || pane.paneLabel !== saved.paneLabel) {
      return null;
    }
    return this.isRegistryPaneConfirmed(surfaceId, paneId, pane) ? pane.paneLabel : null;
  }

  applyWindowLabelOnly(surfaceId: string, windowLabel: string): void {
    this.applyWindowLabels([{ surfaceId, windowLabel }]);
  }

  applyWindowLabels(assignments: Array<{ surfaceId: string; windowGeneration?: number | null; windowLabel: string }>): void {
    const labels = new Map<string, string>();
    for (const { surfaceId, windowLabel } of assignments) {
      assertValidWindowLabel(windowLabel);
      this.getSurface(surfaceId);
      if (labels.has(surfaceId)) throw new SurfaceCoreError("invalid_payload", "Duplicate surface assignment");
      labels.set(surfaceId, windowLabel);
    }
    const used = new Set<string>();
    for (const surface of this.surfaces.values()) {
      const label = labels.get(surface.surfaceId) ?? surface.windowLabel;
      if (label && used.has(label)) {
        throw new SurfaceCoreError("invalid_payload", `Duplicate windowLabel in live surface set: ${label}`);
      }
      if (label) used.add(label);
    }
    // Validate the resulting set before any mutation. Publish events only after
    // every label is installed, so observers never see temporary collisions.
    this.transaction(() => {
      for (const { surfaceId, windowLabel } of assignments) {
        const surface = this.getSurface(surfaceId);
        const confirmationChanged = surface.windowLabelConfirmed !== true;
        surface.windowLabelConfirmed = true;
        const assignment = assignments.find((candidate) => candidate.surfaceId === surfaceId)!;
        const generation = Number.isSafeInteger(assignment.windowGeneration) &&
          Number(assignment.windowGeneration) > 0
          ? Number(assignment.windowGeneration)
          : surface.windowLabel === windowLabel ? surface.windowAllocationGeneration : null;
        const generationChanged = surface.windowAllocationGeneration !== generation;
        const labelChanged = surface.windowLabel !== windowLabel;
        surface.windowAllocationGeneration = generation;
        if (labelChanged) {
          if ([...surface.panes.values()].some((pane) => pane.externalNative)) bumpGeometryRevision(surface);
          surface.windowLabel = windowLabel;
        }
        if (confirmationChanged || labelChanged || generationChanged) {
          this.emit({ surfaceId, type: "surface-changed" });
        }
      }
    });
  }

  applyRegistryPaneLabels(assignments: Array<{
    surfaceId: string;
    panes: Array<{ allocationGeneration: number | null; paneId: string; paneLineageId: string; paneLabel: number }>;
  }>, options: { allowUnassigned?: boolean } = {}): void {
    const proposed = new Map<string, { allocationGeneration: number | null; paneLabel: number }>();
    const labels = new Set<number>();
    for (const assignment of assignments) {
      const surface = this.getSurface(assignment.surfaceId);
      if (!options.allowUnassigned && assignment.panes.length !== surface.panes.size) {
        throw new SurfaceCoreError("invalid_payload", "Registry omitted a live pane");
      }
      for (const pane of assignment.panes) {
        const paneId = Number(pane.paneId);
        const key = `${assignment.surfaceId}\0${paneId}`;
        if (!Number.isSafeInteger(paneId) || !surface.panes.has(paneId) ||
            surface.panes.get(paneId)?.paneLineageId !== pane.paneLineageId ||
            !Number.isSafeInteger(pane.paneLabel) || pane.paneLabel < 1 ||
            (pane.allocationGeneration !== null &&
              (!Number.isSafeInteger(pane.allocationGeneration) || pane.allocationGeneration < 1)) ||
            (surface.panes.get(paneId)?.paneLabel !== undefined &&
              surface.panes.get(paneId)!.paneLabel > 0 &&
              surface.panes.get(paneId)!.paneLabel !== pane.paneLabel) ||
            (pane.allocationGeneration !== null && surface.panes.get(paneId)?.allocationGeneration !== null &&
              surface.panes.get(paneId)?.allocationGeneration !== undefined &&
              surface.panes.get(paneId)?.allocationGeneration !== pane.allocationGeneration) ||
            proposed.has(key) || labels.has(pane.paneLabel)) {
          throw new SurfaceCoreError("invalid_payload", "Invalid or duplicate registry pane assignment");
        }
        proposed.set(key, { allocationGeneration: pane.allocationGeneration, paneLabel: pane.paneLabel });
        labels.add(pane.paneLabel);
      }
      if (options.allowUnassigned) {
        const assignedPaneIds = new Set(assignment.panes.map((pane) => Number(pane.paneId)));
        for (const pane of surface.panes.values()) {
          if (assignedPaneIds.has(pane.paneId)) continue;
          if (pane.paneLabel !== 0 || pane.allocationGeneration !== null) {
            throw new SurfaceCoreError("invalid_payload", "Unassigned registry pane must have a fresh identity");
          }
        }
      }
    }
    this.transaction(() => {
      for (const [key, allocation] of proposed) {
        const [surfaceId, paneIdText] = key.split("\0");
        const pane = this.getSurface(surfaceId!).panes.get(Number(paneIdText))!;
        pane.paneLabel = allocation.paneLabel;
        pane.allocationGeneration = allocation.allocationGeneration;
        this.emit({ surfaceId: surfaceId!, type: "surface-changed" });
      }
    });
  }

  confirmRegistryPaneLabels(assignments: Array<{
    surfaceId: string;
    panes: Array<{ allocationGeneration?: number | null; paneId: string; paneLineageId?: string; paneLabel: number }>;
  }>): void {
    for (const [key, confirmation] of this.confirmedPaneLabels) {
      const [surfaceId, paneIdText] = key.split("\0");
      if (!surfaceId || this.surfaces.get(surfaceId)?.panes.get(Number(paneIdText)) !== confirmation.pane) {
        this.confirmedPaneLabels.delete(key);
      }
    }
    for (const assignment of assignments) {
      for (const pane of assignment.panes) {
        const allocationGeneration = pane.allocationGeneration ?? null;
        if (allocationGeneration !== null &&
            (!Number.isSafeInteger(allocationGeneration) || allocationGeneration < 1)) {
          continue;
        }
        const paneId = Number(pane.paneId);
        const material = this.getSurface(assignment.surfaceId).panes.get(paneId);
        if (!material || !Number.isSafeInteger(pane.paneLabel) || pane.paneLabel < 1 ||
            material.paneLabel !== pane.paneLabel ||
            material.allocationGeneration !== allocationGeneration ||
            (pane.paneLineageId && material.paneLineageId !== pane.paneLineageId)) {
          throw new SurfaceCoreError("invalid_payload", "Registry pane confirmation changed before projection");
        }
        this.confirmedPaneLabels.set(`${assignment.surfaceId}\0${paneId}`, {
          allocationGeneration, pane: material, paneLineageId: material.paneLineageId, label: pane.paneLabel,
        });
      }
      this.emit({ surfaceId: assignment.surfaceId, type: "surface-changed" });
    }
  }

  clearRegistryPaneConfirmations(): void {
    if (this.confirmedPaneLabels.size === 0) return;
    this.confirmedPaneLabels.clear();
    for (const surface of this.surfaces.values()) {
      this.emit({ surfaceId: surface.surfaceId, type: "surface-changed" });
    }
  }

  private isRegistryPaneConfirmed(surfaceId: string, paneId: number, pane: PaneState): boolean {
    const confirmed = this.confirmedPaneLabels.get(`${surfaceId}\0${paneId}`);
    return confirmed?.pane === pane && confirmed.label === pane.paneLabel &&
      confirmed.paneLineageId === pane.paneLineageId &&
      confirmed.allocationGeneration === pane.allocationGeneration;
  }

  assertProviderWindowLabelAvailable(surfaceId: string, windowLabel: string): void {
    assertValidWindowLabel(windowLabel);
    this.assertWindowLabelAvailable(surfaceId, windowLabel);
  }

  applyProviderBootstrapTopology(
    surfaceId: string,
    payload: { initialPaneId: number; initialPaneLabel: number; windowLabel: string },
  ): void {
    assertValidWindowLabel(payload.windowLabel);
    this.assertWindowLabelAvailable(surfaceId, payload.windowLabel);
    const surface = this.getSurface(surfaceId);
    let didChange = false;

    if (surface.windowLabel !== payload.windowLabel) {
      surface.windowLabel = payload.windowLabel;
      surface.windowAllocationGeneration = null;
      didChange = true;
    }

    if (this.ensureInitialPane(surface, payload.initialPaneId, payload.initialPaneLabel)) {
      bumpGeometryRevision(surface);
      didChange = true;
    }

    if (didChange) {
      this.emit({ surfaceId, type: "surface-changed" });
    }
  }

  resetProviderBootstrapTopology(
    surfaceId: string,
    payload: { initialPaneId: number; initialPaneLabel: number; windowLabel: string },
  ): void {
    assertValidWindowLabel(payload.windowLabel);
    this.assertWindowLabelAvailable(surfaceId, payload.windowLabel);
    if (payload.initialPaneId < 1 || payload.initialPaneLabel < 1) {
      return;
    }
    const surface = this.getSurface(surfaceId);
    const currentPaneId = surface.paneOrder[0];
    const currentPane = currentPaneId === undefined ? null : surface.panes.get(currentPaneId) ?? null;
    const canBootstrapReplace =
      surface.panes.size === 1 &&
      surface.layout?.type === "pane" &&
      currentPane !== null &&
      isPristineProviderBootstrapPane(currentPane);
    surface.windowLabel = payload.windowLabel;
    surface.windowAllocationGeneration = null;
    if (canBootstrapReplace) {
      if (this.ensureInitialPane(surface, payload.initialPaneId, payload.initialPaneLabel)) {
        bumpGeometryRevision(surface);
      }
      this.emit({ surfaceId, type: "surface-changed" });
      return;
    }
    const pane = createPaneState(payload.initialPaneId, payload.initialPaneLabel, this.now());
    surface.panes = new Map([[payload.initialPaneId, pane]]);
    surface.paneOrder = [payload.initialPaneId];
    surface.layout = { paneId: payload.initialPaneId, type: "pane" };
    surface.activeKeyboardPaneId = payload.initialPaneId;
    surface.topologyRevision += 1;
    bumpGeometryRevision(surface);
    this.emit({ surfaceId, type: "surface-changed" });
  }

  topologyApply(
    surfaceId: string,
    payload: AuthoritativeTopologyPayload,
    newPaneLineageIds?: Map<number, string>,
    newPaneAllocationGenerations?: Map<number, number | null>,
  ): TopologyApplyResponse["payload"] {
    const surface = this.getSurface(surfaceId);
    assertValidWindowLabel(payload.windowLabel);
    this.assertWindowLabelAvailable(surfaceId, payload.windowLabel);
    assertSingleSurfacePaneLabelPayload(payload.panes);
    const paneStateById = new Map<number, AuthoritativeTopologyPayload["panes"][number]>();
    for (const pane of payload.panes) {
      paneStateById.set(Number(pane.paneId), pane);
    }

    const layout = topologyLayoutToSurfaceLayout(payload.layout, paneStateById);
    const activePaneIds = flattenLayout(layout);
    const existingPanes = new Map(surface.panes);
    const nextPanes = new Map<number, PaneState>();
    const orderedPanes: number[] = [];

    for (const paneId of activePaneIds) {
      const summary = paneStateById.get(paneId)!;
      const existingPane = existingPanes.get(paneId);
      if (existingPane && existingPane.paneLabel !== summary.paneLabel) {
        throw new SurfaceCoreError("invalid_payload", "topology.apply cannot change an existing pane label");
      }
      const pane = existingPane ?? createPaneState(
        paneId, summary.paneLabel, this.now(), newPaneLineageIds?.get(paneId),
        newPaneAllocationGenerations?.get(paneId) ?? null,
      );
      pane.paneLabel = summary.paneLabel;
      pane.name = summary.name;
      nextPanes.set(paneId, pane);
      orderedPanes.push(paneId);
    }

    surface.layout = layout;
    if (surface.windowLabel !== payload.windowLabel) {
      surface.windowLabel = payload.windowLabel;
      surface.windowAllocationGeneration = null;
    }
    surface.paneOrder = orderedPanes;
    surface.panes = nextPanes;
    surface.topologyRevision = Number(payload.topologyRevision);
    bumpGeometryRevision(surface);
    this.ensureActiveKeyboardPane(surface);
    this.emit({ surfaceId, type: "surface-changed" });
    for (const paneId of activePaneIds) {
      if (existingPanes.has(paneId)) continue;
      const pane = nextPanes.get(paneId)!;
      this.emit({
        fromSplit: false,
        paneId,
        paneLabel: pane.paneLabel,
        parentPaneId: null,
        surfaceId,
        type: "pane-created",
      });
    }
    for (const paneId of existingPanes.keys()) {
      if (nextPanes.has(paneId)) continue;
      this.emit({ paneId, surfaceId, type: "pane-removed" });
    }

    return {
      panes: orderedPanes.map((paneId) => {
        const pane = nextPanes.get(paneId)!;
        return {
          name: pane.name,
          paneId: pane.paneId as PaneId,
          paneLabel: pane.paneLabel,
          paneLineageId: pane.paneLineageId,
        };
      }),
      topologyRevision: payload.topologyRevision,
    };
  }

  private assertWindowLabelAvailable(surfaceId: string, windowLabel: string): void {
    for (const [otherSurfaceId, surface] of this.surfaces) {
      if (otherSurfaceId === surfaceId) {
        continue;
      }
      if (surface.windowLabel === windowLabel) {
        throw new SurfaceCoreError("invalid_payload", `Duplicate windowLabel in live surface set: ${windowLabel}`);
      }
    }
  }

  contentApply(
    surfaceId: string,
    payload: ContentApplyRequest["payload"],
  ): ContentApplyResponse["payload"] {
    const surface = this.getSurface(surfaceId);
    if (payload.topologyRevision !== undefined) {
      surface.topologyRevision = Number(payload.topologyRevision);
    }
    if ("clear" in payload && payload.clear) {
      const pane = this.expectPane(surfaceId, payload.paneId);
      const current = currentEntry(pane);
      if (pane.annotating) {
        pane.toast = "Finish annotation (Done) to navigate";
        this.emit({ surfaceId, type: "surface-changed" });
        throw new SurfaceCoreError("invalid_operation", "Cannot clear content while annotating");
      }
      assertRevision(pane, payload.revision);
      const nextHistory = pane.history.slice(0, pane.historyIndex + 1);
      nextHistory.push({
        annotations: [],
        content: null,
        contentId: null,
        contentType: null,
        ownerToken: null,
        revision: payload.revision,
      });
      pane.history = nextHistory;
      pane.historyIndex = nextHistory.length - 1;
      trimHistory(pane);
      pane.toast = null;
      pane.externalNative = false;
      pane.nativeHost = null;
      pane.nativeWindowGroup = null;
      pane.latestContentEventAt = this.now();
      clearDirtyState(pane);
      this.emit({ surfaceId, type: "surface-changed" });
      return {
        ...currentMutationAck(pane),
        topologyRevision: payload.topologyRevision,
      };
    }

    const pane = this.expectPane(surfaceId, payload.paneId);
    const current = currentEntry(pane);
    if (pane.annotating) {
      pane.toast = "Finish annotation (Done) to navigate";
      this.emit({ surfaceId, type: "surface-changed" });
      throw new SurfaceCoreError("invalid_operation", "Cannot replace content while annotating");
    }
    assertRevision(pane, payload.revision);

    const nextEntry: HistoryEntry = {
      annotations: payload.restoredDrawings ? structuredClone(payload.restoredDrawings) : [],
      content: cloneContent(payload.content),
      contentId: payload.contentId,
      contentType: payload.contentType,
      display: payload.display ? { ...payload.display } : undefined,
      ownerToken: payload.historyOwnerToken,
      reloadSource: cloneReloadSource(payload.reloadSource) ?? undefined,
      revision: payload.revision,
    };
    const nextHistory = pane.history.slice(0, pane.historyIndex + 1);
    if (shouldReplaceVisibleEntry(pane, payload.historyOwnerToken)) {
      nextHistory[pane.historyIndex] = nextEntry;
    } else {
      nextHistory.push(nextEntry);
      pane.historyIndex = nextHistory.length - 1;
    }
    pane.history = nextHistory;
    trimHistory(pane);
    pane.toast = null;
    pane.externalNative = false;
    pane.nativeHost = null;
    pane.nativeWindowGroup = null;
    pane.latestContentEventAt = this.now();
    clearDirtyState(pane);
    this.emit({ surfaceId, type: "surface-changed" });
    return {
      ...currentMutationAck(pane),
      topologyRevision: payload.topologyRevision,
    };
  }

  targetApply(
    surfaceId: string,
    payload: TargetApplyRequest["payload"],
  ): TargetApplyResponse["payload"] {
    const validation = this.validateBrowserUrlTarget(surfaceId, payload);
    if ("result" in validation) {
      return validation.result;
    }
    const { pane, url } = validation;
    if (pane.externalNative) {
      return targetApplyResult(payload, "rejected", "materialization_failed", "browser_url cannot replace a live native-hosted pane without native pane detach support");
    }

    if (pane.historyIndex < pane.history.length - 1) {
      pane.history = pane.history.slice(0, pane.historyIndex + 1);
    }
    pane.history.push({
      annotations: [],
      content: { url: url.toString() },
      contentId: payload.targetId,
      contentType: "browser_url",
      display: payload.display ? { ...payload.display } : undefined,
      ownerToken: null,
      revision: payload.targetEpoch,
    });
    pane.historyIndex = pane.history.length - 1;
    trimHistory(pane);
    pane.toast = null;
    pane.externalNative = false;
    pane.nativeHost = null;
    pane.nativeWindowGroup = null;
    pane.latestContentEventAt = this.now();
    clearDirtyState(pane);
    this.emit({ surfaceId, type: "surface-changed" });
    return targetApplyResult(payload, "failed", "materialization_failed", "browser_url navigation started but has not been verified by the renderer", {
      navigationStatus: "started_unverified",
      replaySemantics: "navigate",
      url: url.toString(),
    });
  }

  registerLocklessTarget(
    surfaceId: string,
    paneId: number,
    payload: {
      idempotencyKey: string;
      launchedAt: string;
      registrationState: "before_attach" | "attached";
      restorePolicy?: string;
      targetHeader: Record<string, unknown>;
      targetKind: string;
      targetPayload: unknown;
    },
  ): PaneCurrentTargetState {
    const pane = this.expectPane(surfaceId, paneId);
    const entry = currentEntry(pane);
    if (entry.registeredTarget?.idempotencyKey === payload.idempotencyKey) {
      return structuredClone(entry.registeredTarget);
    }
    const previous = currentTargetStateForEntry(pane, entry);
    const target: NonNullable<HistoryEntry["registeredTarget"]> = {
      currentState: "current",
      idempotencyKey: payload.idempotencyKey,
      launchedAt: payload.launchedAt,
      paneLineageId: pane.paneLineageId,
      registrationState: payload.registrationState,
      restorePolicy: locklessTargetRestorePolicy(
        payload.restorePolicy,
        payload.targetKind,
        payload.targetHeader,
      ),
      targetEpoch: (previous?.targetEpoch ?? 0) + 1,
      targetHeader: structuredClone(payload.targetHeader) as never,
      targetId: `tg_${randomBytes(8).toString("hex")}`,
      targetKind: payload.targetKind as PaneCurrentTargetState["targetKind"],
      targetPayload: structuredClone(payload.targetPayload),
    };
    replaceCurrentEntry(pane, { ...entry, registeredTarget: target });
    this.emit({ surfaceId, type: "surface-changed" });
    return structuredClone(target);
  }

  locklessTargetRegistration(
    surfaceId: string,
    paneId: number,
    idempotencyKey: string,
  ): PaneCurrentTargetState | null {
    const target = currentEntry(
      this.expectPane(surfaceId, paneId),
    ).registeredTarget;
    return target?.idempotencyKey === idempotencyKey
      ? structuredClone(target)
      : null;
  }

  browserUrlTargetPreflight(
    surfaceId: string,
    payload: TargetApplyRequest["payload"],
  ): TargetApplyResponse["payload"] | null {
    const validation = this.validateBrowserUrlTarget(surfaceId, payload, true);
    return "result" in validation ? validation.result : null;
  }

  browserUrlTargetIntentPreflight(
    surfaceId: string,
    payload: TargetApplyRequest["payload"],
  ): TargetApplyResponse["payload"] | null {
    const validation = this.validateBrowserUrlTarget(surfaceId, payload, false);
    if ("result" in validation) return validation.result;
    return validation.pane.externalNative
      ? targetApplyResult(
          payload,
          "rejected",
          "materialization_failed",
          "browser_url cannot replace a live native-hosted pane without native pane detach support",
        )
      : null;
  }

  private validateBrowserUrlTarget(
    surfaceId: string,
    payload: TargetApplyRequest["payload"],
    mutatePolicyUi = true,
  ): BrowserUrlTargetValidation {
    const surface = this.getSurface(surfaceId);
    if (payload.surfaceId !== surface.surfaceId) {
      return { result: targetApplyResult(payload, "rejected", "materialization_failed", "target.apply surfaceId does not match this surface") };
    }
    if (!payload.targetHeader.requiredCapabilities.every((capability) =>
      (SUPPORTED_TARGET_CAPABILITIES as readonly string[]).includes(capability)
    )) {
      return { result: targetApplyResult(payload, "rejected", "capability_missing", "required target capability is not advertised") };
    }
    if (payload.targetKind !== "browser_url") {
      return { result: targetApplyResult(payload, "rejected", "unsupported_target_kind", `Unsupported target kind: ${payload.targetKind}`) };
    }
    if (payload.targetHeader.replaySemantics !== "navigate") {
      return { result: targetApplyResult(payload, "rejected", "unsafe_payload", "browser_url requires navigate replay semantics") };
    }
    const targetPayload = payload.targetPayload as Partial<BrowserUrlPayload>;
    if (typeof targetPayload.url !== "string" || targetPayload.url.trim() === "") {
      return { result: targetApplyResult(payload, "rejected", "unsafe_payload", "browser_url targetPayload.url is required") };
    }
    const url = parseSafeBrowserUrl(targetPayload.url);
    if (!url) {
      return { result: targetApplyResult(payload, "rejected", "unsafe_payload", "browser_url targetPayload.url must be http or https") };
    }
    const pane = paneForLineage(surface, payload.paneLineageId);
    if (!pane) {
      return { result: targetApplyResult(payload, "rejected", "pane_lineage_missing", "pane lineage is unknown") };
    }
    if (pane.annotating) {
      if (mutatePolicyUi) {
        pane.toast = "Finish annotation (Done) to navigate";
        this.emit({ surfaceId, type: "surface-changed" });
      }
      return { result: targetApplyResult(payload, "rejected", "policy_denied", "annotation mode is active") };
    }
    return { pane, url };
  }

  browserUrlNavigationStatus(
    surfaceId: string,
    paneId: number,
    target: { paneLineageId?: string; targetId: string },
  ): "current" | "pane_closed" | "superseded" {
    const pane = this.surfaces.get(surfaceId)?.panes.get(paneId);
    if (!pane) return "pane_closed";
    if (target.paneLineageId !== undefined && pane.paneLineageId !== target.paneLineageId) return "superseded";
    const entry = currentEntry(pane);
    return entry.contentType === "browser_url" && entry.contentId === target.targetId
      ? "current" : "superseded";
  }

  completeBrowserUrlNavigation(
    surfaceId: string,
    paneId: number,
    result: TargetApplyResponse["payload"],
  ): "completed" | "pane_closed" | "superseded" {
    const status = this.browserUrlNavigationStatus(surfaceId, paneId, result);
    if (status !== "current") return status;
    currentEntry(this.expectPane(surfaceId, paneId)).lastApplyEvidence = result;
    this.emit({ surfaceId, type: "surface-changed" });
    return "completed";
  }

  paneSplit(
    surfaceId: string,
    payload: {
      count: number;
      direction: "horizontal" | "vertical";
      newPaneIds: number[];
      newPaneLabels: number[];
      newPaneLineageIds?: string[];
      newPaneAllocationGenerations?: Array<number | null>;
      paneId: number;
    },
  ): { panes: PaneSplitState[] } {
    const surface = this.getSurface(surfaceId);
    const sourcePane = this.expectPane(surfaceId, payload.paneId);
    if (
      payload.count < 2 ||
      payload.newPaneIds.length !== payload.count - 1 ||
      payload.newPaneLabels.length !== payload.count - 1
    ) {
      throw new SurfaceCoreError("invalid_payload", "pane.split count/newPaneIds/newPaneLabels mismatch");
    }

    const newPaneIds = payload.newPaneIds.map((paneId) => Math.trunc(paneId));
    const newPaneLabels = payload.newPaneLabels.map((paneLabel) => Math.trunc(paneLabel));
    assertSingleSurfacePaneLabelPayload([
      ...[...surface.panes.values()].map((pane) => ({ paneLabel: pane.paneLabel })),
      ...newPaneLabels.map((paneLabel) => ({ paneLabel })),
    ]);
    for (const paneId of newPaneIds) {
      if (surface.panes.has(paneId)) {
        throw new SurfaceCoreError("invalid_payload", `Pane already exists: ${paneId}`);
      }
    }

    if (payload.newPaneLineageIds && payload.newPaneLineageIds.length !== newPaneIds.length) {
      throw new SurfaceCoreError("invalid_payload", "pane.split lineage count mismatch");
    }
    const newPanes = newPaneIds.map((paneId, index) => createPaneState(
      paneId, newPaneLabels[index]!, this.now(), payload.newPaneLineageIds?.[index],
      payload.newPaneAllocationGenerations?.[index] ?? null,
    ));
    for (const pane of newPanes) {
      surface.panes.set(pane.paneId, pane);
      surface.paneOrder.push(pane.paneId);
    }
    this.assignActiveKeyboardPane(surface, sourcePane.paneId);
    surface.layout = splitLayoutNode(surface.layout!, sourcePane.paneId, payload.direction, [
      sourcePane.paneId,
      ...newPaneIds,
    ]);
    const knownPaneIds = new Set(surface.panes.keys());
    if (flattenLayout(surface.layout).some((paneId) => !knownPaneIds.has(paneId))) {
      const sanitizedLayout = sanitizeLayoutNode(surface.layout, knownPaneIds);
      if (sanitizedLayout) {
        surface.layout = collapseLayout(sanitizedLayout);
      }
    }

    surface.topologyRevision = Math.max(1, surface.topologyRevision + 1);
    bumpGeometryRevision(surface);

    this.emit({ surfaceId, type: "surface-changed" });
    for (const paneId of newPaneIds) {
      this.emit({
        fromSplit: true,
        paneId,
        paneLabel: newPanes.find((pane) => pane.paneId === paneId)!.paneLabel,
        parentPaneId: payload.paneId,
        surfaceId,
        type: "pane-created",
      });
    }

    return {
      panes: flattenLayout(surface.layout!).map((paneId) => ({
        paneId,
        paneLabel: surface.panes.get(paneId)!.paneLabel,
      })),
    };
  }

  paneRename(surfaceId: string, paneId: number, name: string | null): { name: string | null; paneId: number } {
    const pane = this.expectPane(surfaceId, paneId);
    pane.name = name;
    this.emit({ surfaceId, type: "surface-changed" });
    this.emit({ name, paneId, surfaceId, type: "pane-renamed" });
    return { name, paneId };
  }

  locklessPaneRename(
    surfaceId: string,
    paneId: number,
    name: string | null,
  ): { name: string | null; paneId: number; topologyRevision: number } {
    const result = this.paneRename(surfaceId, paneId, name);
    const surface = this.getSurface(surfaceId);
    surface.topologyRevision = Math.max(1, surface.topologyRevision + 1);
    bumpGeometryRevision(surface);
    this.emit({ surfaceId, type: "topology-changed" });
    return { ...result, topologyRevision: surface.topologyRevision };
  }

  resizeSplit(surfaceId: string, path: number[], weights: number[], admitOccurrence = false): void {
    const surface = this.getSurface(surfaceId);
    if (!surface.layout) {
      throw new SurfaceCoreError("invalid_payload", "Cannot resize a surface without layout");
    }
    surface.layout = updateSplitWeights(surface.layout, path, weights);
    surface.topologyRevision = Math.max(1, surface.topologyRevision + 1);
    bumpGeometryRevision(surface);
    const topology = this.publicTopologyState(surfaceId);
    const admittedOccurrence = admitOccurrence ? { record: this.locklessAuthority.appendConsumable({
      payload: topology, recordClass: "topology", scopeId: `surface:${encodeURIComponent(surfaceId)}`,
      scopeKind: "surface", triggerOperation: "client.topology",
    }) } : undefined;
    this.emit({ surfaceId, type: "surface-changed" });
    this.emit({ surfaceId, type: "topology-changed", topology, ...(admittedOccurrence ? { admittedOccurrence } : {}) });
  }

  paneClose(
    surfaceId: string,
    paneId: number,
    lifecycle?: { closedSequence: number; recoverable: false; tombstoneId: string },
  ): CorePaneCloseResult {
    const surface = this.getSurface(surfaceId);
    if (surface.panes.size <= 1) {
      throw new SurfaceCoreError("invalid_operation", "Cannot close the last pane");
    }
    const pane = surface.panes.get(paneId);
    if (!pane) {
      throw new SurfaceCoreError("invalid_payload", `Unknown pane: ${paneId}`);
    }
    const closedFramesDiscarded = pane.deliveredClosedFrameCount;

    surface.panes.delete(paneId);
    surface.paneOrder = surface.paneOrder.filter((entry) => entry !== paneId);
    surface.layout = collapseLayout(removePaneFromLayout(surface.layout!, paneId));
    surface.topologyRevision = Math.max(1, surface.topologyRevision + 1);
    bumpGeometryRevision(surface);
    this.ensureActiveKeyboardPane(surface);
    this.emit({ surfaceId, type: "surface-changed" });
    this.emit({ ...lifecycle, paneId, surfaceId, type: "pane-removed" });
    return {
      closedFramesDiscarded,
      paneId: paneId as PaneId,
    };
  }

  contentSet(
    surfaceId: string,
    payload: ContentSetRequest["payload"],
  ): MutationAckResponse["payload"] {
    const surface = this.getSurface(surfaceId);
    const pane = this.expectPane(surfaceId, payload.paneId);
    if (!SUPPORTED_CONTENT_TYPES.includes(payload.contentType)) {
      throw new SurfaceCoreError(
        "unsupported_content_type",
        `Unsupported content type: ${payload.contentType}`,
      );
    }
    assertRevision(pane, payload.revision);
    if (pane.annotating) {
      pane.toast = "Finish annotation (Done) to navigate";
      this.emit({ surfaceId, type: "surface-changed" });
      throw new SurfaceCoreError("invalid_operation", "Cannot replace content while annotating");
    }

    const nextEntry: HistoryEntry = {
      annotations: [],
      content: cloneContent(payload.content),
      contentId: payload.contentId,
      contentType: payload.contentType,
      display: payload.display ? { ...payload.display } : undefined,
      ownerToken: payload.historyOwnerToken,
      reloadSource: cloneReloadSource(payload.reloadSource) ?? undefined,
      revision: payload.revision,
    };
    const nextHistory = pane.history.slice(0, pane.historyIndex + 1);
    if (shouldReplaceVisibleEntry(pane, payload.historyOwnerToken)) {
      nextHistory[pane.historyIndex] = nextEntry;
    } else {
      nextHistory.push(nextEntry);
      pane.historyIndex = nextHistory.length - 1;
    }
    pane.history = nextHistory;
    trimHistory(pane);
    pane.toast = null;
    pane.externalNative = false;
    pane.nativeHost = null;
    pane.nativeWindowGroup = null;
    pane.latestContentEventAt = this.now();
    clearDirtyState(pane);
    bumpGeometryRevision(surface);
    this.emit({ surfaceId, type: "surface-changed" });

    return currentMutationAck(pane);
  }

  locklessContentPush(
    surfaceId: string,
    payload: LocklessContentPush,
    controllerProductName: string | null,
  ): LocklessContentCommit {
    const surface = this.getSurface(surfaceId);
    const pane = this.expectPane(surfaceId, payload.paneId);
    if (!SUPPORTED_CONTENT_TYPES.includes(payload.contentType as ContentType)) {
      throw new SurfaceCoreError(
        "unsupported_content_type",
        `Unsupported content type: ${payload.contentType}`,
      );
    }
    if (pane.annotating) {
      throw new SurfaceCoreError(
        "invalid_operation",
        "Cannot replace content while annotating",
      );
    }
    const historyEntryId = `he_${randomUUID().replaceAll("-", "")}`;
    const revision = Math.max(
      pane.nextRevision,
      Math.max(0, ...pane.history.map((entry) => entry.revision)) + 1,
    );
    pane.nextRevision = revision + 1;
    const history = pane.history.slice(0, pane.historyIndex + 1);
    const friendlyChatName = payload.friendlyChatName?.trim() || null;
    const productName = controllerProductName?.trim() || null;
    const visibleSequence =
      Math.max(0, ...pane.history.map((entry) => entry.lastVisibleSequence ?? 0)) +
      1;
    history.push({
      annotations: [],
      content: cloneContent(payload.content as ContentPayload),
      contentId: payload.contentId,
      contentType: payload.contentType as ContentType,
      display: {
        ...(payload.display as ContentDisplay | undefined),
        senderDisplayName: `${friendlyChatName ?? "Unknown chat"} — ${productName ?? "Unknown provider"}`,
      },
      historyEntryId,
      lastVisibleSequence: visibleSequence,
      ownerToken: null,
      provenance: {
        controllerProductName: productName,
        friendlyChatName,
      },
      revision,
    });
    while (history.length > MAX_HISTORY_DEPTH + 1) {
      const victim = history
        .map((entry, index) => ({ entry, index }))
        .filter(({ index }) => index !== history.length - 1)
        .sort(
          (left, right) =>
            (left.entry.lastVisibleSequence ?? 0) -
            (right.entry.lastVisibleSequence ?? 0),
        )[0];
      if (!victim) break;
      history.splice(victim.index, 1);
    }
    pane.history = history;
    pane.historyIndex = history.length - 1;
    pane.toast = null;
    pane.externalNative = false;
    pane.nativeHost = null;
    pane.nativeWindowGroup = null;
    pane.latestContentEventAt = this.now();
    clearDirtyState(pane);
    bumpGeometryRevision(surface);
    this.emit({ surfaceId, type: "surface-changed" });
    return {
      contentId: payload.contentId,
      historyEntryId,
      paneId: payload.paneId,
      revision,
    };
  }

  capturePaneTombstonePayload(
    surfaceId: string,
    paneId: number,
  ): { closeTopologyRevision: number; pane: PersistentPaneRecord; paneOrderIndex: number } {
    const record = serializeSurface(this.getSurface(surfaceId));
    const pane = record.panes.find((candidate) => candidate.paneId === paneId);
    if (!pane) {
      throw new SurfaceCoreError("invalid_payload", `Unknown pane: ${paneId}`);
    }
    return {
      // paneClose and topology.apply each commit exactly one topology revision
      // after this snapshot is captured. Retain that revision; closedSequence
      // is ordered retention metadata and cannot authorize allocator release.
      closeTopologyRevision: record.topologyRevision + 1,
      pane: structuredClone(pane),
      paneOrderIndex: record.paneOrder.indexOf(paneId),
    };
  }

  restorePaneTombstone(
    surfaceId: string,
    tombstonePayload: { pane: PersistentPaneRecord; paneOrderIndex: number },
    anchorPaneId: number,
    direction: "horizontal" | "vertical",
  ): { paneId: number; paneLabel: number; topologyRevision: number } {
    const surface = this.getSurface(surfaceId);
    this.expectPane(surfaceId, anchorPaneId);
    const payload = structuredClone(tombstonePayload);
    if (surface.panes.has(payload.pane.paneId)) {
      throw new SurfaceCoreError(
        "invalid_operation",
        `Pane is already live: ${payload.pane.paneId}`,
      );
    }
    if (
      payload.pane.paneLabel > 0 &&
      [...surface.panes.values()].some(
        (pane) => pane.paneLabel === payload.pane.paneLabel,
      )
    ) {
      throw new SurfaceCoreError(
        "invalid_operation",
        "Restored pane label conflicts with a live pane",
      );
    }
    const serialized = serializeSurface(surface);
    const restoredSurface = deserializeSurface(
      {
        ...serialized,
        activeKeyboardPaneId: payload.pane.paneId,
        layout: { paneId: payload.pane.paneId, type: "pane" },
        paneOrder: [payload.pane.paneId],
        panes: [payload.pane],
      },
      this.now(),
    );
    const pane = restoredSurface?.panes.get(payload.pane.paneId);
    if (!pane) {
      throw new SurfaceCoreError(
        "invalid_payload",
        "Pane tombstone payload is invalid",
      );
    }
    surface.panes.set(pane.paneId, pane);
    const insertionIndex = Math.min(
      Math.max(0, payload.paneOrderIndex),
      surface.paneOrder.length,
    );
    surface.paneOrder.splice(insertionIndex, 0, pane.paneId);
    surface.layout = splitLayoutNode(
      surface.layout!,
      anchorPaneId,
      direction,
      [anchorPaneId, pane.paneId],
    );
    surface.topologyRevision = Math.max(1, surface.topologyRevision + 1);
    bumpGeometryRevision(surface);
    this.emit({ surfaceId, type: "surface-changed" });
    this.emit({
      fromSplit: false,
      paneId: pane.paneId,
      paneLabel: pane.paneLabel,
      parentPaneId: anchorPaneId,
      surfaceId,
      type: "pane-created",
    });
    this.emit({ surfaceId, type: "topology-changed" });
    return {
      paneId: pane.paneId,
      paneLabel: pane.paneLabel,
      topologyRevision: surface.topologyRevision,
    };
  }

  contentClear(surfaceId: string, payload: ContentClearRequest["payload"]): MutationAckResponse["payload"] {
    const surface = this.getSurface(surfaceId);
    const pane = this.expectPane(surfaceId, payload.paneId);
    assertRevision(pane, payload.revision);
    if (pane.annotating) {
      pane.toast = "Finish annotation (Done) to navigate";
      this.emit({ surfaceId, type: "surface-changed" });
      throw new SurfaceCoreError("invalid_operation", "Cannot clear content while annotating");
    }

    const history = pane.history.slice(0, pane.historyIndex + 1);
    history.push({
      annotations: [],
      content: null,
      contentId: null,
      contentType: null,
      ownerToken: null,
      revision: payload.revision,
    });
    const overflow = Math.max(0, history.length - MAX_HISTORY_DEPTH);
    if (overflow > 0) history.splice(0, overflow);
    pane.history = history;
    pane.historyIndex = history.length - 1;
    pane.toast = null;
    pane.externalNative = false;
    pane.nativeHost = null;
    pane.nativeWindowGroup = null;
    pane.latestContentEventAt = this.now();
    clearDirtyState(pane);
    bumpGeometryRevision(surface);
    this.emit({ surfaceId, type: "surface-changed" });
    return currentMutationAck(pane);
  }

  reloadSource(surfaceId: string, paneId: number): ContentReloadSource | null {
    const pane = this.requirePane(surfaceId, paneId);
    if (!pane || pane.externalNative || pane.annotating) {
      return null;
    }
    return cloneReloadSource(currentEntry(pane).reloadSource);
  }

  replaceCurrentContentFromReloadSource(
    surfaceId: string,
    paneId: number,
    content: ContentPayload,
    expected?: ReloadEntryIdentity,
  ): void {
    const surface = this.getSurface(surfaceId);
    const pane = this.expectPane(surfaceId, paneId);
    const entry = currentEntry(pane);
    if (!entry.reloadSource || !entry.contentType || entry.contentType === "browser_url" || pane.externalNative) {
      return;
    }
    if (pane.annotating) {
      pane.toast = "Finish annotation (Done) to navigate";
      this.emit({ surfaceId, type: "surface-changed" });
      return;
    }
    if (
      expected &&
      (entry.contentId !== expected.contentId ||
        entry.contentType !== expected.contentType ||
        pane.latestContentEventAt !== expected.renderVersion ||
        entry.revision !== expected.revision ||
        entry.reloadSource.kind !== expected.reloadSource.kind ||
        entry.reloadSource.path !== expected.reloadSource.path)
    ) {
      return;
    }
    entry.content = cloneContent(content);
    pane.toast = null;
    pane.latestContentEventAt = this.now();
    bumpGeometryRevision(surface);
    this.emit({ surfaceId, type: "surface-changed" });
  }

  contentAppend(surfaceId: string, payload: ContentAppendRequest["payload"]): MutationAckResponse["payload"] {
    const pane = this.expectPane(surfaceId, payload.paneId);
    const entry = currentEntry(pane);
    assertRevision(pane, payload.revision);
    if (pane.annotating) {
      pane.toast = "Finish annotation (Done) to navigate";
      this.emit({ surfaceId, type: "surface-changed" });
      throw new SurfaceCoreError("invalid_operation", "Cannot append content while annotating");
    }
    if (entry.contentId !== payload.contentId) {
      throw new SurfaceCoreError("stale_content", "content.append targeted stale content");
    }
    if (entry.contentType !== "terminal" || !entry.content || typeof entry.content !== "object" || !("lines" in entry.content)) {
      throw new SurfaceCoreError(
        "unsupported_operation_for_content_type",
        "content.append only supports terminal content",
      );
    }

    replaceCurrentEntry(pane, {
      ...entry,
      content: {
        ...entry.content,
        lines: [...entry.content.lines, ...payload.lines],
      },
      revision: payload.revision,
    });
    pane.toast = null;
    pane.latestContentEventAt = this.now();
    this.emit({ surfaceId, type: "surface-changed" });
    return currentMutationAck(pane);
  }

  contentPatch(surfaceId: string, payload: ContentPatchRequest["payload"]): MutationAckResponse["payload"] {
    const pane = this.expectPane(surfaceId, payload.paneId);
    const entry = currentEntry(pane);
    assertRevision(pane, payload.revision);
    if (pane.annotating) {
      pane.toast = "Finish annotation (Done) to navigate";
      this.emit({ surfaceId, type: "surface-changed" });
      throw new SurfaceCoreError("invalid_operation", "Cannot patch content while annotating");
    }
    if (entry.contentId !== payload.contentId) {
      throw new SurfaceCoreError("stale_content", "content.patch targeted stale content");
    }
    if (entry.contentType !== "html" || !entry.content || typeof entry.content !== "object" || !("html" in entry.content)) {
      throw new SurfaceCoreError(
        "unsupported_operation_for_content_type",
        "content.patch only supports html content",
      );
    }

    replaceCurrentEntry(pane, {
      ...entry,
      content: {
        ...entry.content,
        html: patchHtml(entry.content.html, payload.patch),
      },
      revision: payload.revision,
    });
    pane.latestContentEventAt = this.now();
    this.emit({ surfaceId, type: "surface-changed" });
    return currentMutationAck(pane);
  }

  annotationsRemove(
    surfaceId: string,
    payload: { contentId: string; paneId: number; strokeIds: string[] },
  ): {
    contentId: string;
    notFoundStrokeIds: string[];
    paneId: number;
    remainingStrokeCount: number;
    removedStrokeIds: string[];
  } {
    const pane = this.expectPane(surfaceId, payload.paneId);
    const entry = currentEntry(pane);
    if (!entry.contentId || entry.contentId !== payload.contentId) {
      throw new SurfaceCoreError("stale_content", "annotations.remove targeted stale content");
    }

    const toRemove = new Set(payload.strokeIds);
    const removedStrokeIds: string[] = [];
    const notFoundStrokeIds: string[] = [];
    const before = new Set(entry.annotations.map((stroke) => stroke.strokeId));
    for (const strokeId of payload.strokeIds) {
      if (before.has(strokeId as StrokeId)) {
        removedStrokeIds.push(strokeId);
      } else {
        notFoundStrokeIds.push(strokeId);
      }
    }

    const annotations = entry.annotations.filter((stroke) => !toRemove.has(stroke.strokeId));
    replaceCurrentEntry(pane, { ...entry, annotations });
    pane.dirtyStrokeIds = pane.dirtyStrokeIds.filter((strokeId) => !toRemove.has(strokeId));
    this.emit({ surfaceId, type: "surface-changed" });

    return {
      contentId: entry.contentId,
      notFoundStrokeIds,
      paneId: pane.paneId,
      remainingStrokeCount: annotations.length,
      removedStrokeIds,
    };
  }

  updatePaneSnapshot(
    surfaceId: string,
    paneId: number,
    snapshot: Partial<PaneSnapshot>,
    displayOnly = false,
  ): void {
    const surface = this.getSurface(surfaceId);
    const pane = this.requirePane(surfaceId, paneId);
    if (!pane) {
      return;
    }
    // Display reports from an expanded pane must not replace its durable tile
    // or tiled viewport. Geometry changes require the acknowledged presentation
    // path; ordinary snapshot reports may refresh only ephemeral viewport data.
    const presentation = this.currentPanePresentation(surface);
    if (displayOnly && presentation?.paneId !== paneId) return;
    if (presentation?.paneId === paneId) {
      const identity = snapshotGeometryIdentity(snapshot);
      if (!identity || !sameGeometryIdentity(identity, this.resolvedPaneGeometryIdentity(surfaceId))) return;
      const updated = structuredClone(presentation);
      if (snapshot.viewport !== undefined) updated.snapshot.viewport = snapshot.viewport;
      this.validatePanePresentation(surfaceId, updated);
      this.panePresentations.set(surfaceId, updated);
      if (snapshot.selection !== undefined) pane.snapshot.selection = snapshot.selection;
      return;
    }
    const previousBounds = pane.snapshot.bounds;
    const previousIdentity = paneSnapshotIdentity(pane.snapshot);
    const reportedIdentity = snapshotGeometryIdentity(snapshot);
    const acceptsBounds = snapshot.bounds === undefined || (
      reportedIdentity !== null && sameGeometryIdentity(
        reportedIdentity,
        this.resolvedPaneGeometryIdentity(surfaceId),
      )
    );
    pane.snapshot = {
      bounds: acceptsBounds && snapshot.bounds !== undefined ? snapshot.bounds : pane.snapshot.bounds,
      geometryRevision: acceptsBounds && snapshot.bounds !== undefined
        ? reportedIdentity!.geometryRevision
        : pane.snapshot.geometryRevision,
      selection: snapshot.selection ?? pane.snapshot.selection,
      surfaceEpoch: acceptsBounds && snapshot.bounds !== undefined
        ? reportedIdentity!.surfaceEpoch
        : pane.snapshot.surfaceEpoch,
      topologyRevision: acceptsBounds && snapshot.bounds !== undefined
        ? reportedIdentity!.topologyRevision
        : pane.snapshot.topologyRevision,
      viewport: snapshot.viewport ?? pane.snapshot.viewport,
    };
    const nextBounds = pane.snapshot.bounds;
    const nextIdentity = paneSnapshotIdentity(pane.snapshot);
    if (
      acceptsBounds &&
      nextBounds &&
      (!previousBounds || !sameRect(previousBounds, nextBounds) || !sameOptionalGeometryIdentity(previousIdentity, nextIdentity))
    ) {
      this.emit({ paneIds: [pane.paneId], surfaceId, type: "pane-geometry-changed" });
    }
  }

  setPanePresentation(
    surfaceId: string,
    presentation: {
      paneId: number;
      paneLineageId: string;
      snapshot: PaneSnapshot;
    } | null,
  ): void {
    if (presentation === null) {
      this.panePresentations.delete(surfaceId);
      return;
    }
    this.validatePanePresentation(surfaceId, presentation);
    this.panePresentations.set(surfaceId, structuredClone(presentation));
  }

  validatePanePresentation(
    surfaceId: string,
    presentation: NonNullable<Parameters<SurfaceCore["setPanePresentation"]>[1]>,
  ): void {
    const surface = this.getSurface(surfaceId);
    const pane = this.expectPane(surfaceId, presentation.paneId);
    const bounds = presentation.snapshot.bounds;
    const identity = paneSnapshotIdentity(presentation.snapshot);
    if (pane.paneLineageId !== presentation.paneLineageId || identity === null ||
        !sameGeometryIdentity(identity, this.resolvedPaneGeometryIdentity(surfaceId)) ||
        bounds === null || !isRenderableRect(bounds) || bounds.x < 0 || bounds.y < 0 ||
        bounds.x + bounds.width > surface.viewport.width ||
        bounds.y + bounds.height > surface.viewport.height) {
      throw new SurfaceCoreError("invalid_payload", "Pane presentation identity or bounds are stale or invalid");
    }
    const viewport = presentation.snapshot.viewport;
    const numbers = [viewport?.contentSize?.width, viewport?.contentSize?.height,
      viewport?.visibleRect?.width, viewport?.visibleRect?.height, viewport?.visibleRect?.x,
      viewport?.visibleRect?.y, viewport?.scrollOffset?.x, viewport?.scrollOffset?.y, viewport?.zoomLevel];
    if (!numbers.every((value) => typeof value === "number" && Number.isFinite(value)) ||
        viewport.zoomLevel <= 0 || viewport.contentSize.width < 0 || viewport.contentSize.height < 0 ||
        viewport.visibleRect.width < 0 || viewport.visibleRect.height < 0) {
      throw new SurfaceCoreError("invalid_payload", "Pane presentation viewport is invalid");
    }
  }

  private currentPanePresentation(surface: SurfaceState) {
    const presentation = this.panePresentations.get(surface.surfaceId);
    if (!presentation) return null;
    const pane = surface.panes.get(presentation.paneId);
    const identity = paneSnapshotIdentity(presentation.snapshot);
    if (!pane || pane.paneLineageId !== presentation.paneLineageId || !identity ||
        !sameGeometryIdentity(identity, this.resolvedPaneGeometryIdentity(surface.surfaceId))) {
      this.panePresentations.delete(surface.surfaceId);
      return null;
    }
    return presentation;
  }

  private resolveDisplayedPaneGeometrySnapshots(surface: SurfaceState): Map<number, PaneGeometryProjection> {
    const presentation = this.currentPanePresentation(surface);
    if (!presentation) return resolvePaneGeometrySnapshots(surface);
    const pane = surface.panes.get(presentation.paneId)!;
    const panes = new Map(surface.panes);
    panes.set(pane.paneId, { ...pane, snapshot: presentation.snapshot });
    return resolvePaneGeometrySnapshots({ ...surface, panes });
  }

  captureSnapshot(surfaceId: string, paneId: number): SnapshotResponse["payload"] {
    const pane = this.expectPane(surfaceId, paneId);
    const current = currentEntry(pane);
    const presentation = this.currentPanePresentation(this.getSurface(surfaceId));
    return {
      contentId: protocolContentId(current),
      contentType: protocolContentType(current),
      paneId: pane.paneId as PaneId,
      revision: current.revision as Revision,
      selection: pane.snapshot.selection,
      viewport: structuredClone(
        presentation?.paneId === paneId
          ? presentation.snapshot.viewport
          : pane.snapshot.viewport,
      ),
    };
  }

  paneBounds(surfaceId: string, paneId: number): { height: number; width: number; x: number; y: number } | null {
    const pane = this.requirePane(surfaceId, paneId);
    const presentation = this.currentPanePresentation(this.getSurface(surfaceId));
    if (presentation?.paneId === paneId) return structuredClone(presentation.snapshot.bounds);
    return pane?.snapshot.bounds ?? null;
  }

  noteTap(surfaceId: string, paneId: number): void {
    const pane = this.requirePane(surfaceId, paneId);
    if (!pane) {
      return;
    }
    pane.toast = null;
  }

  applyNavigation(surfaceId: string, paneId: number, url: string): {
    blocked: boolean;
    contentId?: string;
    revision?: number;
    url?: string;
  } {
    const pane = this.requirePane(surfaceId, paneId);
    if (!pane) {
      return { blocked: false };
    }
    if (pane.annotating) {
      pane.toast = "Finish annotation (Done) to navigate";
      this.emit({ surfaceId, type: "surface-changed" });
      return { blocked: true };
    }
    const current = currentEntry(pane);
    if (current.contentType !== "html" || !current.contentId) {
      pane.toast = null;
      this.emit({ surfaceId, type: "surface-changed" });
      return { blocked: false };
    }
    const normalizedUrl = parseSafeBrowserUrl(url);
    if (!normalizedUrl) {
      pane.toast = "Cannot navigate to unsupported URL";
      this.emit({ surfaceId, type: "surface-changed" });
      return { blocked: true };
    }
    if (pane.historyIndex < pane.history.length - 1) {
      pane.history = pane.history.slice(0, pane.historyIndex + 1);
    }
    pane.history.push({
      annotations: [],
      content: { url: normalizedUrl.toString() },
      contentId: current.contentId,
      contentType: "browser_url",
      display: current.display ? { ...current.display } : undefined,
      ownerToken: null,
      revision: current.revision,
    });
    pane.historyIndex = pane.history.length - 1;
    trimHistory(pane);
    pane.toast = null;
    pane.externalNative = false;
    pane.nativeHost = null;
    pane.nativeWindowGroup = null;
    pane.latestContentEventAt = this.now();
    clearDirtyState(pane);
    this.emit({ surfaceId, type: "surface-changed" });
    return {
      blocked: false,
      contentId: current.contentId,
      revision: current.revision,
      url: normalizedUrl.toString(),
    };
  }

  addStroke(
    surfaceId: string,
    paneId: number,
    stroke: Stroke,
  ): { contentId: string; revision: number } {
    const pane = this.expectPane(surfaceId, paneId);
    if (!pane.annotating) {
      throw new SurfaceCoreError("invalid_operation", "Annotation mode is not active");
    }
    const entry = currentEntry(pane);
    if (!entry.contentId) {
      throw new SurfaceCoreError("invalid_operation", "No active content for annotation");
    }

    this.annotationPublisher?.recordStroke(surfaceId, paneId, stroke);
    entry.annotations = [...entry.annotations, structuredClone(stroke)];
    pane.annotationFrameOpen = true;
    pane.dirtyStrokeIds.push(stroke.strokeId);
    pane.firstDirtyStrokeAt ??= firstPointTimestamp(stroke);
    pane.lastDirtyStrokeAt = lastPointTimestamp(stroke);
    pane.toast = null;
    this.emit({ surfaceId, type: "surface-changed" });
    this.emit({ paneId, surfaceId, type: "drawing-dirty" });
    return { contentId: entry.contentId, revision: entry.revision };
  }

  hasPendingDrawingFlush(surfaceId: string, paneId: number): boolean {
    const pane = this.requirePane(surfaceId, paneId);
    return pane ? pane.dirtyStrokeIds.length > 0 : false;
  }

  flushMeta(surfaceId: string, paneId: number): {
    firstDirtyStrokeAt: number | null;
    flushInFlight: boolean;
    lastDirtyStrokeAt: number | null;
    lastSuccessfulFlushAt: number | null;
  } {
    const pane = this.requirePane(surfaceId, paneId);
    return {
      firstDirtyStrokeAt: pane?.firstDirtyStrokeAt ?? null,
      flushInFlight: pane?.flushInFlight ?? false,
      lastDirtyStrokeAt: pane?.lastDirtyStrokeAt ?? null,
      lastSuccessfulFlushAt: pane?.lastSuccessfulFlushAt ?? null,
    };
  }

  setFlushInFlight(surfaceId: string, paneId: number, visible: boolean): void {
    const pane = this.requirePane(surfaceId, paneId);
    if (!pane) {
      return;
    }
    if (pane.flushInFlight === visible) {
      return;
    }
    pane.flushInFlight = visible;
    this.emit({ surfaceId, type: "surface-changed" });
  }

  buildDrawingFlush(
    surfaceId: string,
    paneId: number,
    config: DrawingFlushConfig,
    flushReason: DrawingFlushEvent["payload"]["flushReason"],
  ): DrawingFlushEvent["payload"] | null {
    const pane = this.requirePane(surfaceId, paneId);
    if (!pane) {
      return null;
    }
    const entry = currentEntry(pane);
    if (!entry.contentId || pane.dirtyStrokeIds.length === 0) {
      return null;
    }

    const dirtySet = new Set(pane.dirtyStrokeIds);
    const dirtyStrokes = entry.annotations.filter((stroke) => dirtySet.has(stroke.strokeId));
    if (dirtyStrokes.length === 0) {
      return null;
    }

    return {
      contentId: entry.contentId,
      firstStrokeAt: (pane.firstDirtyStrokeAt ?? this.now()) as EpochMs,
      flushId: `fl_${randomBytes(6).toString("hex")}`,
      flushReason,
      idleWindowMs: config.idleWindowMs,
      lastStrokeAt: (pane.lastDirtyStrokeAt ?? this.now()) as EpochMs,
      maxIntervalMs: config.maxIntervalMs,
      paneId: pane.paneId as PaneId,
      pointsCount: dirtyStrokes.reduce((total, stroke) => total + stroke.points.length, 0),
      revision: entry.revision as Revision,
      strokeCount: dirtyStrokes.length,
      strokes: structuredClone(dirtyStrokes),
    };
  }

  markDrawingFlushSent(surfaceId: string, paneId: number): void {
    const pane = this.requirePane(surfaceId, paneId);
    if (!pane) {
      return;
    }
    pane.dirtyStrokeIds = [];
    pane.deliveredClosedFrameCount += 1;
    pane.firstDirtyStrokeAt = null;
    pane.lastDirtyStrokeAt = null;
    pane.lastSuccessfulFlushAt = this.now();
    pane.flushInFlight = false;
    this.emit({ surfaceId, type: "surface-changed" });
  }

  hasPendingAnnotationCommit(surfaceId: string, paneId: number): boolean {
    const pane = this.requirePane(surfaceId, paneId);
    return pane?.pendingAnnotationCommit ?? false;
  }

  buildAnnotationCommitted(
    surfaceId: string,
    paneId: number,
  ): AnnotationCommittedEvent["payload"] | null {
    const pane = this.requirePane(surfaceId, paneId);
    if (!pane || !pane.pendingAnnotationCommit || pane.flushInFlight || pane.dirtyStrokeIds.length > 0) {
      return null;
    }
    const entry = currentEntry(pane);
    if (!entry.contentId) {
      return null;
    }
    return {
      committedAt: this.now() as EpochMs,
      contentId: entry.contentId,
      paneId: pane.paneId as PaneId,
      revision: entry.revision as Revision,
    };
  }

  markAnnotationCommittedSent(surfaceId: string, paneId: number): void {
    const pane = this.requirePane(surfaceId, paneId);
    if (!pane) {
      return;
    }
    pane.pendingAnnotationCommit = false;
    pane.annotationFrameOpen = false;
  }

  surfaceName(surfaceId: string): string {
    return this.getSurface(surfaceId).name;
  }

  viewport(surfaceId: string): SurfaceViewport {
    return cloneViewport(this.getSurface(surfaceId).viewport);
  }

  setViewport(surfaceId: string, viewport: SurfaceViewport): void {
    const surface = this.getSurface(surfaceId);
    if (
      surface.viewport.width === viewport.width &&
      surface.viewport.height === viewport.height &&
      surface.viewport.scale === viewport.scale
    ) {
      return;
    }
    surface.viewport = cloneViewport(viewport);
    bumpGeometryRevision(surface, { rotateSurfaceEpoch: true });
    this.emit({ surfaceId, type: "surface-changed" });
  }

  surfaceWindowLabel(surfaceId: string): string {
    return this.getSurface(surfaceId).windowLabel;
  }

  activePaneIds(surfaceId: string): number[] {
    return [...this.getSurface(surfaceId).paneOrder];
  }

  supportsContentType(contentType: ContentType): boolean {
    return SUPPORTED_CONTENT_TYPES.includes(contentType);
  }

  capabilities() {
    return {
      contentTypes: [...SUPPORTED_CONTENT_TYPES],
      eventTypes: [
        "event.drawing_flush",
        "event.history_navigated",
        "event.tap",
        "event.selection",
        "event.page",
        "event.navigation",
        "event.annotation_committed",
        "event.snapshot_hint",
        "event.scroll",
        "event.surface_appeared",
        "event.surface_removed",
        "event.surface_resumed",
        "event.pane_created",
        "event.pane_removed",
        "event.pane_renamed",
      ],
      targetCapabilities: [...SUPPORTED_TARGET_CAPABILITIES],
    };
  }

  private createSurface(surfaceId: string, name: string, viewport: SurfaceViewport): SurfaceState {
    const bootstrapPane = createPaneState(BOOTSTRAP_PANE_ID, 0, this.now());
    const surface: SurfaceState = {
      activeKeyboardPaneId: BOOTSTRAP_PANE_ID,
      connectionBar: "disconnected",
      connectionError: null,
      focusIntentRevision: 0,
      geometryRevision: 1,
      layout: { paneId: BOOTSTRAP_PANE_ID, type: "pane" },
      name,
      paneOrder: [BOOTSTRAP_PANE_ID],
      panes: new Map([[BOOTSTRAP_PANE_ID, bootstrapPane]]),
      providerName: null,
      surfaceId,
      surfaceEpoch: `${surfaceId}:1`,
      surfaceEpochRevision: 1,
      topologyRevision: 0,
      viewport: cloneViewport(viewport),
      windowPlacement: null,
      windowAllocationGeneration: null,
      windowLabel: "",
      windowLabelConfirmed: false,
    };
    this.surfaces.set(surfaceId, surface);
    this.emit({ surfaceId, type: "surface-created" });
    this.emit({ surfaceId, type: "surface-changed" });
    return surface;
  }

  private ensureInitialPane(surface: SurfaceState, initialPaneId: number, initialPaneLabel: number): boolean {
    if (initialPaneId < 1 || surface.panes.size !== 1) {
      return false;
    }
    const currentPaneId = surface.paneOrder[0];
    if (currentPaneId === undefined) {
      return false;
    }
    const currentPane = surface.panes.get(currentPaneId);
    if (!currentPane || currentEntry(currentPane).contentId !== null || currentPane.history.length !== 1) {
      return false;
    }
    if (surface.panes.has(initialPaneId) && currentPaneId !== initialPaneId) {
      return false;
    }
    if (currentPaneId === initialPaneId) {
      if (currentPane.paneLabel === initialPaneLabel) {
        return false;
      }
      if (currentPane.allocationGeneration !== null) {
        throw new SurfaceCoreError("invalid_payload", "Provider bootstrap cannot change a confirmed pane label");
      }
      currentPane.paneLabel = initialPaneLabel;
      return true;
    }

    const replacementPane = createPaneState(initialPaneId, initialPaneLabel, this.now());
    replacementPane.annotating = currentPane.annotating;
    replacementPane.annotationFrameOpen = currentPane.annotationFrameOpen;
    replacementPane.deliveredClosedFrameCount = currentPane.deliveredClosedFrameCount;
    replacementPane.dirtyStrokeIds = [...currentPane.dirtyStrokeIds];
    replacementPane.firstDirtyStrokeAt = currentPane.firstDirtyStrokeAt;
    replacementPane.flushInFlight = currentPane.flushInFlight;
    replacementPane.lastDirtyStrokeAt = currentPane.lastDirtyStrokeAt;
    replacementPane.lastSuccessfulFlushAt = currentPane.lastSuccessfulFlushAt;
    replacementPane.latestContentEventAt = currentPane.latestContentEventAt;
    replacementPane.name = currentPane.name;
    replacementPane.pendingAnnotationCommit = currentPane.pendingAnnotationCommit;
    replacementPane.snapshot = structuredClone(currentPane.snapshot);
    replacementPane.toast = currentPane.toast;

    surface.panes.delete(currentPaneId);
    surface.panes.set(initialPaneId, replacementPane);
    surface.paneOrder = [initialPaneId];
    surface.layout = { paneId: initialPaneId, type: "pane" };
    this.assignActiveKeyboardPane(surface, initialPaneId);
    return true;
  }

  private findPane(surfaceId: string, paneId: number): PaneState | null {
    return this.getSurface(surfaceId).panes.get(paneId) ?? null;
  }

  private requirePane(surfaceId: string, paneId: number): PaneState | null {
    const pane = this.findPane(surfaceId, paneId);
    if (!pane) {
      this.logger.warn?.(
        `[surf-ace:surface] ignoring unknown pane ${paneId} on ${surfaceId}`,
      );
      return null;
    }
    return pane;
  }

  private expectPane(surfaceId: string, paneId: number): PaneState {
    const pane = this.requirePane(surfaceId, paneId);
    if (!pane) {
      throw new SurfaceCoreError("invalid_payload", `Unknown pane: ${paneId}`);
    }
    return pane;
  }

  private emit(event: CoreEvent): void {
    if (this.pendingEvents) {
      this.pendingEvents.push(structuredClone(event));
      return;
    }
    this.deliver(event);
  }

  private deliver(event: CoreEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private ensureActiveKeyboardPane(surface: SurfaceState): void {
    if (surface.activeKeyboardPaneId !== null && surface.panes.has(surface.activeKeyboardPaneId)) {
      return;
    }
    this.assignActiveKeyboardPane(surface, surface.paneOrder[0] ?? null);
  }

  private assignActiveKeyboardPane(surface: SurfaceState, paneId: number | null): boolean {
    if (surface.activeKeyboardPaneId === paneId) {
      return false;
    }
    surface.activeKeyboardPaneId = paneId;
    surface.focusIntentRevision = Math.min(Number.MAX_SAFE_INTEGER, surface.focusIntentRevision + 1);
    // Compositor accessory visibility follows pane focus, so this change must cross its control seam.
    this.emit({ surfaceId: surface.surfaceId, type: "keyboard-focus-changed" });
    return true;
  }
}

type PaneSplitState = {
  paneId: number;
  paneLabel: number;
};

function createPaneState(
  paneId: number,
  paneLabel: number,
  now: number,
  paneLineageId?: string,
  allocationGeneration: number | null = null,
): PaneState {
  return {
    annotating: false,
    annotationFrameOpen: false,
    deliveredClosedFrameCount: 0,
    dirtyStrokeIds: [],
    firstDirtyStrokeAt: null,
    externalNative: false,
    flushInFlight: false,
    history: [
      {
        annotations: [],
        content: null,
        contentId: null,
        contentType: null,
        ownerToken: null,
        revision: 0,
      },
    ],
    historyIndex: 0,
    lastDirtyStrokeAt: null,
    lastSuccessfulFlushAt: now,
    latestContentEventAt: now,
    name: null,
    nextRevision: 1,
    nativeHost: null,
    nativeWindowGroup: null,
    paneId,
    allocationGeneration: Number.isSafeInteger(allocationGeneration) && Number(allocationGeneration) > 0
      ? Number(allocationGeneration) : null,
    paneLabel,
    paneLineageId: paneLineageId ?? `pl_${randomUUID().replaceAll("-", "")}`,
    pendingAnnotationCommit: false,
    snapshot: {
      bounds: null,
      geometryRevision: null,
      selection: null,
      surfaceEpoch: null,
      topologyRevision: null,
      viewport: {
        contentSize: { height: DEFAULT_VISIBLE_RECT.height, width: DEFAULT_VISIBLE_RECT.width },
        scrollOffset: { x: 0, y: 0 },
        visibleRect: { ...DEFAULT_VISIBLE_RECT },
        zoomLevel: 1,
      },
    },
    toast: null,
  };
}

function serializeSurface(surface: SurfaceState, clonePayloads = true): PersistentSurfaceRecord {
  const copy = <T>(value: T): T => clonePayloads ? structuredClone(value) : value;
  return {
    activeKeyboardPaneId: surface.activeKeyboardPaneId,
    focusIntentRevision: surface.focusIntentRevision,
    geometryRevision: surface.geometryRevision,
    layout: surface.layout ? copy(surface.layout) : null,
    name: surface.name,
    paneOrder: clonePayloads ? [...surface.paneOrder] : surface.paneOrder,
    panes: surface.paneOrder
      .map((paneId) => surface.panes.get(paneId))
      .filter((pane): pane is PaneState => Boolean(pane))
      .map((pane) => ({
        annotating: pane.annotating,
        annotationFrameOpen: pane.annotationFrameOpen,
        ...(pane.annotationLocalFrameId ? { annotationLocalFrameId: pane.annotationLocalFrameId } : {}),
        ...(pane.annotationLocalSave ? { annotationLocalSave: copy(pane.annotationLocalSave) } : {}),
        deliveredClosedFrameCount: pane.deliveredClosedFrameCount,
        dirtyStrokeIds: clonePayloads ? [...pane.dirtyStrokeIds] : pane.dirtyStrokeIds,
        externalNative: false,
        firstDirtyStrokeAt: pane.firstDirtyStrokeAt,
        flushInFlight: false,
        history: clonePayloads ? pane.history.map(persistedHistoryEntry) : pane.history,
        historyIndex: pane.historyIndex,
        lastDirtyStrokeAt: pane.lastDirtyStrokeAt,
        lastSuccessfulFlushAt: pane.lastSuccessfulFlushAt,
        latestContentEventAt: pane.latestContentEventAt,
        name: pane.name,
        nextRevision: pane.nextRevision,
        paneId: pane.paneId,
        allocationGeneration: pane.allocationGeneration,
        paneLabel: pane.paneLabel,
        paneLineageId: pane.paneLineageId,
        pendingAnnotationCommit: pane.pendingAnnotationCommit,
        snapshot: copy(pane.snapshot),
        toast: pane.toast,
      })),
    surfaceEpochRevision: surface.surfaceEpochRevision,
    surfaceId: surface.surfaceId,
    topologyRevision: surface.topologyRevision,
    viewport: clonePayloads ? cloneViewport(surface.viewport) : surface.viewport,
    windowPlacement: clonePayloads ? cloneWindowPlacement(surface.windowPlacement) : surface.windowPlacement,
    windowAllocationGeneration: surface.windowAllocationGeneration,
    windowLabel: surface.windowLabel,
    windowLabelConfirmed: surface.windowLabelConfirmed,
  };
}

function deserializeSurface(record: PersistentSurfaceRecord, now: number): SurfaceState | null {
  if (typeof record.surfaceId !== "string" || !/^sf_[A-Za-z0-9._:-]{3,64}$/.test(record.surfaceId) ||
      !Array.isArray(record.panes)) return null;
  const panes = new Map<number, PaneState>();
  const paneOrder: number[] = [];
  let restoredLocalSaveCount = 0;
  const persistedPaneIds = record.panes.map((candidate) =>
    candidate && typeof candidate === "object" && Number.isSafeInteger((candidate as Record<string, unknown>).paneId)
      ? Number((candidate as Record<string, unknown>).paneId) : 0,
  );
  const reservedPaneIds = new Set(persistedPaneIds.filter((paneId) => paneId >= 0));
  const maximumPaneId = Math.max(0, ...persistedPaneIds);
  let nextFreshPaneId = maximumPaneId < Number.MAX_SAFE_INTEGER ? maximumPaneId + 1 : 1;
  const freshPaneId = (): number => {
    const firstCandidate = nextFreshPaneId;
    while (reservedPaneIds.has(nextFreshPaneId) || panes.has(nextFreshPaneId)) {
      nextFreshPaneId = nextFreshPaneId === Number.MAX_SAFE_INTEGER ? 1 : nextFreshPaneId + 1;
      if (nextFreshPaneId === firstCandidate) throw new SurfaceCoreError("internal_error", "No pane identity remains available");
    }
    const result = nextFreshPaneId;
    reservedPaneIds.add(result);
    nextFreshPaneId = result === Number.MAX_SAFE_INTEGER ? 1 : result + 1;
    return result;
  };
  for (const candidate of record.panes as unknown[]) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const paneRecord = candidate as PersistentPaneRecord;
    const storedPaneId = Number.isSafeInteger(paneRecord.paneId) && paneRecord.paneId >= 0
      ? paneRecord.paneId : null;
    const paneId = storedPaneId !== null && !panes.has(storedPaneId) ? storedPaneId : freshPaneId();
    const pane = createPaneState(
      paneId,
      Number.isInteger(paneRecord.paneLabel) && paneRecord.paneLabel > 0 ? paneRecord.paneLabel : 0,
      now,
    );
    pane.allocationGeneration = Number.isSafeInteger(paneRecord.allocationGeneration) &&
      Number(paneRecord.allocationGeneration) > 0 ? Number(paneRecord.allocationGeneration) : null;
    pane.annotating = Boolean(paneRecord.annotating);
    pane.annotationFrameOpen = Boolean(paneRecord.annotationFrameOpen);
    pane.deliveredClosedFrameCount = Number(paneRecord.deliveredClosedFrameCount ?? 0);
    pane.dirtyStrokeIds = Array.isArray(paneRecord.dirtyStrokeIds) ? [...paneRecord.dirtyStrokeIds] : [];
    pane.externalNative = false;
    pane.firstDirtyStrokeAt = typeof paneRecord.firstDirtyStrokeAt === "number" ? paneRecord.firstDirtyStrokeAt : null;
    pane.flushInFlight = false;
    const readableHistory = Array.isArray(paneRecord.history)
      ? paneRecord.history.filter((entry): entry is HistoryEntry => !!entry && typeof entry === "object" &&
        Number.isSafeInteger((entry as HistoryEntry).revision) && (entry as HistoryEntry).revision >= 0)
      : [];
    pane.history = readableHistory.length > 0 ? structuredClone(readableHistory) : pane.history;
    pane.historyIndex = Math.min(
      Math.max(0, Math.trunc(Number(paneRecord.historyIndex ?? 0))),
      pane.history.length - 1,
    );
    pane.lastDirtyStrokeAt = typeof paneRecord.lastDirtyStrokeAt === "number" ? paneRecord.lastDirtyStrokeAt : null;
    pane.lastSuccessfulFlushAt = typeof paneRecord.lastSuccessfulFlushAt === "number" ? paneRecord.lastSuccessfulFlushAt : now;
    pane.latestContentEventAt = typeof paneRecord.latestContentEventAt === "number" ? paneRecord.latestContentEventAt : now;
    pane.name = typeof paneRecord.name === "string" ? paneRecord.name : null;
    pane.nextRevision =
      Number.isSafeInteger(paneRecord.nextRevision) &&
      Number(paneRecord.nextRevision) > 0
        ? Number(paneRecord.nextRevision)
        : Math.max(
            0,
            ...pane.history.map((entry) => entry.revision),
          ) + 1;
    pane.nativeHost = null;
    pane.nativeWindowGroup = null;
    pane.paneLineageId = typeof paneRecord.paneLineageId === "string" &&
      /^pl_[A-Za-z0-9._:-]{3,128}$/.test(paneRecord.paneLineageId)
      ? paneRecord.paneLineageId
      : pane.paneLineageId;
    pane.annotationLocalFrameId = validLocalAnnotationFrameId(paneRecord.annotationLocalFrameId)
      ? paneRecord.annotationLocalFrameId : undefined;
    pane.annotationLocalSave = parseAnnotationLocalSave(paneRecord.annotationLocalSave) ?? undefined;
    if (pane.annotationLocalSave && ++restoredLocalSaveCount > ANNOTATION_LOCAL_SAVE_LIMIT) {
      delete pane.annotationLocalSave;
    }
    pane.pendingAnnotationCommit = Boolean(paneRecord.pendingAnnotationCommit);
    pane.snapshot = paneRecord.snapshot && typeof paneRecord.snapshot === "object" && !Array.isArray(paneRecord.snapshot)
      ? {
          ...structuredClone(paneRecord.snapshot),
          geometryRevision: Number.isInteger(paneRecord.snapshot.geometryRevision)
            ? paneRecord.snapshot.geometryRevision
            : null,
          surfaceEpoch: typeof paneRecord.snapshot.surfaceEpoch === "string"
            ? paneRecord.snapshot.surfaceEpoch
            : null,
          topologyRevision: Number.isInteger(paneRecord.snapshot.topologyRevision)
            ? paneRecord.snapshot.topologyRevision
            : null,
        }
      : pane.snapshot;
    pane.toast = typeof paneRecord.toast === "string" ? paneRecord.toast : null;
    panes.set(pane.paneId, pane);
    paneOrder.push(pane.paneId);
  }
  if (panes.size === 0) {
    const paneId = freshPaneId();
    panes.set(paneId, createPaneState(paneId, 0, now));
    paneOrder.push(paneId);
  }
  const storedPaneOrder = Array.isArray(record.paneOrder) ? record.paneOrder : [];
  const finalPaneOrder = [...new Set(storedPaneOrder.filter((paneId) => Number.isSafeInteger(paneId) && panes.has(paneId)))];
  for (const paneId of paneOrder) if (!finalPaneOrder.includes(paneId)) finalPaneOrder.push(paneId);
  const knownPaneIds = new Set(finalPaneOrder);
  let sanitizedLayout: LayoutNode | null = null;
  if (isLayoutNode(record.layout)) sanitizedLayout = sanitizeLayoutNode(record.layout, knownPaneIds);
  let layoutIds = sanitizedLayout ? layoutPaneIds(sanitizedLayout) : [];
  if (!sanitizedLayout || new Set(layoutIds).size !== layoutIds.length || layoutIds.some((paneId) => !knownPaneIds.has(paneId))) {
    sanitizedLayout = { paneId: finalPaneOrder[0]!, type: "pane" };
    layoutIds = [finalPaneOrder[0]!];
  }
  for (const paneId of finalPaneOrder) {
    if (!layoutIds.includes(paneId)) {
      sanitizedLayout = { children: [sanitizedLayout, { paneId, type: "pane" }], direction: "horizontal", type: "split" };
      layoutIds.push(paneId);
    }
  }
  const layout = collapseLayout(sanitizedLayout);
  const surfaceEpochRevision = Math.max(1, Math.trunc(Number(record.surfaceEpochRevision ?? 1)));
  return {
    activeKeyboardPaneId: panes.has(Number(record.activeKeyboardPaneId)) ? Number(record.activeKeyboardPaneId) : finalPaneOrder[0]!,
    connectionBar: "disconnected",
    connectionError: null,
    focusIntentRevision:
      Number.isSafeInteger(record.focusIntentRevision) && Number(record.focusIntentRevision) >= 0
        ? Number(record.focusIntentRevision)
        : 0,
    geometryRevision: Math.max(1, Math.trunc(Number(record.geometryRevision ?? 1))),
    layout,
    name: typeof record.name === "string" && record.name.length > 0 ? record.name : "Surf Ace",
    paneOrder: finalPaneOrder,
    panes,
    providerName: null,
    surfaceEpoch: `${record.surfaceId}:${surfaceEpochRevision}`,
    surfaceEpochRevision,
    surfaceId: record.surfaceId,
    topologyRevision: Math.max(0, Math.trunc(Number(record.topologyRevision ?? 0))),
    viewport: record.viewport ? cloneViewport(record.viewport) : {
      height: DEFAULT_VISIBLE_RECT.height,
      scale: 1,
      width: DEFAULT_VISIBLE_RECT.width,
    },
    windowPlacement: cloneWindowPlacement(record.windowPlacement),
    windowAllocationGeneration: Number.isSafeInteger(record.windowAllocationGeneration) &&
      Number(record.windowAllocationGeneration) > 0 ? Number(record.windowAllocationGeneration) : null,
    windowLabel: isValidWindowLabel(record.windowLabel) ? record.windowLabel : "",
    windowLabelConfirmed: typeof record.windowLabelConfirmed === "boolean"
      ? record.windowLabelConfirmed : null,
  };
}

function assertSingleSurfacePaneLabelPayload(panes: Array<{ paneLabel: number }>): void {
  const usedPaneLabels = new Set<number>();
  for (const pane of panes) {
    if (!Number.isSafeInteger(pane.paneLabel) || pane.paneLabel < 0) {
      throw new SurfaceCoreError("invalid_payload", "paneLabel must be a non-negative safe integer");
    }
    if (pane.paneLabel === 0) continue;
    if (usedPaneLabels.has(pane.paneLabel)) {
      throw new SurfaceCoreError("invalid_payload", `Duplicate paneLabel in surface payload: ${pane.paneLabel}`);
    }
    usedPaneLabels.add(pane.paneLabel);
  }
}

function currentEntry(pane: PaneState): HistoryEntry {
  return pane.history[pane.historyIndex]!;
}

function replaceCurrentEntry(pane: PaneState, entry: HistoryEntry): void {
  const history = [...pane.history];
  history[pane.historyIndex] = entry;
  pane.history = history;
}

function isPristineProviderBootstrapPane(
  pane: PaneState,
  allowResolvedGeometry = false,
): boolean {
  const entry = currentEntry(pane);
  return pane.history.length === 1 &&
    pane.historyIndex === 0 &&
    !pane.annotating &&
    !pane.annotationFrameOpen &&
    pane.dirtyStrokeIds.length === 0 &&
    !pane.externalNative &&
    !pane.flushInFlight &&
    pane.firstDirtyStrokeAt === null &&
    pane.lastDirtyStrokeAt === null &&
    pane.name === null &&
    pane.nativeHost === null &&
    !pane.pendingAnnotationCommit &&
    (allowResolvedGeometry || pane.snapshot.bounds === null) &&
    pane.snapshot.selection === null &&
    pane.toast === null &&
    entry.annotations.length === 0 &&
    entry.content === null &&
    entry.contentId === null &&
    entry.contentType === null &&
    entry.ownerToken === null &&
    entry.revision === 0;
}

function paneForLineage(surface: SurfaceState, lineageId: string): PaneState | null {
  return [...surface.panes.values()].find((pane) => pane.paneLineageId === lineageId) ?? null;
}

function shouldReplaceVisibleEntry(pane: PaneState, ownerToken: string): boolean {
  const current = currentEntry(pane);
  if (current.contentId === null) {
    return true;
  }
  return current.ownerToken === ownerToken;
}

function assertRevision(pane: PaneState, revision: number): void {
  const expectedRevision = currentEntry(pane).revision + 1;
  if (revision !== expectedRevision) {
    throw new SurfaceCoreError("stale_revision", `Expected revision ${expectedRevision}`, {
      expectedRevision,
    });
  }
}

function trimHistory(pane: PaneState): void {
  if (pane.history.length <= MAX_HISTORY_DEPTH) {
    return;
  }
  const overflow = pane.history.length - MAX_HISTORY_DEPTH;
  pane.history.splice(0, overflow);
  pane.historyIndex = Math.max(0, pane.historyIndex - overflow);
}

function restoreOwnState<T extends object>(target: T, before: T): void {
  const mutableTarget = target as Record<string, unknown>;
  const previous = before as Record<string, unknown>;
  for (const key of Object.keys(mutableTarget)) {
    if (!Object.prototype.hasOwnProperty.call(previous, key)) delete mutableTarget[key];
  }
  Object.assign(mutableTarget, previous);
}

function replaceVisibleEntryForNativeMaterialization(pane: PaneState, now: number): boolean {
  const current = currentEntry(pane);
  if (current.content === null && current.contentId === null && current.contentType === null) {
    return false;
  }
  if (pane.historyIndex < pane.history.length - 1) {
    pane.history = pane.history.slice(0, pane.historyIndex + 1);
  }
  pane.history.push({
    annotations: [],
    content: null,
    contentId: null,
    contentType: null,
    ownerToken: null,
    revision: current.revision,
  });
  pane.historyIndex = pane.history.length - 1;
  trimHistory(pane);
  pane.toast = null;
  pane.latestContentEventAt = now;
  clearDirtyState(pane);
  return true;
}

function clearDirtyState(pane: PaneState): void {
  pane.annotationFrameOpen = false;
  pane.dirtyStrokeIds = [];
  pane.firstDirtyStrokeAt = null;
  pane.lastDirtyStrokeAt = null;
  pane.flushInFlight = false;
  pane.pendingAnnotationCommit = false;
}

function cloneViewport(viewport: SurfaceViewport): SurfaceViewport {
  return { ...viewport };
}

function cloneContent(content: RenderablePayload | null): RenderablePayload | null {
  return content ? structuredClone(content) : null;
}

function cloneReloadSource(source: ContentReloadSource | undefined): ContentReloadSource | null {
  if (!source) {
    return null;
  }
  return { kind: source.kind, path: source.path };
}

function isReloadableEntry(entry: HistoryEntry, externalNative: boolean): boolean {
  if (externalNative) {
    return false;
  }
  return entry.contentType === "browser_url" || entry.reloadSource?.kind === "file";
}

function currentMutationAck(pane: PaneState): MutationAckResponse["payload"] {
  const entry = currentEntry(pane);
  return {
    contentId: protocolContentId(entry),
    contentType: protocolContentType(entry),
    currentContentId: protocolContentId(entry),
    currentRevision: entry.revision as Revision,
    paneId: pane.paneId as PaneId,
  };
}

function protocolContentId(entry: HistoryEntry): ContentId | null {
  return entry.contentType === "browser_url" ? null : entry.contentId as ContentId | null;
}

function protocolContentType(entry: HistoryEntry): ContentType | null {
  return entry.contentType === "browser_url" ? null : entry.contentType as ContentType | null;
}

function currentTargetStateForEntry(pane: PaneState, entry: HistoryEntry): PaneCurrentTargetState | null {
  if (entry.registeredTarget) {
    return structuredClone(entry.registeredTarget);
  }
  if (entry.contentType !== "browser_url" || entry.contentId === null || entry.content === null || !("url" in entry.content)) {
    return null;
  }
  return {
    currentState: "current",
    paneLineageId: pane.paneLineageId,
    restorePolicy: "auto",
    targetHeader: {
      payloadSchemaVersion: 1,
      replaySemantics: "navigate",
      requiredCapabilities: ["target.browser_url.v1"],
      safeToLogFields: ["url"],
      safetyClass: "network",
      summary: entry.content.url,
    },
    targetEpoch: entry.revision,
    targetId: entry.contentId,
    targetKind: "browser_url",
    targetPayload: { url: entry.content.url },
    ...(entry.lastApplyEvidence ? { lastApplyEvidence: structuredClone(entry.lastApplyEvidence) } : {}),
  };
}

function locklessTargetRestorePolicy(
  requested: string | undefined,
  targetKind: string,
  targetHeader: Record<string, unknown>,
): PaneCurrentTargetState["restorePolicy"] {
  if (
    requested === "auto" ||
    requested === "confirm" ||
    requested === "manual" ||
    requested === "never"
  ) {
    return requested;
  }
  if (targetHeader.safetyClass === "privileged") return "manual";
  if (
    targetKind === "terminal_app" ||
    targetKind === "native_app" ||
    targetKind === "compositor_app"
  ) {
    return "confirm";
  }
  if (targetKind === "video") return "never";
  return "auto";
}

function parseSafeBrowserUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function targetApplyResult(
  payload: TargetApplyRequest["payload"],
  status: TargetApplyResponse["payload"]["status"],
  errorCode?: TargetApplyResponse["payload"]["errorCode"],
  message?: string,
  materializedState?: TargetMaterializedState,
): TargetApplyResponse["payload"] {
  return {
    appliedAt: new Date().toISOString(),
    errorCode,
    materializedState,
    message,
    paneLineageId: payload.paneLineageId,
    requestId: payload.requestId,
    status,
    targetEpoch: payload.targetEpoch,
    targetId: payload.targetId,
  };
}

function flattenLayout(node: LayoutNode): number[] {
  if (node.type === "pane") {
    return [node.paneId];
  }
  return node.children.flatMap(flattenLayout);
}

function topologyLayoutToSurfaceLayout(
  node: TopologyApplyRequest["payload"]["layout"],
  paneStateById: Map<number, TopologyApplyRequest["payload"]["panes"][number]>,
): LayoutNode {
  if (node.type === "pane") {
    const paneId = Number(node.paneId);
    if (!paneStateById.has(paneId)) {
      throw new SurfaceCoreError("invalid_payload", `topology.apply missing pane summary for ${paneId}`);
    }
    return {
      paneId,
      type: "pane",
      ...(typeof node.weight === "number" ? { weight: node.weight } : {}),
    };
  }

  return {
    children: node.children.map((child) => topologyLayoutToSurfaceLayout(child, paneStateById)),
    direction: node.direction,
    type: "split",
    ...(typeof node.weight === "number" ? { weight: node.weight } : {}),
  };
}

function surfaceLayoutToTopologyLayout(node: LayoutNode): TopologyApplyRequest["payload"]["layout"] {
  if (node.type === "pane") {
    return {
      paneId: node.paneId as PaneId,
      type: "pane",
      ...(node.weight !== undefined ? { weight: node.weight } : {}),
    };
  }
  return {
    children: node.children.map(surfaceLayoutToTopologyLayout),
    direction: node.direction,
    type: "split",
    ...(node.weight !== undefined ? { weight: node.weight } : {}),
  };
}

function splitLayoutNode(
  node: LayoutNode,
  targetPaneId: number,
  direction: "horizontal" | "vertical",
  paneIds: number[],
): LayoutNode {
  if (node.type === "pane") {
    if (node.paneId !== targetPaneId) {
      return node;
    }
    return {
      children: paneIds.map((paneId) => ({ paneId, type: "pane" })),
      direction,
      type: "split",
    };
  }
  return {
    ...node,
    children: node.children.map((child) =>
      splitLayoutNode(child, targetPaneId, direction, paneIds),
    ),
  };
}

function removePaneFromLayout(node: LayoutNode, paneId: number): LayoutNode | null {
  if (node.type === "pane") {
    return node.paneId === paneId ? null : node;
  }
  const nextChildren = node.children
    .map((child) => removePaneFromLayout(child, paneId))
    .filter((child): child is LayoutNode => child !== null);
  if (nextChildren.length === 0) {
    return null;
  }
  if (nextChildren.length === 1) {
    return nextChildren[0]!;
  }
  return {
    ...node,
    children: nextChildren,
  };
}

function updateSplitWeights(node: LayoutNode, path: number[], weights: number[]): LayoutNode {
  if (path.length === 0) {
    if (node.type !== "split" || weights.length !== node.children.length) {
      throw new SurfaceCoreError("invalid_payload", "resize-split path/weights do not match a split");
    }
    return {
      ...node,
      children: node.children.map((child, index) => ({
        ...child,
        weight: Math.max(0.05, Number(weights[index] ?? 1)),
      })),
    };
  }
  if (node.type !== "split") {
    throw new SurfaceCoreError("invalid_payload", "resize-split path does not resolve to a split");
  }
  const [nextIndex, ...rest] = path;
  if (!Number.isInteger(nextIndex) || nextIndex < 0 || nextIndex >= node.children.length) {
    throw new SurfaceCoreError("invalid_payload", "resize-split path index is invalid");
  }
  return {
    ...node,
    children: node.children.map((child, index) => index === nextIndex ? updateSplitWeights(child, rest, weights) : child),
  };
}

function sanitizeLayoutNode(node: LayoutNode, knownPaneIds: Set<number>): LayoutNode | null {
  if (node.type === "pane") {
    return knownPaneIds.has(node.paneId) ? node : null;
  }
  const nextChildren = node.children
    .map((child) => sanitizeLayoutNode(child, knownPaneIds))
    .filter((child): child is LayoutNode => child !== null);
  if (nextChildren.length === 0) {
    return null;
  }
  if (nextChildren.length === 1) {
    return nextChildren[0]!;
  }
  return {
    ...node,
    children: nextChildren,
  };
}

function isLayoutNode(value: unknown): value is LayoutNode {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const node = value as Record<string, unknown>;
  if (node.type === "pane") return Number.isSafeInteger(node.paneId) && Number(node.paneId) >= 0;
  return node.type === "split" && (node.direction === "horizontal" || node.direction === "vertical") &&
    Array.isArray(node.children) && node.children.length >= 2 && node.children.every(isLayoutNode);
}

function layoutPaneIds(node: LayoutNode): number[] {
  return node.type === "pane" ? [node.paneId] : node.children.flatMap(layoutPaneIds);
}

function replacePaneIdentity(node: LayoutNode, oldPaneId: number, newPaneId: number): LayoutNode {
  if (node.type === "pane") return node.paneId === oldPaneId ? { ...node, paneId: newPaneId } : node;
  return { ...node, children: node.children.map((child) => replacePaneIdentity(child, oldPaneId, newPaneId)) };
}

function invalidatePaneSnapshot(pane: PaneState): void {
  pane.snapshot = { ...pane.snapshot, geometryRevision: null, surfaceEpoch: null, topologyRevision: null };
}

function layoutReferencesKnownPanes(node: LayoutNode, knownPaneIds: Set<number>): boolean {
  if (node.type === "pane") {
    return knownPaneIds.has(node.paneId);
  }
  return node.children.every((child) => layoutReferencesKnownPanes(child, knownPaneIds));
}

function collapseLayout(node: LayoutNode | null): LayoutNode {
  if (!node) {
    throw new SurfaceCoreError("internal_error", "Layout collapsed unexpectedly");
  }
  if (node.type === "pane") {
    return node;
  }
  if (node.children.length === 1) {
    return collapseLayout(node.children[0]!);
  }
  return {
    ...node,
    children: node.children.map(collapseLayout),
  };
}

function nativePaneMaterializationFromProjectedPanes(
  surface: SurfaceState,
  panes: NativePaneMaterialization["panes"],
  layoutOrder: number[],
  focus: NativePaneFocusProjection,
  revision: { geometryRevision: number; topologyRevision: number; windowLabel: string },
): NativePaneMaterialization {
  return {
    focus,
    op: "native_pane.update",
    overlaySet: {
      coordinateSpace: "surface_logical",
      regions: panes.map((pane) => ({
        captures: ["pointer_hover", "pointer_button", "pointer_axis"],
        kind: "native_pane",
        paneId: pane.id,
        paneInstanceId: pane.geometry.paneInstanceId,
        rect: {
          height: pane.geometry.height,
          width: pane.geometry.width,
          x: pane.geometry.x,
          y: pane.geometry.y,
        },
        regionId: `${pane.id}:${pane.content_id ?? pane.geometry.paneInstanceId}`,
        zIndex: Math.max(0, layoutOrder.indexOf(Number(pane.id))),
      })),
      revision: revision.geometryRevision as Revision,
      surfaceId: surface.surfaceId as SurfaceId,
      topologyEpoch: revision.topologyRevision as TopologyRevision,
      windowId: revision.windowLabel,
    },
    panes,
  };
}

function nativePaneWindowGroupDiagnosticFromStatus(
  pane: PaneState,
  geometry: PaneGeometryProjection,
  group: NativePaneWindowGroupStatus,
): NativePaneWindowGroupDiagnostic {
  return {
    acceptedSecondaryCount: group.acceptedSecondaryCount,
    clippingStatus: group.clippingStatus,
    deniedReasons: [...group.deniedReasons],
    deniedToplevelCount: group.deniedToplevelCount,
    focusedWindowId: group.focusedWindowId,
    focusedPaneId: numericPaneId(group.focusedPaneId),
    interactionState: group.interactionState,
    lifecycleDiagnostic: group.lifecycleDiagnostic,
    launchToken: group.launchToken,
    members: group.members.map((member) => ({
      acceptsInput: member.acceptsInput,
      bounds: member.bounds ? structuredClone(member.bounds) : null,
      clippedToPane: member.clippedToPane,
      destroyedWhileHidden: member.destroyedWhileHidden,
      focused: member.focused,
      hiddenReason: member.hiddenReason,
      id: member.id,
      lifecycle: member.lifecycle,
      restorationState: member.restorationState,
      role: member.role,
      visibility: member.visibility,
      zOrder: member.zOrder,
    })),
    paneId: pane.paneId as PaneId,
    paneInstanceId: group.paneInstanceId ?? geometry.paneInstanceId,
    paneLocalBounds: group.paneLocalBounds ?? compositorResolvedRect(geometry.contentViewport),
    paneFocused: group.paneFocused,
    primaryVisible: group.primaryVisible,
    primaryWindowId: group.primaryWindowId,
    surfaceFocus: group.surfaceFocus,
  };
}

function numericPaneId(value: string | null): PaneId | null {
  if (value === null) {
    return null;
  }
  const paneId = Number(value);
  return Number.isSafeInteger(paneId) && paneId > 0 ? paneId as PaneId : null;
}

function numericCompositorPaneIdForSurface(surfaceId: string, compositorPaneId: string | null): PaneId | null {
  if (compositorPaneId === null) {
    return null;
  }
  const localPaneId = localPaneIdForSurfaceCompositorPaneId(surfaceId, compositorPaneId);
  if (localPaneId === null) {
    return null;
  }
  const paneId = Number(localPaneId);
  return Number.isSafeInteger(paneId) && paneId > 0 && String(paneId) === localPaneId
    ? paneId as PaneId
    : null;
}

function sameNativePaneWindowGroupDiagnostic(
  a: NativePaneWindowGroupDiagnostic | null,
  b: NativePaneWindowGroupDiagnostic | null,
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function sameNativePaneWindowGroupIdentity(
  group: NativePaneWindowGroupStatus,
  pane: PaneState,
  geometry: PaneGeometryProjection | undefined,
): boolean {
  if (pane.nativeHost?.launchToken) {
    return group.launchToken === pane.nativeHost.launchToken;
  }
  if (group.paneInstanceId && geometry && group.paneInstanceId === geometry.paneInstanceId) {
    return true;
  }
  const expectedPrimaryWindowIds = [
    pane.nativeHost?.bindingId,
    pane.nativeHost?.contentId,
    String(pane.paneId),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  return group.primaryWindowId !== null && expectedPrimaryWindowIds.includes(group.primaryWindowId);
}

function nativePaneLaunchToken(surfaceId: string, paneId: number, targetId: string, targetEpoch: number): string {
  return `${surfaceId}:${paneId}:${targetId}:${targetEpoch}`;
}

function nativePaneWindowGroupPolicy(): NonNullable<NativePaneMaterialization["panes"][number]["windowGroup"]>["policy"] {
  return {
    accessoryVisibility: "focused_pane_only",
    clipToPane: false,
    constrainToPane: false,
    denyForeignToplevels: true,
    primaryVisibility: "always",
    sameLaunchSecondaryToplevels: "accept",
  };
}

function resolvePaneGeometrySnapshots(surface: SurfaceState, viewport: SurfaceViewport = surface.viewport): Map<number, PaneGeometryProjection> {
  const surfaceBounds: Rect = {
    height: viewport.height,
    width: viewport.width,
    x: 0,
    y: 0,
  };
  const zeroInsets = { bottom: 0, left: 0, right: 0, top: 0 };
  const projections: Array<[number, PaneGeometryProjection]> = [];
  for (const paneId of surface.paneOrder) {
    const pane = surface.panes.get(paneId);
    if (!pane) {
      throw new SurfaceCoreError("internal_error", `Pane ${paneId} is missing state for resolved geometry`);
    }
    const paneFrame = pane.snapshot.bounds &&
      isRenderableRect(pane.snapshot.bounds) &&
      sameOptionalGeometryIdentity(
        paneSnapshotIdentity(pane.snapshot),
        {
          geometryRevision: surface.geometryRevision,
          surfaceEpoch: surface.surfaceEpoch,
          topologyRevision: surface.topologyRevision,
        },
      )
      ? { ...pane.snapshot.bounds }
      : null;
    projections.push([
      paneId,
      paneFrame
        ? authoritativePaneGeometryProjection(surface, pane, paneFrame, surfaceBounds, zeroInsets)
        : unavailablePaneGeometryProjection(surface, pane, surfaceBounds, zeroInsets),
    ]);
  }
  return new Map(projections);
}

function snapshotGeometryIdentity(snapshot: Partial<PaneSnapshot>): ResolvedPaneGeometryIdentity | null {
  return Number.isInteger(snapshot.geometryRevision) &&
    typeof snapshot.surfaceEpoch === "string" &&
    snapshot.surfaceEpoch.length > 0 &&
    Number.isInteger(snapshot.topologyRevision)
    ? {
        geometryRevision: snapshot.geometryRevision!,
        surfaceEpoch: snapshot.surfaceEpoch,
        topologyRevision: snapshot.topologyRevision!,
      }
    : null;
}

function paneSnapshotIdentity(snapshot: PaneSnapshot): ResolvedPaneGeometryIdentity | null {
  return snapshotGeometryIdentity(snapshot);
}

function sameGeometryIdentity(
  left: ResolvedPaneGeometryIdentity,
  right: ResolvedPaneGeometryIdentity,
): boolean {
  return left.geometryRevision === right.geometryRevision &&
    left.surfaceEpoch === right.surfaceEpoch &&
    left.topologyRevision === right.topologyRevision;
}

function sameOptionalGeometryIdentity(
  left: ResolvedPaneGeometryIdentity | null,
  right: ResolvedPaneGeometryIdentity | null,
): boolean {
  return left !== null && right !== null && sameGeometryIdentity(left, right);
}

function authoritativePaneGeometryProjection(
  surface: SurfaceState,
  pane: PaneState,
  paneFrame: Rect,
  surfaceBounds: Rect,
  zeroInsets: { bottom: number; left: number; right: number; top: number },
): PaneGeometryProjection {
  const contentViewport = { ...paneFrame };
  return {
    contentViewport,
    coordinateSpace: "surface_logical",
    geometryRevision: surface.geometryRevision as Revision,
    paneFrame: { ...paneFrame },
    paneId: pane.paneId as PaneId,
    paneInstanceId: pane.paneLineageId,
    protocolViewport: {
      coordinateSpace: "protocol_viewport",
      rect: { ...contentViewport },
      viewport: {
        height: contentViewport.height,
        scale: surface.viewport.scale,
        width: contentViewport.width,
      },
    },
    safeAreaInsets: { ...zeroInsets },
    scale: surface.viewport.scale,
    splitSpacingInsets: { ...zeroInsets },
    surfaceBounds: { ...surfaceBounds },
    surfaceEpoch: surface.surfaceEpoch,
    topologyEpoch: surface.topologyRevision as TopologyRevision,
  };
}

function unavailablePaneGeometryProjection(
  surface: SurfaceState,
  pane: PaneState,
  surfaceBounds: Rect,
  zeroInsets: { bottom: number; left: number; right: number; top: number },
): PaneGeometryProjection {
  const placeholderRect = { ...surfaceBounds };
  return {
    contentViewport: { ...placeholderRect },
    coordinateSpace: "surface_logical",
    geometryRevision: 0 as Revision,
    geometryUnavailable: true,
    paneFrame: { ...placeholderRect },
    paneId: pane.paneId as PaneId,
    paneInstanceId: pane.paneLineageId,
    protocolViewport: {
      coordinateSpace: "protocol_viewport",
      rect: { ...placeholderRect },
      viewport: {
        height: placeholderRect.height,
        scale: surface.viewport.scale,
        width: placeholderRect.width,
      },
    },
    safeAreaInsets: { ...zeroInsets },
    scale: surface.viewport.scale,
    splitSpacingInsets: { ...zeroInsets },
    surfaceBounds: { ...surfaceBounds },
    surfaceEpoch: surface.surfaceEpoch,
    topologyEpoch: surface.topologyRevision as TopologyRevision,
    unavailableReason: "missing_resolved_snapshot",
  };
}

function isRenderableRect(rect: Rect): boolean {
  return Number.isFinite(rect.height) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    rect.height > 0 &&
    rect.width > 0;
}

function compositorResolvedRect(rect: Rect): Rect {
  const x = Math.round(rect.x);
  const y = Math.round(rect.y);
  const right = Math.round(rect.x + rect.width);
  const bottom = Math.round(rect.y + rect.height);
  return {
    height: Math.max(1, bottom - y),
    width: Math.max(1, right - x),
    x,
    y,
  };
}

function bumpGeometryRevision(
  surface: SurfaceState,
  options: { rotateSurfaceEpoch?: boolean } = {},
): void {
  surface.geometryRevision += 1;
  if (options.rotateSurfaceEpoch) {
    surface.surfaceEpochRevision += 1;
    surface.surfaceEpoch = `${surface.surfaceId}:${surface.surfaceEpochRevision}`;
  }
}

function sameRect(left: Rect, right: Rect): boolean {
  return (
    Math.abs(left.height - right.height) < 0.5 &&
    Math.abs(left.width - right.width) < 0.5 &&
    Math.abs(left.x - right.x) < 0.5 &&
    Math.abs(left.y - right.y) < 0.5
  );
}

function nearestPaneInDirection(
  activePaneId: number,
  active: Rect,
  paneGeometry: Map<number, PaneGeometryProjection>,
  direction: PaneNavigationDirection,
): number | null {
  const activeCenter = rectCenter(active);
  const candidates = [...paneGeometry.values()]
    .filter((pane) => pane.paneId !== activePaneId)
    .map((pane) => {
      const rect = pane.paneFrame;
      const center = rectCenter(rect);
      const deltaX = center.x - activeCenter.x;
      const deltaY = center.y - activeCenter.y;
      const primaryDistance =
        direction === "left" ? -deltaX :
        direction === "right" ? deltaX :
        direction === "up" ? -deltaY :
        deltaY;
      if (primaryDistance <= 0) {
        return null;
      }
      const overlap = direction === "left" || direction === "right"
        ? intervalOverlap(active.y, active.y + active.height, rect.y, rect.y + rect.height)
        : intervalOverlap(active.x, active.x + active.width, rect.x, rect.x + rect.width);
      const secondaryDistance = direction === "left" || direction === "right"
        ? Math.abs(deltaY)
        : Math.abs(deltaX);
      return {
        overlap,
        paneId: Number(pane.paneId),
        primaryDistance,
        secondaryDistance,
      };
    })
    .filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null)
    .sort((left, right) => {
      const overlapDelta = Number(right.overlap > 0) - Number(left.overlap > 0);
      if (overlapDelta !== 0) {
        return overlapDelta;
      }
      return (
        left.primaryDistance - right.primaryDistance ||
        left.secondaryDistance - right.secondaryDistance ||
        left.paneId - right.paneId
      );
    });

  return candidates[0]?.paneId ?? null;
}

function rectCenter(rect: Rect): { x: number; y: number } {
  return {
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
  };
}

function intervalOverlap(leftStart: number, leftEnd: number, rightStart: number, rightEnd: number): number {
  return Math.max(0, Math.min(leftEnd, rightEnd) - Math.max(leftStart, rightStart));
}

function formatRect(rect: Rect): string {
  return `{x:${rect.x},y:${rect.y},width:${rect.width},height:${rect.height}}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: Record<string, unknown>): value is Record<string, string> {
  return Object.values(value).every((entry) => typeof entry === "string");
}

function patchHtml(
  html: string,
  patch: ContentPatchRequest["payload"]["patch"],
): string {
  const { document } = parseHTML("<html><body></body></html>");
  document.body.innerHTML = html;
  const target = document.querySelector(patch.selector);
  if (!target) {
    throw new SurfaceCoreError("render_failed", `Patch selector not found: ${patch.selector}`);
  }

  switch (patch.action) {
    case "replace_inner":
      target.innerHTML = patch.html ?? "";
      break;
    case "replace_outer":
      target.outerHTML = patch.html ?? "";
      break;
    case "insert_before":
      target.insertAdjacentHTML("beforebegin", patch.html ?? "");
      break;
    case "insert_after":
      target.insertAdjacentHTML("afterend", patch.html ?? "");
      break;
    case "remove":
      target.remove();
      break;
  }

  return document.body.innerHTML;
}

function firstPointTimestamp(stroke: Stroke): number {
  return stroke.points[0]?.timestamp ?? Date.now();
}

function lastPointTimestamp(stroke: Stroke): number {
  return stroke.points[stroke.points.length - 1]?.timestamp ?? Date.now();
}
