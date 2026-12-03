"""让测试服务独占系统分配的端口，并在真正启动后发布端口。"""

import asyncio
import json
import socket
from pathlib import Path

from uvicorn import Server


async def serve_owned(server: Server, listener: socket.socket, directory: Path, startup_id: str):
    async def watch():
        while not server.started:
            await asyncio.sleep(0.01)
        ready = directory / "service-ready.json"
        pending = ready.with_suffix(".tmp")
        pending.write_text(
            json.dumps({"startupId": startup_id, "port": listener.getsockname()[1]}),
            encoding="utf-8",
        )
        pending.replace(ready)
        stop = directory / "stop-owned-service"
        while not stop.exists():
            await asyncio.sleep(0.05)
        server.should_exit = True

    watcher = asyncio.create_task(watch())
    try:
        await server.serve(sockets=[listener])
    finally:
        watcher.cancel()
        await asyncio.gather(watcher, return_exceptions=True)
