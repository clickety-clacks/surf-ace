#!/usr/bin/env python3
"""Restart an isolated service at an instrumented command boundary."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
from queue import Queue
import signal
import subprocess
from threading import Thread
from urllib.parse import urlsplit

from drive import ProofError, Run, common, panes, require, wait_for


class Service:
    def __init__(self, entry, run, port):
        launcher = Path(__file__).with_name("launch-fault-service.mjs")
        self.entry = str(entry.resolve())
        self.launcher = str(launcher)
        self.env = {**os.environ, "PORT": str(port)}
        self.log = run.directory / "service.jsonl"
        self.process = None

    def start(self, *fault):
        entry = [self.launcher, self.entry, *fault] if fault else [self.entry]
        self.process = subprocess.Popen(
            ["node", *entry], env=self.env, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
            start_new_session=True,
        )
        self.events = Queue()
        self.reader = Thread(target=self.record_service, args=(self.process.stdout, self.events))
        self.reader.start()
        self.observe("listening")

    def record_service(self, stream, events):
        try:
            with stream, self.log.open("a", buffering=1) as log:
                for line in stream:
                    log.write(line)
                    try:
                        event = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(event, dict) and event.get("type") in ("listening", "restartFault"):
                        events.put(event)
        finally:
            events.put({"type": "serviceExit"})

    def stop(self, how):
        if self.process is not None:
            try:
                os.killpg(self.process.pid, how)
            except ProcessLookupError:
                pass
            self.process.wait()
            self.reader.join()
            self.process = None

    def check(self):
        require(self.process.poll() is None, f"service exited; see {self.log}")

    def observe(self, event_type, command=None):
        events = self.events
        if command is not None:
            command.add_done_callback(
                lambda ended: events.put({"type": "commandExit", "future": ended})
            )
        while True:
            event = events.get()
            if event["type"] == event_type:
                return event
            if event["type"] == "serviceExit":
                raise ProofError(f"service exited; see {self.log}")
            if event["type"] == "commandExit":
                handoff = event["future"].result()
                require(handoff.get("state") == "pending", f"CLI ended before the fault gate: {handoff}")


def check_inventory(run, service, original, address):
    service.check()
    value = run.cli("a", "list", failure=True)
    if value.get("type") != "directory":
        return False
    require(value["fleetId"] == original["fleetId"], "new fleet after restart")
    require(panes(value) == panes(original), "identity or labels changed on restart")
    return any(
        window["online"] and any(
            f"{window['windowLabel']}{pane['paneLabel']}" == address for pane in window["panes"]
        ) for window in value["windows"]
    )


def scenario(run, service, args):
    url = run.marker(f"{args.address} interrupted show")
    service.start(args.boundary, url)

    def directory():
        service.check()
        return run.cli("a", "list", failure=True)

    original = wait_for(
        directory, lambda value: value.get("type") == "directory"
        and any(
            window["online"] and any(f"{window['windowLabel']}{pane['paneLabel']}" == args.address
                                    for pane in window["panes"])
            for window in value["windows"]
        ),
    )
    before = run.cli("a", "inspect", args.address)["history"]
    with ThreadPoolExecutor(max_workers=1) as pool:
        command = pool.submit(run.cli, "a", "show", args.address, url, failure=True)
        try:
            reached = service.observe("restartFault", command)
            require(reached["boundary"] == args.boundary, "wrong fault boundary")
            run.record({"type": "faultObserved", "event": reached})
        finally:
            # Release a CLI blocked at the fault gate even if verification failed.
            service.stop(signal.SIGKILL)
        interrupted = command.result()
    request_id = interrupted.get("requestId")
    require(interrupted.get("state") in ("pending", "unknown") and request_id,
            f"interrupted CLI did not preserve its pending or unknown request ID: {interrupted}")
    require(reached["requestId"] == request_id
            and reached["controllerId"] == interrupted["controllerId"],
            "fault gate identified a different request")
    run.prompt(f"With the service stopped, interact with the current page at {args.address}")
    service.start()
    wait_for(lambda: check_inventory(run, service, original, args.address), bool)
    result = run.reconcile("a", request_id)
    history = run.cli("a", "inspect", args.address)["history"]
    if args.boundary == "after-receipt":
        outcome = "committed"
        result = run.result("a", result)
        require(len(history) == len(before) + 1 and history[:-1] == before
                and history[-1]["url"] == url
                and history[-1]["entryId"] == result["entryId"] == reached["entryId"],
                "recovered receipt does not match one durable edit")
        again = run.result("a", run.cli("a", "status", request_id))
        require(again["entryId"] == result["entryId"], "receipt changed during reconciliation")
        require(run.cli("a", "inspect", args.address)["history"] == history,
                "status reconciliation re-executed the original edit")
    else:
        outcome = "not_committed"
        require(result.get("state") == outcome and history == before,
                "an edit crossed the before-dispatch boundary")
    run.record({"type": "restartComplete", "boundary": args.boundary,
                "outcome": outcome, "requestId": request_id})
    print(f"Recovered {outcome} for {request_id}. Trace and CLI transcript are in {run.directory}.")
    run.prompt("Finish screen recordings and retain them alongside the trace")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    common(parser)
    parser.add_argument("--service-entry", type=Path,
                        default=Path(__file__).resolve().parents[3] / "packages/allocator/dist/main.js",
                        help="built product service entry")
    parser.add_argument("--address", required=True, help="full address of a test pane")
    parser.add_argument("--boundary", choices=("before-dispatch", "after-receipt"), required=True)
    args = parser.parse_args()
    try:
        port = urlsplit(args.service).port
    except ValueError as error:
        parser.error(str(error))
    if not port:
        parser.error("--service needs the same explicit port across both starts")
    if not args.site:
        parser.error("--site is required for the interrupted URL show")
    if not args.service_entry.is_file():
        parser.error("build the demonstration service first")
    service = None
    try:
        run = Run(args)
        service = Service(args.service_entry, run, port)
        scenario(run, service, args)
    except (ProofError, KeyError, OSError) as error:
        parser.exit(1, f"{error}\n")
    finally:
        if service is not None:
            service.stop(signal.SIGTERM)


if __name__ == "__main__":
    main()
