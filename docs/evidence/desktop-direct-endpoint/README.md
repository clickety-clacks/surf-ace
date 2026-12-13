# Desktop direct endpoint acceptance

An ordinary desktop launch previously registered without a direct endpoint unless
`SURF_ACE_DIRECT_ENDPOINT` was supplied. Registry-based controllers could find the
window but could not reach its client.

The client now selects its own interface address and the port its direct listener
actually bound, and registers that route as `client-reported`. Explicit overrides
remain `configured`. If there is no interface address, listener metadata allows
the registry to supply its observed peer route. Listener availability refreshes
registration without delaying restored-window startup or changing retry policy.

## End-to-end result

The real Electron desktop entry point, a temporary PostgreSQL primary/witness
registry, and a CLI built from the same source revision exercised these cases:

| Launch | Direct endpoint environment variable | Registry source | CLI `window-describe` |
| --- | --- | --- | --- |
| Ordinary | absent | `client-reported` | reachable; all four identities matched |
| Explicit override | set | `configured` | reachable; all four identities matched |
| No interface inventory | absent | `registry-observed` | reachable; all four identities matched |

All three passed on macOS with Electron 42.0.1. The ordinary case additionally
asserted that the endpoint host belongs to the client's own interface inventory;
all cases asserted that the advertised port matches the test client's listener.
The CLI returned a real pre-pair `surface.describe`, not just a TCP connection.
The four matching values are client, surface, registry, and endpoint lease.
[Sanitized result summary](results.json).

The ordinary and override cases use normal interface discovery. The fallback
case substitutes an empty interface inventory in the test bootstrap; registration,
registry observation, desktop listener, and CLI connection remain real. Each
launch has a new temporary profile. The bootstrap changes only the test profile
location; the environment names the temporary registry, listener port, test title,
and diagnostic output. No existing profiles, panes, or production registry are used.

The first describes arrived while initial application-state persistence was still
pending, and accurately reported `applicationReadiness: degraded`. Reachability
and identity matching passed independently. These results establish the requested
endpoint routing behavior; they do not claim full application or release readiness.

Existing configured-registration and server-connection checks also passed, 52/52.
No unit tests were added. The full-app fixture is
`packages/electron/scripts/test-direct-endpoint.ts`; setup and invocation are
in `packages/electron/README.md`. Temporary clients, registry, database clusters,
and profiles are removed after the run. Exact raw JSON and diagnostics are retained
in the work item's private evidence artifact; public results omit host details.
