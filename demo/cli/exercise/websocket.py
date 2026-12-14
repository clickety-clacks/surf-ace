"""Exercise the built CLI over a loopback WebSocket with scripted fleet replies."""
import asyncio
import base64
import json
import os
import sys
import tempfile
from pathlib import Path

from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8"
    "/x8AAwMCAO+jR3sAAAAASUVORK5CYII="
)
ORIGINAL = {
    "fleetId": "fleet",
    "installationId": "first",
    "windowId": "window-first",
    "windowGeneration": 1,
    "paneId": "pane-first",
    "paneGeneration": 1,
}
REPLACEMENT = {
    **ORIGINAL,
    "installationId": "second",
    "windowId": "window-second",
    "windowGeneration": 2,
    "paneId": "pane-second",
    "paneGeneration": 2,
}


class Fleet:
    def __init__(self):
        self.owner = ORIGINAL
        self.online = True
        self.receipts = {}
        self.history = []
        self.received_kill_request = asyncio.Event()
        self.release_kill_request = asyncio.Event()

    async def handle(self, socket):
        try:
            await self.exchange(socket)
        except ConnectionClosed:
            # One scenario intentionally kills a live CLI process.
            pass

    async def exchange(self, socket):
        async for text in socket:
            request = json.loads(text)
            assert request["v"] == 1

            async def reply(kind, **fields):
                await socket.send(json.dumps({"v": 1, "type": kind, "id": request["id"], **fields}))

            match request["type"]:
                case "hello":
                    assert request["role"] == "agent"
                    controller = request["controllerId"]
                    await reply("welcome", fleetId="fleet", sessionId="session")
                case "list":
                    owner = self.owner
                    pane = {key: value for key, value in owner.items() if key.startswith("pane")}
                    window = {
                        key: value for key, value in owner.items()
                        if key not in {"fleetId", *pane}
                    }
                    await reply("directory", fleetId="fleet", revision=1, windows=[
                        dict(window, online=self.online, windowLabel="bg", panes=[dict(pane, paneLabel=114)])
                    ])
                case "status":
                    assert request["controllerId"] == controller
                    key = (controller, request["requestId"])
                    if key in self.receipts:
                        target, result = self.receipts[key]
                        assert request["target"] == target
                    else:
                        result = {"state": "not_committed"}
                    await reply("result", controllerId=controller, requestId=key[1], **result)
                case "invoke":
                    assert request["controllerId"] == controller
                    assert request["target"] == self.owner
                    if not self.online:
                        await reply("error", code="offline", message="Display is offline")
                        continue
                    key = (controller, request["requestId"])
                    assert key not in self.receipts
                    action = request["action"]
                    result = {"state": "committed"}
                    if request["args"].get("url", "").endswith("/uncommitted"):
                        await socket.close()
                        continue
                    if action == "show":
                        args = request["args"]
                        entry = {"entryId": f"entry-{len(self.history) + 1}", "kind": args["kind"]}
                        if args["kind"] == "pdf":
                            assert base64.b64decode(args["data"]) == PDF
                        else:
                            entry["url"] = args["url"]
                        self.history.append(entry)
                        result["entryId"] = entry["entryId"]
                        if args.get("url", "").endswith("/failed"):
                            result.update(state="failed", message="Navigation failed")
                    elif action == "inspect":
                        result.update(history=self.history, entryId=self.history[-1]["entryId"])
                    elif action == "capture":
                        result.update(
                            png=base64.b64encode(PNG).decode(), width=1, height=1,
                            entryId=self.history[-1]["entryId"],
                        )
                    else:
                        assert action in {"split", "open", "close"}
                        result["revision"] = 2
                    self.receipts[key] = (request["target"], result)
                    if request["args"].get("url", "").endswith("/lost"):
                        await socket.close()
                    elif request["args"].get("url", "").endswith("/killed"):
                        self.received_kill_request.set()
                        await self.release_kill_request.wait()
                    elif action == "capture":
                        pong = await socket.ping()
                        await pong
                        await reply("result", controllerId=controller, requestId=key[1], state="pending")
                    else:
                        await reply("result", controllerId=controller, requestId=key[1], **result)
                case _:
                    raise AssertionError(request)


