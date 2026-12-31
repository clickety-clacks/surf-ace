"""Isolated fixture regression: no CLI executable, bridge, or product journey."""
import asyncio
import signal
import sys

from websockets.asyncio.client import connect
from websockets.asyncio.server import serve
from notes import stop, until_closed


async def main():
    # Exercise both long-poll events used by the Notes peer. Closing a consumer
    # must finish its handler without setting the event, including on failure.
    for failure in (False, True):
        entered = asyncio.Event()
        gate = asyncio.Event()
        results = []

        async def peer(socket):
            entered.set()
            results.append(await until_closed(socket, gate))

        try:
            async with serve(peer, "127.0.0.1", 0) as server:
                async with connect(f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"):
                    await entered.wait()
                    if failure:
                        raise AssertionError("original fixture failure")
            assert results == [False] and not gate.is_set()
        except AssertionError as error:
            assert failure and str(error) == "original fixture failure"
            assert results == [False] and not gate.is_set()

    # Send/change notification still releases a connected long poll normally.
    class OpenSocket:
        async def wait_closed(self):
            await asyncio.Event().wait()
    gate = asyncio.Event()
    gate.set()
    assert await until_closed(OpenSocket(), gate)

    # Cancellation also joins both tasks rather than leaking event waiters.
    class Socket:
        async def wait_closed(self):
            await asyncio.Event().wait()
    before = set(asyncio.all_tasks())
    pending = asyncio.create_task(until_closed(Socket(), asyncio.Event()))
    await asyncio.sleep(0)
    pending.cancel()
    await asyncio.gather(pending, return_exceptions=True)
    assert set(asyncio.all_tasks()) == before

    # A test-owned subprocess ignoring terminate must be killed and reaped.
    child = await asyncio.create_subprocess_exec(
        sys.executable, "-c",
        "import signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); print('ready',flush=True); time.sleep(60)",
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    try:
        assert await child.stdout.readline() == b"ready\n"
    finally:
        await stop(child)
    assert child.returncode == -signal.SIGKILL
    print("Notes fixture disconnect, failure, cancellation and child cleanup passed")


if __name__ == "__main__":
    asyncio.run(asyncio.wait_for(main(), 10))
