import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { Client, type QueryResultRow } from 'pg';
import { FleetError, type Inventory, type StoredAssignment } from './outbound-wire.js';
import { ContinuityError, lockWriter, type RecoveryDecision, type StoreHead, Witness } from './outbound-witness.js';

type ObjectRow = {
  installation_id: string;
  ref: string;
  object_id: string | null;
  kind: 'window' | 'pane' | null;
  parent_id: string | null;
  window_label: string | null;
  pane_label: string | null;
  retired: boolean;
  published: boolean;
};

export type Pane = { paneId: string; paneLabel: number; paneGeneration: number };
export type Window = {
  installationId: string;
  windowId: string;
  windowLabel: string;
  windowGeneration: number;
  panes: Pane[];
};
type AssignmentPane = Pane & { ref: string };
type AssignmentWindow = Omit<Window, 'panes' | 'installationId'> & {
  ref: string;
  panes: AssignmentPane[];
};
export type AllocatedWindow = AssignmentWindow & { installationId: string };
type Installation = {
  id: string;
  highest_ref: string;
  inventory: Inventory | null;
  confirmed_revision: string | null;
};
export type Snapshot = {
  allocationRevision: number;
  outstanding: AllocatedWindow[];
  directory: Window[];
  installations: Map<string, Installation>;
  objects: Map<string, Map<string, ObjectRow>>;
};

export interface PostgresQuery {
  query<Row extends QueryResultRow>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>;
}
type StoreOptions = {
  databaseURL: string;
  witnessURL: string;
  journalSchema: string;
  onPrimaryLost(error: Error): void;
  onRecovered(snapshot: Snapshot): void;
  onOwnershipLost(error: Error): void;
};

function token(index: bigint): string {
  let result = '';
  while (index > 0n) {
    index--;
    result = String.fromCharCode(97 + Number(index % 26n)) + result;
    index /= 26n;
  }
  return result;
}

function publicId(kind: 'window' | 'pane', id: string): string {
  return (kind === 'window' ? 'w' : 'p') + id;
}

function matchingAssignment(row: ObjectRow | undefined, assignment: StoredAssignment | null, ref?: string): void {
  if (assignment === null) return;
  if (!row?.kind || row.object_id === null || publicId(row.kind, row.object_id) !== assignment.id ||
      Number(row.object_id) !== assignment.generation) {
    throw new FleetError('stale_assignment', 'The saved assignment does not match this creation reference',
      ref === undefined ? undefined : { ref });
  }
}

function project(rows: ObjectRow[], confirmed: boolean): AllocatedWindow[] {
  const result = new Map<string, AllocatedWindow>();
  for (const row of rows) {
    if (row.kind !== 'window' || row.retired || (confirmed && !row.published)) continue;
    const id = row.object_id!;
    result.set(id, {
      installationId: row.installation_id,
      ref: row.ref,
      windowId: publicId('window', id),
      windowLabel: row.window_label!,
      windowGeneration: Number(id),
      panes: [],
    });
  }
  for (const row of rows) {
    if (row.kind !== 'pane' || row.retired || row.parent_id === null || (confirmed && !row.published)) continue;
    const id = row.object_id!;
    result.get(row.parent_id)?.panes.push({
      ref: row.ref,
      paneId: publicId('pane', id),
      paneLabel: Number(row.pane_label),
      paneGeneration: Number(id),
    });
  }
  return [...result.values()];
}

function groupObjects(rows: ObjectRow[]): Map<string, Map<string, ObjectRow>> {
  const byInstallation = new Map<string, Map<string, ObjectRow>>();
  for (const row of rows) {
    let objects = byInstallation.get(row.installation_id);
    if (!objects) {
      objects = new Map();
      byInstallation.set(row.installation_id, objects);
    }
    objects.set(row.ref, row);
  }
  return byInstallation;
}

function unavailable(): FleetError {
  return new FleetError('service_unavailable', 'Fleet storage is temporarily unavailable');
}

