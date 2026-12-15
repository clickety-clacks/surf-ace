#!/usr/bin/env python3
"""Show and capture a framing-protected site on an isolated iPad Simulator."""

import argparse
from contextlib import contextmanager
from hashlib import sha256
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import plistlib
from shutil import copyfile
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
from types import SimpleNamespace
from urllib.parse import urlsplit
from uuid import UUID

PROOF = Path(__file__).resolve().parents[3] / "scripts" / "qualification" / "outbound"
sys.path.insert(0, str(PROOF))
from drive import ProofError, Run, await_inventory, panes, require, wait_for
from packaged import COLORS, Fixture

PREDECESSOR_COLOR = "177956"
PREDECESSOR_PAGE = f"""<!doctype html><title>Earlier card</title>
<style>html,body{{margin:0;width:100%;height:100%;background:#{PREDECESSOR_COLOR};color:white}}</style>
<p>Earlier card</p>""".encode()
FIXTURE_VARIABLE = "SURF_ACE_TEST_FLEET_URLS"


class WebsiteFixture(Fixture):
    def do_GET(self):
        if self.path != "/earlier":
            super().do_GET()
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(PREDECESSOR_PAGE)))
        self.end_headers()
        self.wfile.write(PREDECESSOR_PAGE)


class FixtureRun(Run):
    def __init__(self, args):
        super().__init__(args)
        self.profile = self.directory / "cli.sb"
        port = urlsplit(self.url).port
        self.profile.write_text(
            '(version 1)\n(allow default)\n(deny network-outbound)\n'
            f'(allow network-outbound (remote tcp "localhost:{port}"))\n'
        )

    def argv(self, agent, *words):
        return ["/usr/bin/sandbox-exec", "-f", str(self.profile), *super().argv(agent, *words)]


def sim(device, command, *args, **kwargs):
    return subprocess.run(["xcrun", "simctl", command, str(device), *map(str, args)], **kwargs)


def check_service(value):
    url = urlsplit(value)
    if (url.scheme, url.hostname, url.path) != ("ws", "127.0.0.1", "/ws") or not url.port:
        raise argparse.ArgumentTypeError("use ws://127.0.0.1:PORT/ws for the disposable fleet")
    return value


@contextmanager
def display(run, args):
    with (args.app / "Info.plist").open("rb") as info:
        bundle = plistlib.load(info)
    app_id = bundle["CFBundleIdentifier"]
    revision = (args.app / "surf-ace-source-revision.txt").read_text().strip()
    require(revision == args.fixture_app_revision, "the simulator app does not match the fixture-enabled revision")
    executable = args.app / bundle["CFBundleExecutable"]
    app_code = (executable, executable.with_suffix(".debug.dylib"))
    require(any(binary.is_file() and FIXTURE_VARIABLE.encode() in binary.read_bytes() for binary in app_code),
            "use the fixture-enabled Debug iOS Simulator build")
    existing = sim(args.device, "get_app_container", app_id, capture_output=True)
    require(existing.returncode != 0, "use a fresh simulator without Surf Ace installed")
    baseline = run.list()
    require(not baseline["windows"], "the disposable fleet must start with an empty directory")
    sim(args.device, "install", args.app, check=True)
    try:
        sim(args.device, "launch", app_id, check=True,
            env={**os.environ, "SIMCTL_CHILD_SURF_ACE_URL": args.service,
                 f"SIMCTL_CHILD_{FIXTURE_VARIABLE}": json.dumps([args.service])})
        help_result = run.cli("a", "help")["result"]
        run.record({"type": "ipadLaunch", "version": bundle["CFBundleShortVersionString"], "commit": revision,
                    "cliVersion": help_result["global"]["version"],
                    "cliSha256": sha256(run.binary.read_bytes()).hexdigest(), "fleetId": baseline["fleetId"]})
        directory = wait_for(run.list, lambda result: any(window["online"] for window in result["windows"]))
        require(directory["fleetId"] == baseline["fleetId"] and len(panes(directory)) == 1,
                "expected one confirmed iPad pane in the disposable fleet")
        yield directory, app_id
    finally:
        stopped = sim(args.device, "terminate", app_id, capture_output=True, text=True)
        run.record({"type": "ipadTerminate", "exit": stopped.returncode, "stderr": stopped.stderr})
        if stopped.returncode:
            # The runner owns this freshly booted simulator and its installed app.
            sim(args.device, "shutdown", check=True)


