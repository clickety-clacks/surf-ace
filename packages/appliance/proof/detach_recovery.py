#!/usr/bin/env python3
"""Prove recovery when the second exact detach succeeds but its reply is lost."""
import argparse
import json
import os
import socket
import subprocess
from pathlib import Path

from compositor import until


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cli", type=Path)
    parser.add_argument("address")
    parser.add_argument("fixture", type=Path)
    parser.add_argument("evidence", type=Path)
    parser.add_argument("fault_directory", type=Path)
    args = parser.parse_args()
    evidence = args.evidence.resolve()
    evidence.mkdir(mode=0o700)
    fault = args.fault_directory.resolve()
    compositor = os.environ["SURF_ACE_COMPOSITOR_SOCKET"]

    def cli(*words):
        process = subprocess.run([str(args.cli.resolve()), *words], capture_output=True, text=True, timeout=20)
        try:
            receipt = json.loads(process.stdout)
        except json.JSONDecodeError as error:
            raise AssertionError(f"{words[0]} returned no structured receipt: {process.stderr}") from error
        with (evidence / "receipts.jsonl").open("a") as log:
            log.write(json.dumps({"arguments": words, "receipt": receipt}) + "\n")
        return receipt

    def result(receipt):
        if receipt.get("state") != "pending":
            return receipt
        request = receipt["requestId"]

        def current():
            reply = cli("status", request)
            assert reply["requestId"] == request
            return reply if reply.get("state") != "pending" else None

        return until("original operation stayed pending", current)

    def addresses(window):
        return [f"{window['windowLabel']}{pane['paneLabel']}" for pane in window.get("panes", [])]

    def window_matching(predicate):
        return next((window for window in cli("list").get("windows", [])
                     if window.get("online") is not False and predicate(window)), None)

    def groups():
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(3)
            client.connect(compositor)
            client.sendall(b'{"type":"get_status"}\n')
            with client.makefile("rb") as response:
                return json.loads(response.readline())["status"].get("native_pane_window_groups") or []

    def detach_trace():
        trace = fault / "detach.jsonl"
        return [json.loads(line) for line in trace.read_text().splitlines()] if trace.exists() else []

    def launch(address, name):
        receipt = result(cli("native", "launch", address, "--app", str(args.fixture.resolve()), "--confirm", "--", name))
        assert receipt.get("state") == "committed", receipt
        token = receipt["launchToken"]

        def attached():
            observed = cli("native", "status", address)
            if observed.get("launchToken") == token and observed.get("nativeHost") == "applied":
                return next((group for group in groups()
                             if group.get("launchToken") == token and group.get("primaryWindowId")), None)
            return None

        group = until("requested native app never attached", attached)
        return {"pane_id": group["paneId"], "launch_token": token}

    initial = until("the retained pane did not enroll",
                    lambda: window_matching(lambda window: args.address in addresses(window)))
    window_id = initial["windowId"]

    def same_window():
        return window_matching(lambda window: window["windowId"] == window_id)

    split = result(cli("split", args.address, "--direction", "horizontal", "--count", "2"))
    assert split.get("state") == "committed", split
    second_address = until("the second pane did not appear", lambda: next(
        (address for address in addresses(same_window() or initial) if address != args.address), None,
    ))
    first = launch(args.address, "detach-first")
    second = launch(second_address, "detach-second")
    assert first["launch_token"] != second["launch_token"]
    arm = fault / "arm.json"
    arm.write_text(json.dumps(second))

    original = cli("close", args.address, "--window")
    assert original.get("state") == "pending", original

    def held_retry():
        trace = detach_trace()
        return trace if any(item["reply_held"] for item in trace) else None

    trace = until("relay did not observe successful retry after the lost acknowledgement", held_retry)
    acknowledged = [item for item in trace if item["acknowledged"]]
    assert [item["binding"] for item in acknowledged] == [first, second, second], trace
    assert [item for item in trace if item["reply_dropped"]] == [acknowledged[1]], trace
    assert acknowledged[2]["reply_held"], trace
    lost_reply_index = trace.index(acknowledged[1])
    assert all(item["binding"] == second for item in trace[lost_reply_index + 1:]), trace
    active_tokens = {group.get("launchToken") for group in groups() if group.get("primaryWindowId")}
    assert not active_tokens.intersection({first["launch_token"], second["launch_token"]})
    assert set(addresses(same_window())) == {args.address, second_address}
    assert not cli("native", "status", args.address).get("launchToken")
    assert cli("native", "status", second_address).get("launchToken") == second["launch_token"]
    held = cli("status", original["requestId"])
    assert held["requestId"] == original["requestId"] and held.get("state") == "pending", held
    (evidence / "held-close.json").write_text(json.dumps({"original": original, "held": held, "trace": trace}, indent=2))
    (fault / "release-retry").touch()

    recovered = result(original)
    assert recovered["requestId"] == original["requestId"] and recovered.get("state") == "committed", recovered
    assert all(item["binding"] == second and not item["reply_dropped"]
               for item in detach_trace()[lost_reply_index + 1:])
    until("the original window remained after recovery", lambda: not same_window())
    print(json.dumps({"requestId": recovered["requestId"], "reconciledBinding": second}))


if __name__ == "__main__":
    main()
