import { createHash, randomUUID } from "node:crypto";
import { canonicalJson } from "@surf-ace/protocol";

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
  frameId: string;
  contextKey: string;
  url?: string;
  openedAt: number;
  updatedAt: number;
  viewport: Viewport;
  strokes: Stroke[];
  image: FrameImage;
};
type Source = { sourceEpoch: string; windowId: string; sourceSequence: string; sourceEventId: string };
type Origin = { paneId: string; entryId: string };
export type AnnotationRecord = Source & (
  | (Origin & { kind: "frame_commit"; frame: Frame })
  | (Origin & { kind: "live_delta"; frameId: string; viewport: Viewport; strokes: Stroke[]; sourceTimestamp: string })
  | { kind: "source_gap"; lostFromSequence: string; lostThroughSequence: string;
      reason: "source_retention_overflow" | "source_record_rejected" }
);
export type StoredRecord = Exclude<AnnotationRecord, { kind: "frame_commit" }> |
  (Source & Origin & { kind: "frame_commit"; frame: Omit<Frame, "image"> & { image: Omit<FrameImage, "transferId"> } });

export class JournalError extends Error {
  constructor(readonly code: string) { super(code); }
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
    if (!image || record.frame.image.byteLength !== String(image.length) ||
        record.frame.image.sha256 !== digest(image) || record.frame.image.mediaType !== "image/png") {
      throw new JournalError("annotation_context_image_invalid");
    }
    const { transferId: _hop, ...descriptor } = record.frame.image;
    stored = { ...record, frame: { ...record.frame, image: descriptor } };
  }
  const canonical = canonicalJson(stored as Parameters<typeof canonicalJson>[0]);
  return { stored, canonicalDigest: digest(canonical), canonicalLength: Buffer.byteLength(canonical) };
}

export function recordForDelivery(record: StoredRecord): AnnotationRecord {
  if (record.kind !== "frame_commit") return record;
  return { ...record, frame: { ...record.frame, image: { ...record.frame.image, transferId: randomUUID() } } };
}
