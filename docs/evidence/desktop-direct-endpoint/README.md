# Desktop direct endpoint acceptance

An ordinary desktop launch previously registered without a direct endpoint unless
`SURF_ACE_DIRECT_ENDPOINT` was supplied. Registry-based controllers could find the
window but could not reach its client.

The client now selects a usable tailnet address and its actual bound listener
port as `client-reported`. Other wildcard listeners send listener metadata so the
registry observes the address the OS used for the connection. Interface names
cannot determine whether an address is a LAN route or a container/VM bridge;
there is no interface-name ranking, allowlist, or denylist. Explicit overrides
remain `configured`, and specific bind addresses keep their existing behavior.

## Review delta

The initial implementation ranked equal-priority addresses by interface name.
That could select a Docker, compose, or VM bridge instead of the real LAN route.
It also allowed link-local IPv4 and gave arbitrary IPv6 ULA addresses tailnet
priority. The revised selector:

- applies the Apple client's usable-address filter: excludes IPv4 `0.x`, `127.x`,
  `169.254.x.x`, and multicast/reserved ranges; excludes IPv6 unspecified,
  loopback, link-local, multicast, and scoped addresses;
- recognizes the shared IPv4 CGNAT range and the specific IPv6 tailnet prefix
  `fd7a:115c:a1e0::/48`, rather than treating every ULA as a tailnet route;
- uses the existing registry-observed fallback for other wildcard listeners,
  eliminating guesses based on interface names.

Override precedence, specific binds, listener timing, registration refresh,
and endpoint-lease handling are unchanged by this delta.

## End-to-end result

The real Electron desktop entry point, a temporary PostgreSQL primary/witness
registry, and a source-built CLI exercised these cases:

| Launch | Endpoint environment variable | Registry source | Controller location | `window-describe` |
| --- | --- | --- | --- | --- |
| Ordinary | absent | `client-reported` | second host | reachable; four identities matched |
| Explicit loopback override | set | `configured` | same host | reachable; four identities matched |
| No interface inventory | absent | `registry-observed` | second host | reachable; four identities matched |
| LAN + bridges + link-local, IPv4 wildcard bind | absent | `registry-observed` | second host | reachable; four identities matched |
| Same inventory including unrelated ULA, IPv6 wildcard bind | absent | `registry-observed` | second host | reachable; four identities matched |

All five passed on macOS with Electron 42.0.1. The ordinary case asserted that
the host belongs to the client's real interface inventory. Every case asserted
that the advertised port matches its listener. A second physical test host ran
four of the CLI describes through the test registry and reached the desktop
endpoint. Only the explicit loopback override was checked locally.

The bridge cases substitute the application's interface inventory with a real
LAN address plus `docker0`, compose and VM bridge addresses, `169.254.10.2`, and
an unrelated `fd00:dead:beef::1` ULA. They also include the other unusable address
classes. They assert that none of those bridge/link-local/ULA endpoints is
advertised. The desktop app, registry, OS socket routing, and remote CLI remain
real. This exercises address selection in the full application without modifying
host interfaces. The exact inventories and JSON responses are retained with the
work item's private evidence artifact.

The CLI returned real pre-pair `surface.describe` observations. Client, surface,
registry, and endpoint-lease identity checks matched in every case.
[Sanitized result summary](results.json).

The ordinary case reported application readiness `ready`; the other first
observations accurately reported `degraded` while initial state saves were
pending. These results establish routing and identity consistency independently
of application or release readiness.

The Electron build and source CLI build passed. Before this delta, existing
configured-registration and server-connection checks passed 52/52. No unit tests
were added. The reusable full-app fixture is
`packages/electron/scripts/test-direct-endpoint.ts`; setup and invocation are
in `packages/electron/README.md`. Temporary clients, registry, database clusters,
and profiles are removed after each run. Public results omit host details.
