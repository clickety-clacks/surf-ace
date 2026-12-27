#!/usr/bin/env python3
"""Exercise the actual Electron bridge against a private nested compositor."""
import argparse
import json
import os
import signal
import shlex
import socket as unix_socket
import subprocess
import sys
from pathlib import Path

from compositor import BLUE, GREEN, ORANGE, palette, until


def stop(process):
    if process.poll() is None:
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--compositor", type=Path, required=True)
    parser.add_argument("--window", type=Path, required=True)
    parser.add_argument("--scratch", type=Path, required=True)
    options = parser.parse_args()
    scratch = options.scratch.resolve()
    scratch.mkdir(mode=0o700)
    runtime = scratch / "runtime"
    runtime.mkdir(mode=0o700)
    socket = scratch / "control"
    relay_socket = scratch / "relay"
    relay_trace = scratch / "capture-ipc.jsonl"
    events = scratch / "pointer.events"
    ready = scratch / "map-second"
    native_events = scratch / "native-pointer.events"
    native_client = scratch / "native-window"
    native_client.write_text("#!/bin/sh\nexport SURF_ACE_PROOF_EVENTS=" +
                             shlex.quote(str(native_events)) + "\nexec " +
                             shlex.quote(str(options.window.resolve())) + ' "$@"\n')
    native_client.chmod(0o700)
    shell_events = scratch / "shell.events"
    shell_color = scratch / "shell.color"
    shell_color.write_text("cf481c\n")
    shell_client = scratch / "foot"
    shell_client.write_text("#!/bin/sh\nexport SURF_ACE_PROOF_EVENTS=" +
                            shlex.quote(str(shell_events)) +
                            "\nexport SURF_ACE_PROOF_COLOR_FILE=" +
                            shlex.quote(str(shell_color)) + "\nexec " +
                            shlex.quote(str(options.window.resolve())) + ' "$2"\n')
    shell_client.chmod(0o700)
    script = Path(__file__).with_suffix(".mjs").with_name("bridge.mjs")
    bridge = script.parents[2] / "electron/src/appliance/index.ts"
    env = dict(os.environ, XDG_RUNTIME_DIR=str(runtime), XDG_CONFIG_HOME=str(scratch / "config"),
               WINIT_UNIX_BACKEND="x11", PATH=str(scratch) + os.pathsep + os.environ["PATH"])
    env.pop("WAYLAND_DISPLAY", None)
    intent = dict(process=dict(command=str(options.window.resolve()), args=["proof-main"],
                               env={"SURF_ACE_PROOF_FIRST_TITLE": "Surf Ace · fixture-incarnation-a",
                                    "SURF_ACE_PROOF_SECOND_TITLE": "Surf Ace · fixture-incarnation-b",
                                    "SURF_ACE_PROOF_EVENTS": str(events),
                                    "SURF_ACE_PROOF_SECOND_READY": str(ready)}),
                  binding=dict(kind="app_id", app_id="proof-main"))

    def compositor(log):
        return subprocess.Popen([str(options.compositor.resolve()), "serve",
                                 "--runtime", "winit", "--socket-path", str(socket),
                                 "--main-app-launch-intent-json", json.dumps(intent)],
                                env=env, stdout=log, stderr=log, start_new_session=True)

    with (scratch / "compositor.log").open("wb") as log:
        relay = subprocess.Popen([sys.executable, str(script.with_name("capture_relay.py")),
                                  str(relay_socket), str(socket), str(relay_trace),
                                  "--detach-fault-dir", str(scratch)],
                                 env=env, stdout=log, stderr=log, start_new_session=True)
        process = compositor(log)
        node = subprocess.Popen(["node", "--experimental-transform-types", str(script), str(bridge),
                                 str(relay_socket), str(scratch), str(native_client)],
                                env=env, stdout=log, stderr=log, start_new_session=True)
        def rpc(kind, **body):
            with unix_socket.socket(unix_socket.AF_UNIX, unix_socket.SOCK_STREAM) as link:
                link.settimeout(2)
                link.connect(str(socket))
                link.sendall(json.dumps(dict(type=kind, **body)).encode() + b"\n")
                return json.loads(link.makefile().readline())

        def second_visible():
            output = scratch / "ordinary-b.png"
            return rpc("capture_screen", output_path=str(output))["ok"] and GREEN in palette(output)

        def window_incarnation():
            host = rpc("get_status")["status"].get("pane_presentation_host") or {}
            return host.get("window_incarnation")

        def click(x, y, event_path, window):
            prior = event_path.read_text().splitlines() if event_path.exists() else []
            windows = until("nested X window was not mapped", lambda:
                            subprocess.run(["xdotool", "search", "--pid", str(process.pid)],
                                           capture_output=True, text=True).stdout.split())
            scale = rpc("get_status")["status"]["displayScale"]["factor"]
            subprocess.run(["xdotool", "mousemove", "--window", windows[0],
                            str(round(x * scale)), str(round(y * scale)), "click", "1"], check=True)
            until(f"{window} did not receive the pointer press and release", lambda:
                  event_path.read_text().splitlines()[len(prior):] ==
                  [f"{window} pressed 272", f"{window} released 272"])

        def activate(label, window, x=72, y=72):
            until(f"bridge never requested {label}", lambda: (scratch / f"activate-{label}").is_file())
            if label in ("b", "b-after-restart"):
                if label == "b-after-restart":
                    # The bridge's pending request can precede the restarted
                    # Wayland client's first mapped presentation host.
                    until("first presentation host did not map after restart",
                          lambda: window_incarnation() is not None)
                assert window_incarnation() == "fixture-incarnation-a"
                ready.touch()
                until("second Wayland window never became visible", second_visible)
                assert window_incarnation() == "fixture-incarnation-a"
            click(x, y, events, window)

        def native_group():
            groups = rpc("get_status")["status"].get("native_pane_window_groups") or []
            return next((group for group in groups if group.get("launchToken") == "proof-native-launch"), None)

        try:
            until("first popped-out window did not present", lambda: (scratch / "activate-shell-overlay").is_file())
            assert not ready.exists() and window_incarnation() == "fixture-incarnation-a"
            assert rpc("toggle_shell_overlay")["ok"]
            until("shell overlay did not map", lambda: rpc("get_status")["status"]["runtime"].get("overlay_surface_id"))
            output = scratch / "shell-over-popout.png"
            until("shell overlay pixels did not appear over the popped-out renderer", lambda:
                  rpc("capture_screen", output_path=str(output))["ok"] and ORANGE in palette(output))
            click(380, 160, shell_events, "primary")
            assert window_incarnation() == "fixture-incarnation-a"
            assert rpc("toggle_shell_overlay")["ok"]
            until("shell overlay was not cleared", lambda:
                  rpc("get_status")["status"]["runtime"].get("overlay_surface_id") is None)
            (scratch / "shell-clicked").touch()
            activate("b", "second")
            activate("a", "primary")
            activate("b-again", "second")
            until("replacement window did not accept capture after disposal",
                  lambda: (scratch / "restart-ready").is_file() or node.poll() is not None)
            assert node.poll() is None, "bridge fixture failed before restart"
            stop(process)
            socket.unlink(missing_ok=True)
            ready.unlink(missing_ok=True)
            until("bridge did not observe compositor loss", lambda: (scratch / "disconnected").is_file())
            process = compositor(log)
            activate("b-after-restart", "second")
            until("bridge did not launch the native fixture", lambda: (scratch / "activate-native-focus").is_file())
            click(12, 12, native_events, "primary")
            group = until("native accessory did not become visible", lambda:
                          native_group() if native_group() and native_group().get("paneFocused") else None)
            bounds = next(member["bounds"] for member in group["members"] if member["role"] == "secondary")
            x = (max(24, bounds["x"]) + bounds["x"] + bounds["width"]) / 2
            y = (max(24, bounds["y"]) + bounds["y"] + bounds["height"]) / 2
            assert bounds["x"] <= x < bounds["x"] + bounds["width"]
            assert bounds["y"] <= y < bounds["y"] + bounds["height"]
            until("composed frame did not include the accessory over the parked window", lambda:
                  rpc("capture_screen", output_path=str(scratch / "overlap.png"))["ok"] and
                  ORANGE in palette(scratch / "overlap.png"))
            click(x, y, native_events, "accessory")
            assert window_incarnation() == "fixture-incarnation-b"
            (scratch / "accessory-clicked").touch()
            activate("a-under-native", "primary", 300, 200)
            assert window_incarnation() == "fixture-incarnation-a"
            activate("b-after-native", "second", 300, 200)

            def held_retry():
                trace = scratch / "detach.jsonl"
                rows = [json.loads(line) for line in trace.read_text().splitlines()] if trace.exists() else []
                return rows if any(row["reply_held"] for row in rows) else None

            detach = until("exact detach acknowledgement was not lost and retried", held_retry)
            acknowledged = [row for row in detach if row["acknowledged"]]
            assert len(acknowledged) == 2 and acknowledged[0]["reply_dropped"] and acknowledged[1]["reply_held"], detach
            assert acknowledged[0]["binding"] == acknowledged[1]["binding"]
            assert native_group() is None, "the acknowledged token still has a compositor group"
            (scratch / "release-retry").touch()
            assert node.wait(timeout=25) == 0
            assert ORANGE in palette(scratch / "native-composed.png")
            for file in ("route-a.png", "route-a-return.png"):
                assert BLUE in palette(scratch / file)
            for file in ("route-b.png", "route-b-after-dispose.png", "route-b-after-restart.png", "native-detached.png"):
                assert GREEN in palette(scratch / file)
        except Exception:
            print((scratch / "compositor.log").read_text(errors="replace"), flush=True)
            try:
                print(rpc("get_status")["status"].get("pane_presentation_host"), flush=True)
            except OSError:
                pass
            raise
        finally:
            stop(node)
            stop(process)
            stop(relay)
    print("verified distinct window incarnations, disposed-route isolation and automatic capture recovery")


if __name__ == "__main__":
    main()
