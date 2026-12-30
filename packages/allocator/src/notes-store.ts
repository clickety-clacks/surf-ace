import { createHash } from 'node:crypto';
import {
  canonicalJson, legacyNoteId, type CanonicalJson, type NotesAsset, type NotesFilter, type NotesReceipt,
  type NotesAcceptance, type NotesJournalMaterial, type NotesJournalSource, type NotesRevisionLink, type NotesReply, type NotesRequest, type NotesRevision, type NotesSummary,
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
type JournalLinkRow = { canonical_note_id: string; note_id: string; revision_id: string; view_id: string | null; legacy_note_id: string; frame_id: string | null; linked: boolean };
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

  private async root(db: PostgresQuery, noteId: string): Promise<string> {
    const row = (await db.query<{ canonical_note_id: string }>(`SELECT canonical_note_id FROM notes_journal_links
      WHERE fleet_id=$1 AND (note_id=$2 OR legacy_note_id=$2) LIMIT 1`, [this.fleetId, noteId])).rows[0];
    return row?.canonical_note_id ?? noteId;
  }
  private async family(db: PostgresQuery, noteId: string): Promise<string[]> {
    const root = await this.root(db, noteId);
    const rows = (await db.query<{ note_id: string; legacy_note_id: string }>(
      'SELECT note_id,legacy_note_id FROM notes_journal_links WHERE fleet_id=$1 AND canonical_note_id=$2', [this.fleetId, root])).rows;
    return [...new Set([root, ...rows.flatMap(row => [row.note_id, row.legacy_note_id])])];
  }
  /** A real original ID keeps its own state. Only a virtual alias resolves to its binding. */
  private async member(db: PostgresQuery, noteId: string): Promise<string> {
    const known = await db.query(`SELECT 1 FROM notes WHERE fleet_id=$1 AND note_id=$2
      UNION ALL SELECT 1 FROM notes_receipts WHERE fleet_id=$1 AND archived_note_id=$2 LIMIT 1`, [this.fleetId, noteId]);
    if (known.rows.length) return noteId;
    const row = (await db.query<{ note_id: string }>(`SELECT note_id FROM notes_journal_links
      WHERE fleet_id=$1 AND legacy_note_id=$2 AND linked`, [this.fleetId, noteId])).rows[0];
    return row?.note_id ?? noteId;
  }
  private async projected(db: PostgresQuery, rows: NoteRow[]): Promise<NotesSummary[]> {
    const links = (await db.query<JournalLinkRow>('SELECT * FROM notes_journal_links WHERE fleet_id=$1', [this.fleetId])).rows;
    const roots = new Map(links.flatMap(link => [[link.note_id, link.canonical_note_id], [link.legacy_note_id, link.canonical_note_id]]));
    const selected = new Set(rows.map(row => roots.get(row.note_id) ?? row.note_id));
    // A changed member must project the state of all its siblings, even when
    // their own feed row is older than this reader's cursor.
    const all = (await db.query<NoteRow>('SELECT * FROM notes WHERE fleet_id=$1 ORDER BY created_at,note_id', [this.fleetId])).rows;
    const result: NotesSummary[] = [];
    for (const root of selected) {
      const members = all.filter(row => (roots.get(row.note_id) ?? row.note_id) === root);
      if (!members.length) continue;
      const chosen = members.find(row => row.note_id === root) ?? [...members].sort((a, b) =>
        Number(b.updated_at) - Number(a.updated_at) || a.note_id.localeCompare(b.note_id))[0];
      const ids = new Set([root, ...members.map(row => row.note_id), ...links.filter(link => link.canonical_note_id === root).flatMap(link => [link.note_id, link.legacy_note_id])]);
      const open = members.some(row => row.closed_at === null);
      result.push({ ...summary(chosen), noteId: root,
        createdAt: Math.min(...members.map(row => Number(row.created_at))),
        updatedAt: Math.max(...members.map(row => Number(row.updated_at))),
        state: open ? 'open' : 'closed', closedAt: open ? null : Math.max(...members.map(row => Number(row.closed_at))),
        ...(ids.size > 1 ? { canonicalNoteId: root, aliases: [...ids].filter(id => id !== root).sort(), summaryMemberId: chosen.note_id } : {}) });
    }
    return result;
  }
  private async binding(db: PostgresQuery, installationId: string, epoch: string, eventId: string): Promise<JournalLinkRow | undefined> {
    return (await db.query<JournalLinkRow>(`SELECT * FROM notes_journal_links
      WHERE fleet_id=$1 AND installation_id=$2 AND source_epoch=$3 AND source_event_id=$4`, [this.fleetId, installationId, epoch, eventId])).rows[0];
  }
  private validateCapture(revision: NotesRevision, link: NotesRevisionLink, original?: StoredRecord): void {
    const view = revision.views.find(view => view.viewId === link.viewId);
    const asset = view?.cleanImage ?? (link.viewId === null ? revision.legacy?.cleanImage : undefined);
    if (!asset || (link.viewId === null && revision.views.length)) throw missing();
    if (original?.kind === 'frame_commit') {
      if (asset.sha256 !== original.frame.image.sha256 || asset.byteLength !== original.frame.image.byteLength || asset.mediaType !== original.frame.image.mediaType) throw conflict();
      if (view && typeof view.origin.entryId === 'string' && view.origin.entryId !== original.entryId) throw conflict();
      if (view && original.frame.formatVersion === 1 && original.frame.coordinateSpace === 'viewport-points' &&
          (digest(view.viewport) !== digest(original.frame.viewport) || digest(view.strokes) !== digest(original.frame.strokes) ||
            (original.frame.presentationRevision !== undefined && view.presentationRevision !== original.frame.presentationRevision) ||
            (original.frame.conversationRef !== undefined && view.conversationRef !== original.frame.conversationRef))) throw conflict();
    }
  }
  private async linkSource(db: PostgresQuery, source: NotesJournalSource, link: NotesRevisionLink,
    original?: StoredRecord, publishChange = false): Promise<boolean> {
    const legacyId = legacyNoteId(source.installationId, source.sourceEpoch, source.sourceEventId);
    const prior = await this.binding(db, source.installationId, source.sourceEpoch, source.sourceEventId);
    const member = await this.member(db, link.noteId);
    // Receipt identity survives permitted history expiry. Match before loading
    // the revision so a late linked replay can still receive its journal receipt.
    if (prior?.linked) {
      if (prior.note_id !== member || prior.revision_id !== link.revisionId || prior.view_id !== link.viewId) throw conflict();
      const saved = (await db.query<{ content: NotesRevision }>('SELECT content FROM notes_revisions WHERE fleet_id=$1 AND revision_id=$2', [this.fleetId, link.revisionId])).rows[0]?.content;
      if (saved) this.validateCapture(saved, link, original);
      if (prior.frame_id === null && original?.kind === 'frame_commit') {
        await db.query(`UPDATE notes_journal_links SET frame_id=$5 WHERE fleet_id=$1 AND installation_id=$2 AND source_epoch=$3 AND source_event_id=$4`,
          [this.fleetId, source.installationId, source.sourceEpoch, source.sourceEventId, original.frame.frameId]);
      }
      return false;
    }
    const revision = (await db.query<{ content: NotesRevision }>('SELECT content FROM notes_revisions WHERE fleet_id=$1 AND note_id=$2 AND revision_id=$3',
      [this.fleetId, member, link.revisionId])).rows[0]?.content;
    if (!revision) throw new FleetError('notes_link_pending', 'Retain this original journal event and retry after its Notes revision is durable');
    this.validateCapture(revision, link, original);
    const root = await this.root(db, member);
    const legacyRoot = await this.root(db, legacyId);
    let captured = original;
    if (!captured && prior) {
      const legacy = (await db.query<{ content: NotesRevision }>('SELECT content FROM notes_revisions WHERE fleet_id=$1 AND revision_id=$2', [this.fleetId, prior.revision_id])).rows[0]?.content;
      captured = legacy?.legacy?.record as StoredRecord | undefined;
      if (captured) this.validateCapture(revision, link, captured);
    }
    const hadLegacy = legacyRoot !== root && (await db.query('SELECT 1 FROM notes WHERE fleet_id=$1 AND note_id=ANY($2::text[])',
      [this.fleetId, await this.family(db, legacyId)])).rows.length > 0;
    // Projection equivalence is separate from the first-bound member/revision.
    // Merging families never changes a member's closure or request ownership.
    await db.query('UPDATE notes_journal_links SET canonical_note_id=$3 WHERE fleet_id=$1 AND canonical_note_id=$2', [this.fleetId, legacyRoot, root]);
    await db.query(`INSERT INTO notes_journal_links(fleet_id,installation_id,source_epoch,source_event_id,note_id,canonical_note_id,revision_id,view_id,legacy_note_id,frame_id,linked)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true) ON CONFLICT(fleet_id,installation_id,source_epoch,source_event_id)
      DO UPDATE SET note_id=EXCLUDED.note_id,canonical_note_id=EXCLUDED.canonical_note_id,revision_id=EXCLUDED.revision_id,view_id=EXCLUDED.view_id,
        frame_id=COALESCE(EXCLUDED.frame_id,notes_journal_links.frame_id),linked=true`,
      [this.fleetId, source.installationId, source.sourceEpoch, source.sourceEventId, member, root, link.revisionId, link.viewId, legacyId,
        captured?.kind === 'frame_commit' ? captured.frame.frameId : prior?.frame_id ?? null]);
    await this.head(db);
    if (publishChange) {
      const sequence = await this.sequence(db);
      await db.query('UPDATE notes SET updated_at=floor(extract(epoch FROM clock_timestamp())*1000) WHERE fleet_id=$1 AND note_id=$2', [this.fleetId, member]);
      await this.changed(db, root, sequence);
      if (hadLegacy) await db.query('UPDATE notes_heads SET feed_floor=$2 WHERE fleet_id=$1', [this.fleetId, sequence]);
    } else if (hadLegacy) {
      // The enclosing save allocates this next sequence. Readers reset to
      // remove the former standalone alias without losing its history.
      await db.query('UPDATE notes_heads SET feed_floor=sequence+1 WHERE fleet_id=$1', [this.fleetId]);
    }
    return true;
  }
  async journalIdentity(installationId: string, epoch: string, eventId: string): Promise<NotesRevisionLink> {
    return this.fleet.read(async db => {
      const link = await this.binding(db, installationId, epoch, eventId);
      const legacy = legacyNoteId(installationId, epoch, eventId);
      return link ? { noteId: link.note_id, revisionId: link.revision_id, viewId: link.view_id } : { noteId: legacy, revisionId: legacy, viewId: null };
    });
  }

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

  /** Retain every member while any related original remains open. */
  async prune(): Promise<boolean> {
    const expired = async (db: PostgresQuery): Promise<string[]> => {
      const rows = (await db.query<NoteRow>('SELECT * FROM notes WHERE fleet_id=$1', [this.fleetId])).rows;
      const links = (await db.query<JournalLinkRow>('SELECT * FROM notes_journal_links WHERE fleet_id=$1', [this.fleetId])).rows;
      const roots = new Map(links.flatMap(link => [[link.note_id, link.canonical_note_id], [link.legacy_note_id, link.canonical_note_id]]));
      const groups = new Map<string, NoteRow[]>();
      for (const row of rows) {
        const root = roots.get(row.note_id) ?? row.note_id;
        groups.set(root, [...(groups.get(root) ?? []), row]);
      }
      const cutoff = Number((await db.query<{ cutoff: string }>(
        "SELECT floor(extract(epoch FROM clock_timestamp() - interval '30 days')*1000)::bigint AS cutoff")).rows[0].cutoff);
      return [...groups.values()].filter(members => members.every(row => row.closed_at !== null) &&
        Math.max(...members.map(row => Number(row.closed_at))) <= cutoff).flatMap(members => members.map(row => row.note_id));
    };
    if (!(await this.fleet.read(expired)).length) return false;
    return this.fleet.write(async db => {
      const ids = await expired(db);
      if (!ids.length) return false;
      await this.head(db);
      await db.query(`UPDATE notes_receipts r SET archived_note_id=v.note_id,archived_closed_at=n.closed_at
        FROM notes_revisions v JOIN notes n USING(fleet_id,note_id)
        WHERE r.fleet_id=$1 AND r.operation='save' AND r.fleet_id=v.fleet_id AND r.entity_id=v.revision_id
          AND n.note_id=ANY($2::text[])`, [this.fleetId, ids]);
      await db.query('DELETE FROM notes WHERE fleet_id=$1 AND note_id=ANY($2::text[])', [this.fleetId, ids]);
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
        await this.changed(db, await this.root(db, noteId), sequence);
      }
      await db.query(`INSERT INTO notes_receipts(fleet_id,operation,entity_id,digest,committed_at,sequence,applied)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [this.fleetId, operation, entityId, hash, now, sequence, applied]);
      return { operation, entityId, committedAt: now, sequence, duplicate: false,
        ...(operation === 'requeue' ? { applied } : {}) };
    });
  }

  private async preserveMaterial(db: PostgresQuery, installationId: string, sourceId: string,
    original: StoredRecord, origin: HistoricalOrigin, committedAt: number): Promise<boolean> {
    if (original.kind !== 'frame_commit') return false;
    const link = await this.binding(db, installationId, original.sourceEpoch, original.sourceEventId);
    if (!link?.linked) return false;
    const existing = (await db.query<{ content: NotesRevision }>('SELECT content FROM notes_revisions WHERE fleet_id=$1 AND revision_id=$2', [this.fleetId, link.legacy_note_id])).rows[0]?.content;
    if (existing?.legacy && digest(existing.legacy.record) === digest(original)) return false;
    if (!(await db.query('SELECT 1 FROM notes WHERE fleet_id=$1 AND note_id=$2', [this.fleetId, link.note_id])).rows.length) return false;
    const saved = await db.query(`INSERT INTO notes_journal_material(fleet_id,installation_id,source_epoch,source_event_id,note_id,revision_id,view_id,source_id,window_id,pane_id,committed_at,record)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING source_event_id`,
      [this.fleetId, installationId, original.sourceEpoch, original.sourceEventId, link.note_id, link.revision_id, link.view_id,
        sourceId, origin.windowId, origin.paneId, committedAt, original]);
    return saved.rows.length > 0;
  }

  private async sourceMaterialChanged(db: PostgresQuery, installationId: string, epoch: string, eventId: string): Promise<void> {
    const link = await this.binding(db, installationId, epoch, eventId);
    if (!link) return;
    const root = await this.root(db, link.note_id);
    await this.head(db);
    const sequence = await this.sequence(db);
    await db.query('UPDATE notes SET updated_at=floor(extract(epoch FROM clock_timestamp())*1000) WHERE fleet_id=$1 AND note_id=$2', [this.fleetId, link.note_id]);
    await this.changed(db, root, sequence);
  }

  /** Run inside the journal's own transaction, before it can compact this payload. */
  async preserveLegacy(db: PostgresQuery, installationId: string, sourceId: string,
    original: StoredRecord, image: Buffer | undefined, origin: HistoricalOrigin, committedAt: number, association?: NotesRevisionLink): Promise<boolean> {
    if (original.kind !== 'frame_commit' || !image) return false;
    const source = { installationId, sourceEpoch: original.sourceEpoch, sourceEventId: original.sourceEventId, viewId: association?.viewId ?? null };
    if (association) {
      const changed = await this.linkSource(db, source, association, original, true);
      const materialChanged = await this.preserveMaterial(db, installationId, sourceId, original, origin, committedAt);
      if (materialChanged && !changed) await this.sourceMaterialChanged(db, installationId, original.sourceEpoch, original.sourceEventId);
      return changed || materialChanged;
    }
    const linked = await this.binding(db, installationId, original.sourceEpoch, original.sourceEventId);
    if (linked?.linked) {
      const revision = (await db.query<{ content: NotesRevision }>('SELECT content FROM notes_revisions WHERE fleet_id=$1 AND revision_id=$2', [this.fleetId, linked.revision_id])).rows[0]?.content;
      if (revision) this.validateCapture(revision, { noteId: linked.note_id, revisionId: linked.revision_id, viewId: linked.view_id }, original);
      const materialChanged = await this.preserveMaterial(db, installationId, sourceId, original, origin, committedAt);
      if (materialChanged) await this.sourceMaterialChanged(db, installationId, original.sourceEpoch, original.sourceEventId);
      return materialChanged;
    }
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
      if (previous.rows[0].digest !== digest(revision)) {
        const saved = (await db.query<{ content: NotesRevision }>('SELECT content FROM notes_revisions WHERE fleet_id=$1 AND revision_id=$2', [this.fleetId, noteId])).rows[0]?.content;
        // A retained journal remains the original authority. An expired
        // Notes body cannot be re-derived byte-for-byte across schema changes;
        // keep its old receipt and create only the missing identity link.
        if (saved && (!saved.legacy || digest(saved.legacy.record) !== digest(original) || digest(saved.legacy.cleanImage) !== digest(cleanImage))) throw conflict();
      }
      await db.query(`INSERT INTO notes_journal_links(fleet_id,installation_id,source_epoch,source_event_id,note_id,canonical_note_id,revision_id,view_id,legacy_note_id,frame_id)
        VALUES($1,$2,$3,$4,$5,$5,$5,$6,$5,$7) ON CONFLICT DO NOTHING`, [this.fleetId, installationId, original.sourceEpoch, original.sourceEventId, noteId, views[0]?.viewId ?? null, frame.frameId]);
      return false;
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
    await db.query(`INSERT INTO notes_journal_links(fleet_id,installation_id,source_epoch,source_event_id,note_id,canonical_note_id,revision_id,view_id,legacy_note_id,frame_id)
      VALUES($1,$2,$3,$4,$5,$5,$5,$6,$5,$7) ON CONFLICT DO NOTHING`, [this.fleetId, installationId, original.sourceEpoch, original.sourceEventId, noteId, views[0]?.viewId ?? null, frame.frameId]);
    return true;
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
        const prior = await this.binding(db, row.installation_id, row.source_epoch, row.source_event_id);
        return { sequence: row.sequence, missing: prior === undefined };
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

  save(revision: NotesRevision, uploads: NotesUpload[], journalSource?: NotesJournalSource): Promise<NotesReceipt> {
    return this.write('save', revision.revisionId, journalSource === undefined ? revision : { revision, journalSource }, async (db, now) => {
      const member = await this.member(db, revision.noteId);
      if (revision.parentRevisionId !== null) {
        const parent = await db.query('SELECT 1 FROM notes_revisions WHERE fleet_id=$1 AND revision_id=$2 AND note_id=$3',
          [this.fleetId, revision.parentRevisionId, member]);
        if (!parent.rows.length) throw missing();
      } else if ((await db.query('SELECT 1 FROM notes WHERE fleet_id=$1 AND note_id=$2', [this.fleetId, member])).rows.length) {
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
      await db.query(`INSERT INTO notes(fleet_id,note_id,latest_revision_id,created_at,updated_at,closed_at) VALUES($1,$2,$3,$4,$4,
          (SELECT min(archived_closed_at) FROM notes_receipts WHERE fleet_id=$1 AND archived_note_id=$2))
        ON CONFLICT(fleet_id,note_id) DO UPDATE SET latest_revision_id=EXCLUDED.latest_revision_id,updated_at=EXCLUDED.updated_at`,
        [this.fleetId, member, revision.revisionId, now]);
      await db.query(`INSERT INTO notes_revisions(fleet_id,revision_id,note_id,parent_revision_id,content) VALUES($1,$2,$3,$4,$5)`,
        [this.fleetId, revision.revisionId, member, revision.parentRevisionId, revision]);
      for (const asset of assets) await db.query(`INSERT INTO notes_revision_blobs(fleet_id,revision_id,sha256)
        VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, [this.fleetId, revision.revisionId, asset.sha256]);
      if (journalSource) await this.linkSource(db, journalSource, { noteId: member, revisionId: revision.revisionId, viewId: journalSource.viewId });
      return member;
    });
  }

  private async revision(db: PostgresQuery, noteId: string, revisionId: string): Promise<NotesRevision> {
    const row = (await db.query<{ content: NotesRevision }>('SELECT content FROM notes_revisions WHERE fleet_id=$1 AND note_id=$2 AND revision_id=$3',
      [this.fleetId, await this.member(db, noteId), revisionId])).rows[0];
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
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [this.fleetId, value.requestId, await this.member(db, value.noteId), value.revisionId, value.viewId, conversation, conversation === null, now]);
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
      const root = await this.root(db, noteId);
      // Explicit Close of the listed item covers its open originals. A separately
      // addressed historical member keeps its own Close scope. Linking never
      // calls this operation or changes any closure timestamp.
      const ids = noteId === root ? await this.family(db, root) : [await this.member(db, noteId)];
      const rows = (await db.query(`UPDATE notes SET closed_at=COALESCE(closed_at,$3),
        updated_at=CASE WHEN closed_at IS NULL THEN $3 ELSE updated_at END
        WHERE fleet_id=$1 AND note_id=ANY($2::text[]) RETURNING note_id`, [this.fleetId, ids, now])).rows;
      if (!rows.length) throw missing();
      return noteId === root ? root : ids[0];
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
      let notes = await this.projected(db, (await db.query<NoteRow>('SELECT * FROM notes WHERE fleet_id=$1 ORDER BY created_at,note_id', [this.fleetId])).rows);
      if (filter.state) notes = notes.filter(note => note.state === filter.state);
      if (filter.legacyFrameId) {
        const found = (await db.query<{ note_id: string }>(`SELECT note_id FROM notes_journal_links WHERE fleet_id=$1 AND frame_id=$2
          UNION SELECT note_id FROM notes_revisions WHERE fleet_id=$1 AND
            (content #>> '{legacy,record,frame,frameId}'=$2 OR content #>> '{legacy,record,frameId}'=$2)`, [this.fleetId, filter.legacyFrameId])).rows;
        const ids = new Set(found.map(row => row.note_id));
        notes = notes.filter(note => ids.has(note.noteId) || note.aliases?.some(alias => ids.has(alias)));
      }
      let requests = (await db.query<RequestRow>('SELECT * FROM notes_requests WHERE fleet_id=$1 ORDER BY created_at,request_id', [this.fleetId])).rows.map(request).filter(value => matches(value, filter));
      const selected = new Set(notes.flatMap(note => [note.noteId, ...(note.aliases ?? [])]));
      requests = requests.filter(value => selected.has(value.noteId));
      if (filter.status !== undefined || filter.unassigned !== undefined || filter.conversationRef !== undefined || filter.responderId !== undefined) {
        const ids = new Set(requests.map(value => value.noteId));
        notes = notes.filter(value => ids.has(value.noteId) || value.aliases?.some(alias => ids.has(alias)));
      }
      return { notes, requests };
    });
  }
  async get(noteId: string, revisionId?: string) {
    return this.fleet.read(async db => {
      const root = await this.root(db, noteId);
      const ids = await this.family(db, root);
      const member = await this.member(db, noteId);
      const memberRows = (await db.query<NoteRow>('SELECT * FROM notes WHERE fleet_id=$1 AND note_id=ANY($2::text[]) ORDER BY created_at,note_id', [this.fleetId, ids])).rows;
      const row = memberRows.find(row => row.note_id === member);
      if (!row) throw missing();
      const revisionRows = (await db.query<{ content: NotesRevision }>(`SELECT content FROM notes_revisions
        WHERE fleet_id=$1 AND note_id=ANY($2::text[]) AND ($3::text IS NULL OR revision_id=$3) ORDER BY revision_id`,
        [this.fleetId, ids, revisionId ?? null])).rows;
      if (revisionId && !revisionRows.length) throw missing();
      const revisions = revisionRows.map(row => row.content);
      const requests = (await db.query<RequestRow>('SELECT * FROM notes_requests WHERE fleet_id=$1 AND note_id=ANY($2::text[]) ORDER BY created_at,request_id', [this.fleetId, ids])).rows.map(request);
      const replies = (await db.query<{ reply_id: string; request_id: string; responder_id: string; text: string; created_at: string; revision_id: string; acceptance_id: string | null; note_id: string }>(
        `SELECT r.*,q.revision_id,q.note_id FROM notes_replies r JOIN notes_requests q USING(fleet_id,request_id)
          WHERE r.fleet_id=$1 AND q.note_id=ANY($2::text[]) ORDER BY r.created_at,r.reply_id`, [this.fleetId, ids])).rows.map((value): NotesReply =>
          ({ replyId: value.reply_id, requestId: value.request_id, noteId: value.note_id, revisionId: value.revision_id, responderId: value.responder_id,
            text: value.text, createdAt: Number(value.created_at), acceptanceId: value.acceptance_id }));
      const acceptances = (await db.query<{ request_id: string; revision_id: string; acceptance_id: string; note_id: string;
        responder_id: string; accepting_conversation_ref: string | null; accepted_at: string; retired_at: string | null }>(
        `SELECT a.*,q.revision_id,q.note_id FROM notes_acceptances a JOIN notes_requests q USING(fleet_id,request_id)
          WHERE a.fleet_id=$1 AND q.note_id=ANY($2::text[]) ORDER BY a.accepted_at,a.acceptance_id`, [this.fleetId, ids])).rows.map((value): NotesAcceptance =>
        ({ requestId: value.request_id, noteId: value.note_id, revisionId: value.revision_id, acceptanceId: value.acceptance_id || null,
          responderId: value.responder_id, acceptingConversationRef: value.accepting_conversation_ref,
          acceptedAt: Number(value.accepted_at), retiredAt: value.retired_at === null ? null : Number(value.retired_at) }));
      const journalRecords: NotesJournalMaterial[] = (await db.query<{ note_id: string; revision_id: string; view_id: string | null;
        installation_id: string; source_id: string; window_id: string | null; pane_id: string | null; committed_at: string; record: StoredRecord }>(
        'SELECT * FROM notes_journal_material WHERE fleet_id=$1 AND note_id=ANY($2::text[]) ORDER BY committed_at,source_event_id', [this.fleetId, ids])).rows.map(value => {
          if (value.record.kind !== 'frame_commit') throw new Error('Stored Notes source must be a completed frame');
          const { image } = value.record.frame;
          return { noteId: value.note_id, revisionId: value.revision_id, viewId: value.view_id,
            installationId: value.installation_id, sourceId: value.source_id, windowId: value.window_id, paneId: value.pane_id,
            committedAt: Number(value.committed_at), record: value.record as unknown as Record<string, unknown>,
            cleanImage: { sha256: image.sha256, byteLength: image.byteLength, mediaType: image.mediaType } };
        });
      for (const value of (await db.query<{ content: NotesRevision }>(
        "SELECT content FROM notes_revisions WHERE fleet_id=$1 AND note_id=ANY($2::text[]) AND content ? 'legacy' ORDER BY revision_id", [this.fleetId, ids])).rows) {
        const revision = value.content;
        if (revision.legacy) journalRecords.push({ ...revision.legacy, noteId: revision.noteId,
          revisionId: revision.revisionId, viewId: revision.views[0]?.viewId ?? null });
      }
      const projected = (await this.projected(db, [row]))[0];
      return { note: { ...summary(row), noteId,
          ...(ids.length > 1 ? { canonicalNoteId: root, aliases: ids.filter(id => id !== noteId).sort() } : {}) },
        family: projected, members: memberRows.map(summary), revisions, requests, replies, acceptances, journalRecords };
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
      const notes = await this.projected(db, (await db.query<NoteRow>(`SELECT n.* FROM notes n LEFT JOIN notes_changes c USING(fleet_id,note_id)
        WHERE n.fleet_id=$1 AND ($3::boolean OR c.sequence>$2::numeric) ORDER BY n.updated_at,n.note_id`, [this.fleetId, after, reset])).rows);
      return { sequence, reset, notes };
    });
  }
}
