#!/usr/bin/env python3
"""Show and capture a framing-protected site on an isolated iPad Simulator."""

import argparse
from hashlib import sha256
from http.server import ThreadingHTTPServer
from ipaddress import ip_address
import json
import os
from pathlib import Path
import plistlib
import subprocess
import sys
from threading import Thread
from types import SimpleNamespace
from urllib.parse import urlsplit
from uuid import UUID

PROOF = Path(__file__).resolve().parents[3] / "scripts" / "qualification" / "outbound"
sys.path.insert(0, str(PROOF))
from drive import ProofError, Run, await_inventory, panes, require, wait_for
from packaged import COLORS, Fixture


def sim(device, command, *args, **kwargs):
    return subprocess.run(["xcrun", "simctl", command, str(device), *map(str, args)], **kwargs)


def check_service(value):
    url = urlsplit(value)
    try:
        loopback = url.hostname == "localhost" or ip_address(url.hostname).is_loopback
        port = url.port
    except ValueError:
        loopback, port = False, None
    if url.scheme not in ("ws", "wss") or not loopback or not port or url.path != "/ws":
        raise argparse.ArgumentTypeError("use the explicit WebSocket URL of a disposable loopback fleet")
    return value


def display(run, args):
    with (args.app / "Info.plist").open("rb") as info:
        bundle = plistlib.load(info)
    app_id = bundle["CFBundleIdentifier"]
    revision = (args.app / "surf-ace-source-revision.txt").read_text().strip()
    existing = sim(args.device, "get_app_container", app_id, capture_output=True)
    require(existing.returncode != 0, "use a fresh simulator without Surf Ace installed")
    baseline = run.list()
    require(not baseline["windows"], "the disposable fleet must start with an empty directory")
    sim(args.device, "install", args.app, check=True)
    sim(args.device, "launch", app_id, check=True,
        env={**os.environ, "SIMCTL_CHILD_SURF_ACE_URL": args.service})
    help_result = run.cli("a", "help")["result"]
    run.record({"type": "ipadLaunch", "version": bundle["CFBundleShortVersionString"], "commit": revision,
                "cliVersion": help_result["global"]["version"], "cliSha256": sha256(run.binary.read_bytes()).hexdigest(),
                "fleetId": baseline["fleetId"]})
    directory = wait_for(run.list, lambda result: any(window["online"] for window in result["windows"]))
    require(directory["fleetId"] == baseline["fleetId"] and len(panes(directory)) == 1,
            "expected one confirmed iPad pane in the disposable fleet")
    return directory


def show_and_capture(run, address, url):
    shown = run.ready_to_capture("a", run.cli("a", "show", address, url, failure=True))
    result = run.capture("a", address, "protected-pane", shown["entryId"])
    check = subprocess.run(["node", PROOF / "check-fixture-pixels.mjs",
                            run.directory / result["file"], *COLORS], capture_output=True, text=True)
    require(check.returncode == 0, f"protected page capture misses fixture pixels: {check.stderr}")
    run.record({"type": "protectedWebsitePixels", "entryId": shown["entryId"],
                "pixels": json.loads(check.stdout)})
    return shown["entryId"]


def exercise(run, args, interop):
    directory = display(run, args)
    address = next(iter(panes(directory).values()))["address"]
    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        origin = f"http://127.0.0.1:{server.server_port}"
        try:
            if interop:
                run.result("a", run.cli("a", "split", address, "--direction", "horizontal", "--count", 7,
                                        failure=True))
                directory = await_inventory(run, directory, 6)
                addresses = [pane["address"] for pane in sorted(panes(directory).values(),
                                                                 key=lambda pane: pane["paneLabel"])]
                address = addresses[-1]
                earlier = run.ready_to_capture("a", run.cli("a", "show", address, origin + "/earlier", failure=True))
                siblings = {sibling: run.cli("b", "history", sibling)["history"] for sibling in addresses[:-1]}
            entry = show_and_capture(run, address, origin + "/protected")
            sim(args.device, "io", "screenshot", run.directory / "simulator.png", check=True)
            history = run.cli("b", "history", address)
            expected = [earlier["entryId"], entry] if interop else [entry]
            require(history["entryId"] == entry and [item["entryId"] for item in history["history"]] == expected,
                    "targeted show changed the wrong history")
            if interop:
                require(all(run.cli("b", "history", sibling)["history"] == previous
                            for sibling, previous in siblings.items()), "show changed a sibling history")
                require(panes(run.list()) == panes(directory), "content changes altered the confirmed pane names")
        finally:
            server.shutdown()
            thread.join()


def main(interop=False):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--device", type=UUID, required=True, help="fresh, booted iPad Simulator UUID")
    parser.add_argument("--app", type=Path, required=True, help="unsigned iPad Simulator build of Surf Ace.app")
    parser.add_argument("--cli", type=Path, required=True, help="built outbound Rust surf-ace")
    parser.add_argument("--service", type=check_service, required=True, help="disposable loopback fleet URL")
    parser.add_argument("--output", dest="evidence", type=Path, required=True, help="new evidence directory")
    args = parser.parse_args()
    try:
        run = Run(SimpleNamespace(**vars(args), state_root=None, site=None, review_screens=False))
        exercise(run, args, interop)
    except (ProofError, OSError, KeyError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")
    print(f"Saved outbound CLI receipts and iPad captures in {run.directory}")


if __name__ == "__main__":
    main()