// One writer serves every display. Each transition has one owner:
//   starting   -> owning      start(), after the recovery decision and first snapshot
//   owning     -> recovering  primaryLost(), when the installed primary ends or a
//                             write's store outcome is ambiguous
//   recovering -> owning      recoverPrimary(), the only path that installs a
//                             reconnected primary
//   starting, owning or recovering -> lost   lose(), on witness loss or a
//                             continuity failure
//   any        -> stopping    close()
// lost and stopping are final. Storage work runs only while owning. While
// recovering the service keeps fleet ownership, so cached routes stay usable;
// storage work waits for an active reconnection attempt and is refused
// between attempts.
type Writer =
  | { state: 'starting' }
  | { state: 'owning'; primary: Client }
  | { state: 'recovering' }
  | { state: 'lost' }
  | { state: 'stopping' };

export class FleetStore {
  private readonly witness: Witness;
  private readonly ended = new AbortController();
  private readonly notesListeners = new Set<() => void>();
  private writer: Writer = { state: 'starting' };
  private head?: StoreHead;
  private queue: Promise<unknown> = Promise.resolve();
  private recovery?: Promise<void>;
  private current?: Snapshot;
  fleetId = '';
  recoveryDecision?: RecoveryDecision['kind'];

  constructor(private readonly options: StoreOptions) {
    this.witness = new Witness(options.witnessURL, error => this.lose(error));
  }

  onNotesChanged(listener: () => void): () => void {
    this.notesListeners.add(listener);
    return () => { this.notesListeners.delete(listener); };
  }

  /** Publish only after the witnessed Notes/journal write has returned. */
  notifyNotesChanged(): void {
    for (const listener of this.notesListeners) listener();
  }

  get ownsFleet(): boolean {
    return this.writer.state === 'owning' || this.writer.state === 'recovering';
  }

  get available(): boolean {
    return this.writer.state === 'owning';
  }

  get snapshot(): Snapshot {
    if (!this.current) throw unavailable();
    return this.current;
  }

  async start(): Promise<Snapshot> {
    await this.witness.connect();
    const primary = await this.openPrimary();
    try {
      const schema = await readFile(new URL('../sql/fleet.sql', import.meta.url), 'utf8');
      await primary.query(schema);
      if (this.options.journalSchema) await primary.query(this.options.journalSchema);
      await this.reconcile(primary);
      await this.initialize(primary);
      const snapshot = await this.readSnapshot(primary);
      if (this.writer.state !== 'starting') throw unavailable();
      this.current = snapshot;
      this.writer = { state: 'owning', primary };
      return snapshot;
    } catch (error) {
      await primary.end().catch(() => {});
      throw error;
    }
  }

  async close(): Promise<void> {
    const writer = this.writer;
    this.writer = { state: 'stopping' };
    this.notesListeners.clear();
    this.ended.abort();
    const primary = writer.state === 'owning' ? writer.primary : undefined;
    await Promise.all([primary?.end(), this.witness.close(), this.recovery]);
  }

  nextDirectoryRevision(): Promise<number> {
    return this.witness.nextDirectoryRevision();
  }

  private async openPrimary(): Promise<Client> {
    const client = new Client({ connectionString: this.options.databaseURL, keepAlive: true });
    client.on('error', error => this.primaryLost(client, error));
    client.on('end', () => this.primaryLost(client, new Error('The allocation database session ended')));
    try {
      await client.connect();
      await lockWriter(client, 'allocation database');
      return client;
    } catch (error) {
      await client.end().catch(() => {});
      throw error;
    }
  }

  // The single recovery decision point, shared by start() and recoverPrimary().
  private async reconcile(db: Client): Promise<void> {
    const result = await db.query<StoreHead>('SELECT id AS "fleetId", continuity_head AS head FROM outbound_fleet');
    const decision = await this.witness.reconcile(result.rows[0], this.fleetId || undefined);
    this.recoveryDecision = decision.kind;
    this.head = 'head' in decision ? decision.head : undefined;
  }

  private async initialize(db: Client): Promise<void> {
    if (this.head) {
      this.fleetId = this.head.fleetId;
      return;
    }
    this.fleetId = randomUUID();
    await this.transaction(db, async (client, next) => {
      await client.query('INSERT INTO outbound_fleet (id, continuity_head) VALUES ($1,$2)', [this.fleetId, next.head]);
    });
  }

  private owns(client: Client): boolean {
    return this.writer.state === 'owning' && this.writer.primary === client;
  }

  private primaryLost(client: Client, error: Error): void {
    if (!this.owns(client)) return;
    this.writer = { state: 'recovering' };
    this.options.onPrimaryLost(error);
    this.recovery = this.recoverPrimary();
  }

