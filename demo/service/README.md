# Surf Ace demonstration service

The standalone fleet service for the [outbound display demonstration](../../specs/outbound-display-demo.md) uses Node.js 22+ and a fresh PostgreSQL database. Run it from this directory.

```sh
npm ci
npm run build
DATABASE_URL=postgresql://localhost/surf_ace_demo PORT=8787 npm start
```

The service advertises `_surf-ace-demo._tcp` with TXT record `path=/ws`. A display or agent can use `SURF_ACE_DEMO_URL=ws://localhost:8787/ws` as its runtime hint. Set `HOST=127.0.0.1` or `HOST=::1` for a URL-only loopback instance. With `PORT=0`, the startup trace shows the ephemeral port. Use the isolated demonstration network.

Point a replacement service at the same PostgreSQL database to keep the fleet and allocations. Starting a second process on the same database fails before it listens or advertises. If the writer loses its database session, it withdraws the listener and drops its connections. Confirmed forwarding and directory reads use in-memory state while the writer still holds its session. A fresh database represents a separate fleet. Each database must have one authoritative PostgreSQL primary.

The directory includes confirmed addresses and marks disconnected owners offline. Disconnects and omitted inventory entries leave reservations intact. Clients must withdraw badges before releasing their creation references. A replacement can reuse the label with a new ID and generation. Commands use the resolved IDs and generations. When a forwarded command loses its display session before a reply, the service closes the caller socket so the caller can reconcile the saved request through `status`.

The service emits JSON lines to stderr. `allocationTrace` contains all outstanding assignments, including pending and offline reservations, at startup and after each accepted new inventory revision. `directoryTrace` contains the published directory and presence revision. Creation references appear in the allocation trace only.

## Service exercise

Build as above. Create two fresh databases in a disposable local PostgreSQL
cluster, then run:

```sh
DATABASE_URL=postgresql://localhost/surf_ace_demo \
SECOND_DATABASE_URL=postgresql://localhost/surf_ace_other \
npm run exercise > exercise.out 2> exercise.trace
```

The exercise starts the compiled service on ephemeral loopback ports and
uses WebSocket peers with identical local creation references. It checks
pending and confirmed reservations, routing while PostgreSQL has an
allocation blocked, a competing writer, interruption and same-store
restart, receipt reconciliation, socket replacement, stale attempts after
reuse, independent fleets, and writer session loss. It sends multimegabyte payloads through PDF
and capture fields while handling other commands. The peers model the
display receipt exchange. Exercise Bonjour discovery, file rendering and
physical badge presentation with the integrated clients.
