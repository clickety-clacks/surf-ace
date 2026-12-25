#!/usr/bin/env python3
"""Prove the appliance recovers by itself when seatd restarts under the running compositor service.

DESIGN.md §4.4 Reconnect and Resume: a fresh attempt begins within 30 seconds after recovery of a
dependency used by the running application, and successful recovery clears the status without replacing
content or confirmed identities. seatd is such a dependency: it owns the compositor's display and input
session. The compositor must exit with status 1 when seatd drops that session, so the packaged user service
starts it again and the same window and pane come back online showing the same entry.
"""
import argparse
import json
import subprocess
import time
from pathlib import Path

from compositor import palette

FIXTURE = (0xC0, 0x18, 0x7A)
RECOVERY_SECONDS = 30


def within(seconds, description, read):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        actual = read()
        if actual:
            return actual
        time.sleep(0.2)
    raise AssertionError(description)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cli", type=Path)
    parser.add_argument("address")
    parser.add_argument("evidence", type=Path)
    parser.add_argument("--account", required=True, help="account whose user manager runs the compositor service")
    parser.add_argument("--unit", default="surf-ace-compositor.service")
    args = parser.parse_args()
    evidence = args.evidence.resolve()
    evidence.mkdir(mode=0o700)

    def cli(*words):
        process = subprocess.run([str(args.cli.resolve()), *words], capture_output=True, text=True, timeout=20)
        try:
            receipt = json.loads(process.stdout)
        except json.JSONDecodeError as error:
            raise AssertionError(f"{words[0]} returned no structured receipt: {process.stderr}") from error
        with (evidence / "receipts.jsonl").open("a") as log:
            log.write(json.dumps({"arguments": words, "receipt": receipt}) + "\n")
        return receipt

    def unit():
        shown = subprocess.run(
            ["systemctl", "--user", f"--machine={args.account}@", "show", args.unit,
             "-p", "ActiveState,SubState,MainPID,NRestarts,ExecMainStatus,Result"],
            check=True, capture_output=True, text=True,
        ).stdout
        return dict(line.split("=", 1) for line in shown.splitlines() if "=" in line)

    def listed_pane():
        for window in cli("list").get("windows", []):
            if window.get("online") is False:
                continue
            for pane in window.get("panes", []):
                if f"{window['windowLabel']}{pane['paneLabel']}" == args.address:
                    return {"windowId": window["windowId"], "windowLabel": window["windowLabel"],
                            "installationId": window.get("installationId"), "paneId": pane["paneId"],
                            "paneGeneration": pane.get("paneGeneration"), "paneLabel": pane["paneLabel"]}
        return None

    def content():
        inspected = cli("inspect", args.address)
        return {key: inspected.get(key) for key in ("entryId", "contentRevision", "history", "layout")}

    def composed(name):
        path = evidence / name
        path.unlink(missing_ok=True)
        receipt = cli("capture", args.address, "--out", str(path))
        request = receipt.get("requestId")
        if not request:
            return None
        for _ in range(25):
            if receipt.get("state") in ("failed", "superseded", "not_committed"):
                return None
            if receipt.get("state") == "displayed" and path.is_file():
                return receipt if FIXTURE in palette(path) else None
            time.sleep(0.2)
            receipt = cli("status", request)
        return None

    identity = within(120, "the appliance pane never came online", listed_pane)
    page = evidence / "page.html"
    page.write_text("<!doctype html><style>html,body{margin:0;height:100%;background:#c0187a}</style>")
    shown = cli("show", args.address, "--html", str(page))
    within(30, "the fixture page was not displayed",
           lambda: (shown if shown.get("state") == "displayed" else cli("status", shown["requestId"]))
           .get("state") == "displayed")
    within(30, "the composed capture never showed the fixture page", lambda: composed("before.png"))
    before = content()
    assert before["entryId"], before
    running = unit()
    assert running["ActiveState"] == "active" and running["MainPID"] != "0", running

    subprocess.run(["systemctl", "restart", "seatd"], check=True)
    restarted = time.monotonic()

    exited = within(10, "the compositor did not exit with status 1 after seatd restarted", lambda: (
        lambda state: state if state["MainPID"] != running["MainPID"] and state["ExecMainStatus"] == "1"
        and state["Result"] == "exit-code" else None)(unit()))

    after_identity = within(RECOVERY_SECONDS, "the display did not come back online", listed_pane)
    capture = within(RECOVERY_SECONDS - (time.monotonic() - restarted),
                     "the recovered display did not compose the same page", lambda: composed("after.png"))
    recovered_seconds = round(time.monotonic() - restarted, 1)
    replaced = unit()
    assert replaced["ActiveState"] == "active" and replaced["MainPID"] not in ("0", running["MainPID"]), replaced
    assert after_identity == identity, (identity, after_identity)
    after = content()
    assert after == before, (before, after)
    assert capture["entryId"] == before["entryId"], capture

    result = {"identity": identity, "entryId": before["entryId"], "exitedUnit": exited,
              "recoveredUnit": replaced, "recoveredSeconds": recovered_seconds}
    (evidence / "seatd-restart.json").write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
