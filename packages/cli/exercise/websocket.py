"""Component exercise with real CLI I/O and a scripted fleet peer."""
import asyncio
import hashlib
import json
import os
import sys
import tempfile
import uuid
from pathlib import Path

from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    "0000000d49444154789c63507048f80f00030401c0802870da0000000049454e44ae426082"
)
PDF = b"%PDF-1.4\n" + b"% fixture bytes\n" * 12000 + b"%%EOF\n"
CURSOR = {"epoch": "11111111111111111111111111111111", "sequence": "1"}
CURSOR_TEXT = f"ann1:{CURSOR['epoch']}:{CURSOR['sequence']}"
VIEW = {"x": 0, "y": 0, "width": 1, "height": 1, "scale": 1, "scrollOffset": {"x": 0, "y": 0}}


async def send(socket, kind, **fields):
    await socket.send(json.dumps({"v": 1, "type": kind, **fields}))


def descriptor(data, media_type):
    return {"transferId": str(uuid.uuid4()), "byteLength": str(len(data)),
            "sha256": hashlib.sha256(data).hexdigest(), "mediaType": media_type}


async def transmit(socket, data, blob, *, reject=False):
    transfer = uuid.UUID(blob["transferId"])
    ready = json.loads(await socket.recv())
    assert ready["type"] == "transfer.ready" and ready["transferId"] == str(transfer)
    assert int(ready["bytes"]) >= len(data)
    await socket.send(transfer.bytes + (0).to_bytes(8, "big") + data)
    complete = json.loads(await socket.recv())
    if reject:
        assert complete["type"] == "transfer.abort" and complete["code"] == "transfer_integrity"
    else:
        assert complete["type"] == "transfer.complete" and complete["byteLength"] == str(len(data))


async def receive(socket, blob):
    transfer = uuid.UUID(blob["transferId"])
    size = int(blob["byteLength"])
    data = bytearray()
    while len(data) < size:
        count = min(size - len(data), 50000)
        await send(socket, "transfer.ready", transferId=str(transfer), nextOffset=str(len(data)), bytes=str(count))
        end = len(data) + count
        while len(data) < end:
            frame = await socket.recv()
            assert isinstance(frame, bytes) and frame[:16] == transfer.bytes
            assert int.from_bytes(frame[16:24]) == len(data)
            data.extend(frame[24:])
            assert len(data) <= end
    assert hashlib.sha256(data).hexdigest() == blob["sha256"]
    await send(socket, "transfer.complete", transferId=str(transfer), byteLength=str(size))
    return bytes(data)


