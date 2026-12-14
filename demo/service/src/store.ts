import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Client } from 'pg';
import { type Inventory, ProtocolError } from './protocol.js';
import { lockWriter, type StoreHead, Witness } from './witness.js';

const schema = `
  CREATE SEQUENCE IF NOT EXISTS installation_ids;
  CREATE SEQUENCE IF NOT EXISTS object_ids;
  CREATE TABLE IF NOT EXISTS fleet (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    id uuid NOT NULL,
    continuity_head uuid,
    allocation_revision bigint NOT NULL DEFAULT 1,
    directory_revision bigint NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS installations (
    id bigint PRIMARY KEY DEFAULT nextval('installation_ids'),
    inventory jsonb
  );
  CREATE TABLE IF NOT EXISTS objects (
    installation_id bigint NOT NULL REFERENCES installations,
    ref text NOT NULL,
    object_id bigint UNIQUE,
    kind text CHECK (kind IN ('window', 'pane')),
    parent_id bigint REFERENCES objects (object_id),
    window_label text,
    pane_label bigint,
    retired boolean NOT NULL DEFAULT false,
    published boolean NOT NULL DEFAULT false,
    PRIMARY KEY (installation_id, ref)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS outstanding_window_labels
    ON objects (window_label) WHERE NOT retired;
  CREATE UNIQUE INDEX IF NOT EXISTS outstanding_pane_labels
    ON objects (pane_label) WHERE NOT retired;
`;

