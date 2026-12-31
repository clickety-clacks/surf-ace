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
from notes import exercise_notes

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
        self.window_present = True
        self.pane_present = True
        self.history = []
        self.saved = {}
        self.blocked = asyncio.Event()
        self.release = asyncio.Event()
        self.consumers = {}
        self.commands = []
        self.requests = {}
        self.binary_observations = []
        self.capture_fault = None
        self.interrupted_closes = None
        self.browser_epoch = "epoch-1"
        self.browser_document = "epoch-1:1"
        self.browser_entry = "entry-1"
        self.browser_capture_view = False
        self.browser_mode = "normal"
        self.browser_actions = []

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
                    dict(window, windowLabel="a", online=self.online,
                         panes=[dict(pane, paneLabel=1)] if self.pane_present else []),
                ] if self.window_present else [])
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
                    if self.browser_mode in {"restarted", "replay"}:
                        fields["details"] = {"browserEpoch": self.browser_epoch}
                await result(**fields)
                if "png" in fields:
                    if self.capture_fault in {"wrong-entry", "pending-image", "missing-revision"}:
                        # The CLI must refuse the receipt before granting data credit.
                        raise AssertionError(await socket.recv())
                    data = PNG[:24] if self.capture_fault == "truncated" else PNG
                    await transmit(socket, data, fields["png"], reject=self.capture_fault is not None)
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
                early_pending = args.get("file", {}).get("name") == "pending-first.pdf"
                url = args.get("url", "")
                if url.endswith("/before-save") and len(self.requests[key]) == 1:
                    await socket.close()
                    return
                if "file" in args:
                    blob = args["file"]
                    if blob["name"] == "fail-first.pdf":
                        await result(state="failed", code="file_write_failed", stage="save", message="Receiver failed")
                        continue
                    if blob["name"] == "fail-after-pending.pdf":
                        await result(state="pending")
                        self.saved[key] = (target, {
                            "state": "failed", "code": "file_write_failed",
                            "stage": "save", "message": "Receiver failed",
                        })
                        await send(socket, "transfer.abort", transferId=blob["transferId"],
                                   code="receiver_failed", message="Receiver refused the transfer before credit")
                        continue
                    if blob["name"] == "fail-midway.pdf":
                        await send(socket, "transfer.ready", transferId=blob["transferId"], nextOffset="0", bytes="10")
                        partial = await socket.recv()
                        assert partial[24:] == PDF[:10]
                        await result(state="failed", code="file_write_failed", stage="save", message="Receiver failed")
                        continue
                    if blob["name"] == "interrupted.pdf" and len(self.requests[key]) == 1:
                        await send(socket, "transfer.ready", transferId=blob["transferId"], nextOffset="0", bytes="10")
                        partial = await socket.recv()
                        assert partial[24:] == PDF[:10]
                        await socket.close()
                        return
                    if early_pending:
                        await result(state="pending")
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
                if not early_pending:
                    await result(state="pending")
                continue
            if action in {"inspect", "history", "read"}:
                fields.update(entryId=entry, history=self.history, inventoryRevision=4,
                              topologyRevision=5, contentRevision=max(len(self.history), 1),
                              layout=self.layout(target), viewport=VIEW)
            elif action == "capture":
                assert args["entryId"] == entry and isinstance(args["includeDrawings"], bool)
                data = PNG[:24] if self.capture_fault == "truncated" else PNG
                fields.update(state="pending" if self.capture_fault == "pending-image" else "displayed",
                              entryId="different-entry" if self.capture_fault == "wrong-entry" else entry,
                              width=2 if self.capture_fault == "geometry" else 1, height=1,
                              presentationRevision=7, viewport=VIEW, png=descriptor(data, "image/png"))
                if self.browser_capture_view:
                    fields["browser"] = {"view": self.browser_view()}
                if self.capture_fault == "missing-revision":
                    fields.pop("presentationRevision")
                self.saved[key] = (target, fields)
                await result(state="pending")
                continue
            elif action.startswith("browser."):
                await self.browser(socket, target, key, action, args, result)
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
                if action == "close":
                    assert len(args["affected"]) == (2 if args["scope"] == "window" else 1)
                    if self.interrupted_closes is not None:
                        await self.interrupted_closes.put(args["scope"])
                        await socket.wait_closed()
                        return
                    fields.update(closed=args["affected"], inventoryRevision=5, topologyRevision=6)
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

    def browser_view(self, *, epoch=None, entry=None, document=None):
        return {
            "browserEpoch": epoch or self.browser_epoch,
            "entryId": entry or self.browser_entry,
            "contentRevision": max(len(self.history), 1),
            "documentId": document or self.browser_document,
            "url": "https://example.com/account",
            "title": "Account",
            "loading": False,
            "drawingMode": False,
            "viewport": {
                "x": 0, "y": 0, "width": 960, "height": 720, "scale": 2,
                "scrollOffset": {"x": 0, "y": 0},
            },
        }

    async def browser(self, socket, target, key, action, args, result):
        self.browser_actions.append((action, args))
        if action == "browser.snapshot":
            assert isinstance(args.get("interactive"), bool)
            view = self.browser_view()
            frames = [
                {"frame": "f1", "parent": None, "owner": None, "url": view["url"],
                 "origin": "https://example.com", "rect": {"x": 0, "y": 0, "width": 960, "height": 720},
                 "available": True},
                {"frame": "f2", "parent": "f1", "owner": "@e8", "url": "https://captcha.example",
                 "origin": "https://captcha.example", "rect": {"x": 10, "y": 400, "width": 300, "height": 80},
                 "available": True},
            ]
            nodes = [
                {"ref": "@e1", "role": "heading", "name": "Sign in", "frame": "f1",
                 "rect": {"x": 0, "y": 0, "width": 200, "height": 32}, "inViewport": True,
                 "level": 1, "states": []},
                {"ref": "@e4", "role": "textbox", "name": "Email", "frame": "f1",
                 "rect": {"x": 0, "y": 40, "width": 240, "height": 30}, "inViewport": True,
                 "value": "", "states": ["focused", "required"]},
                {"ref": "@e7", "role": "button", "name": "Sign in", "frame": "f1",
                 "rect": {"x": 0, "y": 80, "width": 120, "height": 36}, "inViewport": True,
                 "states": []},
                {"ref": "@e8", "role": "iframe", "name": "Captcha", "frame": "f1",
                 "rect": {"x": 10, "y": 400, "width": 300, "height": 80}, "inViewport": True,
                 "states": [], "children": [
                     {"ref": "@e9", "role": "checkbox", "name": "I'm not a robot", "frame": "f2",
                      "rect": {"x": 20, "y": 420, "width": 24, "height": 24}, "inViewport": True,
                      "states": ["checked"]},
                 ]},
            ]
            fields = {"state": "committed", "browser": {"view": view, "frames": frames, "nodes": nodes}}
            self.saved[key] = (target, fields)
            await result(**fields)
            return

        if self.browser_mode == "drop_before_save":
            await socket.close()
            return
        if self.browser_mode == "stale_view":
            newer = self.browser_view(document="epoch-1:99")
            fields = {"state": "failed", "code": "stale_view", "message": "Page changed", "details": {"view": newer}}
            self.saved[key] = (target, fields)
            await result(**fields)
            return
        if self.browser_mode == "pending_dialog":
            view = self.browser_view()
            next_view = self.browser_view(document="epoch-1:2")
            self.browser_document = "epoch-1:2"
            pending = {
                "state": "pending",
                "browser": {
                    "view": view,
                    "blockedBy": "dialog",
                    "dialog": {"kind": "alert", "message": "Confirm"},
                },
            }
            self.saved[key] = (target, {"state": "dispatched", "browser": {"view": next_view}})
            await result(**pending)
            return

        view = self.browser_view()
        browser_result = {"view": view}
        if action == "browser.click":
            browser_result["hit"] = {"ref": args["target"].get("ref"), "role": "button", "name": "Sign in", "matched": True}
        elif action == "browser.select":
            browser_result["selected"] = list(args["values"])
        fields = {"state": "dispatched", "browser": browser_result}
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
            subscription = dict(room)
            if consumer == "bad-watch":
                subscription["consumerId"] = "other-consumer"
            if consumer == "empty-lease":
                subscription["leaseId"] = ""
            await reply("annotation.watching", **subscription, ackCursor=data["ack"], headCursor=CURSOR)
            if consumer in {"bad-watch", "empty-lease"}:
                return
            if consumer in {"gap", "wrong-gap", "missing-gap"} and not data["gap"]:
                gap = {} if consumer == "missing-gap" else {"gapId": "gap1"}
                await send(socket, "annotation.history_gap", **room, **gap, eventId="gap-event",
                           requestedCursor=CURSOR, throughCursor=CURSOR, reason="cursor_expired")
            elif not data["ack"]:
                blob = descriptor(PNG, "image/png")
                if consumer == "stale-event":
                    room["leaseId"] = "prior-lease"
                if consumer == "wrong-event":
                    room["consumerId"] = "other-consumer"
                await send(socket, "annotation.record", **room, eventId="event-1", cursor=CURSOR,
                           installationId="first", record={"sourceEventId": "source-1", "sourceSequence": "1",
                                                           "kind": "frame_commit", "frame": {"image": blob}})
                if consumer in {"stale-event", "wrong-event"}:
                    return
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
            if consumer == "uncommitted-ack":
                await socket.close()
                return
            data["ack"] = CURSOR
            if consumer == "lost-ack":
                await socket.close()
                return
            gap = {"gapId": "other-gap" if consumer == "wrong-gap" else request["gapId"]} if kind == "annotation.gap.ack" else {}
            await reply("annotation.acked", consumerId="other-consumer" if consumer == "wrong-ack" else consumer,
                        ackCursor=CURSOR, **gap)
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

        async def start(*args, home=state, url=url_a, cwd=root, env=None):
            process_env = os.environ.copy()
            process_env.pop("SURF_ACE_FEATURE_BROWSER_CONTROL", None)
            if env:
                process_env.update(env)
            return await asyncio.create_subprocess_exec(
                binary, "--state-root", str(home), "--service", url, *args, cwd=cwd, env=process_env,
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

        # Known targets: issue the requested command without a preceding CLI list.
        # Each fresh state root proves no earlier discovery/cache is required.
        # Internal directory resolution remains part of the requested command.
        assert (await call("split", "a1", home=root / "direct-split"))["state"] == "committed"
        assert "split" in a.commands
        url = "https://example.com/"
        pending = await call("show", "1", url)
        assert pending["state"] == "pending"
        assert (await call("status", pending["requestId"]))["state"] == "committed"

        # A previously known pane, then its whole window, disappears. Report the
        # requested address and never send an invocation to a substitute target.
        for missing in ("pane", "window"):
            a.pane_present = missing != "pane"
            a.window_present = missing != "window"
            for command in (("show", "1", url), ("split", "a1")):
                before = a.commands.count("invoke")
                error = await call(*command, code=1)
                assert error["code"] == "address_not_found", error
                assert error["message"] == f"No confirmed pane at {command[1]}", error
                assert a.commands.count("invoke") == before
            a.pane_present = a.window_present = True

        # Discovery: when the address is unknown, list and select an online pane
        # from its returned directory before showing content there.
        directory = await call("list")
        assert directory["fleetId"] == "A"
        window = next(window for window in directory["windows"] if window["online"])
        pane = window["panes"][0]
        discovered = f'{window["windowLabel"]}{pane["paneLabel"]}'
        assert (await call("show", discovered, url + "discovered"))["state"] == "pending"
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
        (root / "pending-first.pdf").write_bytes(PDF)
        handed_off = await call("show", "a1", "--pdf", "pending-first.pdf")
        assert handed_off["state"] == "pending" and a.binary_observations == [PDF, PDF]
        assert (await call("status", handed_off["requestId"]))["state"] == "committed"
        for filename in ("fail-first.pdf", "fail-midway.pdf", "fail-after-pending.pdf"):
            (root / filename).write_bytes(PDF)
            refused = await call("show", "a1", "--pdf", filename, code=1)
            assert refused["code"] == ("receiver_failed" if filename == "fail-after-pending.pdf" else "file_write_failed")
            assert refused["requestId"]
            if filename == "fail-after-pending.pdf":
                reconciled = await call("status", refused["requestId"], code=1)
                assert reconciled["state"] == "failed" and reconciled["stage"] == "save"
        interrupted_file = root / "interrupted.pdf"
        interrupted_file.write_bytes(PDF)
        interrupted = await call("show", "1", "--pdf", "interrupted.pdf", code=1)
        assert interrupted["state"] == "unknown"
        interrupted_file.unlink()
        assert (await call("retry", interrupted["requestId"]))["state"] == "pending"
        assert a.binary_observations == [PDF, PDF, PDF]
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
        for fault in ("wrong-entry", "pending-image", "missing-revision", "geometry", "truncated"):
            a.capture_fault = fault
            destination = root / "wrong.png"
            destination.write_bytes(b"existing capture")
            wrong = await call("capture", "1", "--out", "wrong.png", "--include-drawings")
            rejected = await call("status", wrong["requestId"], code=1)
            if fault in {"geometry", "truncated"}:
                assert rejected["code"] == "transfer_integrity"
            else:
                assert rejected["state"] == "unknown"
            assert "out" not in rejected and destination.read_bytes() == b"existing capture"
        a.capture_fault = None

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

        secret_url = "https://user:password@example.com/private-path?token=secret-query#secret-fragment"
        other_failed = await call("show", "1", url + "before-save", code=1)
        victim = await start("show", "1", secret_url + "/kill")
        await a.blocked.wait()
        victim.kill()
        await victim.communicate()
        a.release.set()
        saved = await call("requests")
        encoded = json.dumps(saved)
        assert not any(secret in encoded for secret in ("password", "private-path", "secret-query", "secret-fragment"))
        digest = hashlib.sha256((secret_url + "/kill").encode()).hexdigest()
        (matching,) = [row for row in saved["requests"] if row.get("input", {}).get("urlSha256") == digest]
        assert matching["input"]["origin"] == "https://example.com"
        killed_id = matching["requestId"]
        sibling = [row for row in saved["requests"] if row["requestId"] == other_failed["requestId"]][0]
        assert sibling["target"] == matching["target"] and sibling["input"]["urlSha256"] != digest
        stored_file = [row for row in saved["requests"] if row["requestId"] == pdf["requestId"]][0]
        assert stored_file["input"]["sha256"] == hashlib.sha256(PDF).hexdigest()
        assert stored_file["input"]["byteLength"] == str(len(PDF))

        earlier_ids = {row["requestId"] for row in saved["requests"]}
        a.interrupted_closes = asyncio.Queue()
        pane_caller = await start("close", "a1")
        window_caller = await start("close", "a1", "--window")
        assert {await a.interrupted_closes.get(), await a.interrupted_closes.get()} == {"pane", "window"}
        for caller in (pane_caller, window_caller):
            caller.kill()
            output, stderr = await caller.communicate()
            assert output == b"", (output, stderr)
        a.interrupted_closes = None

        rows = (await call("requests"))["requests"]
        close_rows = [row for row in rows if row["action"] == "close" and row["requestId"] not in earlier_ids]
        assert len(close_rows) == 2
        by_scope = {row["input"]["scope"]: row for row in close_rows}
        assert set(by_scope) == {"pane", "window"}
        pane_close, window_close = by_scope["pane"], by_scope["window"]
        target = pane_close["target"]
        assert target == window_close["target"]
        pane = {field: target[field] for field in ("paneId", "paneGeneration")}
        assert pane_close["input"]["affected"] == [pane]
        assert window_close["input"]["affected"] == [pane, {"paneId": "sibling", "paneGeneration": 3}]
        for row in close_rows:
            assert row["input"]["expectedInventoryRevision"] == 4
            assert row["input"]["expectedTopologyRevision"] == 5
            assert (await call("status", row["requestId"], code=1))["state"] == "not_committed"
        replay = await call("retry", pane_close["requestId"])
        assert replay["state"] == "committed" and replay["closed"] == [pane]
        assert (await call("status", window_close["requestId"], code=1))["state"] == "not_committed"
        print("close recovery selected pane scope from public requests; window stayed not_committed")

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

        for who in ("bad-watch", "empty-lease", "wrong-event", "stale-event", "missing-gap"):
            child = await start("annotations", "watch", "--consumer-id", who, home=root / who)
            output, _ = await child.communicate()
            lines = [json.loads(row) for row in output.splitlines()]
            assert child.returncode == 1 and lines[-1]["code"] == "protocol_error", lines
            expected = ["error"] if who in {"bad-watch", "empty-lease"} else ["annotation.watching", "error"]
            assert [row["type"] for row in lines] == expected
        await subscribe("watch", "wrong-ack", 2)
        assert (await call("annotations", "ack", "--consumer-id", "wrong-ack",
                           "--cursor", CURSOR_TEXT, home=root / "wrong-ack", code=1))["code"] == "protocol_error"
        await subscribe("watch", "wrong-gap", 2)
        assert (await call("annotations", "ack", "--consumer-id", "wrong-gap",
                           "--gap-id", "gap1", home=root / "wrong-gap", code=1))["code"] == "protocol_error"
        for who, committed in (("lost-ack", True), ("uncommitted-ack", False)):
            opened, _ = await subscribe("watch", who, 2)
            error = await call("annotations", "ack", "--consumer-id", who,
                               "--cursor", CURSOR_TEXT, home=root / who, code=1)
            assert error["code"] == "service_unavailable"
            resumed = await subscribe("resume", who, 1 if committed else 2)
            assert resumed[0]["leaseId"] != opened["leaseId"]
            assert resumed[0]["ackCursor"] == (CURSOR if committed else None)
            if not committed:
                assert resumed[1]["cursor"] == CURSOR
        print("Lost ACK distinguished committed from uncommitted through public resume")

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


async def exercise_browser(binary, root):
    fleet = Fleet("BROWSER")
    async with serve(fleet.handle, "127.0.0.1", 0, max_size=None) as server:
        url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}/ws"
        state = root / "browser-agent"
        flag_on = {"SURF_ACE_FEATURE_BROWSER_CONTROL": "1"}

        async def call(*args, code=0, home=state, env=None):
            process_env = os.environ.copy()
            process_env.pop("SURF_ACE_FEATURE_BROWSER_CONTROL", None)
            if env:
                process_env.update(env)
            child = await asyncio.create_subprocess_exec(
                binary, "--state-root", str(home), "--service", url, *args, cwd=root, env=process_env,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            )
            output, stderr = await child.communicate()
            assert child.returncode == code, (args, output, stderr)
            value = json.loads(output)
            print("browser:", " ".join(args), value.get("code", value.get("state", value.get("type", value.get("command")))))
            return value

        # Flag OFF: browser commands refused, help/schema omit them, capture writes no view.
        help_off = await call("--help")
        names_off = {entry["name"] for entry in help_off["result"]["commands"]}
        assert "snapshot" not in names_off and "click" not in names_off
        assert (await call("schema", "snapshot", code=1))["code"] == "usage"
        for cmd in (
            ("snapshot", "1"), ("click", "1", "@e7"), ("type", "1", "hi"),
            ("fill", "1", "@e4", "a@b.c"), ("press", "1", "Enter"),
            ("scroll", "1", "down"), ("select", "1", "@e9", "Canada"),
            ("back", "1"), ("forward", "1"), ("reload", "1"),
        ):
            assert (await call(*cmd, code=1))["code"] == "usage"
        assert (await call("show", "1", "https://example.com/"))["state"] == "pending"
        fleet.browser_capture_view = True
        cap_off = await call("capture", "1", "--out", "cap-off.png")
        assert (await call("status", cap_off["requestId"]))["state"] == "displayed"
        assert not (state / "views").exists() or list((state / "views").iterdir()) == []

        # Flag ON: help/schema expose browser commands.
        help_on = await call("--help", env=flag_on)
        names_on = {entry["name"] for entry in help_on["result"]["commands"]}
        assert {"snapshot", "click", "type", "fill", "press", "scroll", "select", "back", "forward", "reload"} <= names_on
        snap_schema = await call("schema", "snapshot", env=flag_on)
        assert "browser" in snap_schema["result"]["command"]["resultSchema"]["properties"]
        assert "outline" in snap_schema["result"]["command"]["resultSchema"]["properties"]

        # no_view local error envelope before snapshot (no invoke sent).
        before_count = len(fleet.browser_actions)
        no_view = await call("click", "1", "@e7", code=1, env=flag_on)
        assert no_view["type"] == "error" and no_view["code"] == "no_view"
        assert len(fleet.browser_actions) == before_count

        # snapshot with outline and saved view.
        snap = await call("snapshot", "1", env=flag_on)
        assert snap["state"] == "committed"
        assert snap["outline"] == "\n".join([
            '- heading "Sign in" [@e1] level=1',
            '- textbox "Email" [@e4] value="" (focused, required)',
            '- button "Sign in" [@e7]',
            '- iframe "Captcha" [@e8] frame=f2 https://captcha.example',
            '  - checkbox "I\'m not a robot" [@e9] (checked)',
        ])
        snap_i = await call("snapshot", "1", "--interactive", env=flag_on)
        assert snap_i["state"] == "committed"
        assert fleet.browser_actions[-1] == ("browser.snapshot", {"interactive": True})

        expected_expect = {
            "browserEpoch": "epoch-1",
            "entryId": "entry-1",
            "documentId": "epoch-1:1",
        }

        # click ref (with @e7 and e7 normalization) and click coordinates.
        assert (await call("click", "1", "@e7", env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1] == ("browser.click", {"expect": expected_expect, "target": {"ref": "@e7"}})
        assert (await call("click", "1", "e7", env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1] == ("browser.click", {"expect": expected_expect, "target": {"ref": "@e7"}})
        assert (await call("click", "1", "420,310.5", env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1] == ("browser.click", {"expect": expected_expect, "target": {"point": {"x": 420.0, "y": 310.5}}})

        # fill, type (with ref, without ref, and text looking like a ref), press (valid & invalid).
        assert (await call("fill", "1", "@e4", "ada@example.com", env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1] == ("browser.fill", {"expect": expected_expect, "target": {"ref": "@e4"}, "text": "ada@example.com"})
        assert (await call("type", "1", "@e4", "hello", env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1] == ("browser.type", {"expect": expected_expect, "target": {"ref": "@e4"}, "text": "hello"})
        assert (await call("type", "1", "e1", env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1] == ("browser.type", {"expect": expected_expect, "target": None, "text": "e1"})
        assert (await call("press", "1", "Enter", env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1] == ("browser.press", {"expect": expected_expect, "target": None, "key": "Enter"})
        assert (await call("press", "1", "Shift+Tab", "e4", env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1] == ("browser.press", {"expect": expected_expect, "target": {"ref": "@e4"}, "key": "Shift+Tab"})
        assert (await call("press", "1", "é", env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1] == ("browser.press", {"expect": expected_expect, "target": None, "key": "é"})
        assert (await call("press", "1", "Ctrl+a", code=1, env=flag_on))["code"] == "invalid_key"

        # scroll (default 80% height/width, explicit points with ref/--at, and --into-view).
        assert (await call("scroll", "1", "down", env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1] == ("browser.scroll", {"expect": expected_expect, "target": None, "mode": "by", "delta": {"x": 0.0, "y": 576.0}})
        assert (await call("scroll", "1", "left", env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1] == ("browser.scroll", {"expect": expected_expect, "target": None, "mode": "by", "delta": {"x": -768.0, "y": 0.0}})
        assert (await call("scroll", "1", "up", "120", "@e4", env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1] == ("browser.scroll", {"expect": expected_expect, "target": {"ref": "@e4"}, "mode": "by", "delta": {"x": 0.0, "y": -120.0}})
        assert (await call("scroll", "1", "right", "80", "--at", "100,200", env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1] == ("browser.scroll", {"expect": expected_expect, "target": {"point": {"x": 100.0, "y": 200.0}}, "mode": "by", "delta": {"x": 80.0, "y": 0.0}})
        assert (await call("scroll", "1", "@e7", "--into-view", env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1] == ("browser.scroll", {"expect": expected_expect, "target": {"ref": "@e7"}, "mode": "into_view", "delta": None})

        # select, back, forward, reload.
        assert (await call("select", "1", "@e9", "Canada", "Mexico", env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1] == ("browser.select", {"expect": expected_expect, "target": {"ref": "@e9"}, "values": ["Canada", "Mexico"]})
        for nav, action_name in (("back", "browser.back"), ("forward", "browser.forward"), ("reload", "browser.reload")):
            assert (await call(nav, "1", env=flag_on))["state"] == "dispatched"
            assert fleet.browser_actions[-1] == (action_name, {"expect": expected_expect})

        # stale_view must NOT advance saved view.
        fleet.browser_mode = "stale_view"
        stale = await call("click", "1", "@e7", code=1, env=flag_on)
        assert stale["state"] == "failed" and stale["code"] == "stale_view"
        fleet.browser_mode = "normal"
        assert (await call("click", "1", "@e7", env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1][1]["expect"] == expected_expect

        # capture with browser.view enables coordinate click without prior snapshot.
        cap_state = root / "capture-only-agent"
        cap_req = await call("capture", "1", "--out", "cap-on.png", home=cap_state, env=flag_on)
        assert (await call("status", cap_req["requestId"], home=cap_state, env=flag_on))["state"] == "displayed"
        assert (await call("click", "1", "420,310", home=cap_state, env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1] == ("browser.click", {"expect": expected_expect, "target": {"point": {"x": 420.0, "y": 310.0}}})

        # pending dialog + status -> dispatched (updates saved view to epoch-1:2).
        fleet.browser_mode = "pending_dialog"
        pend = await call("click", "1", "@e7", env=flag_on)
        assert pend["state"] == "pending" and pend["browser"]["blockedBy"] == "dialog"
        fleet.browser_mode = "normal"
        done = await call("status", pend["requestId"], env=flag_on)
        assert done["state"] == "dispatched" and done["browser"]["view"]["documentId"] == "epoch-1:2"
        assert (await call("click", "1", "@e7", env=flag_on))["state"] == "dispatched"
        assert fleet.browser_actions[-1][1]["expect"]["documentId"] == "epoch-1:2"

        # status -> not_committed with different browserEpoch => unknown/display_restarted, retry refuses replay.
        fleet.browser_mode = "drop_before_save"
        lost = await call("click", "1", "@e7", code=1, env=flag_on)
        assert lost["state"] == "unknown"
        fleet.browser_epoch = "epoch-2"
        fleet.browser_mode = "restarted"
        restarted = await call("status", lost["requestId"], code=1, env=flag_on)
        assert restarted["state"] == "unknown" and restarted["code"] == "display_restarted"
        invokes_before = len(fleet.browser_actions)
        no_replay = await call("retry", lost["requestId"], code=1, env=flag_on)
        assert no_replay["state"] == "unknown" and no_replay["code"] == "display_restarted"
        assert len(fleet.browser_actions) == invokes_before

        # status -> not_committed without details.browserEpoch => unknown/display_restarted, retry refuses replay.
        fleet.browser_mode = "normal"
        missing_epoch = await call("status", lost["requestId"], code=1, env=flag_on)
        assert missing_epoch["state"] == "unknown" and missing_epoch["code"] == "display_restarted"
        no_replay_missing = await call("retry", lost["requestId"], code=1, env=flag_on)
        assert no_replay_missing["state"] == "unknown" and no_replay_missing["code"] == "display_restarted"
        assert len(fleet.browser_actions) == invokes_before

        # retry replays only on confirmed matching browserEpoch.
        fleet.browser_epoch = "epoch-1"
        fleet.browser_mode = "replay"
        not_comm = await call("status", lost["requestId"], code=1, env=flag_on)
        assert not_comm["state"] == "not_committed"
        replayed = await call("retry", lost["requestId"], env=flag_on)
        assert replayed["state"] == "dispatched" and replayed["requestId"] == lost["requestId"]
        assert len(fleet.browser_actions) == invokes_before + 1
    print("CLI browser control exercise passed")


async def main():
    with tempfile.TemporaryDirectory() as work:
        await asyncio.wait_for(exercise(str(Path(sys.argv[1]).resolve()), Path(work)), timeout=30)
        await asyncio.wait_for(exercise_notes(str(Path(sys.argv[1]).resolve()), Path(work), send, descriptor, transmit, PNG), timeout=100)
        await asyncio.wait_for(exercise_browser(str(Path(sys.argv[1]).resolve()), Path(work)), timeout=30)


if __name__ == "__main__":
    asyncio.run(main())
