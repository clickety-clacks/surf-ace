#!/usr/bin/env python3
"""Qualify the shipped Surf Ace CLI path against an isolated packaged appliance."""
import argparse
import json
import os
import socket
import subprocess
from pathlib import Path

from compositor import BLUE, GREEN, palette, until


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, required=True)
    parser.add_argument("--address", required=True)
    parser.add_argument("--window", type=Path, required=True)
    parser.add_argument("--app-id", help="advertised application ID for the Wayland fixture")
    parser.add_argument("--evidence", type=Path, required=True)
    parser.add_argument("--hold-attachment", action="store_true",
                        help="hold the compiled native fixture until its original capture is pending")
    options = parser.parse_args()
    evidence = options.evidence.resolve()
    evidence.mkdir(mode=0o700)
    address = options.address
    if options.hold_attachment and options.app_id:
        parser.error("--hold-attachment uses the compiled native proof fixture")
    compositor_socket = os.environ.get("SURF_ACE_COMPOSITOR_SOCKET")
    capture_trace = os.environ.get("SURF_ACE_PROOF_CAPTURE_TRACE")
    if options.hold_attachment and (not compositor_socket or not capture_trace):
        parser.error("--hold-attachment requires the compositor relay socket and its capture trace")

    def cli(*arguments):
        process = subprocess.run([str(options.cli.resolve()), *arguments],
                                 check=False, capture_output=True, text=True, timeout=20)
        try:
            result = json.loads(process.stdout)
        except json.JSONDecodeError as error:
            raise AssertionError(f"{arguments[0]} returned no structured result: {process.stderr}") from error
        if result.get("type") == "error" and result.get("code") != "offline":
            raise AssertionError(f"{arguments[0]} failed with {result.get('code')}")
        with (evidence / "observations.jsonl").open("a") as stream:
            fields = ("type", "state", "code", "requestId", "entryId", "presentationRevision",
                      "paneId", "width", "height", "viewport", "message", "nativeHost", "overlayRegions",
                      "targetId", "launchToken", "composition", "targets", "registrationState")
            stream.write(json.dumps({"arguments": arguments, "action": arguments[0], **{
                key: result[key] for key in fields if key in result
            }}) + "\n")
        return result

    def compositor_status():
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            connection.settimeout(3)
            connection.connect(compositor_socket)
            connection.sendall(b'{"type":"get_status"}\n')
            with connection.makefile("rb") as stream:
                return json.loads(stream.readline())["status"]

    def native_group(token, status):
        return next((group for group in (status.get("native_pane_window_groups") or [])
                     if group.get("launchToken") == token), None)

    def pending_capture_ipc(entry, token):
        status = compositor_status()
        for projection in status.get("pane_presentations", []):
            route = projection["window_route"]
            identity = {
                "window_id": route["window_id"],
                "window_incarnation": route["window_incarnation"],
                "surface_epoch": projection["presentation_generation"]["surface_epoch"],
                "host_incarnation": route["host"]["host_incarnation"],
                "request_revision": projection["request_revision"],
                "focus": status["runtime"].get("active_focus_target"),
            }
            witnesses = projection.get("layout", {}).get("entry_witnesses", {})
            for pane_id, witness in witnesses.items():
                if witness.get("entry_id") != entry or witness.get("native_launch_token") != token:
                    continue
                for line in Path(capture_trace).read_text().splitlines():
                    try:
                        observed = json.loads(line)
                    except json.JSONDecodeError:
                        # The relay can still be writing the last trace record.
                        continue
                    if (observed["pane_id"] == pane_id and observed["presentation"] == identity
                            and observed["expected_entry"] == {"entry_id": entry}
                            and observed["response"].get("pending") is True
                            and observed["response"].get("ok") is False):
                        assert not (native_group(token, status) or {}).get("primaryWindowId")
                        return observed
        return None

    def follow(original, accept, description):
        def verify(receipt):
            assert receipt["requestId"] == original["requestId"], receipt
            assert receipt.get("state") not in ("failed", "superseded", "not_committed"), receipt
            return receipt if accept(receipt) else None

        return verify(original) or until(description, lambda: verify(cli("status", original["requestId"])))

    def capture_entry(original, entry, path, color):
        receipt = follow(original, lambda item: item.get("state") == "displayed" and path.is_file(),
                         "original capture receipt did not produce a composed PNG")
        assert receipt["entryId"] == entry
        composition = receipt["composition"]
        assert composition["outputId"] and composition["rotation"] in (0, 90, 180, 270)
        assert composition["scale"] > 0
        region = [composition["pixelRect"][side] for side in ("width", "height")]
        if composition["rotation"] in (90, 270):
            region.reverse()
        assert region == [receipt["width"], receipt["height"]]
        assert color in palette(path), "the matching composed capture did not contain fixture pixels"
        return receipt

    def listed():
        directory = cli("list")
        for window in directory.get("windows", []):
            if window.get("online") is False:
                continue
            for pane in window["panes"]:
                if address in (str(pane["paneLabel"]), f"{window['windowLabel']}{pane['paneLabel']}"):
                    return pane
        return None

    pane = until("packaged appliance pane never appeared in the shipped CLI", listed)
    app_id = options.app_id or str(options.window.resolve())

    def advertised():
        result = cli("native", "list", address)
        return any(target.get("appId") == app_id and "new_instance" in target.get("launchModes", [])
                   for target in result.get("targets", []))

    arguments = ["proof-product"]
    ready, release = evidence / "native-attachment-ready", evidence / "native-attachment-release"
    if options.hold_attachment:
        arguments += ["--hold-attachment", str(ready), str(release)]
    spec = evidence / "native-fixture.json"
    spec.write_text(json.dumps({"kind": "native_app", "appId": app_id, "args": arguments,
                                "launchMode": "new_instance", "confirmed": True}))
    registration = cli("native", "register", address, "--spec", str(spec))
    follow(registration, lambda item: item.get("targetId"), "native fixture registration was not committed")
    until("selected pane did not advertise the native fixture app", advertised)
    launch = cli("native", "launch", address, "--app", app_id, "--confirm", "--", *arguments)
    launch_receipt = follow(
        launch, lambda item: item.get("state") in ("committed", "loaded", "displayed")
        and item.get("entryId") and item.get("launchToken"),
        "native launch did not commit an exact entry and launch token",
    )
    entry, token = launch_receipt["entryId"], launch_receipt["launchToken"]

    def applied_native():
        observation = cli("native", "status", address)
        if (observation.get("entryId") == entry and observation.get("launchToken") == token
                and observation.get("nativeHost") == "applied" and observation.get("overlayRegions") == "applied"):
            return observation
        return None

    output = evidence / "composed.png"
    if options.hold_attachment:
        until("native process did not reach its pre-Wayland gate", ready.is_file)
        assert not (native_group(token, compositor_status()) or {}).get("primaryWindowId")
        capture = cli("capture", address, "--out", str(output))
        assert capture.get("state") == "pending", capture
        original_id = capture["requestId"]
        ipc_receipt = until("original capture never reached the pre-attachment IPC wait",
                            lambda: pending_capture_ipc(entry, token))
        held_receipt = cli("status", original_id)
        assert held_receipt.get("state") == "pending" and not output.exists(), held_receipt
        held_native = cli("native", "status", address)
        assert held_native["entryId"] == entry and held_native["launchToken"] == token
        assert held_native.get("nativeHost") == "pending", held_native
        assert not (native_group(token, compositor_status()) or {}).get("primaryWindowId")
        (evidence / "held-capture-ipc.json").write_text(json.dumps({
            "requestId": original_id,
            "launchToken": token,
            "desktopPresentationRevision": held_native["presentationRevision"],
            "compositor": ipc_receipt,
        }, indent=2) + "\n")
        release.touch()
    native = until("exact CLI launch did not have an applied host and overlay state", applied_native)
    if not options.hold_attachment:
        capture = cli("capture", address, "--out", str(output))
    composed = capture_entry(capture, entry, output, BLUE)
    assert composed["presentationRevision"] == native["presentationRevision"]

    if options.hold_attachment:
        authored = evidence / "replacement.html"
        authored.write_text("<!doctype html><style>html,body{margin:0;height:100%;background:#28a563}</style>")
        shown = cli("show", address, "--html", str(authored))
        replacement = follow(shown, lambda item: item.get("state") in ("loaded", "displayed") and item.get("entryId"),
                             "replacement Chromium entry did not load")
        replacement_entry = replacement["entryId"]
        assert replacement_entry != entry
        assert native_group(token, compositor_status()) is None, "old native launch stayed attached after replacement"
        after = cli("native", "status", address)
        assert after["entryId"] == replacement_entry and not after.get("launchToken"), after
        rendered = evidence / "chromium.png"
        renderer_capture = cli("capture", address, "--out", str(rendered))
        assert renderer_capture["requestId"] != original_id
        capture_entry(renderer_capture, replacement_entry, rendered, GREEN)

    print(json.dumps({"paneId": pane["paneId"], "entryId": native["entryId"],
                      "presentationRevision": native["presentationRevision"], "output": str(output)}))


if __name__ == "__main__":
    main()