class Fleet:
    def __init__(self, name):
        self.name = name
        self.owner = "first"
        self.online = True
        self.history = []
        self.saved = {}
        self.blocked = asyncio.Event()
        self.release = asyncio.Event()
        self.consumers = {}
        self.commands = []
        self.requests = {}
        self.binary_observations = []
        self.invalid_capture = False

    def target(self):
        generation = 1 if self.owner == "first" else 2
        return {"fleetId": self.name, "installationId": self.owner, "windowId": f"w-{self.owner}",
                "windowGeneration": generation, "paneId": f"p-{self.owner}", "paneGeneration": generation}

    def layout(self, target):
        return {"splitId": "split-1", "direction": "horizontal", "weights": [1, 1], "children": [
            {"pane": {"ref": "1", "assignment": {k: target[k] for k in ("paneId", "paneGeneration")}}},
            {"pane": {"ref": "2", "assignment": {"paneId": "sibling", "paneGeneration": 3}}},
        ]}

    async def handle(self, socket):
        try:
            await self.wire(socket)
        except ConnectionClosed:
            pass

    async def wire(self, socket):
        async for text in socket:
            message = json.loads(text)
            kind = message["type"]
            ident = message["id"]
            assert message["v"] == 1

            async def reply(kind, **fields):
                await send(socket, kind, id=ident, **fields)

            if kind == "hello":
                assert message["role"] == "agent" and message["fleetId"] in (None, self.name)
                assert message["build"]["commit"] and message["capabilities"]["binaryParts"]
                await reply("welcome", fleetId=self.name, sessionId="session")
                continue

            self.commands.append(kind)
            target = self.target()
            if kind == "list":
                window = {k: target[k] for k in ("installationId", "windowId", "windowGeneration")}
                pane = {k: target[k] for k in ("paneId", "paneGeneration")}
                await reply("directory", fleetId=self.name, revision=3, windows=[
                    dict(window, windowLabel="a", online=self.online, panes=[dict(pane, paneLabel=1)]),
                ])
                continue
            if kind.startswith("annotation."):
                await self.annotation(socket, message, reply)
                continue

            key = (message["controllerId"], message["requestId"])

            async def result(**fields):
                await reply("result", controllerId=key[0], requestId=key[1], **fields)

            if kind == "status":
                if key in self.saved:
                    original, fields = self.saved[key]
                    assert original == message["target"], message
                else:
                    fields = {"state": "not_committed"}
                await result(**fields)
                if "png" in fields:
                    await transmit(socket, PNG, fields["png"], reject=fields["width"] != 1)
                continue

            assert kind == "invoke"
            if not self.online:
                await reply("error", code="offline", message="Display disconnected")
                continue
            if target != message["target"]:
                await reply("error", code="stale_target", message="Original assignment was retired")
                continue
            action, args = message["action"], message["args"]
            self.commands.append(action)
            self.requests.setdefault(key, []).append(message)
            entry = self.history[-1]["entryId"] if self.history else None
            fields = {"state": "committed"}
            if action == "show":
                url = args.get("url", "")
                if url.endswith("/before-save") and len(self.requests[key]) == 1:
                    await socket.close()
                    return
                if "file" in args:
                    blob = args["file"]
                    if blob["name"] == "interrupted.pdf" and len(self.requests[key]) == 1:
                        await send(socket, "transfer.ready", transferId=blob["transferId"], nextOffset="0", bytes="10")
                        partial = await socket.recv()
                        assert partial[24:] == PDF[:10]
                        await socket.close()
                        return
                    got = await receive(socket, blob)
                    self.binary_observations.append(got)
                entry = f"entry-{len(self.history)+1}"
                self.history.append({"entryId": entry, "kind": args["kind"], **({"url": url} if url else {})})
                fields.update(entryId=entry, contentRevision=len(self.history))
                self.saved[key] = (target, fields)
                if url.endswith("/kill"):
                    self.blocked.set()
                    await self.release.wait()
                    continue
                if url.endswith("/after-save"):
                    await socket.close()
                    return
                if url.endswith("/failed"):
                    fields.update(state="failed", code="navigation_failed", stage="load", message="Fixture load failure")
                await result(state="pending")
                continue
            if action in {"inspect", "history", "read"}:
                fields.update(entryId=entry, history=self.history, inventoryRevision=4,
                              topologyRevision=5, contentRevision=max(len(self.history), 1),
                              layout=self.layout(target), viewport=VIEW)
            elif action == "capture":
                assert args == {"entryId": entry, "includeDrawings": True}
                fields.update(state="displayed", entryId=entry, width=2 if self.invalid_capture else 1, height=1,
                              presentationRevision=7, viewport=VIEW, png=descriptor(PNG, "image/png"))
                self.saved[key] = (target, fields)
                await result(state="pending")
                continue
            elif action in {"open", "close", "split", "rename", "resize", "clear", "history.move"}:
                for field, revision in {
                    "open": {"expectedInventoryRevision": 4},
                    "close": {"expectedInventoryRevision": 4, "expectedTopologyRevision": 5},
                    "split": {"expectedTopologyRevision": 5},
                    "rename": {"expectedTopologyRevision": 5},
                    "resize": {"expectedTopologyRevision": 5},
                    "clear": {"expectedContentRevision": len(self.history)},
                    "history.move": {"expectedContentRevision": len(self.history)},
                }[action].items():
                    assert args[field] == revision, args
                if action == "resize":
                    assert args["splitId"] == "split-1" and len(args["children"]) == 2
                if action == "close" and args["scope"] == "window":
                    assert len(args["affected"]) == 2
                if action == "rename" and args["name"] == "stale":
                    fields.update(state="failed", code="stale_topology", details={"topologyRevision": 6})
            elif action == "native.list":
                fields.update(targets=[{"appId": "terminal", "kind": "native_app", "launchModes": ["new_instance"]}])
            elif action == "native.status":
                assert args in ({}, {"targetId": "target1"})
                fields.update(targetId="target1", targetEpoch=2, registrationState="before_attach")
            elif action == "native.launch":
                assert args["confirmed"] is True and args["appId"] == "terminal"
            elif action == "target.register":
                assert args["spec"]["confirmed"] and args["expectedTargetEpoch"] == 2
            elif action == "target.apply":
                assert args == {"targetId": "target1", "targetEpoch": 2, "restoreReason": "initial_apply"}
            elif action == "annotations.remove":
                assert args == {"frameId": "frame", "strokeIds": ["ink"]}
            else:
                raise AssertionError(message)
            self.saved[key] = (target, fields)
            await result(**fields)

    async def annotation(self, socket, request, reply):
        consumer = request["consumerId"]
        kind = request["type"]
        if kind in {"annotation.watch", "annotation.resume"}:
            if kind == "annotation.watch":
                assert consumer not in self.consumers
                self.consumers[consumer] = {"ack": None, "gap": False}
            data = self.consumers[consumer]
            data["lease"] = str(uuid.uuid4())
            room = {"consumerId": consumer, "leaseId": data["lease"]}
            await reply("annotation.watching", **room, ackCursor=data["ack"], headCursor=CURSOR)
            if consumer == "gap" and not data["gap"]:
                await send(socket, "annotation.history_gap", **room, eventId="gap-event", gapId="gap1",
                           requestedCursor=CURSOR, throughCursor=CURSOR, reason="cursor_expired")
            elif not data["ack"]:
                blob = descriptor(PNG, "image/png")
                await send(socket, "annotation.record", **room, eventId="event-1", cursor=CURSOR,
                           installationId="first", record={"sourceEventId": "source-1", "sourceSequence": "1",
                                                           "kind": "frame_commit", "frame": {"image": blob}})
                await transmit(socket, PNG, blob)
                if consumer == "reconnect" and kind == "annotation.watch":
                    await socket.close()
        elif kind in {"annotation.ack", "annotation.gap.ack"}:
            data = self.consumers[consumer]
            assert request["leaseId"] == data["lease"]
            if kind == "annotation.gap.ack":
                assert request["gapId"] == "gap1"
                data["gap"] = True
            else:
                assert request["throughCursor"] == CURSOR
            data["ack"] = CURSOR
            await reply("annotation.acked", consumerId=consumer, ackCursor=CURSOR)
        elif kind == "annotation.retire":
            assert request["expectedAckCursor"] == self.consumers[consumer]["ack"] == CURSOR
            await reply("annotation.retired", consumerId=consumer, expectedAckCursor=CURSOR)
        else:
            raise AssertionError(request)


