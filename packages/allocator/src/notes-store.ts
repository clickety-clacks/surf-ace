import { createHash } from 'node:crypto';
import {
  canonicalJson, legacyNoteId, type CanonicalJson, type NotesAsset, type NotesFilter, type NotesReceipt,
  type NotesAcceptance, type NotesReply, type NotesRequest, type NotesRevision, type NotesSummary,
} from '@surf-ace/protocol/outbound';
import type { FleetStore, PostgresQuery } from './outbound-store.js';
import type { HistoricalOrigin, StoredRecord } from './annotations/records.js';
import { FleetError } from './outbound-wire.js';

type NoteRow = { note_id: string; latest_revision_id: string; created_at: string; updated_at: string; closed_at: string | null };
type RequestRow = {
  request_id: string; note_id: string; revision_id: string; view_id: string | null;
  conversation_ref: string | null; unassigned: boolean; created_at: string;
  responder_id: string | null; accepted_at: string | null; answered: boolean;
  acceptance_id: string | null; accepting_conversation_ref: string | null;
};
type ReceiptRow = { digest: string; committed_at: string; sequence: string; applied: boolean };
export type NotesUpload = { asset: NotesAsset; bytes: Buffer };
export type SendWrite = { requestId: string; noteId: string; revisionId: string; viewId: string | null };
export type ReplyWrite = { replyId: string; requestId: string; responderId: string; acceptanceId?: string; text: string };
export type RequeueWrite = { retirementId: string; requestId: string; responderId: string;
  acceptanceId: string; acceptingConversationRef: string; retired: true };
const conflict = () => new FleetError('notes_conflict', 'The permanent ID already identifies different work');
const missing = () => new FleetError('notes_not_found', 'The saved note, revision, request or asset was not found');
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value as CanonicalJson)).digest('hex');

function summary(row: NoteRow): NotesSummary {
  return { noteId: row.note_id, latestRevisionId: row.latest_revision_id,
    state: row.closed_at === null ? 'open' : 'closed', createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at), closedAt: row.closed_at === null ? null : Number(row.closed_at) };
}
function request(row: RequestRow): NotesRequest {
  return { requestId: row.request_id, noteId: row.note_id, revisionId: row.revision_id,
    viewId: row.view_id, conversationRef: row.conversation_ref, unassigned: row.unassigned,
    status: row.answered ? 'answered' : row.responder_id === null ? 'pending' : 'accepted',
    createdAt: Number(row.created_at), responderId: row.responder_id,
    acceptedAt: row.accepted_at === null ? null : Number(row.accepted_at),
    acceptanceId: row.acceptance_id, acceptingConversationRef: row.accepting_conversation_ref };
}
function matches(value: NotesRequest, filter: NotesFilter): boolean {
  return (filter.status === undefined || (filter.status === 'outstanding' ? value.status !== 'answered' : value.status === filter.status)) &&
    (filter.unassigned === undefined || value.unassigned === filter.unassigned) &&
    (filter.conversationRef === undefined || value.conversationRef === filter.conversationRef) &&
    (filter.responderId === undefined || value.responderId === filter.responderId);
}

/** All writes use the same serial, witnessed transaction authority as fleet membership. */
export class NotesStore {
  constructor(private readonly fleet: FleetStore) {}
  private get fleetId() { return this.fleet.fleetId; }

  private async head(db: PostgresQuery): Promise<void> {
    await db.query('INSERT INTO notes_heads(fleet_id) VALUES($1) ON CONFLICT DO NOTHING', [this.fleetId]);
  }
  private async sequence(db: PostgresQuery): Promise<string> {
    const { rows } = await db.query<{ sequence: string }>(
      'UPDATE notes_heads SET sequence=sequence+1 WHERE fleet_id=$1 RETURNING sequence', [this.fleetId]);
    return rows[0].sequence;
  }
  private async changed(db: PostgresQuery, noteId: string, sequence: string): Promise<void> {
    await db.query(`UPDATE notes_heads SET feed_floor=GREATEST(feed_floor,COALESCE(
      (SELECT sequence FROM notes_changes WHERE fleet_id=$1 AND note_id=$2),0)) WHERE fleet_id=$1`, [this.fleetId, noteId]);
    await db.query(`INSERT INTO notes_changes(fleet_id,note_id,sequence) VALUES($1,$2,$3)
      ON CONFLICT(fleet_id,note_id) DO UPDATE SET sequence=EXCLUDED.sequence`, [this.fleetId, noteId, sequence]);
  }

