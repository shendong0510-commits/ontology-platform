"""为每次 HTTP 请求分配独立编号，并在本次调用链上共享追踪信息。"""

import json
import logging
import re
import secrets
from contextvars import ContextVar
from dataclasses import dataclass
from uuid import uuid7

from starlette.datastructures import Headers, MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from .clock import now

_TRACEPARENT = re.compile(r"00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}")
logger = logging.getLogger("ontology_platform.http")


@dataclass(frozen=True)
class Trace:
    request_id: str
    trace_id: str


current_trace: ContextVar[Trace | None] = ContextVar("current_trace", default=None)


def trace_id(parent: str) -> str:
    """沿用有效的 W3C 追踪号，遇到空标识或非法头时从本服务开始追踪。"""
    match = _TRACEPARENT.fullmatch(parent)
    if match and int(match[1], 16) and int(match[2], 16):
        return str(match[1])
    return secrets.token_hex(16)


class JsonFormatter(logging.Formatter):
    """请求内的业务日志自动继承标识，进程启动日志保留空字段。"""

    def format(self, record: logging.LogRecord) -> str:
        trace = current_trace.get()
        fields = {
            "time": now().isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "trace_id": trace.trace_id if trace else None,
            "request_id": trace.request_id if trace else None,
            "message": record.getMessage(),
        }
        if hasattr(record, "status_code"):
            fields["status_code"] = record.status_code
        if record.exc_info:
            fields["exception"] = self.formatException(record.exc_info)
        return json.dumps(fields, ensure_ascii=False)


class RequestTracing:
    """包在应用最外层，框架生成的错误响应也能关联同一个请求号。"""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        parent = Headers(scope=scope).get("traceparent", "")
        trace = Trace(str(uuid7()), trace_id(parent))
        scope.setdefault("state", {})["trace"] = trace
        token = current_trace.set(trace)
        status = 500

        async def send_response(message: Message) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
                MutableHeaders(scope=message)["X-Request-Id"] = trace.request_id
            await send(message)

        try:
            await self.app(scope, receive, send_response)
        finally:
            logger.info("request", extra={"status_code": status})
            current_trace.reset(token)
