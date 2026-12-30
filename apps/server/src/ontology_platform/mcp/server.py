"""以官方底层服务提供 Streamable HTTP。每个请求重新验证身份，目录通知不授予权限。"""

import asyncio
import json
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import UUID

import mcp_types as mt
from jsonschema import Draft202012Validator  # type: ignore[import-untyped]
from mcp import MCPError, ServerSession
from mcp.server.context import ServerRequestContext
from mcp.server.lowlevel import NotificationOptions, Server
from mcp.server.models import InitializationOptions
from mcp.server.subscriptions import InMemorySubscriptionBus, ListenHandler, ToolsListChanged
from mcp_types.version import MODERN_PROTOCOL_VERSIONS
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.types import Receive, Scope, Send

from ..infra.canonical import encode
from ..infra.context import RequestContext
from ..infra.errors import CATALOG, DomainError, problem, validate_input
from ..infra.tracing import current_trace

logger = logging.getLogger(__name__)
type Data = dict[str, Any]
type Authenticate = Callable[[Request], Awaitable[RequestContext]]
type Allowed = Callable[[RequestContext], Awaitable[set[str]]]
type RecordCall = Callable[[RequestContext, str, str], Awaitable[None]]
type Handler = Callable[[RequestContext, Data], Awaitable[Data]]
type Audience = tuple[UUID | None, UUID | None]


@dataclass(frozen=True)
class Tool:
    definition: mt.Tool
    operation: str
    handle: Handler

    @classmethod
    def load(
        cls, folder: Path, name: str, description: str, operation: str, handle: Handler
    ) -> Tool:
        """只从已打包的工具目录加载，不在运行时读取包外引用。"""
        pair = json.loads((folder / f"{name}.json").read_text(encoding="utf-8"))
        definition = mt.Tool(
            name=name,
            description=description,
            input_schema=pair["input"],
            output_schema=pair["output"],
        )
        return cls(definition, operation, handle)


class PlatformServer(Server[Any]):
    """握手协议显式声明列表变更能力。新协议从订阅处理函数推断。"""

    def create_initialization_options(
        self,
        notification_options: NotificationOptions | None = None,
        experimental_capabilities: dict[str, Data] | None = None,
        extensions: dict[str, Data] | None = None,
    ) -> InitializationOptions:
        return super().create_initialization_options(
            NotificationOptions(tools_changed=True), experimental_capabilities, extensions
        )