async def exercise(binary, root):
    a, b = Fleet("A"), Fleet("B")
    async with serve(a.handle, "127.0.0.1", 0, max_size=None) as server_a, serve(b.handle, "127.0.0.1", 0, max_size=None) as server_b:
        url_a = f"ws://127.0.0.1:{server_a.sockets[0].getsockname()[1]}/ws"
        url_b = f"ws://127.0.0.1:{server_b.sockets[0].getsockname()[1]}/ws"
        state = root / "agent-a"

        async def start(*args, home=state, url=url_a, cwd=root):
            return await asyncio.create_subprocess_exec(
                binary, "--state-root", str(home), "--service", url, *args, cwd=cwd,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            )

        async def call(*args, code=0, **options):
            child = await start(*args, **options)
            output, stderr = await child.communicate()
            assert child.returncode == code, (args, output, stderr)
            value = json.loads(output)
            print(" ".join(args), value.get("code", value.get("state", value["type"])))
            return value

        async def subscribe(mode, who, count):
            child = await start("annotations", mode, "--consumer-id", who, home=root / who)
            rows = [json.loads(await child.stdout.readline()) for _ in range(count)]
            child.terminate()
            await child.communicate()
            return rows

        assert (await call("list"))["fleetId"] == "A"
        url = "https://example.com/"
        pending = await call("show", "1", url)
        assert pending["state"] == "pending"
        assert (await call("status", pending["requestId"]))["state"] == "committed"
        first, second = await asyncio.gather(
            call("show", "1", url + "one"),
            call("show", "a1", url + "two", home=root / "agent-second"),
        )
        assert first["controllerId"] != second["controllerId"]
        assert (await call("status", first["requestId"]))["state"] == "committed"
        assert (await call("status", second["requestId"], home=root / "agent-second"))["state"] == "committed"
        assert {entry["url"] for entry in a.history} >= {url + "one", url + "two"}
        (root / "document.pdf").write_bytes(PDF)
        pdf = await call("show", "a1", "--pdf", "document.pdf")
        assert a.binary_observations == [PDF]
        await call("status", pdf["requestId"])
        interrupted_file = root / "interrupted.pdf"
        interrupted_file.write_bytes(PDF)
        interrupted = await call("show", "1", "--pdf", "interrupted.pdf", code=1)
        assert interrupted["state"] == "unknown"
        interrupted_file.unlink()
        assert (await call("retry", interrupted["requestId"]))["state"] == "pending"
        assert a.binary_observations == [PDF, PDF]
        (_, matching), = [(key, entries) for key, entries in a.requests.items()
                           if key[1] == interrupted["requestId"]]
        assert len(matching) == 2
        assert matching[0]["args"]["file"]["sha256"] == matching[1]["args"]["file"]["sha256"]
        assert matching[0]["args"]["file"]["transferId"] != matching[1]["args"]["file"]["transferId"]
        (root / "authored.md").write_text("# Outbound authored content")
        await call("show", "a1", "--markdown", "authored.md")
        assert a.binary_observations[-1] == (root / "authored.md").read_bytes()

        for command in [
            ("inspect", "1"), ("history", "1"), ("read", "1"), ("history", "1", "back"),
            ("history", "1", "forward"), ("open", "1"), ("split", "1", "--direction", "vertical", "--count", "3"),
            ("resize", "1", "--weights", "1,2"), ("rename", "1", "reading"), ("rename", "1", "--clear"),
            ("close", "1", "--window"), ("clear", "1"), ("native", "list", "1"), ("native", "status", "1"),
            ("native", "launch", "1", "--app", "terminal", "--confirm", "--", "-l"),
            ("native", "apply", "1", "target1"), ("annotations", "remove", "1", "frame", "ink"),
        ]:
            await call(*command)
        (root / "native.json").write_text(json.dumps({"kind": "native_app", "appId": "terminal", "args": [],
                                                       "launchMode": "new_instance", "confirmed": True}))
        await call("native", "register", "1", "--spec", "native.json")
        assert (await call("rename", "1", "stale", code=1))["code"] == "stale_topology"

        pending = await call("capture", "a1", "--out", "pane.png", "--include-drawings")
        other = root / "other"
        other.mkdir()
        final = await call("status", pending["requestId"], cwd=other)
        assert final["width"] == final["height"] == 1 and final["presentationRevision"] == 7
        assert (root / "pane.png").read_bytes() == PNG and not (other / "pane.png").exists()
        a.invalid_capture = True
        wrong = await call("capture", "1", "--out", "wrong.png", "--include-drawings")
        assert (await call("status", wrong["requestId"], code=1))["code"] == "transfer_integrity"
        assert not (root / "wrong.png").exists()
        a.invalid_capture = False

        lost = await call("show", "1", url + "after-save", code=1)
        assert lost["state"] == "unknown"
        before = await call("show", "1", url + "before-save", code=1)
        assert before["state"] == "unknown"
        assert (await call("status", before["requestId"], code=1))["state"] == "not_committed"
        assert (await call("retry", before["requestId"]))["state"] == "pending"
        stale_retry = await call("show", "1", url + "before-save", code=1)
        assert stale_retry["state"] == "unknown"
        failed = await call("show", "1", url + "failed")
        assert (await call("status", failed["requestId"], code=1))["stage"] == "load"

        victim = await start("show", "1", url + "kill")
        await a.blocked.wait()
        victim.kill()
        await victim.communicate()
        a.release.set()
        saved = await call("requests")
        for key, requests in a.requests.items():
            if requests[0]["args"].get("url", "").endswith("/kill"):
                assert any(row["requestId"] == key[1] and row["target"] == requests[0]["target"] for row in saved["requests"])
                killed_id = key[1]
                break
        else:
            raise AssertionError("Killed request missing")
        a.online = False
        assert (await call("close", "1", code=1))["code"] == "offline"
        a.online = True
        a.owner = "replacement"
        assert (await call("retry", stale_retry["requestId"], code=1))["code"] == "stale_target"
        for request_id in (lost["requestId"], killed_id):
            assert (await call("status", request_id))["state"] == "committed"

        for who in ("reader-a", "reader-b"):
            subscription, event = await subscribe("watch", who, 2)
            assert subscription["ackCursor"] is None and event["cursor"] == CURSOR and event["cursorText"] == CURSOR_TEXT
            assert Path(event["imagePath"]).read_bytes() == PNG
        ack = await call("annotations", "ack", "--consumer-id", "reader-a", "--cursor", CURSOR_TEXT, home=root / "reader-a")
        assert ack["ackCursor"] == CURSOR and ack["ackCursorText"] == CURSOR_TEXT
        (resumed,) = await subscribe("resume", "reader-a", 1)
        assert resumed["ackCursor"] == CURSOR
        resumed, replayed = await subscribe("resume", "reader-b", 2)
        assert resumed["ackCursor"] is None and replayed["cursor"] == CURSOR
        opened, event, reopened, duplicate = await subscribe("watch", "reconnect", 4)
        assert opened["leaseId"] != reopened["leaseId"] and reopened["ackCursor"] is None
        assert event["cursor"] == duplicate["cursor"] == CURSOR
        assert event["record"]["sourceEventId"] == duplicate["record"]["sourceEventId"]
        _, gap = await subscribe("watch", "gap", 2)
        assert gap["type"] == "annotation.history_gap" and gap["throughCursor"] == CURSOR and gap["throughCursorText"] == CURSOR_TEXT
        await call("annotations", "ack", "--consumer-id", "gap", "--gap-id", gap["gapId"], home=root / "gap")
        await call("annotations", "retire", "--consumer-id", "gap", "--expect-ack", CURSOR_TEXT,
                   "--discard-unacknowledged", home=root / "gap")

        # No service or directory command may be sent to B while A is selected.
        server_a.close()
        await server_a.wait_closed()
        for args in (("list",), ("show", "1", url), ("status", killed_id)):
            assert (await call(*args, url=url_b, code=1))["code"] == "fleet_mismatch"
        assert b.commands == []
        assert (await call("fleet", "switch", "--to", url_b, "--expect-fleet", "wrong", code=1))["code"] == "fleet_mismatch"
        assert (await call("fleet", "switch", "--to", url_b, "--expect-fleet", "B"))["fleetId"] == "B"
        assert (await call("show", "1", url, url=url_b))["state"] == "pending"
        assert (await call("status", killed_id, url=url_b, code=1))["code"] == "fleet_mismatch"
        async with serve(a.handle, "127.0.0.1", 0, max_size=None) as returned:
            new_url = f"ws://127.0.0.1:{returned.sockets[0].getsockname()[1]}/ws"
            await call("fleet", "switch", "--to", new_url, "--expect-fleet", "A")
            assert (await call("status", killed_id, url=url_b))["state"] == "committed"
    print("CLI wire exercise passed")


async def main():
    with tempfile.TemporaryDirectory() as work:
        await asyncio.wait_for(exercise(str(Path(sys.argv[1]).resolve()), Path(work)), timeout=30)


if __name__ == "__main__":
    asyncio.run(main())
