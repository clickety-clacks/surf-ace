import { createHash, randomBytes, randomUUID } from "node:crypto";

export type AnnotationCursor = { epoch: string; sequence: string };
type Point = { x: number; y: number };
type Rectangle = Point & { width: number; height: number };

type AnnotationViewport = Rectangle & { scale: number; scrollOffset: Point };
type AnnotationStroke = {
  strokeId: string;
  points: (Point & { pressure?: number })[];
  bbox: Rectangle;
  startedAt: number;
  endedAt: number;
};
export type LiveAnnotationDelta = {
  formatVersion?: 1; coordinateSpace?: "viewport-points"; presentationRevision?: number; conversationRef?: string;
  entryId: string;
  frameId: string;
  viewport: AnnotationViewport;
  strokes: AnnotationStroke[];
  sourceTimestamp: string;
};

export type CompletedAnnotationFrame = {
  /** Captured local context for Notes; excluded from the transitional journal wire frame. */
  notesContext?: Record<string, unknown>;
  /** Version 1: points from the captured viewport's top-left; scale is PNG pixels per point. */
  formatVersion?: 1;
  coordinateSpace?: "viewport-points";
  conversationRef?: string;
  /** Ready-to-view PNG, base64 encoded, with the same dimensions as image. */
  markedPreview?: string;

  entryId: string;
  presentationRevision: number;
  frameId: string;
  contextKey: string;
  url?: string;
  openedAt: number;
  updatedAt: number;
  viewport: AnnotationViewport;
  strokes: AnnotationStroke[];
  /** The at-open PNG. Save it with the frame before scheduling any send. */
  image: string;
};

export type AnnotationAssignment = { id: string; generation: number };

export type AnnotationSource = {
  fleetId: string | null;
  windowRef: string;
  paneRef: string;
  windowAssignment?: AnnotationAssignment | null;
  paneAssignment?: AnnotationAssignment | null;
};

export type AnnotationSourceOutcome = {
  fleetId: string;
  windowRef: string;
  windowAssignment: AnnotationAssignment;
  panes: ReadonlyArray<{ ref: string; assignment: AnnotationAssignment }>;
};

const PUBLISHER_BYTES = 67_108_864;
const PUBLISHER_RECORDS = 256;
const GAP_RESERVE_BYTES = 2 * 8_192;
const MAX_RECORD_BYTES = 16_777_216;
const MAX_IMAGE_BYTES = 10_485_760;
const RECEIPT_HISTORY = 64;

type AnnotationPayload =
  | { kind: "frame_commit"; frame: CompletedAnnotationFrame }
  | { kind: "live_delta"; delta: LiveAnnotationDelta };

type PendingPayload = AnnotationPayload & {
  /** Durable completed delivery intent waiting behind the bounded staging prefix. */
  deferred?: true;
  sourceEventId: string;
  sourceSequence: string;
  paneRef: string;
  paneAssignment?: AnnotationAssignment | null;
};

type PendingGap = {
  deferred?: true;
  kind: "source_gap";
  sourceEventId: string;
  lostFromSequence: string;
  sourceSequence: string;
  reason: "source_retention_overflow" | "source_record_rejected";
  errorCode?: RejectionCode;
};
export type RejectionCode = "annotation_record_too_large" | "annotation_context_image_invalid";

type SourceWindow = {
  fleetId: string | null;
  windowRef: string;
  windowAssignment?: AnnotationAssignment | null;
  sourceEpoch: string;
  nextSequence: string;
  pending: (PendingPayload | PendingGap)[];
  finalized: boolean;
  trailingGap?: PendingGap;
  receipts?: DeliveryReceipt[];
};

type DeliveryReceipt = { sourceEventId: string; cursor: AnnotationCursor; lost?: PendingGap };
export type AnnotationOutboxState = { windows: SourceWindow[] };
export const emptyAnnotationOutbox = (): AnnotationOutboxState => ({ windows: [] });

export function bindFirstFleet(state: AnnotationOutboxState, fleetId: string): void {
  for (const window of state.windows) {
    window.fleetId ??= fleetId;
  }
}

export function stageDone(
  state: AnnotationOutboxState, completed: CompletedAnnotationFrame, source: AnnotationSource,
): string {
  if (completed.formatVersion !== 1) return stage(state, { kind: "frame_commit", frame: completed }, source);
  const candidate = structuredClone(state);
  const eventId = stage(candidate, { kind: "frame_commit", frame: completed }, source);
  state.windows = candidate.windows;
  return eventId;
}

