#!/usr/bin/env python3
"""Exercise the packaged compositor itself on an already isolated nested display."""
import argparse
import json
import os
import re
import signal
import socket
import struct
import subprocess
import time
import zlib
from pathlib import Path

BLUE = (0x18, 0x3c, 0x90)
ORANGE = (0xcf, 0x48, 0x1c)
GREEN = (0x28, 0xa5, 0x63)


def until(description, read):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        try:
            actual = read()
            if actual:
                return actual
        except (FileNotFoundError, ConnectionRefusedError, socket.timeout, json.JSONDecodeError):
            pass
        time.sleep(0.05)
    raise AssertionError(description)


def palette(path):
    """Read RGB pixels from the compositor's 8-bit RGB or RGBA PNG."""
    data = path.read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    chunks = []
    offset = 8
    while offset < len(data):
        size, chunk = struct.unpack_from(">I4s", data, offset)
        payload = data[offset + 8:offset + 8 + size]
        if chunk == b"IHDR":
            width, height, depth, color, _, _, interlace = struct.unpack(">IIBBBBB", payload)
            assert depth == 8 and color in (2, 6) and interlace == 0
        elif chunk == b"IDAT":
            chunks.append(payload)
        offset += size + 12
    channels = 3 if color == 2 else 4
    row_bytes = width * channels
    pixels = zlib.decompress(b"".join(chunks))
    colors = set()
    previous = bytearray(row_bytes)
    for y in range(height):
        offset = y * (row_bytes + 1)
        mode = pixels[offset]
        current = bytearray(pixels[offset + 1:offset + 1 + row_bytes])
        for i, value in enumerate(current):
            left = current[i - channels] if i >= channels else 0
            top_left = previous[i - channels] if i >= channels else 0
            up = previous[i]
            if mode == 0:
                predictor = 0
            elif mode == 1:
                predictor = left
            elif mode == 2:
                predictor = up
            elif mode == 3:
                predictor = (left + up) // 2
            else:
                assert mode == 4
                estimate = left + up - top_left
                predictor = min((left, up, top_left), key=lambda v: abs(estimate - v))
            current[i] = (value + predictor) & 255
        for x in range(0, row_bytes, channels):
            colors.add(tuple(current[x:x + 3]))
        previous = current
    return colors


def rect(x, y, width, height):
    return dict(x=x, y=y, width=width, height=height)


