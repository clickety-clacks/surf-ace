#!/usr/bin/env python3
"""Restart an isolated service at an instrumented command boundary."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import signal
import subprocess

from drive import ProofError, Run, common, panes, require, wait_for


class Service:
    def __init__(self, launcher, run, gate_settings):
        self.launcher = launcher.resolve()
        self.run = run
        self.gate_settings = gate_settings
        self.log = run.directory / "service.jsonl"
        self.process = None

    def start(self, *, fault):
        env = {**os.environ}
        if fault:
            env.update(self.gate_settings)
        else:
            for key in self.gate_settings:
                env.pop(key, None)
        with self.log.open("ab") as log:
            self.process = subprocess.Popen(
                [self.launcher], env=env, stdin=subprocess.DEVNULL,
                stdout=log, stderr=log, start_new_session=True,
            )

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

    def gate(self, offset, match, command):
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
                    if isinstance(event, dict) and all(event.get(key) == value for key, value in match.items()):
                        require(not command.done(), "CLI returned before the observed fault gate")
                        return event
                if command.done():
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
    service.start(fault=True)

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
    url = run.marker(f"{args.address} interrupted show")
    offset = service.log.stat().st_size
    with ThreadPoolExecutor(max_workers=1) as pool:
        command = pool.submit(run.cli, "a", "show", args.address, url, failure=True)
        try:
            reached = service.gate(offset, args.gate, command)
            run.record({"type": "faultObserved", "event": reached})
        finally:
            # Release a CLI blocked at the fault gate even if verification failed.
            service.stop(signal.SIGKILL)
        interrupted = command.result()
    request_id = interrupted.get("requestId")
    require(interrupted.get("state") == "unknown" and request_id,
            f"interrupted CLI did not return unknown and its request ID: {interrupted}")
    if "requestId" in reached:
        require(reached["requestId"] == request_id, "fault gate identified a different request")
    run.prompt(f"With the service stopped, exercise local input and navigation at {args.address}")
    service.start(fault=False)
    wait_for(lambda: check_inventory(run, service, original, args.address), bool)
    result = run.cli("a", "status", request_id, failure=True)
    history = run.cli("a", "inspect", args.address)["history"]
    if args.expect == "committed":
        result = run.result("a", result)
        require(len(history) == len(before) + 1 and history[:-1] == before
                and history[-1]["url"] == url and history[-1]["entryId"] == result["entryId"],
                "recovered receipt does not match one durable edit")
        again = run.result("a", run.cli("a", "status", request_id))
        require(again["entryId"] == result["entryId"], "receipt changed during reconciliation")
        require(run.cli("a", "inspect", args.address)["history"] == history,
                "status reconciliation re-executed the original edit")
    else:
        require(result.get("state") == "not_committed" and history == before,
                "an edit crossed the before-forward boundary")
    print(f"Recovered {args.expect} for {request_id}. Trace and CLI transcript are in {run.directory}.")
    run.prompt("Finish screen recordings and retain them alongside the trace")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    common(parser)
    parser.add_argument("--launch", type=Path, required=True, help="executable isolated service launcher")
    parser.add_argument("--address", required=True, help="current full address of a live test pane")
    parser.add_argument("--gate", type=json.loads, required=True,
                        help="JSON object matching an exact blocking event in service logs")
    parser.add_argument("--gate-env", action="append", default=[], metavar="NAME=VALUE",
                        help="service fault setting present only before restart")
    parser.add_argument("--expect", choices=("committed", "not_committed"), required=True)
    args = parser.parse_args()
    if not isinstance(args.gate, dict) or not args.gate:
        parser.error("--gate must name the blocking service event")
    if not args.gate_env or any("=" not in pair for pair in args.gate_env):
        parser.error("provide the isolated service's fault settings as --gate-env NAME=VALUE")
    service = None
    try:
        run = Run(args)
        service = Service(args.launch, run, dict(pair.split("=", 1) for pair in args.gate_env))
        scenario(run, service, args)
    except (ProofError, KeyError, OSError) as error:
        parser.exit(1, f"{error}\n")
    finally:
        if service is not None:
            service.stop(signal.SIGTERM)


if __name__ == "__main__":
    main()