  private lose(error: Error): void {
    const writer = this.writer;
    if (writer.state === 'lost' || writer.state === 'stopping') return;
    this.writer = { state: 'lost' };
    this.ended.abort();
    if (writer.state === 'owning') void writer.primary.end().catch(() => {});
    this.options.onOwnershipLost(error);
  }

  private async recoverPrimary(): Promise<void> {
    let backoff = 250;
    while (this.writer.state === 'recovering') {
      try {
        // Each attempt enters the same queue as storage work. The previous
        // writer finishes or fails before a new connection can refresh the
        // cache, and work arriving during an attempt waits for its outcome.
        await this.ordered(async () => {
          const primary = await this.openPrimary();
          try {
            await this.reconcile(primary);
            const snapshot = await this.readSnapshot(primary);
            if (this.writer.state !== 'recovering') throw unavailable();
            this.current = snapshot;
            this.writer = { state: 'owning', primary };
            this.options.onRecovered(snapshot);
          } catch (error) {
            await primary.end().catch(() => {});
            throw error;
          }
        });
        return;
      } catch (error) {
        if (error instanceof ContinuityError) {
          this.lose(error);
          return;
        }
        await delay(Math.random() * backoff, undefined, { signal: this.ended.signal }).catch(() => {});
        backoff = Math.min(backoff * 2, 10_000);
      }
    }
  }

