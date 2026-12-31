"""Notes CLI journey against a scripted store; no live harness is contacted."""
import asyncio
import copy
import hashlib
import json
import os
import time
from pathlib import Path

from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

async def until_closed(socket, event):
    """A disconnected consumer cannot keep a scripted long poll alive."""
    ready = asyncio.create_task(event.wait())
    closed = asyncio.create_task(socket.wait_closed())
    try:
        await asyncio.wait((ready, closed), return_when=asyncio.FIRST_COMPLETED)
        return ready.done() and not closed.done()
    finally:
        for task in (ready, closed):
            task.cancel()
        await asyncio.gather(ready, closed, return_exceptions=True)


async def stop(child):
    if child.returncode is None:
        child.terminate()
    try:
        await asyncio.wait_for(child.communicate(), 2)
    except asyncio.TimeoutError:
        child.kill()
        await child.communicate()

DESTINATION = "agent:notes-example"
# Accepted work belongs to its responder even after every conversation retires.
FINAL_OWNER = {"status": "accepted", "acceptanceId": "final-claim",
               "responderId": "final-responder",
               "acceptingConversationRef": "agent:accepting-example"}
# Pending routes whose destination retires just after a responder accepts.
RACES = {"accept-race", "notified-race"}


async def exercise_notes(binary, root, send, descriptor, transmit, png):
    asset = descriptor(png, "image/png")
    asset.pop("transferId")
    revision = {"noteId": "note", "revisionId": "sent", "text": "original",
                "views": [{"viewId": "view", "conversationRef": DESTINATION,
                           "context": {"url": "https://example.com/original"},
                           "strokes": [{"id": "ink", "points": [{"x": 1, "y": 2}]}],
                           "cleanImage": asset, "markedPreview": asset}]}
    later = dict(revision, revisionId="edited", text="later edit")
    request = {"requestId": "request", "noteId": "note", "revisionId": "sent",
               "viewId": "view", "conversationRef": DESTINATION,
               "status": "pending", "unassigned": False}
    legacy_record = {"sourceId": "old-drawing", "paneId": "original-pane",
                     "entryId": "original-entry", "conversationRef": DESTINATION,
                     "context": {"url": "https://example.com/old", "page": 3,
                                 "selection": "original selection"},
                     "strokes": [{"points": [{"x": 7, "y": 9}]}]}
    legacy = dict(revision, views=[], legacy={"record": legacy_record, "cleanImage": asset})
    corrupt_asset = False
    requests = []
    writes = []
    reads = []
    replies = []
    receipts = {}
    unassign_applied = {}
    available = asyncio.Event()
    waiting = asyncio.Event()
    changed = asyncio.Event()
    scanned = asyncio.Queue()
    bridge_idle = asyncio.Queue()
    unassigned = asyncio.Queue()
    drop_reply = True
    drop_accept = True
    rejection = None
    change_calls = []

    async def peer(socket):
        nonlocal drop_reply, drop_accept
        try:
            async for raw in socket:
                m = json.loads(raw)
                kind = m["type"]
                async def reply(kind, **fields):
                    await send(socket, kind, id=m["id"], **fields)
                if kind == "hello":
                    await reply("welcome", fleetId="NOTES", sessionId="peer")
                elif kind == "notes.list":
                    reads.append(m)
                    # Status is deliberately not filtered: accepted rows reach even the
                    # bridge's pending-only query, and the bridge must still ignore them.
                    rows = copy.deepcopy(requests)
                    f = m.get("filter", {})
                    if f.get("unassigned") is not None:
                        rows = [r for r in rows if r["unassigned"] == f["unassigned"]]
                    await reply("notes.listed", notes=[{"noteId": "note", "state": "open"}], requests=rows)
                    await scanned.put(True)
                elif kind == "notes.get":
                    reads.append(m)
                    revisions = [revision, later] if "revisionId" not in m else [revision]
                    if "revisionId" in m:
                        assert m["revisionId"] == "sent"
                    await reply("notes.got", note={"noteId": "note", "state": "open"},
                                revisions=revisions, requests=requests, replies=replies)
                elif kind == "notes.asset.get":
                    assert m["asset"] == asset
                    blob = descriptor(png, "image/png")
                    if corrupt_asset:
                        blob["sha256"] = "0" * 64
                    await reply("notes.asset", asset=blob)
                    if corrupt_asset:
                        continue
                    await transmit(socket, png, blob)
                elif kind == "notes.wait":
                    assert m.get("filter", {}).get("unassigned") is True
                    waiting.set()
                    if not await until_closed(socket, available):
                        return
                    await reply("notes.available", requests=requests)
                elif kind == "notes.changes":
                    change_calls.append(m)
                    assert m["wait"] is True
                    if m["after"] != "0" or not requests:
                        await bridge_idle.put(True)
                        if not await until_closed(socket, changed):
                            return
                        changed.clear()
                    await reply("notes.changed", sequence="1", reset=False, notes=[])
                elif kind in {"notes.accept", "notes.reply", "notes.unassign"}:
                    writes.append(m)
                    if rejection is not None:
                        if rejection == "bad_receipt":
                            await reply("notes.committed", receipt={"operation": "wrong", "entityId": "wrong"})
                        else:
                            await reply("error", code=rejection, message="Scripted rejection")
                        continue
                    operation = kind.split(".")[1]
                    entity = m.get("replyId", m.get("acceptanceId", m["requestId"]))
                    identity = (operation, entity)
                    if (operation == "accept" and identity not in receipts
                            and request["status"] == "accepted"):
                        await reply("error", code="notes_conflict", message="Request already owned")
                        continue
                    if (operation == "reply" and identity not in receipts
                            and m.get("acceptanceId") != request.get("acceptanceId")):
                        await reply("error", code="notes_not_accepted", message="Stale accepting claim")
                        continue
                    original = {k: v for k, v in m.items() if k not in {"id", "v"}}
                    if identity in receipts:
                        assert receipts[identity] == original
                    else:
                        receipts[identity] = original
                        if operation == "accept":
                            request.update(status="accepted", acceptanceId=m["acceptanceId"],
                                           responderId=m["responderId"],
                                           acceptingConversationRef=m.get("acceptingConversationRef"))
                        elif operation == "reply":
                            assert request["status"] == "accepted"
                            assert m["acceptanceId"] == request["acceptanceId"]
                            request["status"] = "answered"
                            replies.append(dict(original, revisionId="sent"))
                        else:
                            row = next(r for r in requests if r["requestId"] == m["requestId"])
                            if row["requestId"] in RACES:
                                # Acceptance commits before this route-only unassign. The
                                # service mutates nothing and reports applied:false
                                # (PR345 notes-service.md at 04c67320).
                                row.update(FINAL_OWNER)
                                unassign_applied[entity] = False
                            else:
                                row["unassigned"] = True
                                unassign_applied[entity] = True
                            await unassigned.put(entity)
                    if operation == "accept" and drop_accept:
                        drop_accept = False
                        await socket.close()
                        return
                    if operation == "reply" and drop_reply and m["text"] == "original answer":
                        drop_reply = False
                        await socket.close()
                        return
                    receipt = {"operation": operation, "entityId": entity}
                    if operation == "unassign":
                        receipt.update(applied=unassign_applied[entity],
                                       duplicate=sum(w["type"] == kind and w["requestId"] == m["requestId"]
                                                 for w in writes) > 1)
                    await reply("notes.committed", receipt={**receipt,
                                "sequence": "1", "committedAt": 1})
                else:
                    raise AssertionError(m)
        except ConnectionClosed:
            pass

    async with serve(peer, "127.0.0.1", 0, max_size=None) as server:
        url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}/ws"
        async def heartbeat_idle():
            # Ping every idle transport, including any unread command socket.
            sockets = tuple(server.connections)
            assert sockets, "bridge disconnected while Notes feed was idle"
            for socket in sockets:
                pong = await socket.ping()
                await asyncio.wait_for(pong, 5)

        async def start(*args, home="reader", env=None):
            return await asyncio.create_subprocess_exec(
                binary, "--state-root", str(root / home), "--service", url, "notes", *args,
                env=env, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        async def call(*args, code=0, home="reader"):
            child = await start(*args, home=home)
            try:
                out, err = await asyncio.wait_for(child.communicate(), 5)
            finally:
                await stop(child)
            assert child.returncode == code, (args, out, err)
            return json.loads(out)

        # A synced save is readable, but has no request and cannot release wait.
        assert (await call("list"))["requests"] == []
        waiter = await start("wait", "--unassigned")
        try:
            await asyncio.wait_for(waiting.wait(), 5)
            await asyncio.sleep(.1)
            assert waiter.returncode is None and writes == []
            request["unassigned"] = True
            requests.append(request)
            available.set()  # Display's explicit Send becomes durable in the peer.
            out, err = await waiter.communicate()
            assert waiter.returncode == 0, err
            assert json.loads(out)["requests"][0]["revisionId"] == "sent"
        finally:
            await stop(waiter)
        listed = await call("list", "--status", "outstanding", "--unassigned")
        assert listed["requests"][0]["unassigned"] is True
        assert reads[-1]["filter"] == {"status": "outstanding", "unassigned": True}
        assert len((await call("get", "note"))["revisions"]) == 2
        got = await call("request", "request")
        saved = got["revisions"][0]
        assert saved["revisionId"] == "sent" and saved["text"] == "original"
        view = saved["views"][0]
        assert view["context"] == revision["views"][0]["context"]
        assert view["strokes"] == revision["views"][0]["strokes"]
        for field in ("cleanImagePath", "markedPreviewPath"):
            assert Path(view[field]).read_bytes() == png
        assert writes == []  # Reading and waking never accept.
        accepted = await call("accept", "request", "--responder-id", "example-responder",
                              "--accepting-conversation-ref", "agent:accepting-example", code=1)
        assert accepted["state"] == "unknown"
        accept_message = copy.deepcopy(writes[-1])
        claim = accept_message["acceptanceId"]
        assert claim and accept_message["acceptingConversationRef"] != DESTINATION
        # The persisted claim and explicit accepting reference survive a lost receipt.
        await call("retry", accepted["operationId"])
        assert {k: v for k, v in writes[-1].items() if k != "id"} == {
            k: v for k, v in accept_message.items() if k != "id"}
        # Acceptance is final: the confirmed claim stays with this responder.
        assert request["status"] == "accepted" and request["acceptanceId"] == claim
        owner = copy.deepcopy(request)

        def saved_operation(operation_id):
            records = [json.loads(p.read_text()) for p in (root / "reader" / "notes").glob("*.json")]
            return next(r for r in records if r.get("operation", {}).get("operationId") == operation_id)

        # Another state root using the same responder UUID has no confirmed claim of
        # its own. Its default reply is refused before sending; ownership is unchanged.
        replies_before = copy.deepcopy(replies)
        writes_before = copy.deepcopy(writes)
        files_before = {p.name: p.read_bytes() for p in (root / "reader" / "notes").glob("*.json")}
        stale = await call("reply", "request", "other root must not answer",
                           "--responder-id", "example-responder", code=1, home="other-root")
        assert stale["code"] == "notes_not_accepted"
        assert writes == writes_before and replies == replies_before and request == owner
        assert {p.name: p.read_bytes() for p in (root / "reader" / "notes").glob("*.json")} == files_before

        # A retirement intent saved by an older CLI build stays on disk as evidence.
        # Retry refuses it before sending (the scripted peer rejects any requeue).
        old_id = "old-retirement-intent"
        old_path = root / "reader" / "notes" / (hashlib.sha256(old_id.encode()).hexdigest() + ".json")
        fleet_id = saved_operation(accepted["operationId"])["operation"]["fleetId"]
        old_path.write_text(json.dumps({"operation": {"operationId": old_id, "fleetId": fleet_id,
            "message": {"type": "notes.requeue", "requestId": "request", "acceptanceId": claim,
                        "responderId": "example-responder",
                        "acceptingConversationRef": "agent:accepting-example",
                        "retirementId": old_id, "retired": True}}}))
        old_bytes = old_path.read_bytes()
        refused = await call("retry", old_id, code=1)
        assert refused["code"] == "notes_operation_unsupported" and refused["operationId"] == old_id
        assert old_path.read_bytes() == old_bytes
        assert writes == writes_before and request == owner

        lost = await call("reply", "request", "original answer", "--responder-id", "example-responder", code=1)
        assert lost["state"] == "unknown"
        pending = await call("pending")
        assert any(o["operationId"] == lost["operationId"] for o in pending["operations"])
        # Retry uses the saved claim without consulting a newer list response.
        prior_reads = len(reads)
        await call("retry", lost["operationId"])
        assert len(reads) == prior_reads
        reply_writes = [m for m in writes if m["type"] == "notes.reply"
                        and m["text"] == "original answer"]
        assert len(reply_writes) == 2 and len(replies) == 1
        assert all(m["acceptanceId"] == claim for m in reply_writes)
        assert replies[0]["text"] == "original answer" and replies[0]["revisionId"] == "sent"
        assert (await call("get", "note"))["note"]["state"] == "open"

        # A permanent reply-ID collision is final, but never rewrites saved text.
        rejection = "notes_conflict"
        conflict = await call("reply", "request", "preserve this answer", "--reply-id", "collision",
                              "--acceptance-id", claim, code=1)
        original = saved_operation(conflict["operationId"])["operation"]
        assert original["message"]["text"] == "preserve this answer"
        assert original["message"]["replyId"] == "collision"
        assert saved_operation(conflict["operationId"])["result"]["code"] == rejection
        assert conflict["operationId"] not in {o["operationId"] for o in (await call("pending"))["operations"]}
        await call("retry", conflict["operationId"], code=1)
        assert saved_operation(conflict["operationId"])["operation"] == original

        # Accept conflicts and reply-before-accept remain retryable, unlike reply-ID conflicts.
        for command, code in ((("accept", "request"), "notes_conflict"),
                              (("reply", "request", "waiting for acceptance", "--acceptance-id", claim), "notes_not_accepted"),
                              (("reply", "request", "wrong responder", "--acceptance-id", claim), "notes_not_accepted"),
                              (("reply", "request", "uncertain receipt", "--acceptance-id", "explicit-claim"), "bad_receipt")):
            rejection = code
            failed = await call(*command, code=1)
            if code == "bad_receipt":
                assert failed["state"] == "unknown" and failed["code"] == "protocol_error"
                assert writes[-1]["acceptanceId"] == "explicit-claim"
            operation = saved_operation(failed["operationId"])["operation"]
            assert operation in (await call("pending"))["operations"]
            await call("retry", failed["operationId"], code=1)
            assert saved_operation(failed["operationId"])["operation"] == operation
            assert "result" not in saved_operation(failed["operationId"])
        rejection = None

        # Old drawings without portable geometry retain the original record.
        modern = revision
        revision = legacy
        request["viewId"] = None
        for command in (("get", "note"), ("request", "request")):
            result = await call(*command)
            saved = result["revisions"][0]
            assert saved["revisionId"] == "sent" and saved["text"] == "original"
            assert saved["views"] == []  # No fabricated geometry or marked preview.
            assert saved["legacy"]["record"] == legacy_record
            assert set(saved["legacy"]) == {"record", "cleanImage", "cleanImagePath"}
            assert Path(saved["legacy"]["cleanImagePath"]).read_bytes() == png
            if command[0] == "request":
                assert reads[-1]["revisionId"] == "sent"
                assert result["requests"][0]["viewId"] is None
        # Even an already cached clean image must have its descriptor verified.
        corrupt_asset = True
        failed = await call("request", "request", code=1)
        assert failed["code"] == "protocol_error", failed
        corrupt_asset = False
        revision = modern

        # PATH contains only a job-owned fake for Tightbeam; no live bridge calls.
        fake = root / "fake-bin"
        fake.mkdir()
        script = fake / "tightbeam"
        script.write_text('''#!/usr/bin/env python3
import json, os, pathlib, sys
root = pathlib.Path(os.environ["NOTES_FAKE_ROOT"])
args = sys.argv[1:]
with (root / "calls").open("a") as f: f.write(json.dumps(args) + "\\n")
mode = (root / "mode").read_text()
if args == ["identity", "current"]:
    print(json.dumps({"sessionKey": "agent:read-principal"}))
elif args[0] == "list":
    if mode == "lookup-failed":
        (root / "lookup-failed").touch(); sys.exit(1)
    print(json.dumps({"sessions": [] if mode in ("absent", "accepted-only", "accept-race") else [{"sessionKey": "agent:notes-example", "state": "active"}]}))
elif args[0] == "cancel-wake":
    print(json.dumps({"canceled": mode == "redirect"}))
elif mode == "retired":
    print(json.dumps({"error": {"code": "session_retired"}}), file=sys.stderr); sys.exit(1)
elif mode == "retry" and not (root / "failed").exists():
    (root / "failed").touch(); sys.exit(1)
else:
    print(json.dumps({"wakeId": "fake-wake", **({"redirectedTo": "agent:other-example"} if mode.startswith("redirect") else {})}))
''')
        script.chmod(0o755)
        env = dict(os.environ, PATH=str(fake) + os.pathsep + os.environ["PATH"], NOTES_FAKE_ROOT=str(root))
        accepted_row = dict(request, requestId="accepted-final", unassigned=False, **FINAL_OWNER)
        for mode in ("quiet", "accepted-only", "notify", "absent", "retired", "retry", "redirect",
                     "redirect-delivered", "accept-race", "notified-race"):
            (root / "mode").write_text(mode)
            (root / "calls").write_text("")
            requests[:] = [] if mode == "quiet" else [dict(request, requestId=mode, status="pending", unassigned=False)]
            if mode == "accepted-only":
                requests[:] = [copy.deepcopy(accepted_row)]
            elif mode == "notify":
                # Its capture and accepting conversations both retire during the cadence below.
                requests.append(copy.deepcopy(accepted_row))
            while not bridge_idle.empty():
                bridge_idle.get_nowait()
            changed.clear()
            while not scanned.empty():
                scanned.get_nowait()
            child = await start("bridge", "--tightbeam", "enabled", home="bridge-" + mode, env=env)
            try:
                if mode in {"absent", "retired", "redirect", "redirect-delivered", "accept-race"}:
                    assert await asyncio.wait_for(unassigned.get(), 5) == mode
                if mode.startswith("redirect"):
                    line = await asyncio.wait_for(child.stdout.readline(), 5)
                    disposition = json.loads(line)["disposition"]
                    assert disposition["result"] == "unassigned" and disposition["redirected"]
                    assert disposition["cancellation"]["canceled"] == (mode == "redirect")
                    if mode == "redirect-delivered":
                        assert disposition["limitation"]
                # At sequence zero an empty store blocks before list or Tightbeam.
                if mode == "quiet":
                    await asyncio.wait_for(bridge_idle.get(), 5)
                    baseline = len(change_calls)
                    await asyncio.sleep(.15)
                    assert len(change_calls) == baseline and change_calls[-1]["after"] == "0"
                    assert scanned.empty() and (root / "calls").read_text() == ""
                    await heartbeat_idle()
                    # A later explicit Send still works after the idle heartbeat.
                    requests[:] = [dict(request, requestId="idle-send", status="pending", unassigned=False)]
                    changed.set()
                    key = hashlib.sha256(b"bridge:NOTES:idle-send").hexdigest()
                    marker = root / "bridge-quiet" / "notes" / (key + ".json")
                    deadline = time.monotonic() + 5
                    while not marker.exists():
                        assert time.monotonic() < deadline, "Send after idle heartbeat was lost"
                        await asyncio.sleep(.02)
                    assert json.loads(marker.read_text())["result"] == "notified"
                    calls = [json.loads(line) for line in (root / "calls").read_text().splitlines()]
                    wakes = [c for c in calls if c[0] == "wake"]
                    assert len(wakes) == 1 and wakes[0][wakes[0].index("--session") + 1] == DESTINATION
                    continue
                if mode == "accepted-only":
                    # Accepted work alone is silent: no lookup, wake, release or output.
                    await asyncio.wait_for(scanned.get(), 5)
                    await asyncio.wait_for(bridge_idle.get(), 5)
                    await asyncio.sleep(.2)
                    assert reads[-1]["filter"] == {"status": "pending"}
                    assert (root / "calls").read_text() == ""
                    assert requests == [accepted_row]
                    assert not any(m["requestId"] == "accepted-final" for m in writes)
                    assert child.returncode is None
                    await heartbeat_idle()
                    continue
                # The independent feed reader can block before route processing finishes.
                await asyncio.wait_for(bridge_idle.get(), 5)
                key = hashlib.sha256(("bridge:NOTES:" + mode).encode()).hexdigest()
                marker = root / ("bridge-" + mode) / "notes" / (key + ".json")
                deadline = time.monotonic() + 5
                while not marker.exists():
                    assert time.monotonic() < deadline, ("no disposition", mode)
                    await asyncio.sleep(.02)
                if mode == "notified-race":
                    # Previously notified route: the destination retires after acceptance won.
                    race_notified = json.loads(marker.read_text())
                    assert race_notified["result"] == "notified"
                    (root / "mode").write_text("absent")
                    changed.set()
                    assert await asyncio.wait_for(unassigned.get(), 5) == mode
                    deadline = time.monotonic() + 5
                    while json.loads(marker.read_text()).get("result") != "unchanged":
                        assert time.monotonic() < deadline, "unapplied unassign not recorded"
                        await asyncio.sleep(.02)
                    assert json.loads(marker.read_text()) == dict(race_notified, result="unchanged")
                if mode == "notify":
                    notified = json.loads(marker.read_text())
                    assert notified["destination"] == DESTINATION and notified["result"] == "notified"
                    # No Notes mutation releases the outstanding long poll.
                    baseline_changes = len(change_calls)
                    lookup_started = time.monotonic()
                    (root / "mode").write_text("lookup-failed")
                    deadline = time.monotonic() + 40  # Production reconciliation cadence is 30s.
                    while not (root / "lookup-failed").exists():
                        assert time.monotonic() < deadline, "no quiet route lookup"
                        await asyncio.sleep(.02)
                    assert time.monotonic() - lookup_started >= 29
                    assert unassigned.empty() and requests[0]["unassigned"] is False
                    assert json.loads(marker.read_text()) == notified
                    assert len(change_calls) == baseline_changes and not changed.is_set()
                    (root / "mode").write_text("absent")
                    assert await asyncio.wait_for(unassigned.get(), 10) == mode
                    assert requests[0]["unassigned"] is True
                    assert requests[1] == accepted_row  # Retired acceptor keeps ownership.
                    # Receipt processing and the next empty scan finish asynchronously.
                    deadline = time.monotonic() + 5
                    while json.loads(marker.read_text()).get("result") != "unassigned":
                        assert time.monotonic() < deadline
                        await asyncio.sleep(.02)
                    assert json.loads(marker.read_text()) == dict(notified, result="unassigned")
                    assert len(change_calls) == baseline_changes and not changed.is_set()
                    await asyncio.sleep(.2)
                    before_reads = len(reads)
                    before_calls = (root / "calls").read_text()
                    # Only accepted work remains: another cadence after retirement stays quiet.
                    await asyncio.sleep(31)
                    assert len(reads) == before_reads
                    assert (root / "calls").read_text() == before_calls
                    assert requests[1] == accepted_row
                    await heartbeat_idle()  # Drained routes leave a serviced feed.
                else:
                    while not scanned.empty():
                        scanned.get_nowait()
                    changed.set()
                    await asyncio.wait_for(scanned.get(), 5)
                    await asyncio.wait_for(bridge_idle.get(), 5)
                calls = [json.loads(line) for line in (root / "calls").read_text().splitlines()]
                wakes = [c for c in calls if c[0] == "wake"]
                assert len(wakes) == (0 if mode in {"quiet", "absent", "accept-race"} else 2 if mode == "retry" else 1), calls
                for wake in wakes:
                    assert wake[wake.index("--session") + 1] == DESTINATION
                    assert wake[wake.index("--key") + 1] == "bridge:NOTES:" + mode
                    assert "notes request " + mode in wake[wake.index("--prompt") + 1]
                if mode == "retry":
                    assert wakes[0] == wakes[1]
                if mode.startswith("redirect"):
                    assert ["cancel-wake", "fake-wake"] in calls
                assert not any(m["type"] in {"notes.accept", "notes.reply"} and m["requestId"] == mode for m in writes)
                # Accepted work is never unassigned, released or woken by the bridge.
                assert not any(m["requestId"] == "accepted-final" for m in writes)
                assert not any(m["type"] == "notes.requeue" for m in writes)
                if mode in RACES:
                    # Acceptance won the race: one route-only unassign answered applied:false.
                    # Nothing changes, the disposition records "unchanged", no wake follows,
                    # the bridge keeps running and later scans never repeat the unassign.
                    race = [m for m in writes if m["requestId"] == mode]
                    assert [m["type"] for m in race] == ["notes.unassign"]
                    assert unassign_applied[mode] is False
                    owner = {k: requests[0][k] for k in FINAL_OWNER}
                    assert owner == FINAL_OWNER and requests[0]["revisionId"] == "sent"
                    assert requests[0]["unassigned"] is False
                    final = json.loads(marker.read_text())
                    if mode == "accept-race":
                        assert final == {"requestId": mode, "destination": DESTINATION,
                                         "authority": "agent:read-principal", "result": "unchanged"}
                        assert [c for c in calls if c[0] == "list"] == [["list"]]
                    else:
                        assert final == dict(race_notified, result="unchanged")
                    assert not any(c[0] == "cancel-wake" for c in calls)
                    assert child.returncode is None
                elif mode in {"absent", "retired", "redirect", "redirect-delivered"}:
                    # Ordinary pending unassignment is applied:true.
                    assert unassign_applied[mode] is True
                    assert json.loads(marker.read_text())["result"] == "unassigned"
            finally:
                await stop(child)
    print("CLI Notes consumption and fake bridge coverage passed")
