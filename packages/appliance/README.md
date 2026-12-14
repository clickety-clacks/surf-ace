# Surf Ace Linux appliance

The Electron app uses the appliance compositor when the Linux launch environment supplies `SURF_ACE_COMPOSITOR_SOCKET`. The compositor owns the device output, focus and physical input. Electron supplies pane geometry and overlays through the local Unix socket. Each appliance window announces its own incarnation through the Wayland toplevel title. Only the active device window's projection drives native input and capture. Capture checks the requested entry's renderer witness in the actual frame and reports the output, buffer and rotation from that frame. DRM capture becomes readable on successful flip completion. Native launch uses the compositor's existing child supervisor. Persistent systemd user journal retention of 14 days or 200 MB belongs to the appliance environment.

## Build

Use Ubuntu 24.04 with Rust 1.95.0, jq, pkg-config, the system linker, and the compositor's EGL, GBM, libinput, libseat, libudev, Wayland and xkbcommon packages. From the assembled Surf Ace checkout run:

```sh
bash packages/appliance/build.sh vVERSION /path/to/output
```

The wrapper fetches the exact source in `upstream.env` into a temporary checkout, applies `compositor.patch`, and delegates the locked build and reproducible archive to upstream's packaging script. The output contains the archive, `SHA256SUMS`, and JSON provenance linking the compositor archive and binary hashes to the source, patch and Surf Ace commit. The archive carries the Apache-2.0 license and modification notice.

## Exercise the package

Use a job-owned Linux environment, virtual display and scratch paths. Use the exact compositor binary from the archive. Install the development tools for the Wayland proof client in the test environment, including a C compiler, `wayland-scanner`, the xdg-shell XML and libwayland-client. Run `bash packages/appliance/test.sh nested COMPOSITOR EVIDENCE_DIR` from a private X11 display that supports EGL and XTEST. The proof launches a nested compositor, a main window, and a native window group, checks composed colors and input routing through the nested seat, then restarts the compositor. The nested proof exercises compositor IPC, including a delayed renderer frame. Use `bash packages/appliance/test.sh routes COMPOSITOR EVIDENCE_DIR` to exercise the actual bridge with two window incarnations, disposal and automatic reapplication after compositor recovery. Device/DRM and persistent journal qualification use their respective isolated environments.

With the matching packaged Electron, service and CLI joined in the disposable fleet, run `bash packages/appliance/test.sh product CLI PANE EVIDENCE_DIR`. The shipped CLI must list that pane, launch native content at that exact address and report an applied host and overlay state before its composed capture supplies the matching entry, revision and pixels. Set `SURF_ACE_PROOF_APP_ID` when the fixture is advertised under an app ID instead of its executable path.

Run `python3 packages/appliance/proof/capture_relay.py RELAY_SOCKET COMPOSITOR_SOCKET TRACE_FILE` in the isolated packaged scenario. Give the packaged Desktop the relay path as `SURF_ACE_COMPOSITOR_SOCKET`. The relay forwards requests unchanged to the real compositor socket and preserves capture request and response pairs.

With the same `SURF_ACE_COMPOSITOR_SOCKET` and `SURF_ACE_PROOF_CAPTURE_TRACE` set to the relay's trace file, run `bash packages/appliance/test.sh product-held CLI PANE EVIDENCE_DIR`. The supplied Wayland fixture writes `native-attachment-ready` before connecting and waits for `native-attachment-release`. The proof submits one packaged CLI capture during the hold. It releases only after the relay reports the compositor's pending response for the exact pane, entry and applied route revision, and then follows the original request ID. The proof replaces the native entry with an authored Chromium page and checks that the native binding clears and the new entry produces its own composed pixels. The receipt, compositor observation and both PNGs are preserved.
