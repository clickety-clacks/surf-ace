# Browser guest viewport and paint regression

The isolated actual desktop client uses a fresh profile and a loopback registry
fixture. It applies a browser URL after a five-to-one split and sibling close,
then splits, resizes, closes the sibling and resizes the window again. It checks
real guest/iframe/host dimensions at Surf Ace's 0.85 content scale, target result
readback, retained guest/document identity and composed pane pixels.

The matched control uses the earlier PR revision `e40dbd72` and the same final
desktop driver. Before the frame refresh, the host and its internal iframe reached 1412×1059,
while the guest stayed at 847×1059 for the entire 15-second diagnostic window.
Separately, hiding the client before URL apply suspended its animation-frame
readiness callback: the URL was never assigned before the eight-second apply
waiter timed out with `started_unverified`.

The fix lets navigation readiness run from a frame or timer. Changed ready-guest
geometry requests a composed frame through the existing capture path; concurrent
requests coalesce and preserve the latest geometry. A one-pixel capture is enough
to advance Chromium's guest visual properties. Navigation mismatch retries also
request a frame. The ineffective CSS resize pulse and synthetic guest resize
event are removed. No URL-specific behavior or viewport emulation is used.

The Linux desktop run passed the local simple page and https://kora.fun/ through
all operations. The test reads matching guest dimensions before requesting its
external evidence screenshot, so the evidence capture is not what repairs the
size. The simple page additionally requires a painted marker at its resized
right edge; a stale smaller backing surface cannot pass merely by having the
right `innerWidth`. `results.json` contains the recorded dimensions.

719 ordinary Electron checks passed with one skip. Two Xvfb-dependent check names
were excluded on the test host because Xvfb is unavailable. The 66 focused
renderer sizing and DOM checks passed separately. These checks cover pane
split/resize/close behavior and browser URL materialization from DESIGN.md.

macOS resize and occluded-capture proof remains pending an available admitted
Mac test slot. This Linux evidence does not establish that the original macOS
incident has the same native cause. No deployed client was operated.

![Simple page after sibling close, including the right-edge marker](simple-after-close.png)

![Modern site after window resize](modern-after-resize.png)
