import { readFile } from 'node:fs/promises';
import { Client } from 'pg';

export type StoreHead = { fleetId: string; head: string };
type WitnessHead = { fleetId: string; accepted: string | null; prepared: string | null };

export class ContinuityError extends Error {}

export async function lockWriter(client: Client, description: string): Promise<void> {
  await client.query('SET synchronous_commit = on');
  const result = await client.query<{ acquired: boolean }>(
    'SELECT pg_try_advisory_lock(1396786245, 1) AS acquired',
  );
  if (!result.rows[0].acquired) {
    throw new ContinuityError(`This ${description} already has an active fleet writer`);
  }
}

export class Witness {
  private readonly db: Client;
  private held = false;

  constructor(url: string, onLost: (error: Error) => void) {
    this.db = new Client({ connectionString: url, keepAlive: true });
    this.db.on('error', error => {
      this.held = false;
      onLost(error);
    });
    this.db.on('end', () => {
      if (!this.held) return;
      this.held = false;
      onLost(new Error('The PostgreSQL witness session ended'));
    });
  }

  get ownsFleet(): boolean {
    return this.held;
  }

  async connect(): Promise<void> {
    await this.db.connect();
    await lockWriter(this.db, 'witness');
    this.held = true;
    await this.db.query(await readFile(new URL('../sql/witness.sql', import.meta.url), 'utf8'));
  }

  async reconcile(store: StoreHead | undefined): Promise<void> {
    const result = await this.db.query<WitnessHead>(`
      SELECT fleet_id AS "fleetId", accepted_head AS accepted, prepared_head AS prepared
      FROM outbound_fleet_witness
    `);
    const current = result.rows[0];
    if (!store && !current) return;
    if (!store && current?.accepted === null && current.prepared !== null) {
      await this.db.query(
        `DELETE FROM outbound_fleet_witness
         WHERE fleet_id = $1 AND accepted_head IS NULL AND prepared_head = $2`,
        [current.fleetId, current.prepared],
      );
      return;
    }
    if (!store || !current || store.fleetId !== current.fleetId) {
      throw new ContinuityError('Fleet continuity cannot be established between the store and witness');
    }
    if (current.prepared === store.head) {
      await this.accept(store);
    } else if (current.accepted !== store.head) {
      throw new ContinuityError('Fleet store head does not match the durable witness');
    } else if (current.prepared !== null) {
      await this.db.query(
        `UPDATE outbound_fleet_witness SET prepared_head = NULL
         WHERE fleet_id = $1 AND accepted_head = $2 AND prepared_head = $3`,
        [store.fleetId, store.head, current.prepared],
      );
    }
  }

  async prepare(previous: StoreHead | undefined, next: StoreHead): Promise<void> {
    if (!previous) {
      await this.db.query(
        'INSERT INTO outbound_fleet_witness (fleet_id, prepared_head) VALUES ($1, $2)',
        [next.fleetId, next.head],
      );
      return;
    }
    const result = await this.db.query(
      `UPDATE outbound_fleet_witness SET prepared_head = $3
       WHERE fleet_id = $1 AND accepted_head = $2 AND prepared_head IS NULL`,
      [previous.fleetId, previous.head, next.head],
    );
    if (result.rowCount !== 1) throw new ContinuityError('Fleet witness changed before prepare');
  }

  async accept(next: StoreHead): Promise<void> {
    const result = await this.db.query(
      `UPDATE outbound_fleet_witness SET accepted_head = $2, prepared_head = NULL
       WHERE fleet_id = $1 AND prepared_head = $2`,
      [next.fleetId, next.head],
    );
    if (result.rowCount !== 1) throw new ContinuityError('Fleet witness did not accept the prepared head');
  }

  async nextDirectoryRevision(): Promise<number> {
    const result = await this.db.query<{ directory_revision: string }>(
      'UPDATE outbound_fleet_witness SET directory_revision = directory_revision + 1 RETURNING directory_revision',
    );
    return Number(result.rows[0].directory_revision);
  }

  async close(): Promise<void> {
    this.held = false;
    await this.db.end();
  }
}
