import { createHash, randomUUID } from "node:crypto";
import { ANNOTATION_MAX_IMAGE_BYTES, ANNOTATION_MAX_RECORD_BYTES, canonicalJson } from "@surf-ace/protocol/outbound";

export type Cursor = { epoch: string; sequence: string };
export type Point = { x: number; y: number };
export type Viewport = Point & {
  width: number; height: number; scale: number; scrollOffset: Point;
};
export type Stroke = {
  strokeId: string;
  points: Array<Point & { pressure?: number }>;
  bbox: Point & { width: number; height: number };
  startedAt: number;
  endedAt: number;
};
export type FrameImage = { transferId: string; byteLength: string; mediaType: string; sha256: string; name?: string };
export type Frame = {
  /** Version 1: points from the captured viewport's top-left; scale is PNG pixels per point. */
  formatVersion?: 1;
  coordinateSpace?: "viewport-points";
  presentationRevision?: number;
  conversationRef?: string;
  /** Ready-to-view PNG, base64 encoded, with the same dimensions as image. */
  markedPreview?: string;

  frameId: string;
  contextKey: string;
  url?: string;
  openedAt: number;
  updatedAt: number;
  viewport: Viewport;
  strokes: Stroke[];
  image: FrameImage;
};
export type Assignment = { id: string; generation: number };
export type AnnotationOrigin = {
  windowRef: string;
  windowAssignment: Assignment | null;
  paneRef?: string;
  paneAssignment?: Assignment | null;
};
export type HistoricalOrigin = { windowId: string | null; paneId: string | null };
export type JournalSource = HistoricalOrigin & { sourceId: string };
type Source = { sourceEpoch: string; sourceSequence: string; sourceEventId: string };
type PaneOrigin = AnnotationOrigin & { paneRef: string; paneAssignment: Assignment | null };
type WindowOrigin = Omit<AnnotationOrigin, "paneRef" | "paneAssignment">;
type FrameCommit = Source & { entryId: string; kind: "frame_commit"; frame: Frame };
type LiveDelta = Source & {
  formatVersion?: 1; coordinateSpace?: "viewport-points"; presentationRevision?: number; conversationRef?: string;
  entryId: string; kind: "live_delta"; frameId: string; viewport: Viewport; strokes: Stroke[]; sourceTimestamp: string;
};
type SourceGap = Source & {
  kind: "source_gap"; lostFromSequence: string; lostThroughSequence: string;
  reason: "source_retention_overflow" | "source_record_rejected";
};
export type AnnotationRecord =
  | ((FrameCommit | LiveDelta) & { source: PaneOrigin })
  | (SourceGap & { source: WindowOrigin });
export type DeliveredRecord = (FrameCommit | LiveDelta | SourceGap) & { source: JournalSource };
type StoredFrame = Omit<Frame, "image"> & { image: Omit<FrameImage, "transferId"> };
export type StoredRecord = Exclude<AnnotationRecord, { kind: "frame_commit" }> |
  (Omit<FrameCommit, "frame"> & { source: PaneOrigin; frame: StoredFrame });

export class JournalError extends Error {
  constructor(readonly code: string, readonly detail?: Record<string, string>) { super(code); }
}

function isFramePng(image: Buffer): boolean {
  if (image.length < 24 || image.length > ANNOTATION_MAX_IMAGE_BYTES ||
      !image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      image.toString("ascii", 12, 16) !== "IHDR") return false;
  const width = image.readUInt32BE(16);
  const height = image.readUInt32BE(20);
  return width > 0 && height > 0 && width <= 16_384 && height <= 16_384 && width * height <= 33_554_432;
}

export function sequence(text: string, allowZero = false): bigint {
  if (typeof text !== "string" || !/^(0|[1-9]\d*)$/.test(text) ||
      (!allowZero && text === "0") || BigInt(text) > 9223372036854775807n) {
    throw new JournalError("annotation_cursor_invalid");
  }
  return BigInt(text);
}

export function digest(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function canonicalRecord(record: AnnotationRecord, image?: Buffer) {
  let stored: StoredRecord = record;
  if (record.kind === "frame_commit") {
    if (!image || !isFramePng(image) || record.frame.image.byteLength !== String(image.length) ||
        record.frame.image.sha256 !== digest(image) || record.frame.image.mediaType !== "image/png") {
      throw new JournalError("annotation_context_image_invalid");
    }
    const { transferId: _hop, ...descriptor } = record.frame.image;
    stored = { ...record, frame: { ...record.frame, image: descriptor } };
  }
  const canonical = canonicalJson(stored as Parameters<typeof canonicalJson>[0]);
  const canonicalLength = Buffer.byteLength(canonical);
  if (canonicalLength + (image?.length ?? 0) > ANNOTATION_MAX_RECORD_BYTES) {
    throw new JournalError("annotation_record_too_large");
  }
  return { stored, canonical, canonicalDigest: digest(canonical), canonicalLength };
}

export function recordForDelivery(record: StoredRecord, source: JournalSource): DeliveredRecord {
  if (record.kind !== "frame_commit") return { ...record, source };
  return { ...record, source, frame: { ...record.frame, image: { ...record.frame.image, transferId: randomUUID() } } };
}
