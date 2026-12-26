import { readFile } from 'node:fs/promises';
import { Client } from 'pg';

export type StoreHead = { fleetId: string; head: string };
type WitnessHead = { fleetId: string; accepted: string | null; prepared: string | null };

export class ContinuityError extends Error {}

// A write prepares its successor head in the witness, commits it in the
// store, then accepts it in the witness. A crash or lost connection can stop
// between any two of those steps. Startup and primary reconnection both read
// the two heads and take exactly one of these decisions before any address
// or journal write resumes.
export type RecoveryDecision =
  // Neither database holds a fleet yet.
  | { kind: 'new_fleet' }
  // The fleet's first write was prepared but the store never committed it.
  | { kind: 'discard_first_preparation'; witness: WitnessHead }
  // The store holds the accepted head and nothing is prepared.
  | { kind: 'agreed'; head: StoreHead }
  // The store committed the prepared head before the witness accepted it.
  | { kind: 'accept_prepared'; head: StoreHead }
  // The store kept the accepted head; its prepared successor never committed.
  | { kind: 'drop_preparation'; head: StoreHead; prepared: string }
  // Continuity cannot be established. Fleet ownership ends.
  | { kind: 'stop'; reason: string };

export function decideRecovery(
  store: StoreHead | undefined, witness: WitnessHead | undefined, fleetId: string | undefined,
): RecoveryDecision {
  if (fleetId !== undefined && store?.fleetId !== fleetId) {
    return { kind: 'stop', reason: 'The recovered database belongs to a different fleet' };
  }
  if (!store && !witness) return { kind: 'new_fleet' };
  if (!store && witness?.accepted === null && witness.prepared !== null) {
    return { kind: 'discard_first_preparation', witness };
  }
  if (!store || !witness || store.fleetId !== witness.fleetId) {
    return { kind: 'stop', reason: 'Fleet continuity cannot be established between the store and witness' };
  }
  if (witness.prepared === store.head) return { kind: 'accept_prepared', head: store };
  if (witness.accepted !== store.head) return { kind: 'stop', reason: 'Fleet store head does not match the durable witness' };
  if (witness.prepared !== null) return { kind: 'drop_preparation', head: store, prepared: witness.prepared };
  return { kind: 'agreed', head: store };
}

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

  async connect(): Promise<void> {
    await this.db.connect();
    await lockWriter(this.db, 'witness');
    this.held = true;
    await this.db.query(await readFile(new URL('../sql/witness.sql', import.meta.url), 'utf8'));
  }

  // Reads the witness, takes the recovery decision for this store head and
  // applies it. The caller resumes from the returned decision's head.
  async reconcile(store: StoreHead | undefined, fleetId: string | undefined): Promise<RecoveryDecision> {
    const result = await this.db.query<WitnessHead>(`
      SELECT fleet_id AS "fleetId", accepted_head AS accepted, prepared_head AS prepared
      FROM outbound_fleet_witness
    `);
    const decision = decideRecovery(store, result.rows[0], fleetId);
    switch (decision.kind) {
      case 'stop':
        throw new ContinuityError(decision.reason);
      case 'discard_first_preparation':
        await this.db.query(
          `DELETE FROM outbound_fleet_witness
           WHERE fleet_id = $1 AND accepted_head IS NULL AND prepared_head = $2`,
          [decision.witness.fleetId, decision.witness.prepared],
        );
        break;
      case 'accept_prepared':
        await this.accept(decision.head);
        break;
      case 'drop_preparation':
        await this.db.query(
          `UPDATE outbound_fleet_witness SET prepared_head = NULL
           WHERE fleet_id = $1 AND accepted_head = $2 AND prepared_head = $3`,
          [decision.head.fleetId, decision.head.head, decision.prepared],
        );
        break;
    }
    return decision;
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
