# Surf Ace demonstration service

The standalone fleet service for the [outbound display demonstration](../../specs/outbound-display-demo.md) uses Node.js 22+ and a fresh PostgreSQL database. Run it from this directory.

```sh
npm ci
npm run build
DATABASE_URL=postgresql://localhost/surf_ace_demo PORT=8787 npm start
```

The service advertises `_surf-ace-demo._tcp` with TXT record `path=/ws`. A display or agent can use `SURF_ACE_DEMO_URL=ws://localhost:8787/ws` as its runtime hint. Set `HOST=127.0.0.1` or `HOST=::1` for a URL-only loopback instance. With `PORT=0`, the startup trace shows the ephemeral port. The service validates neither credentials nor network origin in this demonstration. Use the isolated demonstration network.

Point a replacement service at the same PostgreSQL database to keep the fleet and allocations. Starting a second process on the same database fails before it listens or advertises. If the writer loses its database session, it withdraws the listener and drops its connections. Confirmed forwarding and directory reads use in-memory state while the writer still holds its session. A fresh database represents a separate fleet. Each database must have one authoritative PostgreSQL primary.

The directory includes confirmed addresses and marks disconnected owners offline. Disconnects and omitted inventory entries leave reservations intact. Clients must withdraw badges before releasing their creation references. A replacement can reuse the label with a new ID and generation. Commands use the resolved IDs and generations. When a forwarded command loses its display session before a reply, the service closes the caller socket so the caller can reconcile the saved request through `status`.

The service emits JSON lines to stderr. `allocationTrace` contains all outstanding assignments, including pending and offline reservations, at startup and after each accepted new inventory revision. `directoryTrace` contains the published directory and presence revision. Creation references appear in the allocation trace only.