/** Stage only the incremental payload from an existing drawing flush. */
export function stageLiveDelta(state: AnnotationOutboxState, delta: LiveAnnotationDelta, source: AnnotationSource): string {
  return stage(state, { kind: "live_delta", delta }, source);
}

function stage(state: AnnotationOutboxState, payload: AnnotationPayload, source: AnnotationSource): string {
  if (source.fleetId !== null) bindFirstFleet(state, source.fleetId);
  // An unnamed live source has no resolved attribution until claim or release reconciliation.
  const windowAssignment = source.windowAssignment ? { ...source.windowAssignment } : undefined;
  const paneAssignment = source.paneAssignment ? { ...source.paneAssignment } : undefined;
  let window = state.windows.find(item => item.fleetId === source.fleetId && item.windowRef === source.windowRef);
  if (!window) {
    window = {
      fleetId: source.fleetId, windowRef: source.windowRef, windowAssignment,
      sourceEpoch: randomBytes(16).toString("hex"), nextSequence: "1", pending: [], finalized: false,
    };
    state.windows.push(window);
  }
  if (window.finalized) throw new Error("annotation source is closed");
  if (window.windowAssignment === undefined) window.windowAssignment = windowAssignment;
  const sourceEventId = randomUUID();
  const sourceSequence = window.nextSequence;
  window.nextSequence = String(BigInt(sourceSequence) + 1n);
  const pending: PendingPayload = {
    ...structuredClone(payload), sourceEventId, sourceSequence, paneRef: source.paneRef, paneAssignment,
  };
  const completed = payload.kind === "frame_commit" && payload.frame.formatVersion === 1;
  if (completed && !fitsRecord(pending, window)) throw new Error("Drawing exceeds the transfer record size; work retained for retry");
  if (!window.trailingGap && !window.pending.some(item => item.kind === "source_gap" || item.deferred) &&
      window.pending.length < PUBLISHER_RECORDS - 1 && fitsRecord(pending, window)) {
    window.pending.push(pending);
    if (reservedPublisherBytes(window) <= PUBLISHER_BYTES) return sourceEventId;
    window.pending.pop();
  }
  if (completed) {
    // A gap before this frame must end before its reserved sequence. Later losses
    // get a separate range. Never fold completed work into a source gap.
    if (window.trailingGap) {
      window.pending.push({ ...window.trailingGap, deferred: true });
      window.trailingGap = undefined;
    }
    window.pending.push({ ...pending, deferred: true });
    return sourceEventId;
  }
  window.trailingGap ??= {
    kind: "source_gap", sourceEventId, sourceSequence, lostFromSequence: sourceSequence, reason: "source_retention_overflow",
  };
  window.trailingGap.sourceSequence = sourceSequence;
  return window.trailingGap.sourceEventId;
}

export function reconcileAssignments(state: AnnotationOutboxState, outcomes: ReadonlyArray<AnnotationSourceOutcome>): void {
  for (const outcome of outcomes) {
    const window = state.windows.find(item => item.fleetId === outcome.fleetId && item.windowRef === outcome.windowRef);
    if (!window) continue;
    if (window.windowAssignment === undefined) window.windowAssignment = { ...outcome.windowAssignment };
    const panes = new Map(outcome.panes.map(pane => [pane.ref, pane.assignment]));
    for (const pending of window.pending) {
      if (pending.kind !== "source_gap" && pending.paneAssignment === undefined) {
        const assignment = panes.get(pending.paneRef);
        if (assignment) pending.paneAssignment = { ...assignment };
      }
    }
  }
}

/** Resolve released attribution and retain history still used by live local windows. */
export function reconcileReleases(
  state: AnnotationOutboxState, fleetId: string, releasedRefs: ReadonlyArray<string>,
  retainedWindowRefs?: ReadonlySet<string>,
): void {
  const released = new Set(releasedRefs);
  for (const window of state.windows) {
    if (window.fleetId !== fleetId) continue;
    const windowClosed = released.has(window.windowRef);
    if (windowClosed) {
      if (!retainedWindowRefs?.has(window.windowRef)) window.finalized = true;
      if (window.windowAssignment === undefined) window.windowAssignment = null;
    }
    for (const pending of window.pending) {
      if (pending.kind !== "source_gap" && pending.paneAssignment === undefined &&
          (windowClosed || released.has(pending.paneRef))) {
        pending.paneAssignment = null;
      }
    }
  }
  removeDrainedWindows(state, fleetId);
}

