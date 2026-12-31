import { createHash, randomUUID } from "node:crypto";
import type { NotesAsset, NotesGot, NotesJournalSource, NotesReceipt, NotesRevision } from "@surf-ace/protocol/outbound";
import type { AnnotationSource, CompletedAnnotationFrame } from "../annotations/outbox.js";

export type LocalNote = {
  localId?: string;
  composerDraftId?: string;
  migration?: NoteMigration;
  remoteVerified?: boolean;
  originalRevision?: NotesRevision;
  savePrepared?: boolean;
  saveJournalSource?: NotesJournalSource;
  journalLinked?: boolean;
  sourceKey: string;
  fingerprint?: string;
  fleetId: string | null;
  revision: NotesRevision;
  assets: Record<string, string>;
  requestId?: string;
  requestViewId?: string | null;
  saveReceipt?: NotesReceipt;
  sendReceipt?: NotesReceipt;
  history?: Pick<NotesGot, "requests" | "replies">;
  failure?: string;
};
export type NoteMigration = { frame: CompletedAnnotationFrame; source: AnnotationSource; origin: Record<string, unknown> };
export type NotesOutbox = { records: LocalNote[] };
export const emptyNotes = (): NotesOutbox => ({ records: [] });

export function noteFingerprint(frame: CompletedAnnotationFrame): string {
return createHash("sha256").update(JSON.stringify({
    entryId: frame.entryId, presentationRevision: frame.presentationRevision, viewport: frame.viewport,
    strokes: frame.strokes, image: frame.image, markedPreview: frame.markedPreview,
    notesContext: frame.notesContext, contextKey: frame.contextKey, url: frame.url, conversationRef: frame.conversationRef,
  })).digest("hex");
}

/** The local transaction retains the exact bytes and identities, independently of windows and journal staging. */
export function saveNote(outbox: NotesOutbox, frame: CompletedAnnotationFrame, source: AnnotationSource,
  origin: Record<string, unknown>, send = false, text?: string): LocalNote {
  const sourceKey = `${source.windowRef}/${source.paneRef}/${frame.frameId}`;
  const fingerprint = text === undefined ? noteFingerprint(frame) : createHash("sha256").update(noteFingerprint(frame)).update(text).digest("hex");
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
    note = { localId: randomUUID(), savePrepared: false, sourceKey, fingerprint, fleetId: previous?.fleetId ?? source.fleetId, assets, revision: {
      noteId: previous?.revision.noteId ?? randomUUID(), revisionId: randomUUID(), parentRevisionId: previous?.revision.revisionId ?? null, savedAt: frame.updatedAt,
      ...(text === undefined ? {} : { text }),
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
  if (note.saveReceipt || note.remoteVerified) return note.requestId ? "Saved in fleet · Send pending" : "Saved in fleet";
  return note.requestId ? "Saved on device · Send pending" : "Saved on device · Fleet sync pending";
}

/** Build a local import without rendering or relabeling any historical material. */
export function stageLegacyNote(outbox: NotesOutbox, migration: NoteMigration, send = false): LocalNote {
  const { frame, source, origin } = migration;
  const event = typeof origin.sourceEventId === "string" ? origin.sourceEventId : undefined;
  const key = `${source.windowRef}/${source.paneRef}/${event ? event + "/" : ""}${frame.frameId}`;
  let note = outbox.records.findLast(note => event ? note.migration?.origin.sourceEventId === event ||
    note.revision.views.some(view => view.origin.sourceEventId === event) : note.sourceKey === key);
  if (!note) {
    const assets: Record<string, string> = {};
    const asset = (encoded: string): NotesAsset => {
      const bytes = Buffer.from(encoded, "base64");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      assets[sha256] = encoded;
      return { sha256, byteLength: String(bytes.length), mediaType: "image/png" };
    };
    const cleanImage = asset(frame.image);
    const id = randomUUID();
    const revision: NotesRevision = { noteId: id, revisionId: id, parentRevisionId: null, savedAt: frame.updatedAt,
      views: [], legacy: { record: { ...origin, kind: "frame_commit", entryId: frame.entryId,
        source: structuredClone(source), frame: { ...frame, image: cleanImage }, localOriginal: structuredClone(frame) },
        cleanImage, windowId: source.windowAssignment?.id ?? null, paneId: source.paneAssignment?.id ?? null, ...(typeof origin.installationId === "string" ? { installationId: origin.installationId } : {}),
        ...(frame.conversationRef ? { conversationRef: frame.conversationRef } : {}) } };
    if (frame.formatVersion === 1 && frame.coordinateSpace === "viewport-points" && frame.markedPreview) {
      revision.views = [{ viewId: frame.frameId, formatVersion: 1, coordinateSpace: "viewport-points",
        viewport: structuredClone(frame.viewport), presentationRevision: frame.presentationRevision,
        cleanImage, markedPreview: asset(frame.markedPreview), strokes: structuredClone(frame.strokes),
        origin: { ...origin, entryId: frame.entryId, frameId: frame.frameId, windowRef: source.windowRef, paneRef: source.paneRef },
        context: { ...frame.notesContext, contextKey: frame.contextKey, url: frame.url, openedAt: frame.openedAt },
        ...(frame.conversationRef ? { conversationRef: frame.conversationRef } : {}) }];
    }
    note = { localId: randomUUID(), savePrepared: false, sourceKey: key, fleetId: source.fleetId, revision, assets, migration: structuredClone(migration) };
    outbox.records.push(note);
  }
  if (send) note.requestId ??= randomUUID();
  return note;
}
