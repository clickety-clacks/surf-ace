# Surf Ace for macOS and Linux

The desktop uses native Electron windows and one outbound fleet session.
Build the shared protocol before the Electron package.

```sh
pnpm --filter @surf-ace/protocol build
pnpm --filter @surf-ace/electron build
SURF_ACE_URL=ws://127.0.0.1:8787/ws \
  pnpm --filter @surf-ace/electron exec electron . --user-data-dir=/absolute/profile
```

A packaged launcher accepts the same runtime hint and profile argument. The
default profile uses the platform's Surf Ace application data directory.
Builds from an exported source tree use `SURF_ACE_BUILD_COMMIT` to provide
the exact revision for the fleet hello.
Set `SURF_ACE_CLIENT_DIAGNOSTIC_LOG` to append the actual running version and
source revision to a diagnostic JSONL file at launch.

The app tries the hint and saved service address before attempting Bonjour
discovery. After enrollment, it reconnects only to that fleet ID. To move
deliberately, launch with `--move-to=URL --expect-fleet=ID`. The app verifies
the destination and withdraws the old badges before enrolling there.

Close retires the pane or window. Quit preserves the installation and its
last committed screens. Use the application's Quit action. A process owner
can send SIGTERM to that exact isolated process for the same quit path.

A pane uses its own Chromium contents for ordinary sites and terminal URLs.
Author HTML, PDF, Markdown, image, canvas and video use the packaged viewers.
The saved state and history remain available when control is disconnected.
Pane content fills the whole pane; there is no header or address bar. Each
pane shows its window letter and pane number at the bottom right, and its
controls float at the bottom center: Browser Back, Browser Forward and Browser
Reload for a web page; Back and Forward when that history exists, beside who
pushed the content ("{chat} — {provider}"); Reload when the visible entry
was shown from a file; Font Size; the drawing control; and
Expand or Restore when the window is split. Blank sheet and Recent notes keep
full text where it fits; when the fixed controls would otherwise wrap, they use
bundled file and notebook icons with the same accessible names and tooltips.
The targets remain at least 44×44, and provenance yields the remaining width.
Panes too small even for those compact controls still wrap at pill boundaries;
open controls that would reach the name sit above it.
Font Size opens Decrease, Increase and Reset, which shows the percentage.
Cmd on macOS, or Ctrl elsewhere, with +, - and 0 does the same for the pane
with the keyboard. Each pane keeps its own scale, from 50% to 225%, for web
pages, HTML, Markdown, images, PDFs and terminals.
Cmd-[ and Cmd-] (Super-[ and Super-] elsewhere) go Back and Forward. Outside a page's own
typing, for example after pressing a control or while drawing, A starts
drawing and D finishes it like Done. While a pane is drawn on, Back, Forward,
Reload and the browser controls leave it as it is and say "Finish annotation
(Done) to navigate".
Reload reads that file again and repaints the entry in place, without a new
history entry. It works when the display can read the file's path, for example
on the same computer or a shared folder; otherwise the pane keeps its content
and shows a notice.
The name is a picture above the content: it never takes the mouse, so the
content beneath it gets every click, hover, scroll and drag.
A press, scroll, selection or followed link in a pane's content minimizes that
pane's controls to a Restore toolbar button at its bottom left. They stay open
while drawing and while the pane is expanded. A native program's own input does
not minimize them.
Drag a divider to resize. A PDF is one vertical scroll of its pages.
Draw freezes the pane viewport and Done commits its frame, strokes and outbox.
The annotation indicates local save separately from journal delivery.

For appliances, `SURF_ACE_COMPOSITOR_SOCKET` selects the local Unix socket.
Configured appliance capture requires a matching applied compositor frame.
Ordinary desktop capture uses Chromium.

Every capture and every press of draw ends. A page that has painted and is
still loading after 30 seconds counts as loaded. A page that has shown nothing
by then is reported as failed, and recovers if it arrives later. A page that
does not draw itself at its current size within 30 seconds fails the capture.
A compositor that cannot be reached fails it at once. One that gives no reply,
does not accept the window, or no longer draws it fails each step after
10 seconds. A native program has 30 seconds to show something in its pane.

Closing or replacing a native program's pane fails in the same way while the
compositor is down. The pane and its record of the program stay, so the same
request works once the compositor is back. A close whose request reached the
compositor but was never answered stays pending instead, because the program
may already be gone: the display asks again, also after a relaunch, and the
close finishes once the compositor has confirmed every program in it. A
program that could not be launched is reported as failed, and can be launched
again.

