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

type PendingFrame = {
  sourceEventId: string;
  sourceSequence: string;
  paneRef: string;
  paneAssignment?: AnnotationAssignment | null;
  frame: CompletedAnnotationFrame;
};

type SourceWindow = {
  fleetId: string | null;
  windowRef: string;
  windowAssignment?: AnnotationAssignment | null;
  sourceEpoch: string;
  nextSequence: string;
  pending: PendingFrame[];
};

type DeliveryReceipt = { sourceEventId: string; cursor: AnnotationCursor };
export type AnnotationOutboxState = { windows: SourceWindow[]; delivered: DeliveryReceipt[] };
export const emptyAnnotationOutbox = (): AnnotationOutboxState => ({ windows: [], delivered: [] });

export function bindFirstFleet(state: AnnotationOutboxState, fleetId: string): void {
  for (const window of state.windows) {
    window.fleetId ??= fleetId;
  }
}

export function stageDone(
  state: AnnotationOutboxState, completed: CompletedAnnotationFrame, source: AnnotationSource,
): string {
  if (source.fleetId !== null) bindFirstFleet(state, source.fleetId);
  let window = state.windows.find(item => item.fleetId === source.fleetId && item.windowRef === source.windowRef);
  if (!window) {
    window = {
      fleetId: source.fleetId, windowRef: source.windowRef, windowAssignment: source.windowAssignment,
      sourceEpoch: randomBytes(16).toString("hex"), nextSequence: "1", pending: [],
    };
    state.windows.push(window);
  }
  if (window.windowAssignment === undefined) window.windowAssignment = source.windowAssignment;
  const sourceEventId = randomUUID();
  window.pending.push({
    sourceEventId, sourceSequence: window.nextSequence, paneRef: source.paneRef, paneAssignment: source.paneAssignment,
    frame: structuredClone(completed),
  });
  window.nextSequence = String(BigInt(window.nextSequence) + 1n);
  return sourceEventId;
}

export function reconcileAssignments(state: AnnotationOutboxState, outcomes: ReadonlyArray<AnnotationSourceOutcome>): void {
  for (const outcome of outcomes) {
    const window = state.windows.find(item => item.fleetId === outcome.fleetId && item.windowRef === outcome.windowRef);
    if (!window) continue;
    if (window.windowAssignment === undefined) window.windowAssignment = outcome.windowAssignment;
    const panes = new Map(outcome.panes.map(pane => [pane.ref, pane.assignment]));
    for (const pending of window.pending) {
      if (pending.paneAssignment === undefined) pending.paneAssignment = panes.get(pending.paneRef);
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
      if ((windowClosed || released.has(pending.paneRef)) && pending.paneAssignment === undefined) {
        pending.paneAssignment = null;
      }
    }
  }
}

export function nextPending(state: AnnotationOutboxState, fleetId: string) {
  for (const window of state.windows) {
    if (window.fleetId !== fleetId || window.windowAssignment === undefined) continue;
    const next = window.pending[0];
    if (next?.paneAssignment !== undefined) {
      const { entryId, presentationRevision: _presentationRevision, image, ...frame } = next.frame;
      const bytes = Buffer.from(image, "base64");
      return {
        bytes,
        record: {
          sourceEpoch: window.sourceEpoch, sourceSequence: next.sourceSequence, sourceEventId: next.sourceEventId,
          entryId, kind: "frame_commit" as const,
          source: {
            windowRef: window.windowRef, windowAssignment: window.windowAssignment,
            paneRef: next.paneRef, paneAssignment: next.paneAssignment,
          },
          frame: {
            ...frame,
            image: {
              transferId: randomUUID(), byteLength: String(bytes.length), mediaType: "image/png",
              sha256: createHash("sha256").update(bytes).digest("hex"),
            },
          },
        },
      };
    }
  }
}

export function recordAcceptance(
  state: AnnotationOutboxState, fleetId: string, sourceEventId: string, cursor: AnnotationCursor,
): void {
  const window = state.windows.find(item => item.fleetId === fleetId && item.pending[0]?.sourceEventId === sourceEventId);
  if (!window) return;
  window.pending.shift();
  state.delivered.push({ sourceEventId, cursor });
}

export function deliveryState(state: AnnotationOutboxState, sourceEventId: string) {
  const receipt = state.delivered.find(item => item.sourceEventId === sourceEventId);
  if (receipt) return { phase: "delivered" as const, cursor: receipt.cursor };
  if (state.windows.some(window => window.pending.some(item => item.sourceEventId === sourceEventId))) {
    return { phase: "saved" as const };
  }
}