class Endpoint:
    """工具注册与传输共用同一个生命周期。未设置身份验证时拒绝所有请求。"""

    def __init__(self, authenticate: Authenticate | None = None, allowed: Allowed | None = None):
        self.authenticate = authenticate
        self.allowed = allowed
        self.record_call: RecordCall | None = None
        self.tools: dict[str, Tool] = {}
        self.streams: dict[str, Audience] = {}
        self.sessions: dict[str, tuple[Audience, ServerSession, asyncio.TimerHandle]] = {}
        self.listeners: dict[InMemorySubscriptionBus, Audience] = {}
        server = PlatformServer(
            "ontology-platform",
            version="1.0.0",
            on_list_tools=self.list_tools,
            on_call_tool=self.call_tool,
            on_subscriptions_listen=self.listen,
        )
        self.transport = server.streamable_http_app(streamable_http_path="/mcp")

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """会话号只管传输，令牌校验覆盖 GET、POST 和 DELETE。"""
        request = Request(scope)
        try:
            if self.authenticate is None:
                raise DomainError("unauthenticated")
            ctx = await self.authenticate(request)
        except DomainError as error:
            status = CATALOG[error.code]["status"]
            headers = {}
            if status == 401:
                provider = request.app.state.provider
                headers["WWW-Authenticate"] = (
                    f'Bearer resource_metadata="{provider.config.metadata_url("mcp")}"'
                    if provider
                    else "Bearer"
                )
            body = problem(RequestContext(request.state.trace), error).model_dump(
                mode="json", exclude_none=True
            )
            await JSONResponse(
                body, status_code=status, headers=headers, media_type="application/problem+json"
            )(scope, receive, send)
            return
        request.state.context = ctx
        sid = request.headers.get("mcp-session-id")
        track = bool(request.method == "GET" and sid and sid not in self.streams)
        if track and sid:
            self.streams[sid] = (ctx.actor, ctx.application)
        try:
            await self.transport(scope, receive, send)
        finally:
            if track and sid:
                self.streams.pop(sid, None)
            if sid and request.method == "DELETE":
                self._forget(sid)

    def _forget(self, sid: str) -> None:
        if entry := self.sessions.pop(sid, None):
            entry[2].cancel()

    def _context(self, rpc: ServerRequestContext[Any, Request]) -> RequestContext:
        """旧协议允许先列目录再打开 GET，通知通道最多保留到会话空闲期结束。"""
        assert rpc.request is not None
        ctx: RequestContext = rpc.request.state.context
        sid = rpc.request.headers.get("mcp-session-id")
        audience = (ctx.actor, ctx.application)
        if rpc.protocol_version not in MODERN_PROTOCOL_VERSIONS and sid:
            self._forget(sid)
            timeout = asyncio.get_running_loop().call_later(1800, self._forget, sid)
            self.sessions[sid] = (audience, rpc.session, timeout)
        return ctx

    async def listen(
        self, rpc: ServerRequestContext[Any, Request], params: mt.SubscriptionsListenRequestParams
    ) -> mt.SubscriptionsListenResult:
        """订阅只在请求流存活期间有效。SDK 负责过滤、确认和标记订阅编号。"""
        ctx = self._context(rpc)
        bus = InMemorySubscriptionBus()
        self.listeners[bus] = (ctx.actor, ctx.application)
        try:
            return await ListenHandler(bus)(rpc, params)
        finally:
            self.listeners.pop(bus, None)

    async def changed(self, affected: Callable[[Audience], bool]) -> None:
        """只提示受影响的连接重新列目录。通知连接关闭不影响已提交的变更。"""
        for bus, audience in list(self.listeners.items()):
            if affected(audience):
                try:
                    await bus.publish(ToolsListChanged())
                except Exception:
                    logger.exception("目录订阅已断开，调用方可重新列目录")
        for sid, audience in list(self.streams.items()):
            entry = self.sessions.get(sid)
            if entry and entry[0] == audience and affected(audience):
                try:
                    await entry[1].send_tool_list_changed()
                except Exception:
                    logger.exception("目录提示发送失败，调用方可重新列目录")

    async def list_tools(
        self, rpc: ServerRequestContext[Any, Request], params: mt.PaginatedRequestParams | None
    ) -> mt.ListToolsResult:
        """重新按当前连接的操作权限过滤，目录不缓存授权。"""
        ctx = self._context(rpc)
        allowed = await self.allowed(ctx) if self.allowed else set()
        return mt.ListToolsResult(
            tools=[
                tool.definition
                for tool in sorted(self.tools.values(), key=lambda item: item.definition.name)
                if tool.operation in allowed
            ]
        )

    async def call_tool(
        self, rpc: ServerRequestContext[Any, Request], params: mt.CallToolRequestParams
    ) -> mt.CallToolResult:
        """当前目录外的名称统一按未知工具处理。目录内的业务拒绝返回结构化结果。"""
        ctx = self._context(rpc)
        tool = self.tools.get(params.name)
        if not tool or not self.allowed or tool.operation not in await self.allowed(ctx):
            raise MCPError(mt.INVALID_PARAMS, "工具不存在。")
        args = params.arguments or {}
        token = current_trace.set(ctx.trace)
        try:
            try:
                validate_input(tool.definition.input_schema, args)
                output = {**await tool.handle(ctx, args), "request": args}
                failed = False
            except DomainError as error:
                output = problem(ctx, error).model_dump(mode="json", exclude_none=True)
                failed = True
            validator = Draft202012Validator(
                tool.definition.output_schema, format_checker=Draft202012Validator.FORMAT_CHECKER
            )
            if not validator.is_valid(output):
                raise ValueError("工具输出不符合契约")
            content = encode(output).decode()
        except Exception:
            logger.exception("工具执行或输出校验失败 %s", params.name)
            output = problem(ctx, DomainError("internal_error")).model_dump(
                mode="json", exclude_none=True
            )
            content = encode(output).decode()
            failed = True
        finally:
            current_trace.reset(token)
        if self.record_call:
            await self.record_call(ctx, params.name, output["code"] if failed else "ok")
        return mt.CallToolResult(
            content=[mt.TextContent(type="text", text=content)],
            structured_content=output,
            is_error=failed,
            meta={"release": output.get("release", ctx.release), "requestId": ctx.trace.request_id},
        )