  /** Only explicitly closed notes expire. No journal/reader state participates. */
  async prune(): Promise<boolean> {
    // Avoid a write/continuity transition on every read when nothing has expired.
    const due = await this.fleet.read(async db => (await db.query(`SELECT 1 FROM notes WHERE fleet_id=$1
      AND closed_at <= floor(extract(epoch FROM clock_timestamp() - interval '30 days')*1000) LIMIT 1`, [this.fleetId])).rows.length > 0);
    if (!due) return false;
    return this.fleet.write(async db => {
      await this.head(db);
      const removed = await db.query(`DELETE FROM notes WHERE fleet_id=$1
        AND closed_at <= floor(extract(epoch FROM clock_timestamp() - interval '30 days')*1000) RETURNING note_id`, [this.fleetId]);
      if (!removed.rows.length) return false;
      const sequence = await this.sequence(db);
      await db.query('UPDATE notes_heads SET feed_floor=$2 WHERE fleet_id=$1', [this.fleetId, sequence]);
      await db.query(`DELETE FROM notes_blobs b WHERE b.fleet_id=$1 AND NOT EXISTS
        (SELECT 1 FROM notes_revision_blobs r WHERE r.fleet_id=b.fleet_id AND r.sha256=b.sha256)`, [this.fleetId]);
      return true;
    });
  }