A browser snapshot fails when the page leaves it unanswered for 30 seconds. A
browser action then ends as `unknown`, because the page may still carry it out.

## Component exercise

Build the real fleet service, the public CLI and Electron. Create a
disposable primary and witness pair. On an isolated desktop run from this
package directory with the following settings.

```sh
DATABASE_URL=postgresql://localhost/surf_ace_test \
  WITNESS_DATABASE_URL=postgresql://localhost/surf_ace_test_witness \
  SURF_ACE_BUILD_VERSION="$product_version" SURF_ACE_BUILD_COMMIT="$service_source_commit" \
  SURF_ACE_TEST_SERVICE=/absolute/allocator/dist/main.js \
  SURF_ACE_TEST_CLI=/absolute/surf-ace \
  pnpm test:e2e /absolute/evidence
```

The service listens on a disposable loopback port. The exercise drives the
app through the public CLI, checks Chromium's protected-site and PDF pixels,
and verifies clean-quit restoration from the same profile. Set
`SURF_ACE_TEST_ELECTRON_A` and `SURF_ACE_TEST_ELECTRON_B` to two packages'
executable paths to verify an in-place upgrade. Set `SURF_ACE_TEST_XDOTOOL`
to the path of xdotool on the isolated X11 display to check keyboard input,
resized capture geometry, hidden and restored views, a renderer crash, and
offline mouse drawing and delivery after a relaunch. With a separate,
disposable witness instance, set `SURF_ACE_TEST_PRIMARY_CONTROL` to a helper
that accepts `stop` and `start` for the exercise's own primary database.
Set `SURF_ACE_TEST_ROLLBACK=1` with a service that returns the accepted
inventory revision to exercise rollback against a durably retired pane.
Set it to `quarantine` when checking a service without that recovery detail.
An unprivileged virtual display that cannot start Electron's sandbox can use
`SURF_ACE_TEST_UNSANDBOXED=1` for this test process. The packaging and
appliance exercises separately verify their actual shipped environments.

## Mouse exercise

