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

export type AnnotationSource = {
  fleetId: string | null;
  windowRef: string;
  paneRef: string;
  windowId?: string;
  paneId?: string;
};

export type AnnotationSourceOutcome = {
  fleetId: string;
  windowRef: string;
  windowId: string;
  panes: ReadonlyArray<{ ref: string; paneId: string }>;
};

type PendingFrame = {
  sourceEventId: string;
  sourceSequence: string;
  paneRef: string;
  paneId?: string;
  frame: CompletedAnnotationFrame;
};

type SourceWindow = {
  fleetId: string | null;
  windowRef: string;
  windowId?: string;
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
      fleetId: source.fleetId, windowRef: source.windowRef, windowId: source.windowId,
      sourceEpoch: randomBytes(16).toString("hex"), nextSequence: "1", pending: [],
    };
    state.windows.push(window);
  }
  window.windowId ??= source.windowId;
  const sourceEventId = randomUUID();
  window.pending.push({
    sourceEventId, sourceSequence: window.nextSequence, paneRef: source.paneRef, paneId: source.paneId,
    frame: structuredClone(completed),
  });
  window.nextSequence = String(BigInt(window.nextSequence) + 1n);
  return sourceEventId;
}

export function reconcileAssignments(state: AnnotationOutboxState, outcomes: ReadonlyArray<AnnotationSourceOutcome>): void {
  for (const outcome of outcomes) {
    const window = state.windows.find(item => item.fleetId === outcome.fleetId && item.windowRef === outcome.windowRef);
    if (!window) continue;
    window.windowId ??= outcome.windowId;
    if (window.windowId !== outcome.windowId) continue;
    const panes = new Map(outcome.panes.map(pane => [pane.ref, pane.paneId]));
    for (const pending of window.pending) pending.paneId ??= panes.get(pending.paneRef);
  }
}

/** When a pending source closes, send these refs with its retirement, until resolved durably. */
export function unresolvedClosedSources(
  state: AnnotationOutboxState, fleetId: string, isClosed: (ref: string) => boolean,
): { windowRef: string; paneRefs: string[] }[] {
  return state.windows.flatMap(window => {
    if (window.fleetId !== fleetId && window.fleetId !== null) return [];
    const paneRefs = window.pending
      .filter(item => isClosed(window.windowRef) || isClosed(item.paneRef))
      .filter(item => window.windowId === undefined || item.paneId === undefined)
      .map(item => item.paneRef);
    return paneRefs.length ? [{ windowRef: window.windowRef, paneRefs: [...new Set(paneRefs)] }] : [];
  });
}

export function nextPending(state: AnnotationOutboxState, fleetId: string) {
  for (const window of state.windows) {
    if (window.fleetId !== fleetId || window.windowId === undefined) continue;
    const next = window.pending[0];
    if (next?.paneId !== undefined) {
      const { entryId, presentationRevision: _presentationRevision, image, ...frame } = next.frame;
      const bytes = Buffer.from(image, "base64");
      return {
        bytes,
        record: {
          sourceEpoch: window.sourceEpoch, sourceSequence: next.sourceSequence, sourceEventId: next.sourceEventId,
          windowId: window.windowId, paneId: next.paneId, entryId, kind: "frame_commit" as const,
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
