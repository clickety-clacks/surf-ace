# Browser guest viewport and paint regression

The isolated actual desktop client uses a fresh profile and a loopback registry
fixture. It applies a browser URL after a five-to-one split and sibling close,
then splits, resizes, closes the sibling and resizes the window again. It checks
real guest/iframe/host dimensions at Surf Ace's 0.85 content scale, target result
readback, retained guest/document identity and composed pane pixels.

The matched control uses the earlier PR revision `e40dbd72` and the same final
desktop driver. Before the frame refresh, the host and its internal iframe reached 1412×1059,
while the guest stayed at 847×1059 for the entire 15-second diagnostic window.
The final driver exits 1 on that failed control and exits 0 on the passing runs;
explicit test exit bypasses the product's ordinary successful quit path.
Separately, hiding the client before URL apply suspended its animation-frame
readiness callback: the URL was never assigned before the eight-second apply
waiter timed out with `started_unverified`.

The fix lets navigation readiness run from a frame or timer. Changed ready-guest
geometry requests a composed frame through the existing capture path; concurrent
requests coalesce and preserve the latest geometry. A one-pixel capture is enough
to advance Chromium's guest visual properties. Navigation mismatch retries also
request a frame. The ineffective CSS resize pulse and synthetic guest resize
event are removed. No URL-specific behavior or viewport emulation is used.

Both the Linux and macOS desktop runs passed the local simple page and https://kora.fun/ through
all operations. The test reads matching guest dimensions before requesting its
external evidence screenshot, so the evidence capture is not what repairs the
size. The simple page additionally requires a painted marker at its resized
right edge; a stale smaller backing surface cannot pass merely by having the
right `innerWidth`. `results.json` contains the recorded dimensions.

719 ordinary Electron checks passed with one skip. Two Xvfb-dependent check names
were excluded on the test host because Xvfb is unavailable. The 66 focused
renderer sizing and DOM checks passed separately. These checks cover pane
split/resize/close behavior and browser URL materialization from DESIGN.md.

macOS resize and the normal native capture path passed the same simple and modern
site sequence, including URL apply while hidden. A plain Chromium reference
calibrates marker colors so platform color management does not invalidate the
pixel comparison. `macos-results.json` contains that run's dimensions.

A separate fully occluded-window capture variant was prepared, but the Mac test
slot was occupied before it could run. That case remains unverified. The exact
native cause of the original macOS incident is not independently established by
the Linux control; no deployed client was operated.

![Simple page after sibling close, including the right-edge marker](simple-after-close.png)

![Modern site after window resize](modern-after-resize.png)


![macOS simple page after sibling close](macos-simple-after-close.png)

![macOS modern site after window resize](macos-modern-after-resize.png)

The full sequence also passed with `--force-device-scale-factor=2` on Linux.
`scale2-results.json` records both host and guest `devicePixelRatio` as 2. Pixel
samples map logical viewport coordinates to the captured raster scale; raw CSS
coordinates are not treated as backing-pixel coordinates.