type ObjectRow = {
  installation_id: string;
  ref: string;
  object_id: string;
  kind: 'window' | 'pane';
  parent_id: string | null;
  window_label: string;
  pane_label: string;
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
type RowWindow = Omit<Window, 'panes'> & { ref: string; panes: (Pane & { ref: string })[] };

type Revisions = { allocation_revision: string; directory_revision: string };
type Snapshot = {
  allocationRevision: number;
  directoryRevision: number;
  outstanding: RowWindow[];
  directory: Window[];
};

// Enumerate the shortest lowercase window tokens in alphabetic order.
function windowToken(index: bigint): string {
  let token = '';
  while (index > 0n) {
    index -= 1n;
    token = String.fromCharCode(97 + Number(index % 26n)) + token;
    index /= 26n;
  }
  return token;
}

function windows(rows: ObjectRow[], publishedOnly: boolean): RowWindow[] {
  const result = new Map<string, RowWindow>();
  for (const row of rows) {
    if (row.kind === 'window' && (!publishedOnly || row.published)) {
      result.set(row.object_id, {
        installationId: row.installation_id,
        ref: row.ref,
        windowId: row.object_id,
        windowLabel: row.window_label,
        windowGeneration: Number(row.object_id),
        panes: [],
      });
    }
  }
  for (const row of rows) {
    if (row.parent_id !== null && (!publishedOnly || row.published)) {
      result.get(row.parent_id)?.panes.push({
        ref: row.ref,
        paneId: row.object_id,
        paneLabel: Number(row.pane_label),
        paneGeneration: Number(row.object_id),
      });
    }
  }
  return [...result.values()];
}

export class Store {
  private readonly db: Client;
  private readonly witness: Witness;
  private head?: StoreHead;
  fleetId = '';

  constructor(connectionString: string, witnessURL: string, private readonly onLost: (error: Error) => void) {
    this.db = new Client({ connectionString, keepAlive: true });
    this.db.on('error', onLost);
    this.witness = new Witness(witnessURL, onLost);
  }

  async start(): Promise<Snapshot> {
    await this.db.connect();
    await lockWriter(this.db, 'database');
    await this.db.query(schema);
    const fleet = await this.db.query<StoreHead>('SELECT id AS "fleetId", continuity_head AS head FROM fleet');
    this.head = fleet.rows[0];
    await this.witness.start(this.head);
    this.fleetId = this.head?.fleetId ?? randomUUID();
    return this.transaction(async markChanged => {
      if (!this.head) await this.db.query('INSERT INTO fleet (id) VALUES ($1)', [this.fleetId]);
      await this.advanceDirectory();
      markChanged();
      return this.snapshot();
    });
  }

  async close(): Promise<void> {
    await Promise.all([this.db.end(), this.witness.close()]);
  }

  async enroll(saved: string | null): Promise<string> {
    if (saved === null) {
      return this.transaction(async markChanged => {
        const result = await this.db.query<{ id: string }>('INSERT INTO installations DEFAULT VALUES RETURNING id');
        markChanged();
        return result.rows[0].id;
      });
    }
    const result = await this.db.query<{ id: string }>('SELECT id FROM installations WHERE id::text = $1', [saved]);
    if (result.rowCount === 0) {
      throw new ProtocolError('unknown_installation', 'Installation is absent from this fleet');
    }
    return result.rows[0].id;
  }

  // Membership operations run in order. No changed assignment leaves the
  // service until both the primary commit and its external witness are durable.
  private async transaction<T>(operation: (markChanged: () => void) => Promise<T>): Promise<T> {
    await this.db.query('BEGIN');
    let changed = false;
    let attemptingWitness = false;
    try {
      const result = await operation(() => { changed = true; });
      if (!changed) {
        await this.db.query('COMMIT');
        return result;
      }
      const next = { fleetId: this.fleetId, head: randomUUID() };
      await this.db.query('UPDATE fleet SET continuity_head = $1', [next.head]);
      attemptingWitness = true;
      await this.witness.prepare(this.head, next);
      await this.db.query('COMMIT');
      await this.witness.accept(next);
      this.head = next;
      return result;
    } catch (error) {
      if (attemptingWitness) {
        this.onLost(error instanceof Error ? error : new Error(String(error)));
      }
      await this.db.query('ROLLBACK').catch(() => {});
      throw error;
    }
  }

  async bumpDirectory(): Promise<number> {
    return this.transaction(async markChanged => {
      const revision = await this.advanceDirectory();
      markChanged();
      return revision;
    });
  }

  private async advanceDirectory(): Promise<number> {
    const result = await this.db.query<Revisions>(
      'UPDATE fleet SET directory_revision = directory_revision + 1 RETURNING directory_revision',
    );
    return Number(result.rows[0].directory_revision);
  }

  private async snapshot(): Promise<Snapshot> {
    const revision = await this.db.query<Revisions>('SELECT allocation_revision, directory_revision FROM fleet');
    const objects = await this.db.query<ObjectRow>(
      'SELECT * FROM objects WHERE NOT retired ORDER BY object_id',
    );
    return {
      allocationRevision: Number(revision.rows[0].allocation_revision),
      directoryRevision: Number(revision.rows[0].directory_revision),
      outstanding: windows(objects.rows, false),
      directory: windows(objects.rows, true).map(({ ref, panes, ...window }) => ({
        ...window,
        panes: panes.map(({ ref, ...pane }) => pane),
      })),
    };
  }

  private async savedInventory(installation: string): Promise<Inventory | null> {
    const result = await this.db.query<{ inventory: Inventory | null }>(
      'SELECT inventory FROM installations WHERE id = $1', [installation],
    );
    return result.rows[0].inventory;
  }

  private async retire(installation: string, ref: string): Promise<number> {
    const result = await this.db.query(
      `UPDATE objects SET retired = true, published = false
       WHERE installation_id = $1 AND NOT retired AND
       (ref = $2 OR parent_id = (
         SELECT object_id FROM objects WHERE installation_id = $1 AND ref = $2 AND kind = 'window'
       ))`,
      [installation, ref],
    );
    // A release may reach the service before a lost or aborted first claim.
    await this.db.query(
      'INSERT INTO objects (installation_id, ref, retired) VALUES ($1, $2, true) ON CONFLICT DO NOTHING',
      [installation, ref],
    );
    return result.rowCount ?? 0;
  }

  async announce(installation: string, inventory: Inventory) {
    return this.transaction(async markChanged => {
      const saved = await this.savedInventory(installation);
      if (saved && inventory.revision < saved.revision) {
        throw new ProtocolError('stale_inventory', 'A newer inventory has already been accepted');
      }
      const changed = saved?.revision !== inventory.revision;
      if (!changed && !isDeepStrictEqual(saved, inventory)) {
        throw new ProtocolError('invalid_inventory', 'An accepted revision must be replayed unchanged');
      }

      let directoryChanged = false;
      if (changed) {
        for (const { ref } of inventory.releases) {
          if (await this.retire(installation, ref)) directoryChanged = true;
        }
        const own = await this.db.query<ObjectRow>('SELECT * FROM objects WHERE installation_id = $1', [installation]);
        const byRef = new Map(own.rows.map(row => [row.ref, row]));
        const used = await this.db.query<Pick<ObjectRow, 'window_label' | 'pane_label'>>(
          'SELECT window_label, pane_label FROM objects WHERE NOT retired',
        );
        const letters = new Set(used.rows.map(row => row.window_label));
        const numbers = new Set(used.rows.map(row => row.pane_label));
        let windowIndex = 1n;
        let paneNumber = 1n;

        const claim = async (ref: string, kind: ObjectRow['kind'], parent: string | null) => {
          const previous = byRef.get(ref);
          if (previous?.retired || (previous && previous.kind !== kind)) {
            throw new ProtocolError('invalid_inventory', 'A creation reference cannot be reused');
          }
          if (previous) {
            if (previous.parent_id !== parent) {
              await this.db.query(
                'UPDATE objects SET parent_id = $2, published = false WHERE object_id = $1',
                [previous.object_id, parent],
              );
              directoryChanged = true;
            }
            return previous.object_id;
          }

          let letter = null;
          let number = null;
          if (kind === 'window') {
            while (letters.has(windowToken(windowIndex))) windowIndex++;
            letter = windowToken(windowIndex++);
          } else {
            while (numbers.has(String(paneNumber))) paneNumber++;
            number = String(paneNumber++);
          }
          const result = await this.db.query<{ object_id: string }>(
            `INSERT INTO objects (installation_id, ref, object_id, kind, parent_id, window_label, pane_label)
             VALUES ($1, $2, nextval('object_ids'), $3, $4, $5, $6) RETURNING object_id`,
            [installation, ref, kind, parent, letter, number],
          );
          return result.rows[0].object_id;
        };

        for (const window of inventory.windows) {
          const parent = await claim(window.ref, 'window', null);
          for (const pane of window.panes) await claim(pane.ref, 'pane', parent);
        }
        await this.db.query('UPDATE installations SET inventory = $2 WHERE id = $1', [installation, JSON.stringify(inventory)]);
        await this.db.query('UPDATE fleet SET allocation_revision = allocation_revision + 1');
        if (directoryChanged) await this.advanceDirectory();
        markChanged();
      }

      const snapshot = await this.snapshot();
      const ownWindows = new Map(snapshot.outstanding
        .filter(window => window.installationId === installation).map(window => [window.ref, window]));
      const assigned = inventory.windows.map(({ ref, panes }) => {
        const window = ownWindows.get(ref)!;
        const ownPanes = new Map(window.panes.map(pane => [pane.ref, pane]));
        return {
          ref,
          windowId: window.windowId,
          windowLabel: window.windowLabel,
          windowGeneration: window.windowGeneration,
          panes: panes.map(pane => ownPanes.get(pane.ref)!),
        };
      });
      return { snapshot, assigned, changed, directoryChanged };
    });
  }

  async confirm(installation: string, revision: number, presenceChanged: boolean) {
    return this.transaction(async markChanged => {
      const inventory = await this.savedInventory(installation);
      if (!inventory || inventory.revision !== revision) {
        throw new ProtocolError('stale_inventory', 'Only the current inventory can be confirmed');
      }
      const refs = inventory.windows.flatMap(window => [window.ref, ...window.panes.map(pane => pane.ref)]);
      const result = await this.db.query(
        `UPDATE objects SET published = (ref = ANY($2::text[]))
         WHERE installation_id = $1 AND NOT retired AND published <> (ref = ANY($2::text[]))`,
        [installation, refs],
      );
      const changed = presenceChanged || result.rowCount !== 0;
      if (changed) {
        await this.advanceDirectory();
        markChanged();
      }
      return { changed, snapshot: await this.snapshot() };
    });
  }
}
