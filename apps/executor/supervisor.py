"""一个执行槽。监管进程只处理帧和子进程的生存期，不导入制品。"""

import asyncio
import os
import signal
import sys
from contextlib import suppress
from pathlib import Path

sys.path.insert(0, "/opt/executor")
from isolation import check_container

SOCKET = Path("/run/logic/execute.sock")
SLOT = asyncio.Lock()
REQUEST = 16 << 20
RESPONSE = 1 << 20
UNAVAILABLE = b'{"error":{"kind":"unavailable"}}'
SIZE = b'{"error":{"kind":"size"}}'


async def run(payload, *, check=False):
    child = await asyncio.create_subprocess_exec(
        sys.executable,
        "-I",
        "-B",
        "-S",
        "/opt/executor/run_one.py",
        *(["--check"] if check else []),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        start_new_session=True,
        env={},
    )
    try:
        async with asyncio.timeout(2):
            child.stdin.write(payload)
            await child.stdin.drain()
            child.stdin.close()
            try:
                await child.stdout.readexactly(RESPONSE + 1)
            except asyncio.IncompleteReadError as end:
                code = await child.wait()
                if code == -signal.SIGXCPU or code == -signal.SIGKILL:
                    return b'{"error":{"kind":"timeout"}}'
                return end.partial if code == 0 and end.partial else UNAVAILABLE
            return SIZE
    except TimeoutError:
        return b'{"error":{"kind":"timeout"}}'
    finally:
        with suppress(ProcessLookupError):
            os.killpg(child.pid, signal.SIGKILL)
        child.stdin.close()
        # 即使回包超限，也要清空子进程管道后再等待进程结束。
        while await child.stdout.read(65536):
            pass
        await child.wait()


async def request(reader):
    async with asyncio.timeout(2):
        size = int.from_bytes(await reader.readexactly(4), "big")
        if not 0 < size <= REQUEST:
            return SIZE
    try:
        await asyncio.wait_for(SLOT.acquire(), 2)
    except TimeoutError:
        return b'{"error":{"kind":"busy"}}'
    try:
        async with asyncio.timeout(2):
            payload = await reader.readexactly(size)
        return await run(payload)
    finally:
        SLOT.release()


async def handle(reader, writer):
    try:
        async with asyncio.timeout(6):
            reply = await request(reader)
            writer.write(len(reply).to_bytes(4, "big") + reply)
            await writer.drain()
    except TimeoutError, OSError, asyncio.IncompleteReadError:
        pass
    finally:
        writer.close()


async def main():
    SOCKET.unlink(missing_ok=True)
    check_container()
    if await run(b"", check=True) != b"ready":
        raise RuntimeError("子进程隔离检查未通过")
    os.umask(0o077)
    async with await asyncio.start_unix_server(handle, SOCKET, backlog=16) as server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
