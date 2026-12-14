#!/usr/bin/env python3
"""Exercise isolated displays through the public Surf Ace CLI."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import struct
import subprocess
from threading import Barrier, Lock
import time
from urllib.parse import quote
from uuid import uuid4


class ProofError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise ProofError(message)


def wait_for(read, ready):
    delay = 0.05
    while True:
        value = read()
        if ready(value):
            return value
        time.sleep(delay)
        delay = min(delay * 2, 1)


def concurrent(*actions):
    start = Barrier(len(actions))

    def invoke(action):
        start.wait()
        return action()

    with ThreadPoolExecutor(max_workers=len(actions)) as pool:
        pending = [pool.submit(invoke, action) for action in actions]
        return [result.result() for result in pending]


class Run:
    def __init__(self, args):
        self.directory = args.evidence.resolve()
        self.directory.mkdir()
        self.binary = args.cli.resolve()
        self.url = args.service
        self.site = args.site.rstrip("/")
        self.run_id = uuid4().hex[:8]
        self.lock = Lock()
        self.manual = args.review_screens

    def record(self, row):
        with self.lock, (self.directory / "transcript.jsonl").open("a") as log:
            print(json.dumps(row), file=log)

    def cli(self, agent, *words, failure=False):
        argv = [str(self.binary), *map(str, words)]
        env = {
            **os.environ,
            "SURF_ACE_DEMO_STATE": str(self.directory / f"agent-{agent}"),
            "SURF_ACE_DEMO_URL": self.url,
        }
        started = time.monotonic_ns()
        process = subprocess.run(argv, env=env, capture_output=True, text=True)
        finished = time.monotonic_ns()
        try:
            result = json.loads(process.stdout)
        except json.JSONDecodeError:
            result = None
        self.record({
            "agent": agent, "argv": argv, "startNs": started, "finishNs": finished,
            "exit": process.returncode, "stdout": process.stdout, "stderr": process.stderr,
        })
        require(isinstance(result, dict), f"{words}: expected one JSON result; see transcript")
        require(failure or process.returncode == 0, f"{words}: {result}")
        return result

    def list(self):
        result = self.cli("a", "list")
        require(result["type"] == "directory", f"list: {result}")
        return result

    def reconcile(self, agent, request):
        def settled(value):
            return (value.get("state") not in ("pending", "unknown")
                    and value.get("code") not in ("offline", "service_unavailable"))

        return wait_for(lambda: self.cli(agent, "status", request, failure=True), settled)

    def result(self, agent, value):
        if value.get("state") in ("pending", "unknown"):
            value = self.reconcile(agent, value["requestId"])
        require(value.get("state") in ("committed", "loaded", "displayed"), f"result: {value}")
        return value

    def marker(self, value):
        return f"{self.site}/card/{quote(self.run_id + ' ' + value)}"

    def prompt(self, note):
        if self.manual:
            input(f"{note} Press Enter to continue. ")
            self.record({"type": "reviewCheckpoint", "instruction": note})

    def capture(self, agent, target, stem, entry=None, allow_failure=False):
        path = self.directory / f"{stem}.png"
        value = self.cli(agent, "capture", target, "--out", path, failure=True)
        if allow_failure and value.get("state") not in ("pending", "unknown", "committed", "loaded", "displayed"):
            self.record({"type": "captureUnavailable", "address": target, "result": value})
            return False
        value = self.result(agent, value)
        data = path.read_bytes()
        require(data.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR") and len(data) >= 33,
                f"{path}: expected a PNG")
        width, height = struct.unpack(">II", data[16:24])
        require(width > 0 and height > 0 and (width, height) == (value["width"], value["height"]),
                f"{path}: PNG dimensions disagree with capture receipt")
        if entry is not None:
            require(value["entryId"] == entry, f"{path}: capture belongs to a different entry")
        self.record({"type": "captureFile", "address": target, "file": path.name,
                     "sha256": hashlib.sha256(data).hexdigest(), "width": width, "height": height,
                     "entryId": value.get("entryId")})
        return True


def panes(directory):
    return {
        pane["paneId"]: {
            **pane, "owner": window["installationId"], "windowId": window["windowId"],
            "windowGeneration": window["windowGeneration"],
            "address": f"{window['windowLabel']}{pane['paneLabel']}",
        }
        for window in directory["windows"]
        for pane in window["panes"]
    }


def online_by_owner(directory):
    selected = {}
    for window in directory["windows"]:
        if window["online"] and window["panes"]:
            selected.setdefault(window["installationId"], window)
    return selected


def await_inventory(run, previous, added):
    directory = wait_for(
        run.list, lambda result: len(panes(result)) >= len(panes(previous)) + added
    )
    require(directory["fleetId"] == previous["fleetId"], "fleet changed")
    old, new = panes(previous), panes(directory)
    require(len(new) == len(old) + added, "unexpected topology change")
    require(all(new.get(identity) == pane for identity, pane in old.items()),
            "topology change altered a surviving assignment")
    return directory


def show(run, agent, pane, url):
    result = run.result(agent, run.cli(agent, "show", pane, url, failure=True))
    return result["entryId"]


def concurrent_shows(run, address):
    def push(agent, url):
        receipt = run.cli(agent, "show", address, url, failure=True)
        if receipt.get("state") in ("pending", "unknown"):
            receipt = run.reconcile(agent, receipt["requestId"])
        return receipt

    urls = [run.marker(f"{address} agent {agent}") for agent in ("a", "b")]
    receipts = concurrent(
        lambda: push("a", urls[0]),
        lambda: push("b", urls[1]),
    )
    ids = [receipt.get("entryId") for receipt in receipts]
    require(all(ids) and ids[0] != ids[1], "concurrent shows must return distinct entry IDs")
    writes = {(receipt["entryId"], url): receipt for receipt, url in zip(receipts, urls)}

    current = run.cli("a", "inspect", address)
    history = current["history"]
    tail = [(entry["entryId"], entry.get("url")) for entry in history[-2:]]
    require(set(tail) == writes.keys() and current["entryId"] == tail[-1][0],
            "concurrent shows must end history in commit order with the last entry current")
    for entry_id, url in tail:
        require(sum(entry["entryId"] == entry_id for entry in history) == 1
                and sum(entry.get("url") == url for entry in history) == 1,
                "concurrent show IDs and URLs must occur exactly once in history")

    earlier, latest = (writes[entry] for entry in tail)
    completed = ("committed", "loaded", "displayed")
    require(earlier.get("state") in (*completed, "superseded")
            and latest.get("state") in completed,
            f"unexpected concurrent show presentation states: {earlier}, {latest}")
    return tail


def scenario(run, args):
    baseline = wait_for(run.list, lambda value: len(online_by_owner(value)) >= args.displays)
    owners = online_by_owner(baseline)
    require(len(owners) == args.displays and len(baseline["windows"]) == args.displays
            and len(panes(baseline)) == args.displays,
            "fresh run requires one online window and pane per test installation")
    require(panes(run.list()) == panes(baseline), "list changed the initial labels")
    omitted = []
    for pane in panes(baseline).values():
        address = pane["address"]
        run.prompt(f"Foreground initial pane {address} and keep recording")
        if not run.capture("a", address, f"before-{address}", allow_failure=True):
            omitted.append(address)
    require(panes(run.list()) == panes(baseline), "initial capture changed labels")

    addresses = [next(iter(window["panes"]))["paneLabel"] for window in owners.values()]
    opened_and_split = [
        lambda action=action, index=index, address=address: run.result(
            f"{action}-{index}", run.cli(f"{action}-{index}", action, address, failure=True)
        )
        for index, address in enumerate(addresses)
        for action in ("open", "split")
    ]
    concurrent(*opened_and_split)
    directory = await_inventory(run, baseline, 2 * len(owners))

    require(len(directory["windows"]) == 2 * len(owners), "open did not create new windows")
    for owner, first_window in owners.items():
        windows = [window for window in directory["windows"] if window["installationId"] == owner]
        require(len(windows) == 2 and
                all(len(window["panes"]) == (2 if window["windowId"] == first_window["windowId"] else 1)
                    for window in windows), f"{owner}: split or open changed the wrong window")

    originals = {}
    expected = {}
    all_panes = panes(directory)
    for identity, pane in all_panes.items():
        address = pane["address"]
        first_url = run.marker(f"{address} bare number")
        second_url = run.marker(f"{address} full address")
        originals[identity] = run.cli("a", "inspect", address)["history"]
        run.prompt(f"Foreground pane {address} for its two distinct web cards")
        first = show(run, "a", pane["paneLabel"], first_url)
        run.prompt(f"Confirm {address} shows its bare-number card and Top-level page")
        run.capture("a", address, f"bare-{address}", first)
        second = show(run, "a", address, second_url)
        run.prompt(f"Confirm {address} shows its full-address card and Top-level page")
        run.capture("a", address, f"full-{address}", second)
        expected[identity] = [(first, first_url), (second, second_url)]

    first_pane = next(iter(all_panes.values()))
    address = first_pane["address"]
    expected[first_pane["paneId"]].extend(concurrent_shows(run, address))

    for identity, pane in all_panes.items():
        actual = run.cli("a", "inspect", pane["address"])
        original = originals[identity]
        require(actual["history"][:len(original)] == original, "an existing history changed")
        tail = actual["history"][len(original):]
        require([(entry["entryId"], entry["url"]) for entry in tail] == expected[identity]
                and actual["entryId"] == tail[-1]["entryId"],
                f"{pane['address']}: wrong target, missing edit, or unexpected history")

    other = next(pane for pane in all_panes.values() if pane["owner"] != first_pane["owner"])
    run.prompt(f"Foreground {address} for PDF and {other['address']} for the control read")
    pdf, _ = concurrent(
        lambda: run.result("a", run.cli("a", "show", address, "--pdf", args.pdf.resolve(), failure=True)),
        lambda: run.cli("b", "inspect", other["address"]),
    )
    run.prompt(f"Check the PDF at {address} for readable text and the words Cedar 47")
    concurrently_captured, control = concurrent(
        lambda: run.capture("a", address, f"pdf-{address}", pdf["entryId"]),
        lambda: run.cli("b", "inspect", other["address"]),
    )
    require(concurrently_captured and
            control["entryId"] == expected[other["paneId"]][-1][0],
            "control target changed during transfer")
    require(panes(run.list()) == all_panes, "content commands changed assignments")
    run.record({"type": "scenarioComplete", "initialCaptureUnavailable": omitted,
                "physicalReview": "screen recordings and reviewer observations required"})
    print(f"CLI route and history assertions passed for {len(all_panes)} panes.")
    if omitted:
        print(f"Initial capture unavailable for {', '.join(omitted)}. See transcript.")
    print(f"Review the captures and screen recordings in {run.directory}.")


def common(parser):
    parser.add_argument("--cli", type=Path, required=True)
    parser.add_argument("--service", required=True, help="test fleet WebSocket URL")
    parser.add_argument("--site", required=True, help="fixture HTTP origin that displays can reach")
    parser.add_argument("--evidence", type=Path, required=True, help="new directory")
    parser.add_argument("--review-screens", action="store_true", help="pause at visible checkpoints")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    common(parser)
    parser.add_argument("--pdf", type=Path, required=True)
    parser.add_argument("--displays", type=int, default=3)
    args = parser.parse_args()
    if args.displays < 2:
        parser.error("the cross-display scenario needs two or more displays")
    if not args.pdf.is_file():
        parser.error("generate the PDF fixture first")
    try:
        scenario(Run(args), args)
    except (ProofError, OSError, KeyError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
