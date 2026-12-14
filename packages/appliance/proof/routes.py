#!/usr/bin/env python3
"""Exercise the actual Electron bridge against a private nested compositor."""
import argparse
import json
import os
import signal
import subprocess
from pathlib import Path

from compositor import BLUE, palette, until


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
    title = scratch / "title"
    script = Path(__file__).with_suffix(".mjs").with_name("bridge.mjs")
    bridge = script.parents[2] / "electron/src/appliance/index.ts"
    env = dict(os.environ, XDG_RUNTIME_DIR=str(runtime), XDG_CONFIG_HOME=str(scratch / "config"),
               WINIT_UNIX_BACKEND="x11")
    env.pop("WAYLAND_DISPLAY", None)
    intent = dict(process=dict(command=str(options.window.resolve()), args=["proof-main"],
                               env={"SURF_ACE_PROOF_TITLE_FILE": str(title)}),
                  binding=dict(kind="app_id", app_id="proof-main"))

    def compositor(log):
        return subprocess.Popen([str(options.compositor.resolve()), "serve",
                                 "--runtime", "winit", "--socket-path", str(socket),
                                 "--main-app-launch-intent-json", json.dumps(intent)],
                                env=env, stdout=log, stderr=log, start_new_session=True)

    with (scratch / "compositor.log").open("wb") as log:
        process = compositor(log)
        node = subprocess.Popen(["node", "--experimental-transform-types", str(script), str(bridge),
                                 str(socket), str(scratch), str(title)],
                                env=env, stdout=log, stderr=log, start_new_session=True)
        try:
            until("replacement window did not accept capture after disposal",
                  lambda: (scratch / "restart-ready").is_file() or node.poll() is not None)
            assert node.poll() is None, "bridge fixture failed before restart"
            stop(process)
            socket.unlink(missing_ok=True)
            until("bridge did not observe compositor loss", lambda: (scratch / "disconnected").is_file())
            process = compositor(log)
            assert node.wait(timeout=25) == 0
            for file in ("route-a.png", "route-b.png", "route-b-after-dispose.png", "route-b-after-restart.png"):
                assert BLUE in palette(scratch / file)
        finally:
            stop(node)
            stop(process)
    print("verified distinct window incarnations, disposed-route isolation and automatic capture recovery")


if __name__ == "__main__":
    main()
