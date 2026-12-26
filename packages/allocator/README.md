# Surf Ace fleet service

The fleet service runs one outbound WebSocket endpoint for displays and
agents. It owns enrollment, confirmed addresses, routing and the annotation
journal. The display supplies command receipts and continues local work if
the service is unavailable.

## Build and run

Use Node.js 22 or newer and the repository's pnpm workspace.

```sh
pnpm --filter @surf-ace/protocol build
pnpm --filter @surf-ace/allocator build
```

The foreground entry is `packages/allocator/dist/main.js`. The packaged
`surf-ace-server` launcher supplies the same configuration. For local use:

```sh
DATABASE_URL=postgresql://localhost/surf_ace \
WITNESS_DATABASE_URL=postgresql://localhost/surf_ace_witness \
SURF_ACE_BUILD_VERSION="$product_version" SURF_ACE_BUILD_COMMIT="$source_commit" \
HOST=127.0.0.1 PORT=8787 node packages/allocator/dist/main.js
```

Release packaging supplies the exact source version and commit in
`build.json` alongside `dist/` and `sql/`. A local build supplies them with
the two environment variables above. The entry keeps
the `sql/` directory alongside `dist/`. It initializes `fleet.sql` and
`annotation-journal.sql` on the primary and `witness.sql` on the independent
witness. The first outbound release uses two fresh databases. Subsequent
builds start against the existing databases.

The service emits a JSON `listening` record with fleet ID and bound port
(`event: "listening"` for the foreground launcher)
after it has verified both databases and opened the socket. Loopback binds
use a runtime service URL such as `ws://127.0.0.1:8787/ws`. On a network bind,
the service advertises `_surf-ace-fleet._tcp` with the actual port and
`v=1`, `path=/ws`, `fleetId` and `scheme=ws` TXT fields.

## Continuity and service loss

Use one authoritative primary and one authoritative witness per fleet.
The witness belongs outside the primary's backup and restore boundary.
Stop the foreground process and wait for exit before restarting or
upgrading. Use the same two database URLs for the new process.

Restart and primary reconnection take the same recovery decision before
any write resumes. They verify the accepted head or recover its exact
prepared successor. If the store still holds the accepted head, an
unaccepted prepare can be dropped. The service logs the decision as a
`storeReconciled` record. A stale primary that would lose published work
or an established fleet without its witness cannot serve a directory.
Recover the matching store from its authoritative backup and WAL. A
coordinated rollback of both databases removes the independent evidence
necessary to distinguish a stale restore.

During primary-store interruption, confirmed routes and protocol heartbeats
remain usable while the same service holds witness ownership. New
enrollments, inventory changes and journal writes are refused as
temporarily unavailable until storage reconciliation finishes. Losing the witness closes the service endpoint. On
process restart the display can reconcile an interrupted request with
its original target. The service stores no offline command queue.

## Service exercise

With the repository packages built and PostgreSQL commands `initdb`,
`pg_ctl`, `createdb`, `pg_dump` and `psql` on the path:

```sh
SURF_ACE_BUILD_VERSION="$product_version" SURF_ACE_BUILD_COMMIT="$source_commit" \
  packages/allocator/exercise-postgres.sh
```

The runner creates and stops its own loopback primary and witness, checks
the package's foreground entry, and saves the output and service trace
in its disposable proof directory. It exercises real backup rejection,
bootstrap and inventory interruption, duplicate releases and reuse,
binary transfer backpressure, pending status, a stopped primary, a
refused witness acceptance and a lost connection during reconnection, and
witness loss. Its WebSocket peers exercise the service; platform rendering,
network discovery and packaged CLI use are covered by the integrated
product exercise.