def show_and_capture(run, address, url, stem):
    shown = run.ready_to_capture("a", run.cli("a", "show", address, url, failure=True))
    return run.capture("a", address, stem, shown["entryId"])


def confirm_pixels(run, capture, colors, missing=False):
    result = subprocess.run(["node", PROOF / "check-fixture-pixels.mjs",
                             run.directory / capture["file"], *colors], capture_output=True, text=True)
    if missing:
        require(result.returncode != 0 and f"capture_screenshot_expected_pixels_missing:{','.join(colors)}"
                in result.stderr, f"{capture['file']}: expected the pixel check to reject {colors}")
    else:
        require(result.returncode == 0, f"{capture['file']} misses fixture pixels: {result.stderr}")
    run.record({"type": "fixturePixels", "entryId": capture["entryId"], "file": capture["file"],
                "expectedMissing": list(colors) if missing else [],
                "pixels": None if missing else json.loads(result.stdout)})


def read_histories(run, addresses, stage):
    values = {address: run.cli("b", "history", address)["history"] for address in addresses}
    run.record({"type": "siblingHistories", "stage": stage, "histories": values})
    return values


def capture_simulator(run, device, app_id):
    container = sim(device, "get_app_container", app_id, "data", check=True,
                    capture_output=True, text=True).stdout.strip()
    with TemporaryDirectory(dir=Path(container) / "tmp") as temporary:
        screen = Path(temporary) / "simulator.png"
        sim(device, "io", "screenshot", screen, check=True)
        copyfile(screen, run.directory / screen.name)


def exercise_panes(run, args, interop, directory, origin, app_id):
    address = next(iter(panes(directory).values()))["address"]
    if interop:
        run.result("a", run.cli("a", "split", address, "--direction", "horizontal", "--count", 7,
                                failure=True))
        directory = await_inventory(run, directory, 6)
        addresses = [pane["address"] for pane in sorted(panes(directory).values(),
                                                         key=lambda pane: pane["paneLabel"])]
        address = addresses[-1]
        siblings = read_histories(run, addresses[:-1], "before-first-show")
        earlier = show_and_capture(run, address, origin + "/earlier", "predecessor-pane")
        confirm_pixels(run, earlier, (PREDECESSOR_COLOR,))
        for color in COLORS:
            confirm_pixels(run, earlier, (color,), missing=True)
        require(read_histories(run, addresses[:-1], "after-first-show") == siblings,
                "predecessor show changed a sibling history")
    protected = show_and_capture(run, address, origin + "/protected", "protected-pane")
    confirm_pixels(run, protected, COLORS)
    entry = protected["entryId"]
    capture_simulator(run, args.device, app_id)
    history = run.cli("b", "history", address)
    expected = [earlier["entryId"], entry] if interop else [entry]
    require(history["entryId"] == entry and [item["entryId"] for item in history["history"]] == expected,
            "targeted show changed the wrong history")
    if interop:
        require(read_histories(run, addresses[:-1], "after-protected-show") == siblings,
                "protected show changed a sibling history")
        require(panes(run.list()) == panes(directory), "content changes altered the confirmed pane names")


def exercise(run, args, interop):
    with ThreadingHTTPServer(("127.0.0.1", 0), WebsiteFixture) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        origin = f"http://127.0.0.1:{server.server_port}"
        try:
            with display(run, args) as (directory, app_id):
                exercise_panes(run, args, interop, directory, origin, app_id)
        finally:
            server.shutdown()
            thread.join()


def main(interop=False):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--device", type=UUID, required=True, help="fresh, booted iPad Simulator UUID")
    parser.add_argument("--app", type=Path, required=True, help="unsigned iPad Simulator build of Surf Ace.app")
    parser.add_argument("--fixture-app-revision", required=True, help="exact source revision of that fixture-enabled app")
    parser.add_argument("--cli", type=Path, required=True, help="built outbound Rust surf-ace")
    parser.add_argument("--service", type=check_service, required=True, help="disposable loopback fleet URL")
    parser.add_argument("--output", dest="evidence", type=Path, required=True, help="new evidence directory")
    args = parser.parse_args()
    try:
        run = FixtureRun(SimpleNamespace(**vars(args), state_root=None, site=None, review_screens=False))
        exercise(run, args, interop)
    except (ProofError, OSError, KeyError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")
    print(f"Saved outbound CLI receipts and iPad captures in {run.directory}")


if __name__ == "__main__":
    main()
