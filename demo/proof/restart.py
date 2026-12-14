#!/usr/bin/env python3
"""Restart an isolated service at an instrumented command boundary."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import signal
import subprocess
from urllib.parse import urlsplit

from drive import ProofError, Run, common, panes, require, wait_for


class Service:
    def __init__(self, entry, run, port):
        launcher = Path(__file__).with_name("launch-fault-service.mjs")
        self.command = ["node", str(launcher), str(entry.resolve())]
        self.env = {**os.environ, "PORT": str(port)}
        self.log = run.directory / "service.jsonl"
        self.process = None

    def start(self, *fault):
        offset = self.log.stat().st_size if self.log.exists() else 0
        with self.log.open("ab") as log:
            self.process = subprocess.Popen(
                [*self.command, *fault], env=self.env, stdin=subprocess.DEVNULL,
                stdout=log, stderr=log, start_new_session=True,
            )
        self.observe(offset, "listening")

    def stop(self, how):
        if self.process is not None:
            try:
                os.killpg(self.process.pid, how)
            except ProcessLookupError:
                pass
            self.process.wait()
            self.process = None

    def check(self):
        require(self.process.poll() is None, f"service exited; see {self.log}")

    def observe(self, offset, event_type, command=None):
        with self.log.open() as log:
            log.seek(offset)

            def read():
                self.check()
                while True:
                    position = log.tell()
                    line = log.readline()
                    if not line.endswith("\n"):
                        log.seek(position)
                        break
                    try:
                        event = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(event, dict) and event.get("type") == event_type:
                        require(command is None or not command.done(),
                                "CLI returned before the observed fault gate")
                        return event
                if command is not None and command.done():
                    raise ProofError(f"CLI returned before reaching the fault gate: {command.result()}")
                return None

            return wait_for(read, lambda event: event is not None)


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
    offset = service.log.stat().st_size
    with ThreadPoolExecutor(max_workers=1) as pool:
        command = pool.submit(run.cli, "a", "show", args.address, url, failure=True)
        try:
            reached = service.observe(offset, "restartFault", command)
            require(reached["boundary"] == args.boundary, "wrong fault boundary")
            run.record({"type": "faultObserved", "event": reached})
        finally:
            # Release a CLI blocked at the fault gate even if verification failed.
            service.stop(signal.SIGKILL)
        interrupted = command.result()
    request_id = interrupted.get("requestId")
    require(interrupted.get("state") == "unknown" and request_id,
            f"interrupted CLI did not return unknown and its request ID: {interrupted}")
    require(reached["requestId"] == request_id
            and reached["controllerId"] == interrupted["controllerId"],
            "fault gate identified a different request")
    run.prompt(f"With the service stopped, interact with the current page at {args.address}")
    service.start()
    wait_for(lambda: check_inventory(run, service, original, args.address), bool)
    result = run.cli("a", "status", request_id, failure=True)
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
                        default=Path(__file__).resolve().parent.parent / "service/dist/server.js",
                        help="built demo service entry; defaults to the adjacent demo/service build")
    parser.add_argument("--address", required=True, help="full address of a test pane")
    parser.add_argument("--boundary", choices=("before-dispatch", "after-receipt"), required=True)
    args = parser.parse_args()
    try:
        port = urlsplit(args.service).port
    except ValueError as error:
        parser.error(str(error))
    if not port:
        parser.error("--service needs the same explicit port across both starts")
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
