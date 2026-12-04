"""Read bounded NDJSON frames without blocking the Windows event loop."""

import asyncio
import subprocess
from collections.abc import Callable

from pydantic import ValidationError

from server.kernel import DomainError

from .worker_protocol import WORKER_LINE, ProgressStep, WorkerFailure, WorkerProgress, WorkerResult

MAX_LINE = 1024 * 1024
MAX_PROGRESS = 64
ProgressHandler = Callable[[ProgressStep], None]


def bad_frame() -> DomainError:
    return DomainError("AGENT_BAD_RESPONSE", "Pi Agent 的进度流格式无效或超过上限", 502)


async def read_stream(
    process: subprocess.Popen[bytes], payload: bytes, on_progress: ProgressHandler | None
) -> WorkerResult | WorkerFailure:
    loop = asyncio.get_running_loop()
    frames: asyncio.Queue[bytes | Exception | None] = asyncio.Queue()

    def pump() -> None:
        assert process.stdin is not None and process.stdout is not None
        try:
            with process.stdin, process.stdout:
                process.stdin.write(payload)
                process.stdin.close()
                for index in range(MAX_PROGRESS + 2):
                    line = process.stdout.readline(MAX_LINE + 1)
                    if not line:
                        break
                    if len(line) > MAX_LINE or index > MAX_PROGRESS:
                        raise bad_frame()
                    loop.call_soon_threadsafe(frames.put_nowait, line)
        except (DomainError, OSError) as exc:
            loop.call_soon_threadsafe(frames.put_nowait, exc)
        finally:
            loop.call_soon_threadsafe(frames.put_nowait, None)

    reader = asyncio.create_task(asyncio.to_thread(pump))
    terminal: WorkerResult | WorkerFailure | None = None
    count = 0
    try:
        while (line := await frames.get()) is not None:
            if isinstance(line, DomainError):
                raise line
            if isinstance(line, Exception):
                raise DomainError("AGENT_UNAVAILABLE", "Pi Agent 通信中断", 503) from line
            if terminal is not None:
                raise bad_frame()
            try:
                frame = WORKER_LINE.validate_json(line)
            except ValidationError as exc:
                raise bad_frame() from exc
            if isinstance(frame, WorkerProgress):
                count += 1
                if count > MAX_PROGRESS:
                    raise bad_frame()
                if on_progress is not None:
                    on_progress(frame.step)
            else:
                terminal = frame
        if terminal is None:
            raise bad_frame()
        await asyncio.to_thread(process.wait)
        return terminal
    finally:
        if process.poll() is None:
            process.kill()
        await asyncio.shield(reader)
        await asyncio.to_thread(process.wait)
