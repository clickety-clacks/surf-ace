#!/usr/bin/env python3
"""Qualify the shipped Surf Ace CLI path against an isolated packaged appliance."""
import argparse
import json
import subprocess
from pathlib import Path

from compositor import BLUE, palette, until


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, required=True)
    parser.add_argument("--address", required=True)
    parser.add_argument("--window", type=Path, required=True)
    parser.add_argument("--app-id", help="advertised application ID for the Wayland fixture")
    parser.add_argument("--evidence", type=Path, required=True)
    options = parser.parse_args()
    evidence = options.evidence.resolve()
    evidence.mkdir(mode=0o700)
    address = options.address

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
                      "targetId", "launchToken", "composition")
            stream.write(json.dumps({"action": arguments[0], **{
                key: result[key] for key in fields if key in result
            }}) + "\n")
        return result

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

    spec = evidence / "native-fixture.json"
    spec.write_text(json.dumps({"kind": "native_app", "appId": app_id, "args": ["proof-product"],
                                "launchMode": "new_instance", "confirmed": True}))
    registration = cli("native", "register", address, "--spec", str(spec))
    if registration.get("state") == "pending":
        registration = until("native fixture registration was not committed", lambda: (
            receipt if (receipt := cli("status", registration["requestId"])).get("targetId") else None
        ))
    assert registration.get("targetId"), registration
    until("selected pane did not advertise the native fixture app", advertised)
    launch = cli("native", "launch", address, "--app", app_id, "--confirm", "--", "proof-product")
    request_id = launch["requestId"]

    def applied_native():
        receipt = cli("status", request_id) if launch.get("state") == "pending" else launch
        observation = cli("native", "status", address)
        if receipt.get("state") in ("failed", "superseded", "not_committed"):
            raise AssertionError(f"native launch did not materialize: {receipt.get('code')}")
        host = observation.get("nativeHost")
        overlay = observation.get("overlayRegions")
        if (receipt.get("entryId") and receipt["entryId"] == observation.get("entryId") and
                host == "applied" and overlay == "applied"):
            return observation
        return None

    native = until("exact CLI launch did not have an applied host and overlay state", applied_native)
    output = evidence / "composed.png"
    capture = cli("capture", address, "--out", str(output))

    def saved_capture():
        observation = cli("status", capture["requestId"]) if capture.get("state") == "pending" else capture
        if observation.get("state") in ("failed", "superseded", "not_committed"):
            raise AssertionError(f"composed capture failed: {observation.get('code')}")
        return observation if output.is_file() else None

    composed = until("CLI did not save a verified composed PNG", saved_capture)
    assert composed["entryId"] == native["entryId"]
    assert composed["presentationRevision"] == native["presentationRevision"]
    composition = composed["composition"]
    assert composition["outputId"] and composition["rotation"] in (0, 90, 180, 270)
    assert composition["scale"] > 0
    assert composition["pixelRect"]["width"] == composed["width"]
    assert composition["pixelRect"]["height"] == composed["height"]
    assert BLUE in palette(output), "composed capture does not contain the native client pixels"
    print(json.dumps({"paneId": pane["paneId"], "entryId": native["entryId"],
                      "presentationRevision": native["presentationRevision"], "output": str(output)}))


if __name__ == "__main__":
    main()
