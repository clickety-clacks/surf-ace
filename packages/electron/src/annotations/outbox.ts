import { createHash, randomBytes, randomUUID } from "node:crypto";

export type AnnotationCursor = { epoch: string; sequence: string };
type Point = { x: number; y: number };
type Rectangle = Point & { width: number; height: number };

export type CompletedAnnotationFrame = {
  entryId: string;
  presentationRevision: number;
  frameId: string;
  contextKey: string;
  url?: string;
  openedAt: number;
  updatedAt: number;
  viewport: Rectangle & { scale: number; scrollOffset: Point };
  strokes: {
    strokeId: string;
    points: (Point & { pressure?: number })[];
    bbox: Rectangle;
    startedAt: number;
    endedAt: number;
  }[];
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

type PendingFrame = {
  kind: "frame_commit";
  sourceEventId: string;
  sourceSequence: string;
  paneRef: string;
  paneAssignment?: AnnotationAssignment | null;
  frame: CompletedAnnotationFrame;
};

type PendingGap = {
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
  pending: (PendingFrame | PendingGap)[];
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
  if (source.fleetId !== null) bindFirstFleet(state, source.fleetId);
  // An unnamed live source has no resolved attribution until claim or release reconciliation.
  const windowAssignment = source.windowAssignment ? { ...source.windowAssignment } : undefined;
  const paneAssignment = source.paneAssignment ? { ...source.paneAssignment } : undefined;
  let window = state.windows.find(item => item.fleetId === source.fleetId && item.windowRef === source.windowRef);
  if (!window) {
    window = {
      fleetId: source.fleetId, windowRef: source.windowRef, windowAssignment,
      sourceEpoch: randomBytes(16).toString("hex"), nextSequence: "1", pending: [],
    };
    state.windows.push(window);
  }
  if (window.windowAssignment === undefined) window.windowAssignment = windowAssignment;
  const sourceEventId = randomUUID();
  const sourceSequence = window.nextSequence;
  window.nextSequence = String(BigInt(sourceSequence) + 1n);
  const pending: PendingFrame = {
    kind: "frame_commit", sourceEventId, sourceSequence, paneRef: source.paneRef, paneAssignment,
    frame: structuredClone(completed),
  };
  if (!window.trailingGap && !window.pending.some(item => item.kind === "source_gap") &&
      window.pending.length < PUBLISHER_RECORDS - 1 && fitsRecord(pending, window)) {
    window.pending.push(pending);
    if (Buffer.byteLength(JSON.stringify(window), "utf8") + GAP_RESERVE_BYTES <= PUBLISHER_BYTES) return sourceEventId;
    window.pending.pop();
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
      if (pending.kind === "frame_commit" && pending.paneAssignment === undefined) {
        const assignment = panes.get(pending.paneRef);
        if (assignment) pending.paneAssignment = { ...assignment };
      }
    }
  }
}

/** Record matching durable release evidence. Undefined means unresolved; null means retired without a known assignment. */
export function reconcileReleases(
  state: AnnotationOutboxState, fleetId: string, releasedRefs: ReadonlyArray<string>,
): void {
  const released = new Set(releasedRefs);
  for (const window of state.windows) {
    if (window.fleetId !== fleetId) continue;
    const windowClosed = released.has(window.windowRef);
    if (windowClosed && window.windowAssignment === undefined) window.windowAssignment = null;
    for (const pending of window.pending) {
      if (pending.kind === "frame_commit" && pending.paneAssignment === undefined &&
          (windowClosed || released.has(pending.paneRef))) {
        pending.paneAssignment = null;
      }
    }
  }
}

function frameRecord(window: SourceWindow, pending: PendingFrame, transferId: string) {
  const { entryId, presentationRevision: _projection, image, ...frame } = pending.frame;
  const bytes = Buffer.from(image, "base64");
  return {
    bytes,
    record: {
      sourceEpoch: window.sourceEpoch, sourceSequence: pending.sourceSequence, sourceEventId: pending.sourceEventId,
      entryId, kind: "frame_commit" as const,
      source: {
        windowRef: window.windowRef, windowAssignment: window.windowAssignment ?? null,
        paneRef: pending.paneRef, paneAssignment: pending.paneAssignment ?? null,
      },
      frame: { ...frame, image: {
        transferId, byteLength: String(bytes.length), mediaType: "image/png",
        sha256: createHash("sha256").update(bytes).digest("hex"),
      } },
    },
  };
}

function fitsRecord(pending: PendingFrame, window: SourceWindow): boolean {
  if (Buffer.byteLength(pending.frame.image, "base64") > MAX_IMAGE_BYTES) return false;
  const { record, bytes } = frameRecord(window, pending, "00000000-0000-0000-0000-000000000000");
  return bytes.length + Buffer.byteLength(JSON.stringify(record), "utf8") <= MAX_RECORD_BYTES;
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
    window.pending.push(window.trailingGap!);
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
    if (next?.kind === "frame_commit" && next.paneAssignment !== undefined) {
      return frameRecord(window, next, randomUUID());
    }
  }
}

export function rejectPendingFrame(
  state: AnnotationOutboxState, fleetId: string, sourceEventId: string, errorCode: RejectionCode,
): boolean {
  const window = state.windows.find(item => item.fleetId === fleetId && item.pending[0]?.sourceEventId === sourceEventId);
  const head = window?.pending[0];
  if (!window || head?.kind !== "frame_commit") return false;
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
    if (pending?.kind === "frame_commit") return { phase: "saved" as const };
  }
}
