# Surf Ace demonstration service

The standalone fleet service for the [outbound display demonstration](../../specs/outbound-display-demo.md) uses Node.js 22+ and PostgreSQL. Run it from this directory.

```sh
npm ci
npm run build
DATABASE_URL=postgresql://localhost/surf_ace_demo \
WITNESS_DATABASE_URL=postgresql://localhost/surf_ace_demo_witness \
PORT=8787 npm start
```

The service advertises `_surf-ace-demo._tcp` with TXT record `path=/ws`. A display or agent can use `SURF_ACE_DEMO_URL=ws://localhost:8787/ws` as its runtime hint. Set `HOST=127.0.0.1` or `HOST=::1` for a URL-only loopback instance. With `PORT=0`, the startup trace shows the ephemeral port.

## Store and witness

- **Fresh fleet.** Provision two empty databases, one for fleet state and one for its sole witness. Use one authoritative PostgreSQL primary for each, with durable commits. The service initializes both and writes the first fleet ID and continuity head. Use a different pair for each independent fleet.
- **Restart or replacement.** Use the same store and witness. The service locks both databases and verifies that the fleet and store head match the external witness before listening or advertising. Restart discards an unaccepted prepare when the store still has the accepted head, including an interrupted first bootstrap. If the store already contains the prepared head, restart completes its acceptance before serving. The witness also excludes another process using a copy of the store.
- **Restore.** Keep the witness outside the store's backup and restore boundary. Restore the store through the exact head accepted by that witness, or through its prepared head when acceptance was interrupted. An older backup that would lose an accepted head, a missing witness for an existing fleet, or a store with neither witnessed head stops startup. Keep the witness intact and recover the matching store from its authoritative backup and WAL. If the matching head cannot be recovered, a new empty pair creates a new fleet identity. A rollout from an earlier demonstration without a witness also uses a fresh pair.
- **Independent durability.** Keep every service for this fleet on the same authoritative witness. Co-restoring or forking both sources removes the external evidence needed to detect rollback. In loopback proof, separate databases can share one disposable cluster because only the store database is copied or restored. Losing either writer connection terminates service. A locked or slow store transaction leaves existing confirmed routing in memory while writer ownership holds.

The witness stores the accepted head and any successor prepared before the store commit. After committing the store, the service confirms the new head in the witness before publishing names or acknowledging enrollment. This follows the allocator's external-head check without requiring its production replication setup.

## Directory and receipts

The directory includes confirmed addresses and marks disconnected owners offline. Disconnects and omitted inventory entries leave reservations intact. Withdraw badges before releasing creation references. A replacement can reuse the label with a new ID and generation. Commands use the resolved IDs and generations.

A forwarded show, open, split or close gets an immediate `pending` result with its original request ID. The service keeps the in-flight handoff while that display connection lives, including after the caller leaves. A status check gets `pending` during that handoff, then reads the display's own receipt. After a service restart, the display is the source for reconciliation. Inspect and capture still wait for their display reply.

The service emits JSON lines to stderr. `allocationTrace` contains all outstanding assignments, including pending and offline reservations, at startup and after each accepted new inventory revision. `directoryTrace` contains the published directory and presence revision. Creation references appear in the allocation trace only.

## Service exercise

Build as above. Create five fresh databases in a disposable local PostgreSQL
cluster and put `pg_dump` and `psql` on your path. The exercise uses the
last database to restore a real backup taken before the first allocations.

```sh
DATABASE_URL=postgresql://localhost/surf_ace_demo \
WITNESS_DATABASE_URL=postgresql://localhost/surf_ace_demo_witness \
SECOND_DATABASE_URL=postgresql://localhost/surf_ace_other \
SECOND_WITNESS_DATABASE_URL=postgresql://localhost/surf_ace_other_witness \
STALE_DATABASE_URL=postgresql://localhost/surf_ace_stale \
npm run exercise > exercise.out 2> exercise.trace
```

The exercise uses real service processes, PostgreSQL and WebSocket peers.
It tests abrupt stops before the initial and subsequent store commits,
rejoin and repeated inventory after rollback, stale-restore refusal, and
stalled mutation and status after the caller
leaves, pending and confirmed reservations, forwarding during blocked
allocation and large transfers, competing writers, restart and receipt
reconciliation, socket replacement, reuse and independent fleets. Probe
Bonjour discovery, file rendering and badge presentation with the integrated
clients.