  private async write(operation: string, entityId: string, content: unknown,
    apply: (db: PostgresQuery, now: number) => Promise<string | { noteId?: string; applied: boolean }>): Promise<NotesReceipt> {
    await this.prune();
    const hash = digest(content);
    return this.fleet.write(async db => {
      await this.head(db);
      const prior = (await db.query<ReceiptRow>(`SELECT digest,committed_at,sequence,applied FROM notes_receipts
        WHERE fleet_id=$1 AND operation=$2 AND entity_id=$3`, [this.fleetId, operation, entityId])).rows[0];
      if (prior) {
        if (prior.digest !== hash) throw conflict();
        return { operation, entityId, committedAt: Number(prior.committed_at), sequence: prior.sequence, duplicate: true,
          ...(operation === 'requeue' ? { applied: prior.applied } : {}) };
      }
      const now = Number((await db.query<{ now: string }>('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now')).rows[0].now);
      const result = await apply(db, now);
      const noteId = typeof result === 'string' ? result : result.noteId;
      const applied = typeof result === 'string' || result.applied;
      const sequence = applied ? await this.sequence(db) :
        (await db.query<{ sequence: string }>('SELECT sequence FROM notes_heads WHERE fleet_id=$1', [this.fleetId])).rows[0].sequence;
      if (applied && noteId !== undefined) {
        await db.query('UPDATE notes SET updated_at=GREATEST(updated_at,$3) WHERE fleet_id=$1 AND note_id=$2', [this.fleetId, noteId, now]);
        await this.changed(db, noteId, sequence);
      }
      await db.query(`INSERT INTO notes_receipts(fleet_id,operation,entity_id,digest,committed_at,sequence,applied)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [this.fleetId, operation, entityId, hash, now, sequence, applied]);
      return { operation, entityId, committedAt: now, sequence, duplicate: false,
        ...(operation === 'requeue' ? { applied } : {}) };
    });
  }

  /** Run inside the journal's own transaction, before it can compact this payload. */
  async preserveLegacy(db: PostgresQuery, installationId: string, sourceId: string,
    original: StoredRecord, image: Buffer | undefined, origin: HistoricalOrigin, committedAt: number): Promise<void> {
    if (original.kind !== 'frame_commit' || !image) return;
    const noteId = legacyNoteId(installationId, original.sourceEpoch, original.sourceEventId);
    // A late journal retry cannot resurrect an explicitly closed, expired note.
    const previous = await db.query<{ digest: string }>('SELECT digest FROM notes_receipts WHERE fleet_id=$1 AND operation=$2 AND entity_id=$3',
      [this.fleetId, 'save', noteId]);
    const { frame } = original;
    const cleanImage: NotesAsset = { sha256: frame.image.sha256, byteLength: frame.image.byteLength, mediaType: frame.image.mediaType };
    const uploads: NotesUpload[] = [{ asset: cleanImage, bytes: image }];
    const views: NotesRevision['views'] = [];
    // Older records remain readable verbatim. Only declare point geometry when
    // the original actually declared it; never guess units or fabricate pixels.
    if (frame.formatVersion === 1 && frame.coordinateSpace === 'viewport-points' &&
        frame.presentationRevision !== undefined && frame.markedPreview) {
      const marked = Buffer.from(frame.markedPreview, 'base64');
      const markedPreview = { sha256: createHash('sha256').update(marked).digest('hex'), byteLength: String(marked.length), mediaType: 'image/png' };
      uploads.push({ asset: markedPreview, bytes: marked });
      views.push({ viewId: frame.frameId, formatVersion: 1, coordinateSpace: 'viewport-points',
        viewport: frame.viewport, presentationRevision: frame.presentationRevision, cleanImage, markedPreview, strokes: frame.strokes,
        origin: { installationId, windowId: origin.windowId, paneId: origin.paneId, entryId: original.entryId, source: original.source },
        context: { contextKey: frame.contextKey, ...(frame.url === undefined ? {} : { url: frame.url }) },
        ...(frame.conversationRef === undefined ? {} : { conversationRef: frame.conversationRef }) });
    }
    const revision: NotesRevision = { noteId, revisionId: noteId, parentRevisionId: null, savedAt: frame.updatedAt, views,
      legacy: { record: original as unknown as Record<string, unknown>, installationId, sourceId,
        windowId: origin.windowId, paneId: origin.paneId, committedAt, cleanImage,
        ...(frame.conversationRef === undefined ? {} : { conversationRef: frame.conversationRef }) } };
    if (previous.rows.length) {
      if (previous.rows[0].digest !== digest(revision)) throw conflict();
      return;
    }
    await this.head(db);
    for (const { asset, bytes } of uploads) await db.query('INSERT INTO notes_blobs(fleet_id,sha256,bytes) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [this.fleetId, asset.sha256, bytes]);
    await db.query('INSERT INTO notes(fleet_id,note_id,latest_revision_id,created_at,updated_at) VALUES($1,$2,$2,$3,$3)', [this.fleetId, noteId, committedAt]);
    await db.query('INSERT INTO notes_revisions(fleet_id,revision_id,note_id,content) VALUES($1,$2,$2,$3)', [this.fleetId, noteId, revision]);
    for (const { asset } of uploads) await db.query('INSERT INTO notes_revision_blobs(fleet_id,revision_id,sha256) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [this.fleetId, noteId, asset.sha256]);
    const sequence = await this.sequence(db);
    await this.changed(db, noteId, sequence);
    await db.query(`INSERT INTO notes_receipts(fleet_id,operation,entity_id,digest,committed_at,sequence) VALUES($1,'save',$2,$3,$4,$5)`,
      [this.fleetId, noteId, digest(revision), committedAt, sequence]);
  }

  /** Preserve every still-retained completed frame before normal journal maintenance. */
  async backfillLegacy(): Promise<void> {
    let after = '0';
    while (true) {
      const candidate = await this.fleet.read(async db => {
        const row = (await db.query<{ sequence: string; installation_id: string; source_epoch: string; source_event_id: string }>(
          `SELECT p.sequence,r.installation_id,r.source_epoch,r.source_event_id FROM annotation_payloads p
           JOIN annotation_receipts r USING(fleet_id,sequence) WHERE p.fleet_id=$1 AND p.sequence>$2
           AND p.record->>'kind'='frame_commit' ORDER BY p.sequence LIMIT 1`, [this.fleetId, after])).rows[0];
        if (!row) return;
        const id = legacyNoteId(row.installation_id, row.source_epoch, row.source_event_id);
        const prior = await db.query("SELECT 1 FROM notes_receipts WHERE fleet_id=$1 AND operation='save' AND entity_id=$2", [this.fleetId, id]);
        return { sequence: row.sequence, missing: !prior.rows.length };
      });
      if (!candidate) return;
      after = candidate.sequence;
      if (!candidate.missing) continue;
      // One image at a time, and commit progress before loading the next. A
      // restart resumes by permanent identity without buffering the journal.
      await this.fleet.write(async db => {
        const row = (await db.query<{ installation_id: string; source_id: string; record: StoredRecord; image: Buffer | null;
          window_id: string | null; pane_id: string | null; committed_at: Date }>(
          `SELECT r.installation_id,r.source_id,r.committed_at,p.record,p.image,p.window_id,p.pane_id
           FROM annotation_payloads p JOIN annotation_receipts r USING(fleet_id,sequence)
           WHERE p.fleet_id=$1 AND p.sequence=$2`, [this.fleetId, after])).rows[0];
        if (row) await this.preserveLegacy(db, row.installation_id, row.source_id, row.record, row.image ?? undefined,
          { windowId: row.window_id, paneId: row.pane_id }, row.committed_at.getTime());
      });
    }
  }

  save(revision: NotesRevision, uploads: NotesUpload[]): Promise<NotesReceipt> {
    return this.write('save', revision.revisionId, revision, async (db, now) => {
      if (revision.parentRevisionId !== null) {
        const parent = await db.query('SELECT 1 FROM notes_revisions WHERE fleet_id=$1 AND revision_id=$2 AND note_id=$3',
          [this.fleetId, revision.parentRevisionId, revision.noteId]);
        if (!parent.rows.length) throw missing();
      } else if ((await db.query('SELECT 1 FROM notes WHERE fleet_id=$1 AND note_id=$2', [this.fleetId, revision.noteId])).rows.length) {
        throw new FleetError('notes_parent_required', 'An edit identifies its saved parent revision');
      }
      const assets = revision.views.flatMap(view => [view.cleanImage, view.markedPreview]);
      if (revision.legacy) assets.push(revision.legacy.cleanImage);
      for (const asset of assets) {
        const upload = uploads.find(value => value.asset.sha256 === asset.sha256);
        if (upload) {
          if (String(upload.bytes.length) !== asset.byteLength || createHash('sha256').update(upload.bytes).digest('hex') !== asset.sha256) {
            throw new FleetError('invalid_transfer', 'Saved image bytes do not match their asset reference');
          }
          await db.query('INSERT INTO notes_blobs(fleet_id,sha256,bytes) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
            [this.fleetId, asset.sha256, upload.bytes]);
        }
        const stored = (await db.query<{ length: string }>('SELECT octet_length(bytes)::text AS length FROM notes_blobs WHERE fleet_id=$1 AND sha256=$2',
          [this.fleetId, asset.sha256])).rows[0];
        if (!stored || stored.length !== asset.byteLength) throw new FleetError('notes_asset_missing', 'Upload the referenced image before committing the revision');
      }
      await db.query(`INSERT INTO notes(fleet_id,note_id,latest_revision_id,created_at,updated_at) VALUES($1,$2,$3,$4,$4)
        ON CONFLICT(fleet_id,note_id) DO UPDATE SET latest_revision_id=EXCLUDED.latest_revision_id,updated_at=EXCLUDED.updated_at`,
        [this.fleetId, revision.noteId, revision.revisionId, now]);
      await db.query(`INSERT INTO notes_revisions(fleet_id,revision_id,note_id,parent_revision_id,content) VALUES($1,$2,$3,$4,$5)`,
        [this.fleetId, revision.revisionId, revision.noteId, revision.parentRevisionId, revision]);
      for (const asset of assets) await db.query(`INSERT INTO notes_revision_blobs(fleet_id,revision_id,sha256)
        VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, [this.fleetId, revision.revisionId, asset.sha256]);
      return revision.noteId;
    });
  }