  private ordered<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => {});
    return next;
  }

  private requirePrimary(): Client {
    if (this.writer.state !== 'owning') throw unavailable();
    return this.writer.primary;
  }

  private async transaction<T>(db: Client, work: (db: Client, next: StoreHead) => Promise<T>): Promise<T> {
    await db.query('BEGIN');
    let preparing = false;
    try {
      const next = { fleetId: this.fleetId, head: randomUUID() };
      const result = await work(db, next);
      await db.query('UPDATE outbound_fleet SET continuity_head = $1', [next.head]);
      preparing = true;
      await this.witness.prepare(this.head, next);
      await db.query('COMMIT');
      await this.witness.accept(next);
      this.head = next;
      return result;
    } catch (error) {
      if (error instanceof ContinuityError) this.lose(error);
      await db.query('ROLLBACK').catch(() => {});
      if (preparing && this.owns(db)) {
        // Only one store outcome can be accepted. Reconnect and reconcile it
        // before any further writes, even if the TCP session still exists.
        this.primaryLost(db, error instanceof Error ? error : new Error(String(error)));
        await db.end().catch(() => {});
      }
      throw error;
    }
  }

  read<T>(work: (db: PostgresQuery) => Promise<T>): Promise<T> {
    return this.ordered(() => work(this.requirePrimary()));
  }

  write<T>(work: (db: PostgresQuery) => Promise<T>): Promise<T> {
    return this.ordered(() => this.transaction(this.requirePrimary(), work));
  }

  private async readSnapshot(db: Client): Promise<Snapshot> {
    const revision = await db.query<{ allocation_revision: string }>('SELECT allocation_revision FROM outbound_fleet');
    const installations = await db.query<Installation>('SELECT * FROM outbound_installations');
    const objects = await db.query<ObjectRow>('SELECT * FROM outbound_objects ORDER BY object_id');
    return {
      allocationRevision: Number(revision.rows[0].allocation_revision),
      outstanding: project(objects.rows, false),
      directory: project(objects.rows, true).map(({ ref, panes, ...window }) => ({
        ...window, panes: panes.map(({ ref, ...pane }) => pane),
      })),
      installations: new Map(installations.rows.map(row => [row.id, row])),
      objects: groupObjects(objects.rows),
    };
  }

  async enroll(saved: string | null): Promise<Installation> {
    if (saved !== null) {
      const installation = this.snapshot.installations.get(saved);
      if (!installation) throw new FleetError('unknown_installation', 'Installation is absent from this fleet');
      return installation;
    }
    return this.ordered(async () => {
      const db = this.requirePrimary();
      const installation = await this.transaction(db, async client => {
        const result = await client.query<Installation>('INSERT INTO outbound_installations DEFAULT VALUES RETURNING *');
        return result.rows[0];
      });
      this.snapshot.installations.set(installation.id, installation);
      return installation;
    });
  }

  async announce(installation: string, announced: Inventory) {
    return this.ordered(async () => {
      const state = this.snapshot.installations.get(installation)!;
      const saved = state.inventory;
      const recovery = () => {
        const owned = this.snapshot.objects.get(installation);
        const claims = announced.windows.flatMap(window => [window.ref, ...window.panes.map(pane => pane.ref)]);
        return {
          acceptedRevision: saved?.revision ?? null,
          highestRef: state.highest_ref,
          retiredRefs: claims.filter(ref => owned?.get(ref)?.retired),
        };
      };
      if (saved && announced.revision < saved.revision) {
        throw new FleetError('stale_inventory', 'A newer inventory has already been accepted', recovery());
      }
      if (saved?.revision === announced.revision) {
        if (!isDeepStrictEqual(saved, announced)) {
          throw new FleetError('invalid_inventory', 'An accepted revision must be replayed unchanged', recovery());
        }
        return { snapshot: this.snapshot, assignment: this.assignment(installation, announced), changed: false };
      }
      const db = this.requirePrimary();
      const details = recovery();
      if (details.retiredRefs.length > 0) {
        throw new FleetError('retired_ref', 'This creation reference has been retired', {
          ...details, ref: details.retiredRefs[0],
        });
      }
      const snapshot = await this.transaction(db, async client => {
        await this.applyInventory(client, installation, announced);
        return this.readSnapshot(client);
      });
      this.current = snapshot;
      return { snapshot, assignment: this.assignment(installation, announced), changed: true };
    });
  }

  private async applyInventory(db: Client, installation: string, inventory: Inventory): Promise<void> {
    const prior = this.snapshot.objects.get(installation) ?? new Map<string, ObjectRow>();
    for (const release of inventory.releases) {
      matchingAssignment(prior.get(release.ref), release.assignment, release.ref);
      await db.query(
        `UPDATE outbound_objects SET retired = true, published = false
         WHERE installation_id = $1 AND NOT retired AND
         (ref = $2 OR parent_id = (
           SELECT object_id FROM outbound_objects WHERE installation_id = $1 AND ref = $2 AND kind = 'window'
         ))`, [installation, release.ref],
      );
      await db.query(
        `INSERT INTO outbound_objects (installation_id, ref, retired) VALUES ($1, $2, true)
         ON CONFLICT DO NOTHING`, [installation, release.ref],
      );
    }

    const owned = await db.query<ObjectRow>('SELECT * FROM outbound_objects WHERE installation_id = $1', [installation]);
    const byRef = new Map(owned.rows.map(row => [row.ref, row]));
    const used = await db.query<Pick<ObjectRow, 'window_label' | 'pane_label'>>(
      'SELECT window_label, pane_label FROM outbound_objects WHERE NOT retired',
    );
    const letters = new Set(used.rows.map(row => row.window_label));
    const numbers = new Set(used.rows.map(row => row.pane_label));
    let nextWindow = 1n;
    let nextPane = 1n;

    async function claim(ref: string, kind: 'window' | 'pane', parent: string | null, expected: StoredAssignment | null) {
      const previous = byRef.get(ref);
      if (previous?.retired) throw new FleetError('retired_ref', 'This creation reference has been retired', { ref });
      matchingAssignment(previous, expected, ref);
      if (previous) {
        if (previous.kind !== kind) throw new FleetError('invalid_inventory', 'Creation reference changed object kind');
        if (previous.parent_id !== parent) {
          await db.query('UPDATE outbound_objects SET parent_id = $2, published = false WHERE object_id = $1',
            [previous.object_id, parent]);
          await recordParent(previous.object_id!, parent);
        }
        return previous.object_id!;
      }
      let windowLabel = null;
      let paneLabel = null;
      if (kind === 'window') {
        while (letters.has(token(nextWindow))) nextWindow++;
        windowLabel = token(nextWindow++);
      } else {
        while (numbers.has(String(nextPane))) nextPane++;
        paneLabel = String(nextPane++);
      }
      const result = await db.query<{ object_id: string }>(
        `INSERT INTO outbound_objects (installation_id, ref, object_id, kind, parent_id, window_label, pane_label)
         VALUES ($1,$2,nextval('outbound_object_ids'),$3,$4,$5,$6) RETURNING object_id`,
        [installation, ref, kind, parent, windowLabel, paneLabel],
      );
      const id = result.rows[0].object_id;
      await recordParent(id, parent);
      return id;
    }

    async function recordParent(pane: string, parent: string | null) {
      if (parent === null) return;
      await db.query(
        'INSERT INTO outbound_pane_parents (pane_id, window_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [pane, parent],
      );
    }

    for (const window of inventory.windows) {
      const parent = await claim(window.ref, 'window', null, window.assignment);
      for (const pane of window.panes) await claim(pane.ref, 'pane', parent, pane.assignment);
    }
    const refs = [
      ...inventory.windows.flatMap(window => [window.ref, ...window.panes.map(pane => pane.ref)]),
      ...inventory.releases.map(release => release.ref),
    ];
    let highest = BigInt(this.snapshot.installations.get(installation)!.highest_ref);
    for (const ref of refs) if (BigInt(ref) > highest) highest = BigInt(ref);
    await db.query('UPDATE outbound_installations SET inventory = $2, highest_ref = $3 WHERE id = $1',
      [installation, JSON.stringify(inventory), String(highest)]);
    await db.query('UPDATE outbound_fleet SET allocation_revision = allocation_revision + 1');
  }

  private assignment(installation: string, inventory: Inventory) {
    const ownWindows = new Map(this.snapshot.outstanding.filter(window => window.installationId === installation)
      .map(window => [window.ref, window]));
    const windows: AssignmentWindow[] = inventory.windows.map(({ ref, panes }) => {
      const { installationId, panes: assignedPanes, ...window } = ownWindows.get(ref)!;
      const byRef = new Map(assignedPanes.map(pane => [pane.ref, pane]));
      return { ...window, panes: panes.map(pane => byRef.get(pane.ref)!) };
    });
    return {
      revision: inventory.revision,
      windows,
      released: inventory.releases.map(({ ref }) => ({ ref })),
    };
  }

  async confirm(installation: string, revision: number): Promise<Snapshot> {
    return this.ordered(async () => {
      const saved = this.snapshot.installations.get(installation)!;
      if (saved.inventory?.revision !== revision) {
        throw new FleetError('stale_inventory', 'Only the current inventory can be confirmed');
      }
      if (Number(saved.confirmed_revision) === revision) return this.snapshot;
      const db = this.requirePrimary();
      const refs = saved.inventory.windows.flatMap(window => [window.ref, ...window.panes.map(pane => pane.ref)]);
      const snapshot = await this.transaction(db, async client => {
        await client.query(
          `UPDATE outbound_objects SET published = (ref = ANY($2::text[]))
           WHERE installation_id = $1 AND NOT retired AND published <> (ref = ANY($2::text[]))`,
          [installation, refs],
        );
        await client.query('UPDATE outbound_installations SET confirmed_revision = $2 WHERE id = $1',
          [installation, revision]);
        return this.readSnapshot(client);
      });
      this.current = snapshot;
      return snapshot;
    });
  }

  async resolveAnnotationSource(db: PostgresQuery, installation: string, source: {
    windowRef: string;
    paneRef?: string;
    windowAssignment: StoredAssignment | null;
    paneAssignment?: StoredAssignment | null;
  }): Promise<{ windowId: string | null; paneId: string | null }> {
    const result = await db.query<ObjectRow>(
      'SELECT * FROM outbound_objects WHERE installation_id = $1 AND ref = ANY($2::text[])',
      [installation, [source.windowRef, ...(source.paneRef ? [source.paneRef] : [])]],
    );
    const window = result.rows.find(row => row.ref === source.windowRef);
    const pane = result.rows.find(row => row.ref === source.paneRef);
    if (!window || (window.kind !== null && window.kind !== 'window') ||
        (source.paneRef && (!pane || (pane.kind !== null && pane.kind !== 'pane')))) {
      throw new FleetError('unknown_annotation_source', 'The original creation references have not been reconciled');
    }
    matchingAssignment(window, source.windowAssignment);
    matchingAssignment(pane, source.paneAssignment ?? null);
    if (pane?.object_id && window.object_id) {
      const history = await db.query(
        'SELECT 1 FROM outbound_pane_parents WHERE pane_id = $1 AND window_id = $2',
        [pane.object_id, window.object_id],
      );
      if (history.rows.length === 0) throw new FleetError('unknown_annotation_source', 'The pane did not belong to this source window');
    }
    return {
      windowId: window.object_id === null ? null : publicId('window', window.object_id),
      paneId: pane?.object_id == null ? null : publicId('pane', pane.object_id),
    };
  }
}