def renderer_witness(entry):
    return dict(entry_id=entry, renderer_frame=dict(frameId=entry + "-frame"))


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
    socket_path = scratch / "control"
    client = str(options.window.resolve())
    main_log, native_log = scratch / "main.events", scratch / "native.events"
    main_keys, native_keys = scratch / "main.keys", scratch / "native.keys"
    renderer_color = scratch / "renderer.color"
    renderer_color.write_text("183c90\n")
    env = dict(os.environ, XDG_RUNTIME_DIR=str(runtime), XDG_CONFIG_HOME=str(scratch / "config"),
               XDG_DATA_HOME=str(scratch / "data"), XDG_STATE_HOME=str(scratch / "state"),
               WINIT_UNIX_BACKEND="x11")
    env.pop("WAYLAND_DISPLAY", None)
    intent = {
        "process": {"command": client, "args": ["proof-main"], "env": {"SURF_ACE_PROOF_EVENTS": str(main_log),
                                                                 "SURF_ACE_PROOF_COLOR_FILE": str(renderer_color),
                                                                 "SURF_ACE_PROOF_KEYS": str(main_keys),
                                                                 "SURF_ACE_PROOF_FIXED_SIBLING": "1"}},
        "binding": {"kind": "app_id", "app_id": "proof-main"},
    }

    def request(kind, **values):
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as link:
            link.settimeout(2)
            link.connect(str(socket_path))
            link.sendall(json.dumps(dict(type=kind, **values)).encode() + b"\n")
            return json.loads(link.makefile("rb").readline())

    def status():
        return request("get_status")["status"]

    def applied(reply):
        assert reply["ok"], reply.get("error")
        return reply

    def launch():
        return subprocess.Popen([
            str(options.compositor.resolve()), "serve", "--runtime", "winit",
            "--socket-path", str(socket_path), "--main-app-launch-intent-json", json.dumps(intent),
        ], env=env, stdout=log, stderr=log, start_new_session=True)

    def stop(process):
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            process.wait(timeout=10)

    def host():
        observed = status().get("pane_presentation_host")
        if observed and observed["source_rect"] == observed["logical_rect"] and observed["source_rect"]["width"] > 0:
            return observed
        return None

    def layout_for(observed, revision, generation, tiles, overlays):
        return dict(version=1, request_revision=revision, presentation_generation=generation,
                    window_route=dict(window_id="proof-window", renderer_surface_id="proof-surface", host=observed),
                    selected=None, overlay_rect=None, content_rect=None,
                    layout=dict(panes=tiles, overlay_regions=overlays))

    def capture(name, revision, observed, focus, pane, entry=None):
        output = scratch / (name + ".png")
        identity = dict(window_id="proof-window", surface_epoch="proof-instance",
                        host_incarnation=observed["host_incarnation"], request_revision=revision, focus=focus)

        def frame():
            expectation = {"expected_entry": {"entry_id": entry}} if entry is not None else {}
            reply = request("capture_presentation_pane", pane_id=pane, output_path=str(output),
                            presentation=identity, **expectation)
            if reply["ok"]:
                assert reply["geometry"]["presentation"] == identity
                assert reply["geometry"]["outputId"]
                if entry is not None:
                    assert reply["geometry"]["presentedEntry"]["entry_id"] == entry
                    if pane in ("renderer", "sibling"):
                        assert reply["geometry"]["rendererFrameId"] == entry + "-frame"
                        assert reply["geometry"]["rendererBufferSerial"] > 0
                    else:
                        assert reply["geometry"]["nativeLaunchToken"] == "fixture-launch"
                        assert reply["geometry"]["nativeBufferSerial"] > 0
                return reply["geometry"]
            return None

        return until(f"matching capture unavailable for {name}", frame), output

    with (scratch / "compositor.log").open("wb") as log:
        compositor = launch()
        try:
            observed = until("main host did not bind", host)
            root = observed["logical_rect"]
            left = rect(0, 0, root["width"] / 2, root["height"])
            right = rect(root["width"] / 2, 0, root["width"] / 2, root["height"])
            # Make the primary pane narrow enough that its accessory can
            # overlap the other tile without obscuring all underlying pixels.
            left["width"] = root["width"] / 4
            right["x"] = left["width"]
            sibling_boundary = root["width"] * 7 / 8
            # Leave the scaled fixture's interpolated color edge outside both test crops.
            sibling = rect(sibling_boundary + 2, 0, root["width"] / 8 - 2, root["height"])
            right["width"] = sibling_boundary - left["width"] - 2
            generation = dict(surface_id="proof-surface", surface_epoch="proof-instance", topology_epoch=1,
                              geometry_revision=1, focus_revision=0, pane_instances={"native": "lineage"})
            applied(request("native_pane.host", presentation_generation=generation, panes=[dict(
                id="native", revision=1, content_id="target", binding_id="binding", launchToken="fixture-launch",
                geometry=dict(**left, coordinateSpace="compositor_logical"), target="native_app",
                process=dict(command=client, args=["proof-native", "accessory"],
                             env={"SURF_ACE_PROOF_EVENTS": str(native_log),
                                  "SURF_ACE_PROOF_KEYS": str(native_keys)}),
                windowGroup=dict(launchIdentity=dict(launchToken="fixture-launch", paneId="native",
                                                     paneInstanceId="lineage", surfaceId="proof-surface", targetId="target"),
                                 policy=dict(accessoryVisibility="focused_pane_only", clipToPane=False,
                                             constrainToPane=False, denyForeignToplevels=True,
                                             primaryVisibility="always", sameLaunchSecondaryToplevels="accept"))
            )]))
            tiles = dict(native=left, renderer=right, sibling=sibling)
            overlays = [dict(regionId="top", paneId="native", paneInstanceId="binding",
                             kind="native_pane", rect=rect(0, 0, 20, 20), zIndex=1, captures=["pointer_button"])]
            control = layout_for(observed, 1, generation, tiles, overlays)
            sibling_witness = renderer_witness("sibling-entry")
            native_witness = dict(entry_id="native-entry", native_launch_token="fixture-launch")
            control["layout"]["entry_witnesses"] = {
                "renderer": renderer_witness("entry-a"),
                "native": native_witness,
                "sibling": sibling_witness,
            }
            reply = applied(request("pane_presentation.set", request=control))
            assert reply["pane_presentation"] == control
            assert reply["status"]["overlay_regions"]["activeRevision"] == 1
            _, before = capture("before", 1, observed, reply["status"]["runtime"].get("active_focus_target"), "renderer", "entry-a")
            before_colors = palette(before)
            assert BLUE in before_colors and ORANGE not in before_colors, "unfocused accessory obscures underlying output"

            window_id = until("nested X window did not appear", lambda:
                              subprocess.run(["xdotool", "search", "--pid", str(compositor.pid)],
                                             capture_output=True, text=True).stdout.split())
            window_id = window_id[0]
            window_geometry = subprocess.run(["xdotool", "getwindowgeometry", "--shell", window_id],
                                             check=True, capture_output=True, text=True).stdout
            width = int(re.search(r"^WIDTH=(\d+)$", window_geometry, re.M)[1])
            scale = width / root["width"]

            def click(x, y, *button):
                subprocess.run(["xdotool", "mousemove", "--window", window_id,
                                str(int(x * scale)), str(int(y * scale)), *button], check=True)

            def groups():
                return status().get("native_pane_window_groups") or []

            def group_ready():
                return next((group for group in groups() if group.get("acceptedSecondaryCount", 0) > 0), None)

            until("native primary and accessory did not attach", group_ready)
            # The app names a renderer frame only after that entry has painted.
            renderer_color.write_text("28a563\n")
            focus = status()["runtime"].get("active_focus_target")
            until("renderer did not paint entry B",
                  lambda: GREEN in palette(capture("painting-entry-b", 1, observed, focus, "renderer")[1]))
            desired = layout_for(observed, 2, generation, tiles, overlays)
            desired["layout"]["entry_witnesses"] = {
                "renderer": renderer_witness("entry-b"),
                "native": native_witness,
                "sibling": sibling_witness,
            }
            applied(request("pane_presentation.set", request=desired))
            focus = status()["runtime"].get("active_focus_target")
            _, unchanged = capture("unchanged-sibling", 2, observed, focus, "sibling", "sibling-entry")
            assert BLUE in palette(unchanged)
            _, visible_entry = capture("entry-b", 2, observed, focus, "renderer", "entry-b")
            assert GREEN in palette(visible_entry), "entry B did not arrive from its renderer"
            click(left["width"] / 2, left["height"] / 2, "click", "1")
            focus = {"native_pane": {"pane_id": "native"}}
            until("click did not focus native pane", lambda: status()["runtime"].get("active_focus_target") == focus)
            def focused_colors():
                _, image = capture("focused", 2, observed, focus, "renderer", "entry-b")
                colors = palette(image)
                return GREEN in colors and ORANGE in colors

            until("focused accessory must overlap visible underlying pixels", focused_colors)
            _, native_frame = capture("native-entry", 2, observed, focus, "native", "native-entry")
            assert ORANGE in palette(native_frame), "native capture omitted the visible accessory"
            wrong_detach = request("native_pane.detach", pane_id="native", launch_token="replacement-token")
            assert not wrong_detach["ok"] and not wrong_detach.get("pending"), wrong_detach
            assert group_ready()["launchToken"] == "fixture-launch"
            renderer_color.write_text("183c90\n")

            group = group_ready()
            accessory = next(member for member in group["members"] if member["role"] != "primary")
            bounds = accessory["bounds"]
            click(right["x"] + right["width"] * 0.9, right["height"] * 0.75, "click", "1")
            until("focus did not return to the main surface",
                  lambda: status()["runtime"].get("active_focus_target") == "main_app")
            _, unfocused = capture("unfocused", 2, observed, "main_app", "renderer")
            assert ORANGE not in palette(unfocused)
            resized_left = rect(left["x"], left["y"], left["width"] - 20, left["height"])
            resized_right = rect(resized_left["width"], right["y"], right["width"] + 20, right["height"])
            resized = layout_for(observed, 3, dict(generation, geometry_revision=2),
                                 dict(native=resized_left, renderer=resized_right, sibling=sibling), overlays)
            reply = applied(request("pane_presentation.set", request=resized))
            assert reply["pane_presentation"] == resized
            assert reply["status"]["overlay_regions"]["activeRevision"] == 3
            stale = request("capture_presentation_pane", pane_id="renderer", output_path=str(scratch / "stale.png"),
                            presentation=dict(window_id="proof-window", surface_epoch="proof-instance",
                                              host_incarnation=observed["host_incarnation"],
                                              request_revision=2, focus="main_app"))
            assert not stale["ok"] and not (scratch / "stale.png").exists()
            geometry, resized_image = capture("resized", 3, observed, "main_app", "renderer")
            assert geometry["logicalRect"] == resized_right and BLUE in palette(resized_image)
            assert geometry["physicalPixelRect"]["width"] == round(resized_right["width"] * scale)
            restored_layout = layout_for(observed, 4, dict(generation, geometry_revision=3), tiles, overlays)
            applied(request("pane_presentation.set", request=restored_layout))
            click(left["width"] / 2, left["height"] / 2, "click", "1")
            until("native pane did not regain focus", lambda: status()["runtime"].get("active_focus_target") == focus)
            def restored_accessory():
                return next((member for member in group_ready()["members"]
                             if member["id"] == accessory["id"] and member["bounds"] == bounds), None)

            until("client did not restore the surviving accessory bounds", restored_accessory)

            # Keyboard and pointer serve the same front surface. A presentation
            # that covers the focused native pane takes the keyboard off it at
            # once, not at the next key, so its held key cannot keep typing into
            # a pane the user can no longer see or click.
            def lines(path):
                return path.read_text().splitlines() if path.exists() else []

            def keyboard_on(path):
                focus_lines = [line for line in lines(path) if " keyboard " in line]
                return bool(focus_lines) and focus_lines[-1].endswith("keyboard enter")

            until("focused native pane did not hold the keyboard", lambda: keyboard_on(native_keys))
            assert not keyboard_on(main_keys), "main surface and native pane both hold the keyboard"
            # The private X display has no window manager; give the nested
            # compositor window X input focus so the keys reach its seat.
            subprocess.run(["xdotool", "windowfocus", "--sync", window_id], check=True)
            subprocess.run(["xdotool", "keydown", "a"], check=True)
            held_key = until("native pane did not receive the pressed key", lambda: next(
                (line.split()[-1] for line in lines(native_keys) if " key pressed " in line), None))
            native_before = len(lines(native_keys))
            main_before = len(lines(main_keys))
            covered = layout_for(observed, 5, dict(generation, geometry_revision=3), tiles, overlays)
            covered.update(selected=dict(host="renderer", renderer_pane_id=2, pane_lineage_id="renderer-lineage"),
                           overlay_rect=rect(0, 0, root["width"], root["height"]),
                           content_rect=rect(2, 2, root["width"] - 4, root["height"] - 4))
            applied(request("pane_presentation.set", request=covered))
            try:
                until("covered native pane kept the keyboard until the next key", lambda:
                      any(line.endswith("keyboard leave") for line in lines(native_keys)[native_before:]))
                until("the front surface did not receive the keyboard", lambda: keyboard_on(main_keys))
            finally:
                subprocess.run(["xdotool", "keyup", "a"], check=True)
            assert not [line for line in lines(native_keys)[native_before:] if " key pressed " in line], \
                "the covered pane kept receiving the held key"
            subprocess.run(["xdotool", "key", "b"], check=True)
            typed = until("typing did not reach the front surface", lambda: next(
                (line.split()[-1] for line in lines(main_keys)[main_before:] if " key pressed " in line), None))
            assert typed != held_key
            assert not [line for line in lines(native_keys)[native_before:] if " key " in line], \
                "typing reached the covered native pane"
            until("covered pane's accessory still drew over the front surface", lambda:
                  request("capture_screen", output_path=str(scratch / "covered.png"))["ok"] and
                  ORANGE not in palette(scratch / "covered.png"))
            # The pointer agrees: a click where the covered pane sits reaches the
            # front surface, not the pane.
            native_presses = len(lines(native_log))
            main_presses = len(lines(main_log))
            click(left["width"] / 2, left["height"] / 2, "click", "1")
            until("click over the covered pane did not reach the front surface", lambda:
                  "primary pressed 272" in lines(main_log)[main_presses:])
            assert lines(native_log)[native_presses:] == [], "click reached the covered native pane"
            uncovered = layout_for(observed, 6, dict(generation, geometry_revision=3), tiles, overlays)
            applied(request("pane_presentation.set", request=uncovered))
            click(left["width"] / 2, left["height"] / 2, "click", "1")
            until("native pane did not regain focus after the cover was removed",
                  lambda: status()["runtime"].get("active_focus_target") == focus)
            until("uncovered native pane did not get the keyboard back", lambda: keyboard_on(native_keys))
            until("client did not restore the accessory after the cover was removed", restored_accessory)
            # A click that focuses the pane, then a cover before any key: the
            # click alone must not leave the keyboard on the covered pane.
            native_before = len(lines(native_keys))
            main_before = len(lines(main_keys))
            covered_again = dict(covered, request_revision=7)
            applied(request("pane_presentation.set", request=covered_again))
            until("pane covered right after its click kept the keyboard", lambda:
                  any(line.endswith("keyboard leave") for line in lines(native_keys)[native_before:]))
            until("the front surface did not receive the keyboard after a click and cover",
                  lambda: keyboard_on(main_keys))
            assert not [line for line in lines(native_keys)[native_before:] + lines(main_keys)[main_before:]
                        if " key " in line], "a key arrived during the click-then-cover step"
            applied(request("pane_presentation.set", request=layout_for(
                observed, 8, dict(generation, geometry_revision=3), tiles, overlays)))
            click(left["width"] / 2, left["height"] / 2, "click", "1")
            until("native pane did not regain focus after the second cover was removed",
                  lambda: status()["runtime"].get("active_focus_target") == focus)
            until("native pane did not get the keyboard back after the second cover",
                  lambda: keyboard_on(native_keys))
            until("client did not restore the accessory after the second cover", restored_accessory)
            (scratch / "front-focus.keys").write_text(
                "native\n" + native_keys.read_text() + "main\n" + main_keys.read_text())
            click(bounds["x"] + bounds["width"] / 2, bounds["y"] + bounds["height"] / 2, "mousedown", "1")
            until("accessory did not receive the held press", lambda: "accessory pressed" in native_log.read_text())
            host_pane = next(pane for pane in status()["panes"] if pane["id"] == "native")
            os.kill(host_pane["external_native_state"]["pid"], signal.SIGTERM)
            until("native owner loss did not cancel held grab", lambda:
                  "grab canceled=true" in (status()["runtime"].get("last_diagnostic") or ""))
            (scratch / "owner-loss.txt").write_text(status()["runtime"]["last_diagnostic"] + "\n")
            previous = main_log.read_text().splitlines()
            subprocess.run(["xdotool", "mouseup", "1"], check=True)
            click(right["x"] + right["width"] / 2, right["height"] / 2, "click", "1")
            new_press = "primary pressed 272"
            new_release = "primary released 272"
            for result in (new_press, new_release):
                until("ordinary click did not reach Surf Ace after owner loss",
                      lambda: result in main_log.read_text().splitlines()[len(previous):])
            assert main_log.read_text().splitlines()[len(previous):] == [new_press, new_release]
            stop(compositor)
            compositor = launch()
            restart = until("new compositor did not bind the main host", host)
            assert restart["host_incarnation"] != observed["host_incarnation"]
            reply = applied(request("pane_presentation.set", request=layout_for(
                restart, 2, dict(generation, pane_instances={}), tiles, [])))
            _, recovered = capture("recovered", 2, restart, reply["status"]["runtime"].get("active_focus_target"), "renderer")
            assert ORANGE not in palette(recovered) and BLUE in palette(recovered)
            until("detach did not acknowledge cleared native members", lambda:
                  request("native_pane.detach", pane_id="native", launch_token="fixture-launch").get("ok"))
            applied(request("native_pane.detach", pane_id="native", launch_token="fixture-launch"))
        except Exception:
            try:
                current = status()
                runtime_status = current["runtime"]
                fields = ("phase", "backend", "last_diagnostic", "main_app_surface_id",
                          "main_app_launch_state", "logical_surface_width", "logical_surface_height",
                          "redraw_count", "window_width", "window_height")
                (scratch / "failure-status.json").write_text(json.dumps({
                    "runtime": {key: runtime_status.get(key) for key in fields},
                    "observedHost": current.get("pane_presentation_host"),
                    "overlayCount": current.get("overlay_regions", {}).get("regionCount"),
                    "groups": current.get("native_pane_window_groups", []),
                }, indent=2))
            except (OSError, KeyError, ValueError):
                pass
            raise
        finally:
            stop(compositor)
    print("verified nested host, native accessory overlap/input, front-surface keyboard and pointer, "
          "composed capture and compositor restart")


if __name__ == "__main__":
    main()