# The fixture verifies upload bytes, including reconstruction of a fragmented message.
# Rendering a readable PDF belongs to the display demonstration.
PDF = b"%PDF-1.4\n" + b"% fixture padding\n" * 8192 + b"%%EOF\n"


async def exercise(binary, root, fleet, port):
    env = dict(os.environ, SURF_ACE_DEMO_URL=f"ws://127.0.0.1:{port}/ws",
               SURF_ACE_DEMO_STATE=str(root / "state"))

    async def start(*args, cwd=root, settings=env):
        return await asyncio.create_subprocess_exec(
            binary, *map(str, args), cwd=cwd, env=settings,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )

    async def call(*args, exit_code=0, cwd=root, settings=env):
        process = await start(*args, cwd=cwd, settings=settings)
        stdout, stderr = await process.communicate()
        assert process.returncode == exit_code, (args, stdout, stderr)
        reply = json.loads(stdout)
        print(f"{' '.join(map(str, args))}: {reply.get('state', reply.get('code', reply['type']))}")
        return reply

    # Fresh concurrent CLI invocations share one durable controller ID.
    first, second = await asyncio.gather(
        call("show", 114, "https://example.com/first"),
        call("show", "bg114", "https://example.com/second"),
    )
    assert first["controllerId"] == second["controllerId"]
    assert first["requestId"] != second["requestId"]
    assert (await call("list"))["windows"][0]["windowLabel"] == "bg"
    cached_env = {key: value for key, value in env.items() if key != "SURF_ACE_DEMO_URL"}
    await call("list", settings=cached_env)
    assert (await call("inspect", "x114", exit_code=1))["code"] == "address_not_found"

    (root / "upload.pdf").write_bytes(PDF)
    await call("show", "bg114", "--pdf", "upload.pdf")
    assert (await call("inspect", "bg114"))["history"][-1]["kind"] == "pdf"
    assert (await call("show", 114, "https://example.com/failed", exit_code=1))["state"] == "failed"
    for action in ("split", "open", "close"):
        assert (await call(action, 114))["revision"] == 2

    pending = await call("capture", 114, "--out", "capture.png")
    assert pending["state"] == "pending"
    assert not (root / "capture.png").exists()
    other = root / "other"
    other.mkdir()
    capture = await call("status", pending["requestId"], cwd=other)
    assert capture["width"] == capture["height"] == 1
    assert capture["entryId"] == fleet.history[-1]["entryId"]
    assert (root / "capture.png").read_bytes() == PNG
    assert not (other / "capture.png").exists()

    lost = await call("show", 114, "https://example.com/lost", exit_code=1)
    assert lost["state"] == "unknown"
    uncommitted = await call("show", 114, "https://example.com/uncommitted", exit_code=1)
    assert uncommitted["state"] == "unknown"
    assert (await call("status", uncommitted["requestId"], exit_code=1))["state"] == "not_committed"
    fleet.online = False
    assert (await call("close", 114, exit_code=1))["code"] == "offline"
    fleet.online = True

    before = set((root / "state" / "requests").glob("*.json"))
    victim = await start("show", 114, "https://example.com/killed")
    await fleet.received_kill_request.wait()
    victim.kill()
    await victim.communicate()
    fleet.release_kill_request.set()
    (saved,) = set((root / "state" / "requests").glob("*.json")) - before
    killed = json.loads(saved.read_text())
    assert killed["target"] == ORIGINAL
    assert sum(entry.get("url", "").endswith("/lost") for entry in fleet.history) == 1
    assert sum(entry.get("url", "").endswith("/killed") for entry in fleet.history) == 1

    fleet.owner = REPLACEMENT
    count = len(fleet.history)
    for request_id in (lost["requestId"], killed["request_id"]):
        assert (await call("status", request_id))["state"] == "committed"
    assert len(fleet.history) == count
    await call("show", "bg114", "https://example.com/new-owner")
    assert len(fleet.history) == count + 1


async def main():
    binary = str(Path(sys.argv[1]).resolve())
    fleet = Fleet()
    with tempfile.TemporaryDirectory() as work:
        async with serve(fleet.handle, "127.0.0.1", 0, max_size=None) as service:
            port = service.sockets[0].getsockname()[1]
            await asyncio.wait_for(exercise(binary, Path(work), fleet, port), timeout=30)
    print("CLI WebSocket exercise passed")


if __name__ == "__main__":
    asyncio.run(main())
