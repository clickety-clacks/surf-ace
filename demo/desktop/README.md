# Surf Ace outbound demo desktop

This standalone Electron app implements the desktop portion of the
[outbound display demonstration](../../specs/outbound-display-demo.md).
Use Node.js 22 or newer and an Electron-capable desktop. Run the demo fleet
service separately.

```sh
npm ci
npm run build
SURF_ACE_DEMO_URL=ws://127.0.0.1:8787/ws SURF_ACE_DEMO_STATE="$PWD/desktop-a" npm start
```

Launch a second process with a different absolute state directory to enroll a
second installation. With no deployment hint, the app uses the last successful
location and browses for `_surf-ace-demo._tcp`. The deployment hint works without
multicast. The state defaults to the platform app-data directory under
`Surf Ace Demo`.

Each window has its own pane layout and address controls. Enter a website URL,
open a PDF, split a pane, or open a new window from the toolbar. Back and Forward
select from the pane's committed entries. A pane can be used while its name is
pending. Quit the app to restore its windows on next launch. Closing a pane or
window is a final retirement and releases its names after withdrawal and
reconnection. Command or Control+N opens an empty window. With the last window
closed, the process remains available to confirm retirement and answer receipts.

The browser opens each website directly in its own Chromium WebContentsView.
The app serves packaged PDF.js resources within Electron. It opens no display
control listener. The local state directory holds the inventory and receipts,
with PDF and PNG data in separate local files. Keep that directory across a
relaunch to retain the installation. Keep separate state for distinct live
installations.

The CLI can list, show a website or PDF, split, open, close, inspect, capture
and look up a receipt. A show commits ahead of rendering. A loaded receipt
comes from completed navigation or PDF page rendering. A displayed receipt
comes from Chromium frame observation. Capture returns a copy of the pane
viewport, with its entry and pixel dimensions, or a viewer diagnostic. The
capture does not include the app toolbar, other windows or the operating-system
desktop. The process logs ordered `badgeTrace` observations to stderr.

## Component exercise

Build the standalone [demo service](../service/) and create an empty disposable
PostgreSQL database. On a desktop or isolated virtual display where the windows
can remain visible, run from this directory:

```sh
npm ci
npm run build
DATABASE_URL=postgresql://localhost/surf_ace_demo \
  SURF_ACE_DEMO_SERVICE="$(cd ../service && pwd)" npm run proof
```

The exercise uses its own loopback ports, runs two real Electron instances,
and writes service and badge traces plus captured PNGs under `proof-output`.
It uses a wire driver as an agent through the actual fleet service to exercise
concurrent edits and service interruption. During the run, keep the windows
side by side so Chromium can present their frames. Use a new database and
output directory for subsequent runs. Pass a different output directory as
an argument to `npm run proof -- path`. The integrated exercise uses the
public CLI and iPad simulator.