function removeDrainedWindows(state: AnnotationOutboxState, fleetId?: string): void {
  state.windows = state.windows.filter(window => (fleetId !== undefined && window.fleetId !== fleetId) ||
    !window.finalized || window.pending.length || window.trailingGap);
}

/** A local final close stops new records but leaves any queued work in its original fleet. */
export function finalizeWindow(state: AnnotationOutboxState, windowRef: string): void {
  for (const window of state.windows) {
    if (window.windowRef === windowRef) window.finalized = true;
  }
  removeDrainedWindows(state);
}

/** Move pending work for never-submitted panes before finalizing their retired parent. */
export function reparentUnsubmittedAnnotations(
  state: AnnotationOutboxState,
  fleetId: string | null,
  oldWindowRef: string,
  newWindowRef: string,
  paneRefs: ReadonlySet<string>,
): void {
  const source = state.windows.find(window => window.fleetId === fleetId && window.windowRef === oldWindowRef);
  if (!source) return;

  const moved: PendingPayload[] = [];
  const retained: SourceWindow["pending"] = [];
  let removed = 0n;
  const shift = (sequence: string) => String(BigInt(sequence) - removed);
  for (const record of source.pending) {
    if (record.kind !== "source_gap" && record.paneAssignment === undefined && paneRefs.has(record.paneRef)) {
      removed += 1n;
      moved.push({ ...record, sourceSequence: String(removed) });
      continue;
    }

    // The first moved record blocked this stream. The suffix after it has never been sent.
    if (removed > 0n) {
      record.sourceSequence = shift(record.sourceSequence);
      if (record.kind === "source_gap") record.lostFromSequence = shift(record.lostFromSequence);
    }
    retained.push(record);
  }
  if (removed === 0n) return;

  source.pending = retained;
  source.nextSequence = shift(source.nextSequence);
  if (source.trailingGap) {
    source.trailingGap.lostFromSequence = shift(source.trailingGap.lostFromSequence);
    source.trailingGap.sourceSequence = shift(source.trailingGap.sourceSequence);
  }
  state.windows.push({
    fleetId, windowRef: newWindowRef, sourceEpoch: randomBytes(16).toString("hex"),
    nextSequence: String(removed + 1n), pending: moved, finalized: false,
  });
}

// The allocator uses UUID fleet IDs, signed bigint object IDs and integer assignment generations.
// Reserve their serialized representation for unresolved offline sources before admitting the payload.
const MAX_FLEET_BINDING = "00000000-0000-0000-0000-000000000000";
const WINDOW_RESERVATION = { id: "w9223372036854775807", generation: Number(9_223_372_036_854_775_807n) };
const PANE_RESERVATION = { id: "p9223372036854775807", generation: Number(9_223_372_036_854_775_807n) };

function reserveWindow(window: SourceWindow) {
  return {
    ...window, fleetId: window.fleetId ?? MAX_FLEET_BINDING,
    windowAssignment: window.windowAssignment === undefined ? WINDOW_RESERVATION : window.windowAssignment,
  };
}

function reservePane<T extends PendingPayload>(pending: T): T {
  return { ...pending, paneAssignment: pending.paneAssignment === undefined ? PANE_RESERVATION : pending.paneAssignment };
}

function reservedPublisherBytes(window: SourceWindow): number {
  const reserved = {
    ...reserveWindow(window),
    pending: window.pending.map(item => item.kind === "source_gap" ? item : reservePane(item)),
  };
  return Buffer.byteLength(JSON.stringify(reserved), "utf8") + GAP_RESERVE_BYTES;
}

function payloadRecord(window: SourceWindow, pending: PendingPayload, transferId: string) {
  const base = {
    sourceEpoch: window.sourceEpoch, sourceSequence: pending.sourceSequence, sourceEventId: pending.sourceEventId,
    source: {
      windowRef: window.windowRef, windowAssignment: window.windowAssignment ?? null,
      paneRef: pending.paneRef, paneAssignment: pending.paneAssignment ?? null,
    },
  };
  if (pending.kind === "live_delta") {
    return { bytes: undefined, record: { ...base, kind: pending.kind, ...pending.delta } };
  }
  const { entryId, presentationRevision, image, notesContext: _notesContext, ...frame } = pending.frame;
  const bytes = Buffer.from(image, "base64");
  return {
    bytes,
    record: {
      ...base, entryId, kind: pending.kind,
      frame: { ...frame, ...(frame.formatVersion === 1 ? { presentationRevision } : {}), image: {
        transferId, byteLength: String(bytes.length), mediaType: "image/png",
        sha256: createHash("sha256").update(bytes).digest("hex"),
      } },
    },
  };
}