  private async revision(db: PostgresQuery, noteId: string, revisionId: string): Promise<NotesRevision> {
    const row = (await db.query<{ content: NotesRevision }>('SELECT content FROM notes_revisions WHERE fleet_id=$1 AND note_id=$2 AND revision_id=$3',
      [this.fleetId, noteId, revisionId])).rows[0];
    if (!row) throw missing();
    return row.content;
  }
  send(value: SendWrite): Promise<NotesReceipt> {
    return this.write('send', value.requestId, value, async (db, now) => {
      const revision = await this.revision(db, value.noteId, value.revisionId);
      const view = revision.views.find(view => view.viewId === value.viewId);
      if ((value.viewId === null && revision.views.length) || (value.viewId !== null && !view)) throw missing();
      const conversation = view?.conversationRef ?? revision.legacy?.conversationRef ?? null;
      await db.query(`INSERT INTO notes_requests(fleet_id,request_id,note_id,revision_id,view_id,conversation_ref,unassigned,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [this.fleetId, value.requestId, value.noteId, value.revisionId, value.viewId, conversation, conversation === null, now]);
      return value.noteId;
    });
  }
  private async requested(db: PostgresQuery, requestId: string): Promise<RequestRow> {
    const row = (await db.query<RequestRow>('SELECT * FROM notes_requests WHERE fleet_id=$1 AND request_id=$2', [this.fleetId, requestId])).rows[0];
    if (!row) throw missing();
    return row;
  }
  async accept(requestId: string, responderId: string, acceptanceId?: string, acceptingConversationRef?: string): Promise<NotesReceipt> {
    if (acceptingConversationRef !== undefined && !acceptanceId) {
      throw new FleetError('notes_acceptance_required', 'An accepting conversation requires a permanent acceptance ID');
    }
    const value = { requestId, responderId,
      ...(acceptanceId === undefined ? {} : { acceptanceId }),
      ...(acceptingConversationRef === undefined ? {} : { acceptingConversationRef }) };
    return this.write('accept', acceptanceId ?? requestId, value, async (db, now) => {
      const row = await this.requested(db, requestId);
      if (row.responder_id !== null || row.answered) throw conflict();
      if (acceptanceId === undefined && (await db.query(`SELECT 1 FROM notes_acceptances
        WHERE fleet_id=$1 AND request_id=$2 AND retired_at IS NOT NULL`, [this.fleetId, requestId])).rows.length) {
        throw new FleetError('notes_acceptance_required', 'A released request requires a fresh permanent acceptance ID');
      }
      await db.query(`UPDATE notes_requests SET responder_id=$3,accepted_at=$4,acceptance_id=$5,accepting_conversation_ref=$6
        WHERE fleet_id=$1 AND request_id=$2`, [this.fleetId, requestId, responderId, now, acceptanceId ?? null, acceptingConversationRef ?? null]);
      await db.query(`INSERT INTO notes_acceptances(fleet_id,request_id,acceptance_id,responder_id,accepting_conversation_ref,accepted_at)
        VALUES($1,$2,$3,$4,$5,$6)`, [this.fleetId, requestId, acceptanceId ?? '', responderId, acceptingConversationRef ?? null, now]);
      return row.note_id;
    });
  }
  async requeue(value: RequeueWrite): Promise<NotesReceipt> {
    if (!value.acceptanceId) throw new FleetError('notes_acceptance_required', 'Retirement requires an explicit permanent acceptance ID');
    return this.write('requeue', value.retirementId, value, async (db, now) => {
      const row = (await db.query<RequestRow>('SELECT * FROM notes_requests WHERE fleet_id=$1 AND request_id=$2', [this.fleetId, value.requestId])).rows[0];
      if (!row || row.answered || row.acceptance_id === null || row.responder_id !== value.responderId || row.acceptance_id !== value.acceptanceId ||
          row.accepting_conversation_ref !== value.acceptingConversationRef) return { applied: false };
      await db.query(`UPDATE notes_requests SET responder_id=NULL,accepted_at=NULL,acceptance_id=NULL,
        accepting_conversation_ref=NULL,unassigned=true WHERE fleet_id=$1 AND request_id=$2`, [this.fleetId, value.requestId]);
      await db.query(`UPDATE notes_acceptances SET retired_at=COALESCE(retired_at,$4)
        WHERE fleet_id=$1 AND request_id=$2 AND acceptance_id=$3`, [this.fleetId, value.requestId, value.acceptanceId ?? '', now]);
      return { noteId: row.note_id, applied: true };
    });
  }
  reply(value: ReplyWrite): Promise<NotesReceipt> {
    return this.write('reply', value.replyId, value, async (db, now) => {
      const row = await this.requested(db, value.requestId);
      if (row.responder_id !== value.responderId || row.acceptance_id !== (value.acceptanceId ?? null)) throw new FleetError('notes_not_accepted', 'Accept this request before replying as its responder');
      await db.query(`INSERT INTO notes_replies(fleet_id,reply_id,request_id,responder_id,text,created_at,acceptance_id) VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [this.fleetId, value.replyId, value.requestId, value.responderId, value.text, now, value.acceptanceId ?? null]);
      await db.query('UPDATE notes_requests SET answered=true WHERE fleet_id=$1 AND request_id=$2', [this.fleetId, value.requestId]);
      return row.note_id;
    });
  }
  close(operationId: string, noteId: string): Promise<NotesReceipt> {
    return this.write('close', operationId, { operationId, noteId }, async (db, now) => {
      const rows = (await db.query('UPDATE notes SET closed_at=COALESCE(closed_at,$3),updated_at=$3 WHERE fleet_id=$1 AND note_id=$2 RETURNING note_id',
        [this.fleetId, noteId, now])).rows;
      if (!rows.length) throw missing();
      return noteId;
    });
  }
  unassign(requestId: string): Promise<NotesReceipt> {
    return this.write('unassign', requestId, { requestId }, async db => {
      const row = await this.requested(db, requestId);
      await db.query('UPDATE notes_requests SET unassigned=true WHERE fleet_id=$1 AND request_id=$2', [this.fleetId, requestId]);
      return row.note_id;
    });
  }

