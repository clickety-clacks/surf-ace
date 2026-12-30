"""Accepted Notes ownership through the CLI bridge, using only job-owned peers."""
import asyncio
import copy
import json
import os
import time

from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

CAPTURE = "agent:capture-example"
ACCEPTOR = "agent:accepting-example"
PRINCIPAL = "agent:read-principal"


async def exercise_retirement(binary, root, send):
    # Import here: notes owns the existing subprocess and long-poll cleanup helpers.
    from notes import stop, until_closed
    root.mkdir()
    fake = root / "bin"
    fake.mkdir()
    script = fake / "tightbeam"
    script.write_text("""#!/usr/bin/env python3
import json, os, pathlib, sys
root = pathlib.Path(os.environ["NOTES_RETIREMENT_ROOT"])
args = sys.argv[1:]
mode = json.loads((root / "mode").read_text())
with (root / "calls").open("a") as f: f.write(json.dumps(args) + "\\n")
if args == ["identity", "current"]:
    if mode.get("identityError"): sys.exit(1)
    print(json.dumps({"sessionKey": mode.get("principal", "agent:read-principal")}))
elif args == ["list"]:
    if mode.get("lookupError"): sys.exit(1)
    print(json.dumps({"sessions": [{"sessionKey": s, "state": "active"} for s in mode["visible"]]}))
else:
    raise SystemExit("Accepted work must never be woken or canceled")
""")
    script.chmod(0o755)

    async def eventually(predicate, timeout=5):
        deadline = time.monotonic() + timeout
        while not predicate():
            assert time.monotonic() < deadline, "bridge did not reach expected state"
            await asyncio.sleep(.02)

    for scenario in ("quiet-retired", "lost-receipt", "race", "active", "unseen",
                     "unknown-ref", "changed-principal", "unknown-principal",
                     "identity-error", "lookup-error", "answered"):
        case = root / scenario
        case.mkdir()
        calls = case / "calls"
        calls.write_text("")
        mode = {"visible": [CAPTURE, ACCEPTOR, "responder-uuid"], "principal": PRINCIPAL}
        if scenario == "unseen":
            mode["visible"].remove(ACCEPTOR)
        def set_mode():
            temporary = case / "mode.tmp"
            temporary.write_text(json.dumps(mode))
            temporary.replace(case / "mode")
        set_mode()
        request = dict(requestId="same-request", noteId="original-note", revisionId="sent",
                       conversationRef=CAPTURE, status="accepted", unassigned=False,
                       acceptanceId="current-claim", responderId="responder-uuid",
                       acceptingConversationRef=ACCEPTOR)
        if scenario == "unknown-ref":
            request["acceptingConversationRef"] = None
        if scenario == "answered":
            request["status"] = "answered"
        original = copy.deepcopy(request)
        writes = []
        scans = []
        receipts = {}
        changed = asyncio.Event()
        blocked = asyncio.Event()
        sequence = 0
        dropped = False

        async def peer(socket):
            nonlocal sequence, dropped
            try:
                async for raw in socket:
                    m = json.loads(raw)
                    async def reply(kind, **fields):
                        await send(socket, kind, id=m["id"], **fields)
                    if m["type"] == "hello":
                        await reply("welcome", fleetId="RETIREMENT", sessionId="peer")
                    elif m["type"] == "notes.changes":
                        assert m["wait"] is True
                        if m["after"] != "0":
                            blocked.set()
                            if not await until_closed(socket, changed):
                                return
                            changed.clear()
                        sequence += 1
                        await reply("notes.changed", sequence=str(sequence), reset=False, notes=[])
                    elif m["type"] == "notes.list":
                        assert m["filter"] == {"status": "outstanding"}
                        scans.append(copy.deepcopy(request))
                        await reply("notes.listed", notes=[], requests=[request])
                    elif m["type"] == "notes.requeue":
                        writes.append(m)
                        # Full compare tuple: captured route and responder UUID are not the owner ref.
                        assert {k: m[k] for k in ("requestId", "acceptanceId", "responderId",
                                                 "acceptingConversationRef")} == {
                            k: original[k] for k in ("requestId", "acceptanceId", "responderId",
                                                    "acceptingConversationRef")}
                        assert m["retired"] is True and m["retirementId"]
                        payload = {k: v for k, v in m.items() if k not in {"id", "v"}}
                        if receipts:
                            assert receipts[m["retirementId"]] == payload
                        receipts[m["retirementId"]] = payload
                        if scenario != "race":
                            request.update(status="pending", unassigned=True)
                            for key in ("acceptanceId", "responderId", "acceptingConversationRef"):
                                request.pop(key, None)
                        else:
                            # The service observed a replacement acceptance before this compare.
                            request["acceptanceId"] = "replacement-claim"
                        if scenario == "lost-receipt" and not dropped:
                            dropped = True
                            await socket.close()
                            return
                        await reply("notes.committed", receipt=dict(operation="requeue",
                                    entityId=m["retirementId"], applied=scenario != "race",
                                    sequence="2", committedAt=2))
                    else:
                        raise AssertionError(m)
            except ConnectionClosed:
                pass

        async with serve(peer, "127.0.0.1", 0) as server:
            url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}/ws"
            env = dict(os.environ, PATH=str(fake) + os.pathsep + os.environ["PATH"],
                       NOTES_RETIREMENT_ROOT=str(case))
            child = await asyncio.create_subprocess_exec(
                binary, "--state-root", str(case / "state"), "--service", url,
                "notes", "bridge", "--tightbeam", "enabled", env=env,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            try:
                await eventually(lambda: bool(scans))
                await asyncio.wait_for(blocked.wait(), 5)
                def observations():
                    return [json.loads(p.read_text()) for p in
                            (case / "state" / "notes").glob("*.json")]
                if scenario not in {"unknown-ref", "answered", "unseen"}:
                    await eventually(lambda: any(o.get("visible") is True for o in observations()))
                else:
                    await asyncio.sleep(.15)
                assert not writes and request == original
                # Same authority still sees the capture and UUID after exact acceptor disappears.
                if scenario not in {"active", "answered"}:
                    mode["visible"] = [CAPTURE, "responder-uuid"]
                if scenario == "changed-principal":
                    mode["principal"] = "agent:other-read-principal"
                if scenario == "unknown-principal":
                    mode["principal"] = ""
                if scenario == "identity-error":
                    mode["identityError"] = True
                if scenario == "lookup-error":
                    mode["lookupError"] = True
                set_mode()
                baseline_scans = len(scans)
                started = time.monotonic()
                if scenario != "quiet-retired":
                    changed.set()
                if scenario in {"quiet-retired", "lost-receipt", "race"}:
                    if scenario == "lost-receipt":
                        await eventually(lambda: dropped)
                        await stop(child)
                        saved = next(o for o in observations() if o.get("operation"))
                        operation_id = saved["operation"]["operationId"]
                        retry = await asyncio.create_subprocess_exec(
                            binary, "--state-root", str(case / "state"), "--service", url,
                            "notes", "retry", operation_id,
                            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
                        try:
                            out, err = await asyncio.wait_for(retry.communicate(), 5)
                            assert retry.returncode == 0, (out, err)
                            disposition = json.loads(out)
                        finally:
                            await stop(retry)
                    else:
                        line = await asyncio.wait_for(child.stdout.readline(), 40)
                        disposition = json.loads(line)
                    if scenario != "lost-receipt":
                        assert disposition["type"] == "notes.bridge.retirement"
                    assert disposition["receipt"]["applied"] == (scenario != "race")
                    if scenario == "quiet-retired":
                        assert time.monotonic() - started >= 29
                        assert not changed.is_set()
                    if scenario == "lost-receipt":
                        assert len(writes) == 2
                        assert writes[0]["retirementId"] == writes[1]["retirementId"]
                        saved = next(o for o in observations() if o.get("operation"))
                        assert saved["operation"]["message"]["retirementId"] == writes[0]["retirementId"]
                    else:
                        assert len(writes) == 1
                    if scenario == "race":
                        assert request["status"] == "accepted" and not request["unassigned"]
                        assert request["acceptanceId"] == "replacement-claim"
                    else:
                        assert request["status"] == "pending" and request["unassigned"]
                    assert request["requestId"] == original["requestId"]
                    assert request["revisionId"] == original["revisionId"]
                else:
                    await eventually(lambda: len(scans) > baseline_scans)
                    await asyncio.sleep(.2)
                    assert writes == [] and request == original, scenario
                recorded = [json.loads(line) for line in calls.read_text().splitlines()]
                assert all(c in (["identity", "current"], ["list"]) for c in recorded), recorded
                if scenario in {"answered", "unknown-ref"}:
                    assert recorded == []
                if scenario != "lost-receipt":
                    assert child.returncode is None
            finally:
                await stop(child)
    print("CLI accepted-responder retirement fake coverage passed")
