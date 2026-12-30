import { createHash, randomUUID } from "node:crypto";
import type { NotesAsset, NotesGot, NotesReceipt, NotesRevision } from "@surf-ace/protocol/outbound";
import type { AnnotationSource, CompletedAnnotationFrame } from "../annotations/outbox.js";

export type LocalNote = {
  sourceKey: string;
  fingerprint?: string;
  fleetId: string | null;
  revision: NotesRevision;
  assets: Record<string, string>;
  requestId?: string;
  saveReceipt?: NotesReceipt;
  sendReceipt?: NotesReceipt;
  history?: Pick<NotesGot, "requests" | "replies">;
  failure?: string;
};
export type NoteMigration = { frame: CompletedAnnotationFrame; source: AnnotationSource; origin: Record<string, unknown> };
export type NotesOutbox = { records: LocalNote[] };
export const emptyNotes = (): NotesOutbox => ({ records: [] });

/** The local transaction retains the exact bytes and identities, independently of windows and journal staging. */
export function saveNote(outbox: NotesOutbox, frame: CompletedAnnotationFrame, source: AnnotationSource,
  origin: Record<string, unknown>, send = false): LocalNote {
  const sourceKey = `${source.windowRef}/${source.paneRef}/${frame.frameId}`;
  const fingerprint = createHash("sha256").update(JSON.stringify({
    entryId: frame.entryId, presentationRevision: frame.presentationRevision, viewport: frame.viewport,
    strokes: frame.strokes, image: frame.image, markedPreview: frame.markedPreview,
    notesContext: frame.notesContext, contextKey: frame.contextKey, url: frame.url, conversationRef: frame.conversationRef,
  })).digest("hex");
  const previous = outbox.records.findLast(record => record.sourceKey === sourceKey ||
    record.revision.views.some(view => view.origin.frameId === frame.frameId));
  let note = outbox.records.find(record => record.fingerprint === fingerprint &&
    (record.sourceKey === sourceKey || record.revision.views.some(view => view.origin.frameId === frame.frameId)));
  if (!note) {
    if (!frame.markedPreview) throw new Error("The saved drawing needs its marked preview before Notes migration");
    const assets: Record<string, string> = {};
    const asset = (base64: string): NotesAsset => {
      const bytes = Buffer.from(base64, "base64");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      assets[sha256] = base64;
      return { sha256, byteLength: String(bytes.length), mediaType: "image/png" };
    };
    note = { sourceKey, fingerprint, fleetId: previous?.fleetId ?? source.fleetId, assets, revision: {
      noteId: previous?.revision.noteId ?? randomUUID(), revisionId: randomUUID(), parentRevisionId: previous?.revision.revisionId ?? null, savedAt: frame.updatedAt,
      views: [{ viewId: randomUUID(), formatVersion: 1, coordinateSpace: "viewport-points",
        viewport: frame.viewport, presentationRevision: frame.presentationRevision,
        cleanImage: asset(frame.image), markedPreview: asset(frame.markedPreview), strokes: frame.strokes,
        origin: { ...origin, windowRef: source.windowRef, paneRef: source.paneRef, entryId: frame.entryId,
          frameId: frame.frameId, windowAssignment: source.windowAssignment, paneAssignment: source.paneAssignment },
        context: { ...frame.notesContext, contextKey: frame.contextKey, url: frame.url, openedAt: frame.openedAt },
        conversationRef: frame.conversationRef }],
    } };
    outbox.records.push(note);
  }
  if (send) note.requestId ??= randomUUID();
  return note;
}

export function noteStatus(note: LocalNote): string {
  if (note.failure) return `Saved on device · ${note.failure} · Retry`;
  const request = note.history?.requests.find(request => request.requestId === note.requestId);
  if (request?.status === "answered") return "Answered";
  if (request?.status === "accepted") return "Accepted by agent";
  if (note.sendReceipt) return request?.unassigned ? "Sent · Unassigned" : "Sent · Waiting for agent";
  if (note.saveReceipt) return note.requestId ? "Saved in fleet · Send pending" : "Saved in fleet";
  return note.requestId ? "Saved on device · Send pending" : "Saved on device · Fleet sync pending";
}
