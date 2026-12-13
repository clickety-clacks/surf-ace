# @surf-ace/electron

Electron surface app for Surf Ace.

## Launch Modes

Manual foreground launches are available for display testing:

```bash
pnpm --filter @surf-ace/electron start
```

Persistent launchd/auto-start installation requires `SURF_ACE_AUTOSTART_ALLOWED_HOSTS`. Set it to the approved comma-separated host names. The installer fails when the value is absent, malformed, or excludes the current host. `launchd:uninstall` remains available without the install configuration so stale jobs can be removed.

## Browser viewport regression

After building `@surf-ace/protocol` and this package, run the actual desktop client
with a disposable profile and a loopback registry fixture:

```bash
cd packages/electron
SURF_ACE_VIEWPORT_COVERED=1 SURF_ACE_VIEWPORT_SITE=https://kora.fun/ \
  SURF_ACE_VIEWPORT_OUTPUT=/tmp/browser-viewport-evidence \
  node_modules/.bin/electron scripts/test-browser-viewport.mjs
```

Use an isolated test desktop session. The fixture prints `VIEWPORT_SCRATCH`;
remove that disposable profile after the Electron process exits. It is retained
for diagnostics because deleting an active browser profile races its writers. On Linux, pass the display's usual Electron
platform arguments. The fixture never uses an installed client profile. Its
registry supplies test labels; it does not exercise PostgreSQL registry custody.
On macOS, native DNS-SD is stubbed for this configured-registry test.

The fixture checks `target.apply` readback while hidden, a five-to-one split and
sibling close before navigation, the 0.85 host transform, subsequent split/close
and window resizing, and retained guest/document identity. It saves host/guest
sizes and embedder captures of a simple page and the optional external site.
Captures are taken after showing the window. macOS normal native capture and
hidden URL apply are verified; fully occluded capture needs separate verification. External-site availability can affect the
optional case.

Browser pane sizing requests a composed frame after changing a ready guest's host
geometry, and retries that request when navigation readback sees a viewport
mismatch. This lets Chromium propagate guest visual properties while the window
is covered. The refresh captures one pixel through the existing pane capture
path; it does not reload the guest, change site styles, or transfer a pane PNG.
Requests coalesce per guest and retain the latest geometry. URL assignment also
uses a timer alongside animation-frame measurement so it can start before paint.

Desktop registry registration reports the client's own direct listener endpoint
when `SURF_ACE_DIRECT_ENDPOINT` is absent. Address selection prefers a private
network interface, then the primary LAN interface, and uses the port actually
bound by the client. If no interface address is available, listener metadata lets
the registry report its observed peer address instead. An explicit
`SURF_ACE_DIRECT_ENDPOINT` remains the development/test override.

After building Electron, run `scripts/test-direct-endpoint.ts` with `tsx` to check
ordinary registration, the explicit override, and the registry-observed fallback
against a temporary PostgreSQL primary/witness registry and the real desktop
app. `SURF_ACE_TEST_CLI` selects the CLI binary; `SURF_ACE_ENDPOINT_EVIDENCE` selects
the output directory. The test calls `fleet-list` and `window-describe` through
the test registry and removes its temporary client profiles and databases.

From the repository root:

```sh
pnpm --filter @surf-ace/electron build
SURF_ACE_TEST_CLI=/path/to/current/surf-ace \
  pnpm --filter @surf-ace/allocator exec tsx ../electron/scripts/test-direct-endpoint.ts
```
