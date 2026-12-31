# Surf Ace fleet service

The fleet service runs one outbound WebSocket endpoint for displays and
agents. It owns enrollment, confirmed addresses, routing and the annotation
journal and authoritative Notes store. The display supplies command receipts and continues local work if
the service is unavailable.

## Notes store

The approved [Notes specification](../../specs/notes.md) governs this store.
The [shared service contract](../protocol/notes-service.md) describes every
record, message, binary asset and optional bridge consumer. Notes writes use
this service's existing outbound session and primary/witness transaction path.
Separate permanent IDs deduplicate revisions, Send requests, acceptances and
replies across reconnects. A durable Notes receipt follows witness acceptance;
it is distinct from transfer completion and responder acceptance.

Save/Done creates no request or wake. Only Send creates work for `notes.wait`
consumers. The optional harness bridge consumes routed pending requests,
resolves the captured conversation reference for pending work and records retired
destinations with `notes.unassign`. Acceptance is final, including when the
accepting conversation ends. Pending-only unassignment is serialized against
acceptance; an already accepted or answered request returns a durable
`applied: false` receipt and keeps its original ownership/history. Explicit claim
IDs and optional accepting provenance remain, but there is no retirement requeue
operation or accepted-session lifecycle observation.

`fleet.sql` initializes the Notes tables alongside fleet state. Revisions,
original image blobs and request/reply history are authoritative; the coalesced
Notes change feed has no reader acknowledgements or unread retention barrier.
Closed notes expire after 30 days on store maintenance/access, while open notes
are never automatically deleted. Minimal receipt tombstones prevent a late
retry from resurrecting an expired note or duplicating a request/reply.

New dual-delivered captures explicitly bind their original journal source to
the offline-minted Notes revision. `notes.save.journalSource` commits the binding
with the capture; `annotation.append.notesRevision` preserves the original event
and sequence outside its canonical payload. Old backfilled IDs remain readable
aliases with immutable history while list/feed expose one canonical note. The
shared contract describes older-peer retries, frame candidate lookup and unknown
legacy provenance; clients must preserve original local bytes and operations.

Retained completed annotation frames are copied before startup compaction,
one image at a time. New completed frames are preserved in the same witnessed
transaction as their original journal receipt, including original-source
retries. The legacy record keeps its original context and units. This service
preserves the journal's budgets, source receipts, acknowledgements and explicit
resume gaps. Under budget pressure a contiguous prefix of completed drawing
bodies can be removed without reader acknowledgement only when the exact raw
record and originally present image assets remain attached to a retained Notes
revision. Unpreserved drawings stop that prefix; other record classes keep their
existing rules. Idle maintenance retains the existing 30-day feed age. Removing
a derived body never deletes Notes, request/reply history or retry identity.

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
enrollments, inventory changes and journal writes wait for storage
reconciliation. Losing the witness closes the service endpoint. On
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
refused witness acceptance, a lost connection during and just after
reconnection, and witness loss. Its WebSocket peers exercise the
service; platform rendering, network discovery and packaged CLI use are
covered by the integrated product exercise.