  async list(filter: NotesFilter = {}): Promise<{ notes: NotesSummary[]; requests: NotesRequest[] }> {
    return this.fleet.read(async db => {
      let notes = (await db.query<NoteRow>('SELECT * FROM notes WHERE fleet_id=$1 ORDER BY created_at,note_id', [this.fleetId])).rows.map(summary);
      if (filter.state) notes = notes.filter(note => note.state === filter.state);
      let requests = (await db.query<RequestRow>('SELECT * FROM notes_requests WHERE fleet_id=$1 ORDER BY created_at,request_id', [this.fleetId])).rows.map(request).filter(value => matches(value, filter));
      const selected = new Set(notes.map(note => note.noteId));
      requests = requests.filter(value => selected.has(value.noteId));
      if (filter.status !== undefined || filter.unassigned !== undefined || filter.conversationRef !== undefined || filter.responderId !== undefined) {
        const ids = new Set(requests.map(value => value.noteId));
        notes = notes.filter(value => ids.has(value.noteId));
      }
      return { notes, requests };
    });
  }
  async get(noteId: string, revisionId?: string) {
    return this.fleet.read(async db => {
      const row = (await db.query<NoteRow>('SELECT * FROM notes WHERE fleet_id=$1 AND note_id=$2', [this.fleetId, noteId])).rows[0];
      if (!row) throw missing();
      const revisions = revisionId ? [await this.revision(db, noteId, revisionId)] :
        (await db.query<{ content: NotesRevision }>('SELECT content FROM notes_revisions WHERE fleet_id=$1 AND note_id=$2 ORDER BY revision_id', [this.fleetId, noteId])).rows.map(row => row.content);
      const requests = (await db.query<RequestRow>('SELECT * FROM notes_requests WHERE fleet_id=$1 AND note_id=$2 ORDER BY created_at,request_id', [this.fleetId, noteId])).rows.map(request);
      const replies = (await db.query<{ reply_id: string; request_id: string; responder_id: string; text: string; created_at: string; revision_id: string; acceptance_id: string | null }>(
        `SELECT r.*,q.revision_id FROM notes_replies r JOIN notes_requests q USING(fleet_id,request_id)
          WHERE r.fleet_id=$1 AND q.note_id=$2 ORDER BY r.created_at,r.reply_id`, [this.fleetId, noteId])).rows.map((row): NotesReply =>
          ({ replyId: row.reply_id, requestId: row.request_id, noteId, revisionId: row.revision_id, responderId: row.responder_id, text: row.text, createdAt: Number(row.created_at), acceptanceId: row.acceptance_id }));
      const acceptances = (await db.query<{ request_id: string; revision_id: string; acceptance_id: string;
        responder_id: string; accepting_conversation_ref: string | null; accepted_at: string; retired_at: string | null }>(
        `SELECT a.*,q.revision_id FROM notes_acceptances a JOIN notes_requests q USING(fleet_id,request_id)
          WHERE a.fleet_id=$1 AND q.note_id=$2 ORDER BY a.accepted_at,a.acceptance_id`, [this.fleetId, noteId])).rows.map((value): NotesAcceptance =>
        ({ requestId: value.request_id, noteId, revisionId: value.revision_id, acceptanceId: value.acceptance_id || null,
          responderId: value.responder_id, acceptingConversationRef: value.accepting_conversation_ref,
          acceptedAt: Number(value.accepted_at), retiredAt: value.retired_at === null ? null : Number(value.retired_at) }));
      return { note: summary(row), revisions, requests, replies, acceptances };
    });
  }
  async asset(asset: NotesAsset): Promise<Buffer> {
    return this.fleet.read(async db => {
      const row = (await db.query<{ bytes: Buffer }>('SELECT bytes FROM notes_blobs WHERE fleet_id=$1 AND sha256=$2', [this.fleetId, asset.sha256])).rows[0];
      if (!row || String(row.bytes.length) !== asset.byteLength) throw missing();
      return row.bytes;
    });
  }
  async changes(after: string) {
    return this.fleet.read(async db => {
      const head = (await db.query<{ sequence: string; feed_floor: string }>('SELECT sequence,feed_floor FROM notes_heads WHERE fleet_id=$1', [this.fleetId])).rows[0];
      const sequence = head?.sequence ?? '0';
      const reset = (after === '0' && sequence !== '0') || BigInt(after) < BigInt(head?.feed_floor ?? '0') || BigInt(after) > BigInt(sequence);
      const notes = (await db.query<NoteRow>(`SELECT n.* FROM notes n LEFT JOIN notes_changes c USING(fleet_id,note_id)
        WHERE n.fleet_id=$1 AND ($3::boolean OR c.sequence>$2::numeric) ORDER BY n.updated_at,n.note_id`, [this.fleetId, after, reset])).rows.map(summary);
      return { sequence, reset, notes };
    });
  }
}
