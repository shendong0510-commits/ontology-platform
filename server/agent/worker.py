"""在独立 Node 进程中执行一轮 Pi Agent，取消和超时只影响本次工作。"""

import asyncio
import json
import os
import shutil
import subprocess
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from pydantic import ValidationError

from server.kernel import DomainError

from .model_settings import Selection
from .tracing import worker_environment
from .worker_protocol import WORKER_OUTPUT, WorkerFailure, WorkerResult
from .worker_stream import ProgressHandler, read_stream

TURN_TIMEOUT = 180


def agent_entry() -> Path:
    if configured := os.environ.get("ONTOLOGY_AGENT_ENTRY"):
        return Path(configured)
    parent = Path(__file__).resolve().parents[3]
    entry = parent / "ontology-agent" / "src" / "web-turn.ts"
    return entry if entry.is_file() else parent / "pi_agent" / "src" / "web-turn.ts"


async def run_worker(
    origin: str,
    profile: str,
    token: str,
    payload: dict[str, Any],
    disconnected: Callable[[], Awaitable[bool]],
    *,
    selection: Selection,
    on_progress: ProgressHandler | None = None,
    on_started: Callable[[], None] | None = None,
) -> dict[str, Any]:
    node = shutil.which("node")
    entry = agent_entry()
    if not node or not entry.is_file():
        raise DomainError("AGENT_UNAVAILABLE", "未找到 Node.js 或 Pi Agent 服务入口", 503)
    environment = {
        **os.environ,
        "ONTOLOGY_MCP_ORIGIN": origin,
        "ONTOLOGY_MCP_PROFILE": profile,
        "ONTOLOGY_CONSUMER_TOKEN": token,
        "ONTOLOGY_AGENT_MODEL": selection.spec,
    }
    environment.pop("ONTOLOGY_AGENT_ABLATE", None)
    for name in ("TRACEPARENT", "ONTOLOGY_TRACE_AGENT_FILE", "ONTOLOGY_TRACE_RECEIPT_ID"):
        environment.pop(name, None)
    environment.update(worker_environment())
    # 服务进程可能同时配置了两种提供方。子进程只需要本轮选中提供方的问答凭据。
    for name in ("DEEPSEEK_API_KEY", "ONTOLOGY_AGENT_GATEWAY_KEY", "ONTOLOGY_AGENT_GATEWAY_URL"):
        environment.pop(name, None)
    if selection.spec.startswith("deepseek/"):
        environment["DEEPSEEK_API_KEY"] = selection.secret
    elif selection.spec.startswith("openaiCompatible/"):
        environment["ONTOLOGY_AGENT_GATEWAY_KEY"] = selection.secret
        environment["ONTOLOGY_AGENT_GATEWAY_URL"] = selection.url
    try:
        process = subprocess.Popen(
            [node, str(entry.resolve())],
            cwd=entry.resolve().parent,
            env=environment,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except OSError as exc:
        raise DomainError("AGENT_UNAVAILABLE", "无法启动 Pi Agent", 503) from exc
    # Windows 的 selector 事件循环不能读子进程管道。在线程中收发，主循环仍能响应浏览器取消。
    encoded = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")

    async def read_output() -> WorkerFailure | WorkerResult:
        if payload.get("protocol") == 2:
            return await read_stream(process, encoded, on_progress)
        output, _ = await asyncio.to_thread(process.communicate, input=encoded)
        if process.returncode != 0:
            raise DomainError("AGENT_UNAVAILABLE", "Pi Agent 进程未完成本轮查询", 503)
        try:
            return WORKER_OUTPUT.validate_json(output)
        except ValidationError as exc:
            raise DomainError("AGENT_BAD_RESPONSE", "Pi Agent 返回的答复格式无效", 502) from exc

    work = asyncio.create_task(read_output())
    try:
        if on_started is not None:
            on_started()
        async with asyncio.timeout(TURN_TIMEOUT):
            while not work.done():
                await asyncio.wait({work}, timeout=0.25)
                if await disconnected():
                    raise DomainError("AGENT_CANCELLED", "本次问答已停止", 409)
            result = work.result()
    except TimeoutError as exc:
        raise DomainError("AGENT_TIMEOUT", "本次问答超时，可以重试", 504) from exc
    finally:
        if process.poll() is None:
            process.kill()
        await asyncio.shield(asyncio.gather(work, return_exceptions=True))
    if process.returncode != 0:
        raise DomainError("AGENT_UNAVAILABLE", "Pi Agent 进程未完成本轮查询", 503)
    if isinstance(result, WorkerResult):
        return result.model_dump(exclude_unset=True, exclude={"type"})
    if result.error == "TIME_ZONE_INVALID":
        raise DomainError("SCHEMA_INVALID", "timeZone 需要有效的 IANA 时区", 422)
    if result.error == "AGENT_BAD_RESPONSE":
        raise DomainError("AGENT_BAD_RESPONSE", "Agent 无法把核验结果转换为答复", 502)
    if result.error == "AGENT_KNOWLEDGE_TIME_VIOLATION":
        raise DomainError("AGENT_UNAVAILABLE", "平台返回了业务时点之后入库的记录", 503)
    if result.error == "AGENT_MODEL_FAILED":
        raise DomainError("AGENT_MODEL_FAILED", "所选模型调用失败，请检查服务状态后重试", 502)
    raise DomainError("AGENT_UNAVAILABLE", "模型或本体查询服务暂不可用", 503)
