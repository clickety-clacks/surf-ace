#!/usr/bin/env python3
"""Exercise isolated displays through the public Surf Ace CLI."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import hashlib
import json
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
        self.state = args.state_root.resolve() if args.state_root else self.directory / "state"
        self.url = args.service
        self.site = (args.site or "").rstrip("/")
        self.run_id = uuid4().hex[:8]
        self.lock = Lock()
        self.manual = args.review_screens

    def record(self, row):
        with self.lock, (self.directory / "transcript.jsonl").open("a") as log:
            print(json.dumps(row), file=log)

    def argv(self, agent, *words):
        return [str(self.binary), "--service", self.url, "--state-root",
                str(self.state / f"agent-{agent}"), *map(str, words)]

    def cli(self, agent, *words, failure=False):
        argv = self.argv(agent, *words)
        started = time.monotonic_ns()
        process = subprocess.run(argv, capture_output=True, text=True)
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
            return (value.get("state") not in ("pending", "unknown", "loading")
                    and value.get("code") not in ("offline", "service_unavailable"))

        return wait_for(lambda: self.cli(agent, "status", request, failure=True), settled)

    def result(self, agent, value):
        if value.get("state") in ("pending", "unknown", "loading"):
            value = self.reconcile(agent, value["requestId"])
        require(value.get("state") in ("committed", "loaded", "displayed"), f"result: {value}")
        return value

    def ready_to_capture(self, agent, receipt):
        request = receipt.get("requestId")

        def accepted(value):
            if value.get("code") in ("offline", "service_unavailable"):
                return False
            require(value.get("state") in ("pending", "unknown", "committed", "loading", "loaded", "displayed"),
                    f"presentation did not load: {value}")
            # A loaded viewer can produce the requested entry's capture
            # before the display records a separate on-screen frame.
            return value["state"] in ("loaded", "displayed")

        if accepted(receipt):
            return receipt
        require(request, "presentation receipt has no request handle")
        result = wait_for(lambda: self.cli(agent, "status", request, failure=True), accepted)
        if receipt.get("entryId"):
            require(result["entryId"] == receipt["entryId"], "presentation changed its entry")
        return result

    def marker(self, value):
        return f"{self.site}/card/{quote(self.run_id + ' ' + value)}"

    def prompt(self, note):
        if self.manual:
            input(f"{note} Press Enter to continue. ")
            self.record({"type": "reviewCheckpoint", "instruction": note})

    def capture(self, agent, target, stem, entry=None, allow_failure=False, require_composition=False):
        path = self.directory / f"{stem}.png"
        value = self.cli(agent, "capture", target, "--out", path, failure=True)
        if allow_failure and value.get("state") not in ("pending", "unknown", "loading", "committed", "loaded", "displayed"):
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
        if require_composition:
            require(value.get("composition") and value.get("presentationRevision"),
                    "appliance capture lacks the composed frame and geometry")
        observation = {"type": "captureFile", "address": target, "file": path.name,
                       "sha256": hashlib.sha256(data).hexdigest(), "width": width, "height": height,
                       "entryId": value.get("entryId")}
        for field in ("viewport", "presentationRevision", "composition"):
            if field in value:
                observation[field] = value[field]
        self.record(observation)
        return observation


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
    result = run.ready_to_capture(agent, run.cli(agent, "show", pane, url, failure=True))
    return result["entryId"]


def concurrent_shows(run, address):
    def push(agent, url):
        receipt = run.cli(agent, "show", address, url, failure=True)
        if receipt.get("state") in ("pending", "unknown", "loading"):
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


def open_and_split(run, baseline, owners):
    attempts = [
        (f"{action}-{index}", action, window["panes"][0]["paneId"])
        for index, window in enumerate(owners.values()) for action in ("open", "split")
    ]
    targets = panes(baseline)

    def submit(agent, action, identity):
        value = run.cli(agent, action, targets[identity]["address"], failure=True)
        if value.get("state") in ("pending", "unknown", "loading"):
            value = run.reconcile(agent, value["requestId"])
        return value

    results = concurrent(*(lambda attempt=attempt: submit(*attempt) for attempt in attempts))
    for (agent, action, identity), result in zip(attempts, results):
        if result.get("code") in ("stale_inventory", "stale_topology"):
            require(result.get("type") == "error" or result.get("state") == "failed",
                    f"{action} reported stale without a definite refusal: {result}")
            directory = run.list()
            require(directory["fleetId"] == baseline["fleetId"]
                    and panes(directory).get(identity) == targets[identity],
                    f"{action} cannot replan against a different assignment")
            observed = run.cli(agent, "inspect", targets[identity]["address"])
            run.record({"type": "topologyReplan", "agent": agent, "action": action,
                        "refusedRequestId": result.get("requestId"), "code": result["code"],
                        "inventoryRevision": observed["inventoryRevision"],
                        "topologyRevision": observed["topologyRevision"]})
            # A fresh public CLI invocation takes a new observation and request ID.
            result = submit(agent, action, identity)
        run.result(agent, result)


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

    open_and_split(run, baseline, owners)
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
        lambda: run.ready_to_capture("a", run.cli("a", "show", address, "--pdf", args.pdf.resolve(), failure=True)),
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


def pathname(address):
    return f"capture-{address}"


def read_display_state(run, deterministic=None):
    deterministic = deterministic or {}
    directory = wait_for(
        run.list, lambda current: current["windows"] and all(w["online"] for w in current["windows"])
    )
    windows = []
    views = {}
    for window in directory["windows"]:
        windows.append({
            **{key: window[key] for key in ("installationId", "windowId", "windowLabel", "windowGeneration")},
            "panes": [{key: pane[key] for key in ("paneId", "paneLabel", "paneGeneration")}
                      for pane in window["panes"]],
        })
        for pane in window["panes"]:
            address = f"{window['windowLabel']}{pane['paneLabel']}"
            run.prompt(f"Foreground {address} for its unchanged presentation")
            inspected = run.result("a", run.cli("a", "inspect", address, failure=True))
            read = run.result("a", run.cli("a", "read", address, failure=True))
            capture = run.capture("a", address, pathname(address), inspected["entryId"])
            require(capture["entryId"] == inspected["entryId"], f"{address}: capture entry mismatch")
            if address in deterministic:
                expectation = deterministic[address]
                require(capture["entryId"] == expectation["entryId"], "deterministic fixture entry changed")
                helper = Path(__file__).with_name("check-fixture-pixels.mjs")
                pixels = subprocess.run(
                    ["node", helper, run.directory / capture["file"], *expectation["colors"]],
                    capture_output=True, text=True,
                )
                require(pixels.returncode == 0, f"{address}: deterministic fixture pixels differ: {pixels.stderr}")
                run.record({"type": "deterministicPixels", "address": address,
                            "entryId": capture["entryId"], "pixels": json.loads(pixels.stdout)})
            views[address] = {
                "inspect": {field: inspected[field] for field in
                            ("entryId", "topologyRevision", "contentRevision", "layout", "history")},
                "read": {field: read[field] for field in ("entryId", "contentRevision", "content")},
                "capture": {field: capture[field] for field in
                            ("entryId", "width", "height", "viewport", "composition") if field in capture},
            }
            if address in deterministic:
                views[address]["capture"]["deterministicPngSha256"] = capture["sha256"]
    return {"fleetId": directory["fleetId"], "windows": sorted(windows, key=lambda w: w["windowId"]),
            "views": views}


def cursor_key(item):
    cursor = item["cursor"]
    return cursor["epoch"], cursor["sequence"]


@contextmanager
def subscription(run, reader, verb, consumer, stream=None):
    stream = stream or reader
    argv = run.argv(reader, "annotations", verb, "--consumer-id", consumer)
    with (run.directory / f"{stream}.stderr").open("w") as errors:
        process = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=errors, text=True)
        try:
            def read():
                line = process.stdout.readline()
                require(line, f"annotation {verb} ended before the next record; see {stream}.stderr")
                item = json.loads(line)
                run.record({"type": "annotationCLI", "reader": reader, "value": item})
                require(item.get("type") != "error", f"annotation {verb}: {item}")
                return item

            start = read()
            require(start["type"] == "annotation.watching" and start["consumerId"] == consumer,
                    f"expected subscription for {consumer}")
            yield start, read
        finally:
            if process.poll() is None:
                process.terminate()
            process.wait()
            process.stdout.close()


def first_frame(read):
    return wait_for(read, lambda value: value.get("type") == "annotation.record"
                    and value["record"]["kind"] == "frame_commit")


def image_digest(item):
    descriptor = item["record"]["frame"]["image"]
    data = Path(item["imagePath"]).read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    require(digest == descriptor["sha256"] and str(len(data)) == descriptor["byteLength"],
            "downloaded annotation image differs from the journal descriptor")
    return digest


def check_frame(item, expected):
    record = item["record"]
    require(record["entryId"] == expected["entryId"]
            and record["source"]["paneId"] == expected["paneId"]
            and record["source"]["windowId"] == expected["windowId"]
            and record["frame"]["frameId"] == expected["frameId"]
            and record["frame"]["strokes"] == expected["strokes"]
            and record["frame"]["viewport"] == expected["viewport"]
            and image_digest(item) == expected["imageSha256"],
            "journal frame differs from the observed drawing context or frozen image")


def same_frame(first, replay):
    original = json.loads(json.dumps(first["record"]))
    later = json.loads(json.dumps(replay["record"]))
    for record in (original, later):
        record["frame"]["image"].pop("transferId", None)
    require(cursor_key(first) == cursor_key(replay) and original == later
            and first["committedAt"] == replay["committedAt"] and image_digest(first) == image_digest(replay),
            "journal replay changed the saved frame, image, cursor or commit time")


def seed_journal(run, draw_online):
    with subscription(run, "reader-a", "watch", "upgrade-a") as (_, read_a), \
         subscription(run, "reader-b", "watch", "upgrade-b") as (_, read_b):
        draw_online()
        first, peer = first_frame(read_a), first_frame(read_b)
        same_frame(first, peer)
        epoch, sequence = cursor_key(first)
        ack = run.cli("reader-a", "annotations", "ack", "--consumer-id", "upgrade-a",
                      "--cursor", f"ann1:{epoch}:{sequence}")
        require(ack["ackCursor"] == first["cursor"], "reader A did not acknowledge the first frame")

    return {"first": first}


def resume_journal(run, baseline):
    with subscription(run, "reader-a", "resume", "upgrade-a") as (a, read_a), \
         subscription(run, "reader-b", "resume", "upgrade-b") as (b, read_b):
        require(a["ackCursor"] == baseline["first"]["cursor"] and b["ackCursor"] is None,
                "upgrade did not preserve independent consumer cursors")
        same_frame(baseline["first"], first_frame(read_b))
        new_a, new_b = first_frame(read_a), first_frame(read_b)
        require(cursor_key(new_a) != cursor_key(baseline["first"]), "reader A replayed an acknowledged frame")
        same_frame(new_a, new_b)
        check_frame(new_a, baseline["offline"])


def qualify(run, args, observation_path=None):
    if args.stage == "seed":
        scenario(run, args)
        baseline = read_display_state(run)
        if args.annotation_checkpoints:
            baseline["annotation"] = seed_journal(
                run, lambda: run.prompt("On the chosen pane draw the first frame and press Done while connected"))
            run.prompt("Stop the isolated fleet service, draw the second frame, press Done, record saved/pending, and quit")
            offline = json.loads(args.annotation_checkpoints.read_text())
            require(baseline["annotation"]["first"]["record"]["frame"]["frameId"] != offline["frameId"]
                    and offline["strokes"], "offline checkpoint must describe a distinct observed drawing")
            baseline["annotation"]["offline"] = offline
        (run.directory / "baseline.json").write_text(json.dumps(baseline, indent=2) + "\n")
        return

    baseline = json.loads(Path(args.baseline).read_text())
    if args.stage in ("observe", "verify-upgrade"):
        observed = read_display_state(run, baseline.get("deterministic"))
        require(all(baseline[key] == observed[key] for key in ("fleetId", "windows", "views")),
                "the upgraded display differs in fleet, layout, history, content or capture geometry")
        path = observation_path or run.directory / "observation.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(observed, indent=2) + "\n")
        print("Verified fleet, assignments, layout, content, history and capture before new writes.")
    if args.stage in ("resume", "verify-upgrade"):
        require("annotation" in baseline, "seed must include observed annotation checkpoints")
        resume_journal(run, baseline["annotation"])
        print("Verified independent consumer cursors and the saved offline frame.")


def native_scenario(run, args):
    address, app = args.address, args.native_app
    listing = run.result("a", run.cli("a", "native", "list", address, failure=True))
    available = [target for target in listing["targets"] if target["appId"] == app]
    require(available, f"{address}: native application {app} is not available")
    launched = run.result("a", run.cli("a", "native", "launch", address, "--app", app, "--confirm",
                                       failure=True))
    require(launched.get("entryId") and launched.get("targetId"), "missing native launch identity")

    def observe():
        result = run.result("a", run.cli("a", "native", "status", address, failure=True))
        require(result["entryId"] == launched["entryId"] and result["targetId"] == launched["targetId"],
                "native observations switched targets")
        require(not {"failed", "unavailable"}.intersection((result["nativeHost"], result["overlayRegions"])),
                f"native presentation failed: {result}")
        return result

    status = wait_for(observe, lambda result: result["nativeHost"] == result["overlayRegions"] == "applied")
    run.prompt(f"At {address}, check host and accessory pixels, focus, input and the applied geometry")
    capture = run.capture("a", address, "native", launched["entryId"], require_composition=True)
    require(capture["presentationRevision"] >= status["presentationRevision"],
            "native capture predates the observed applied presentation")
    run.record({"type": "nativeObservation", "address": address, "result": status})


def closed_source_scenario(run, checkpoints):
    with subscription(run, "historical", "watch", "closed-before-claim") as (_, read):
        run.prompt("With a fresh display disconnected, draw, press Done, then close its never-announced pane")
        run.prompt("Join the isolated fleet from the saved display state and keep recording")
        item = first_frame(read)
        expected = json.loads(checkpoints.read_text())
        require(item["record"]["source"]["sourceId"], "missing durable journal source identity")
        check_frame(item, {**expected, "windowId": None, "paneId": None})
        run.record({"type": "closedSourceVerified", "cursor": item["cursor"],
                    "source": item["record"]["source"], "entryId": item["record"]["entryId"]})


def competing_fleet_scenario(run, args):
    original = run.list()
    run.prompt("Stop the original test fleet while leaving the independent fleet available")
    original_url = run.url
    run.url = args.foreign_service
    try:
        independent = run.cli("independent", "list")
        require(independent["fleetId"] != original["fleetId"], "independent service has the same fleet ID")
        foreign_panes = {pane["address"] for pane in panes(independent).values()}
        original_panes = {pane["address"] for pane in panes(original).values()}
        require(args.address in foreign_panes and args.address in original_panes,
                f"both test fleets need the selected label {args.address}")
        original_foreign_history = run.cli("independent", "inspect", args.address)["history"]
        for words in (("list",), ("show", args.address, run.marker("must stay in the original fleet"))):
            result = run.cli("a", *words, failure=True)
            require(result.get("code") == "fleet_mismatch", f"saved binding used the wrong fleet: {result}")
        require(run.cli("independent", "inspect", args.address)["history"] == original_foreign_history,
                "an original-fleet command changed the independent pane")
    finally:
        run.url = original_url
    run.prompt("Restart the original test fleet on the saved database pair")
    restored = run.list()
    require(restored["fleetId"] == original["fleetId"] and panes(restored) == panes(original),
            "saved fleet or pane assignments changed")


def common(parser):
    parser.add_argument("--cli", type=Path, required=True)
    parser.add_argument("--service", required=True, help="test fleet WebSocket URL")
    parser.add_argument("--site", help="fixture HTTP origin that displays can reach")
    parser.add_argument("--state-root", type=Path, help="reuse this CLI state across builds")
    parser.add_argument("--evidence", type=Path, required=True, help="new directory")
    parser.add_argument("--review-screens", action="store_true", help="pause at visible checkpoints")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    common(parser)
    parser.add_argument("--stage", choices=("exercise", "seed", "observe", "resume", "verify-upgrade",
                                 "native", "closed-source", "competing-fleet"),
                        default="exercise")
    parser.add_argument("--pdf", type=Path)
    parser.add_argument("--displays", type=int, default=3)
    parser.add_argument("--address", help="full address for native or conflicting-fleet proof")
    parser.add_argument("--native-app", help="existing native app ID from the selected test appliance")
    parser.add_argument("--foreign-service", help="isolated second service WebSocket URL")
    parser.add_argument("--baseline", type=Path, help="baseline.json from seed")
    parser.add_argument("--annotation-checkpoints", type=Path,
                        help="operator-observed source and expected offline frame metadata")
    args = parser.parse_args()
    if args.stage in ("exercise", "seed"):
        if args.displays < 2:
            parser.error("the cross-display scenario needs two or more displays")
        if not args.site or not args.pdf or not args.pdf.is_file():
            parser.error("set --site and generate the --pdf fixture first")
    elif args.stage in ("observe", "resume", "verify-upgrade") and not args.baseline:
        parser.error(f"--stage {args.stage} requires --baseline")
    if args.stage in ("seed", "observe", "resume", "verify-upgrade") and not args.state_root:
        parser.error("packaged qualification stages require a shared --state-root")
    if args.stage == "native" and not (args.address and args.native_app and args.review_screens):
        parser.error("native proof requires --address, --native-app and --review-screens")
    if args.stage == "closed-source" and not (args.annotation_checkpoints and args.review_screens):
        parser.error("closed-source proof requires --annotation-checkpoints and --review-screens")
    if args.stage == "competing-fleet" and not (args.foreign_service and args.address and args.site
                                                and args.review_screens):
        parser.error("competing-fleet proof requires --foreign-service, --address, --site and --review-screens")
    if args.annotation_checkpoints and args.stage == "seed" and not args.review_screens:
        parser.error("annotation seed requires --review-screens for the local drawing checkpoints")
    try:
        run = Run(args)
        if args.stage == "exercise":
            scenario(run, args)
        elif args.stage == "native":
            native_scenario(run, args)
        elif args.stage == "closed-source":
            closed_source_scenario(run, args.annotation_checkpoints)
        elif args.stage == "competing-fleet":
            competing_fleet_scenario(run, args)
        else:
            qualify(run, args)
    except (ProofError, OSError, KeyError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