`pnpm test:e2e:pointer /absolute/evidence` drives the app with the system's own
mouse and keyboard. It checks that content gets the mouse beneath the window
and pane name, and that the controls minimize and come back, in one pane, in a
split and expanded, with drawings and captures, and that a press on Reload for a file-backed pane
reloads it. It also checks who pushed the
content, Font Size and its keys on each kind of content, Browser Back,
Forward and Reload, navigation while drawing, and the A, D, Cmd-[ and Cmd-] keys. Set `SURF_ACE_TEST_TTYD` to a ttyd binary to include a
terminal. It uses the database, service, CLI,
`SURF_ACE_TEST_ELECTRON_A` and `SURF_ACE_TEST_UNSANDBOXED` settings above.
`SURF_ACE_TEST_MOUSE` is xdotool's path on an isolated X11 display, which also
needs ImageMagick's `import`, or on macOS the program built by `swiftc
proof/mouse.swift`. On macOS, answer the app's local network question before
the run; while it is on the screen, presses can be lost. To run beneath the
Linux compositor, set `SURF_ACE_TEST_COMPOSITOR` to its path and
`SURF_ACE_TEST_NATIVE` to the appliance's built proof window.
`SURF_ACE_TEST_ROTATION` and `SURF_ACE_TEST_SCALE` select the output's rotation
in degrees and its scale.

## Native close restart exercise

`pnpm test:e2e:native-close /absolute/evidence` closes a window that holds two
native programs beneath the Linux compositor. The first program closes; the
compositor's answer for the second is lost, and its later answers are held
until the display gives up. The close must stay pending. The display is then
killed and relaunched, and the relaunched display must finish the same close by
itself, before anything asks about it: the window goes and neither program
remains. An edit in another window meanwhile does not stop it. With
`SURF_ACE_TEST_CLOSE_SUPERSEDED=1` a program is launched in the closing window
after the close began; it is not detached, keeps its pane, and the close fails
once the second release is confirmed. With `SURF_ACE_TEST_CLOSE_PANE_CLOSED=1`
a third program, which the close never reaches, stays running when the pane
the close was addressed through is closed on its own: the close settles the
second release and then fails. It uses the database, service, CLI,
`SURF_ACE_TEST_ELECTRON_A` and `SURF_ACE_TEST_UNSANDBOXED` settings above,
`SURF_ACE_TEST_COMPOSITOR`, `SURF_ACE_TEST_NATIVE` and an isolated X11 display.
Linux only.

## Narrow pane exercise

`pnpm test:e2e:narrow /absolute/evidence` shows a website in a whole window, a
half-width pane, a quarter-width pane and a quarter-width, half-height pane,
and checks with the system's mouse that the open controls are at the bottom of
each pane, centered or beside the pane label, and that the page above them
still gets the mouse. A pane shorter than the wrapped controls is filled from
its bottom. It also checks that Back, Forward and Reload for a file stay whole
in a pane about 185 wide. On the desktop it also shows markdown and HTML in a
512×384 pane with long provenance, opens the Font Size popover with the mouse,
and checks that the buttons share the bottom line beside the uncovered label
and that the popover sits above its button without clipping. It also opens the
popover on a blank pane and over wrapped web controls, checking that it remains
whole and above every control row. With the service stopped and the markdown
pane still 512×384, it checks that the notice sits directly above the one-line
controls, then restarts the service on the same port. With the service
stopped, it checks that the pane's notice
sits clear of the controls. It saves a screenshot of each. It uses the
database, service, CLI, `SURF_ACE_TEST_ELECTRON_A`,
`SURF_ACE_TEST_UNSANDBOXED`, `SURF_ACE_TEST_MOUSE` (xdotool on an isolated X11
display), `SURF_ACE_TEST_COMPOSITOR` and `SURF_ACE_TEST_SCALE` settings above;
on the desktop, set `SURF_ACE_TEST_SCALE` to the app's device scale. Linux
only.

## Provenance exercise

`pnpm test:e2e:provenance /absolute/evidence` shows content with the real CLI
using `--provider` and `--chat` names, and without them, then checks that the
pane's controls name the visible entry's own chat and provider after each push
and after Back and Forward, with `Unknown chat` and `Unknown provider` for an
unnamed push. It uses the database, service and CLI settings above.

## Reload exercise

`pnpm test:e2e:reload /absolute/evidence` shows local HTML, Markdown and PDF
files with the real CLI, edits each file and presses the pane's Reload, then
checks the new content on the display. It also checks that Reload is hidden for
a website and after Forward onto one, shown again after Back, that Reload
while drawing replaces nothing and asks to finish the annotation first, and
that a file the display can no longer read leaves the content in place with a
notice. It uses the
database, service and CLI settings above.

## Covered-window relaunch exercise

`pnpm test:e2e:relaunch /absolute/evidence` runs a packaged display on a desktop
that draws only the front window. It opens a second window in front of the
first with the real CLI, then relaunches the display with nothing in flight,
with an open in flight and with a window just closed. After each relaunch every
window the display has must be back on the fleet under its own name with its
content and history, none offline or doubled, and a closed window must stay
closed. Set `SURF_ACE_TEST_DISPLAY` to the packaged display's executable beside
the database, service and CLI settings above.

On Linux it starts its own `sway` with no screen, as a Wayland desktop with
tabbed windows, and needs `sway` and `swaymsg` on the path, or
`SURF_ACE_TEST_SWAY` for sway's path. There it goes on to show a page in the
front window and capture it three times with the other window covered: each
capture must be a picture of that page. It then shows a page in the covered
window, which stays loaded, brings that window to the front, and checks that
the same request is then displayed and that a capture is a picture of it.

On macOS the display's windows open in the same place, each in front of the
last, and the exercise ends after the relaunches: it cannot ask that desktop
which window is in front or bring another forward. macOS also goes on giving
frames to a covered window, so the relaunches there run without the condition
the Linux desktop sets up.

## Display-asleep exercise

`pnpm test:e2e:asleep /absolute/evidence` runs a packaged display on a Wayland
desktop whose output is powered off, as when a screen is asleep or off. With
the output off, the display must join the fleet for the first time, take a
page sent with the real CLI, rejoin after its fleet connection is cut, and take
another page. Each page must stay loaded, not displayed, while the output is
off. Once the output is powered on the latest page must be displayed, and a
capture must be a picture of it. Each step is judged on its own: after a failed
step the exercise powers the output on so the next step can start, records how
long the display then took, and fails at the end. It runs on Linux only, with
the settings of the covered-window relaunch exercise above, and starts its own
`sway` with no screen.