function fitsRecord(pending: PendingPayload, window: SourceWindow): boolean {
  if (pending.kind === "frame_commit" && Buffer.byteLength(pending.frame.image, "base64") > MAX_IMAGE_BYTES) return false;
  const { record, bytes } = payloadRecord(reserveWindow(window), reservePane(pending), MAX_FLEET_BINDING);
  return (bytes?.length ?? 0) + Buffer.byteLength(JSON.stringify(record), "utf8") <= MAX_RECORD_BYTES;
}

function canSeal(window: SourceWindow, fleetId: string): boolean {
  return window.fleetId === fleetId && window.windowAssignment !== undefined && window.trailingGap !== undefined &&
    !window.pending.some(item => item.kind === "source_gap");
}

export function hasSealableGap(state: AnnotationOutboxState, fleetId: string): boolean {
  return state.windows.some(window => canSeal(window, fleetId));
}

/** Commit sealing before reading the envelope for a send. */
export function sealGaps(state: AnnotationOutboxState, fleetId: string): void {
  for (const window of state.windows) {
    if (!canSeal(window, fleetId)) continue;
    window.pending.push({ ...window.trailingGap!, ...(window.pending.some(item => item.deferred) ? { deferred: true as const } : {}) });
    window.trailingGap = undefined;
  }
}

export function nextPending(state: AnnotationOutboxState, fleetId: string) {
  for (const window of state.windows) {
    if (window.fleetId !== fleetId || window.windowAssignment === undefined) continue;
    const next = window.pending[0];
    if (next?.kind === "source_gap") {
      return { record: {
        kind: "source_gap" as const, sourceEpoch: window.sourceEpoch,
        source: { windowRef: window.windowRef, windowAssignment: window.windowAssignment },
        sourceSequence: next.sourceSequence, sourceEventId: next.sourceEventId,
        lostFromSequence: next.lostFromSequence, lostThroughSequence: next.sourceSequence, reason: next.reason,
      }, bytes: undefined };
    }
    if (next && next.paneAssignment !== undefined) {
      // Reaching the head returns staging space: all predecessors were durably
      // acknowledged, and this prepared record fits inside the existing limits.
      return payloadRecord(window, next, randomUUID());
    }
  }
}

export function rejectPendingPayload(
  state: AnnotationOutboxState, fleetId: string, sourceEventId: string, errorCode: RejectionCode,
): boolean {
  const window = state.windows.find(item => item.fleetId === fleetId && item.pending[0]?.sourceEventId === sourceEventId);
  const head = window?.pending[0];
  if (!window || !head || head.kind === "source_gap") return false;
  window.pending[0] = {
    kind: "source_gap", sourceEventId, sourceSequence: head.sourceSequence, lostFromSequence: head.sourceSequence,
    reason: "source_record_rejected", errorCode,
  };
  return true;
}

export function recordAcceptance(
  state: AnnotationOutboxState, fleetId: string, sourceEventId: string, cursor: AnnotationCursor,
): void {
  const window = state.windows.find(item => item.fleetId === fleetId && item.pending[0]?.sourceEventId === sourceEventId);
  if (!window) return;
  const done = window.pending.shift()!;
  window.receipts ??= [];
  window.receipts.push({ sourceEventId, cursor, lost: done.kind === "source_gap" ? done : undefined });
  if (window.receipts.length > RECEIPT_HISTORY) window.receipts.shift();
  removeDrainedWindows(state);
}

export function deliveryState(state: AnnotationOutboxState, sourceEventId: string) {
  for (const window of state.windows) {
    const receipt = window.receipts?.find(item => item.sourceEventId === sourceEventId);
    if (receipt) return receipt.lost
      ? { phase: "unavailable" as const, cursor: receipt.cursor, reason: receipt.lost.reason, errorCode: receipt.lost.errorCode }
      : { phase: "delivered" as const, cursor: receipt.cursor };
    const pending = window.pending.find(item => item.sourceEventId === sourceEventId);
    if (pending?.kind === "source_gap" || window.trailingGap?.sourceEventId === sourceEventId) {
      const gap = pending?.kind === "source_gap" ? pending : window.trailingGap!;
      return { phase: "unavailable" as const, reason: gap.reason, errorCode: gap.errorCode };
    }
    if (pending) return { phase: "saved" as const, deferred: pending.deferred === true };
  }
}
