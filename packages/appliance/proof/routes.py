#!/usr/bin/env python3
"""Exercise the actual Electron bridge against a private nested compositor."""
import argparse
import json
import os
import signal
import socket as unix_socket
import subprocess
from pathlib import Path

from compositor import BLUE, GREEN, palette, until


def stop(process):
    if process.poll() is None:
        os.killpg(process.pid, signal.SIGTERM)
        process.wait(timeout=10)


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
    events = scratch / "pointer.events"
    ready = scratch / "map-second"
    script = Path(__file__).with_suffix(".mjs").with_name("bridge.mjs")
    bridge = script.parents[2] / "electron/src/appliance/index.ts"
    env = dict(os.environ, XDG_RUNTIME_DIR=str(runtime), XDG_CONFIG_HOME=str(scratch / "config"),
               WINIT_UNIX_BACKEND="x11")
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
        process = compositor(log)
        node = subprocess.Popen(["node", "--experimental-transform-types", str(script), str(bridge),
                                 str(socket), str(scratch), str(options.window.resolve())],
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

        def activate(label, window):
            until(f"bridge never requested {label}", lambda: (scratch / f"activate-{label}").is_file())
            if label in ("b", "b-after-restart"):
                ready.touch()
                until("second Wayland window never became visible", second_visible)
            prior = events.read_text().splitlines() if events.exists() else []
            windows = until("nested X window was not mapped", lambda:
                            subprocess.run(["xdotool", "search", "--pid", str(process.pid)],
                                           capture_output=True, text=True).stdout.split())
            subprocess.run(["xdotool", "mousemove", "--window", windows[0], "145", "145", "click", "1"],
                           check=True)
            until(f"{label} did not receive the pointer press and release", lambda:
                  events.read_text().splitlines()[len(prior):] ==
                  [f"{window} pressed 272", f"{window} released 272"])

        try:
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
            assert node.wait(timeout=25) == 0
            for file in ("route-a.png", "route-a-return.png", "native-composed.png"):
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
    print("verified distinct window incarnations, disposed-route isolation and automatic capture recovery")


if __name__ == "__main__":
    main()
