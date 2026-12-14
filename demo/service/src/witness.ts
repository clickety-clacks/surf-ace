import { Client } from 'pg';

export type StoreHead = { fleetId: string; head: string };
type WitnessHead = { fleetId: string; accepted: string | null; prepared: string | null };

export async function lockWriter(db: Client, description: string): Promise<void> {
  await db.query('SET synchronous_commit = on');
  const lock = await db.query<{ acquired: boolean }>(
    'SELECT pg_try_advisory_lock(1396786245, 1) AS acquired',
  );
  if (!lock.rows[0].acquired) {
    throw new Error(`This ${description} already has an active demo fleet writer`);
  }
}

export class Witness {
  private readonly db: Client;

  constructor(url: string, onLost: (error: Error) => void) {
    this.db = new Client({ connectionString: url, keepAlive: true });
    this.db.on('error', onLost);
  }

  async start(store: StoreHead | undefined): Promise<void> {
    await this.db.connect();
    // The same lock key also rejects configurations that point both URLs to
    // the same database, even when expressed with different connection strings.
    await lockWriter(this.db, 'witness');
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS demo_fleet_witness (
        singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
        fleet_id uuid NOT NULL,
        accepted_head uuid,
        prepared_head uuid
      )
    `);
    const result = await this.db.query<WitnessHead>(`
      SELECT fleet_id AS "fleetId", accepted_head AS accepted, prepared_head AS prepared
      FROM demo_fleet_witness
    `);
    const current = result.rows[0];
    if (!store && !current) return;
    if (!store && current?.accepted === null && current.prepared !== null) {
      // Bootstrap never committed or published a fleet.
      await this.db.query(
        `DELETE FROM demo_fleet_witness
         WHERE fleet_id = $1 AND accepted_head IS NULL AND prepared_head = $2`,
        [current.fleetId, current.prepared],
      );
      return;
    }
    if (!store || !current || store.fleetId !== current.fleetId) {
      throw new Error('Fleet continuity cannot be established between the store and witness');
    }
    if (current.prepared === store.head) {
      // The store contains the exact successor that the witness prepared.
      // Finish the interrupted commit before serving the directory.
      await this.accept(store);
    } else if (current.accepted !== store.head) {
      throw new Error('Fleet store head does not match the durable witness');
    } else if (current.prepared !== null) {
      // The accepted head is intact. The unwitnessed successor was never
      // published, so a retry may create a fresh successor under the locks.
      await this.db.query(
        `UPDATE demo_fleet_witness SET prepared_head = NULL
         WHERE fleet_id = $1 AND accepted_head = $2 AND prepared_head = $3`,
        [store.fleetId, store.head, current.prepared],
      );
    }
  }

  async prepare(previous: StoreHead | undefined, next: StoreHead): Promise<void> {
    if (!previous) {
      await this.db.query(
        'INSERT INTO demo_fleet_witness (fleet_id, prepared_head) VALUES ($1, $2)',
        [next.fleetId, next.head],
      );
    } else {
      const updated = await this.db.query(
        `UPDATE demo_fleet_witness SET prepared_head = $3
         WHERE fleet_id = $1 AND accepted_head = $2 AND prepared_head IS NULL`,
        [previous.fleetId, previous.head, next.head],
      );
      if (updated.rowCount !== 1) throw new Error('Fleet witness changed before preparing the next head');
    }
  }

  async accept(next: StoreHead): Promise<void> {
    const updated = await this.db.query(
      `UPDATE demo_fleet_witness SET accepted_head = $2, prepared_head = NULL
       WHERE fleet_id = $1 AND prepared_head = $2`,
      [next.fleetId, next.head],
    );
    if (updated.rowCount !== 1) throw new Error('Fleet witness did not accept the prepared head');
  }

  async close(): Promise<void> {
    await this.db.end();
  }
}
