"""在统一应用中接入 Streamable HTTP 并检查消息边界。"""

import json
import sqlite3
import time
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack, asynccontextmanager, nullcontext
from typing import Any

import anyio
from fastapi import FastAPI, Request
from mcp import types
from mcp.server.auth.middleware.bearer_auth import AuthenticatedUser
from mcp.server.auth.provider import AccessToken
from mcp.server.context import ServerRequestContext
from mcp.server.lowlevel import Server
from mcp.server.transport_security import TransportSecuritySettings
from mcp.shared.exceptions import MCPError
from starlette.concurrency import run_in_threadpool
from starlette.responses import Response
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from server.agent.tracing import mcp_result, mcp_span
from server.api.error_recovery import error_payload
from server.api.security import error_response
from server.api.support import credential
from server.api.transactions import execute
from server.kernel import AuthContext, DomainError, EntryPoint, OntologyService, ProfileManager
from server.kernel.storage.normalization import MAX_BYTES, normalize, parse_json
from server.kernel.storage.profile_store import current_documents
from server.mcp.capabilities import FUNCTION_TOOL_PREFIX, MCP_TOOL_TIMEOUT_SECONDS

from .function_tools import OPERATIONS, function_tools, run_function_tool
from .settings import model_enabled
from .tools import CONSUME, MODEL, available, invoke, parse_arguments, reject_claims

MAX_CONCURRENT = 16
READ_TIMEOUT = 10
CALL_TIMEOUT = MCP_TOOL_TIMEOUT_SECONDS


def connection(request: Request, manager: ProfileManager) -> tuple[OntologyService, AuthContext]:
    secret = credential(request)
    values = request.headers.getlist("x-profile-id")
    if len(values) != 1 or not values[0]:
        raise DomainError("SCHEMA_INVALID", "MCP 需用 X-Profile-Id 选择令牌所属档案")
    return (
        OntologyService(manager.open(values[0]), entry=EntryPoint.MCP),
        AuthContext(secret, request.state.request_id),
    )


def check_role(service: OntologyService, ctx: AuthContext, surface: str) -> dict[str, Any]:
    info = service.whoami(ctx)
    expected = "consumer" if surface == "consume" else "modelerMcp"
    if info["role"] != expected:
        raise DomainError("MCP_ROLE_FORBIDDEN", "此 MCP 入口仅接受 " + expected + " 令牌", 403)
    if surface == "model" and not model_enabled(service.store):
        raise DomainError(
            "MCP_MODEL_DISABLED",
            "建模 MCP 默认关闭；本机所有者运行 "
            ".venv/Scripts/python.exe -B -m server.mcp.owner <profile> --model on "
            "[--data-root <档案根目录>] 后开启，HTTP 无法开启",
            403,
        )
    return info


class Ingress:
    def __init__(self, app: ASGIApp, manager: ProfileManager, surface: str) -> None:
        self.app, self.manager, self.surface = app, manager, surface
        self.active = 0

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        request = Request(scope, receive)
        request_id = request.state.request_id
        admitted = False
        started = False

        async def capture(message: Message) -> None:
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        try:
            if self.active >= MAX_CONCURRENT:
                raise DomainError("MCP_BUSY", "MCP 并发已达上限，请稍后重试", 429)
            self.active += 1
            admitted = True
            if request.query_params:
                raise DomainError("SCHEMA_INVALID", "MCP 入口不接受查询参数")
            for name in (
                "host",
                "origin",
                "authorization",
                "x-profile-id",
                "content-type",
                "mcp-session-id",
                "mcp-protocol-version",
                "content-length",
            ):
                if len(request.headers.getlist(name)) > 1:
                    raise DomainError("SCHEMA_INVALID", "MCP 请求含重复的安全相关标头", 400)
            server = scope.get("server")
            if server is None:
                raise DomainError("MCP_HOST_INVALID", "无法确认本机服务地址", 421)
            port = server[1]
            hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
            if request.headers.get("host", "") not in hosts:
                raise DomainError("MCP_HOST_INVALID", "Host 必须为本机服务地址和实际端口", 421)
            if "origin" in request.headers and request.headers["origin"] not in {
                "http://" + host for host in hosts
            }:
                raise DomainError("MCP_ORIGIN_INVALID", "Origin 不属于此本机服务", 403)
            service, ctx = await run_in_threadpool(connection, request, self.manager)
            info = await run_in_threadpool(check_role, service, ctx, self.surface)
            # Give the SDK a stable credential identity, so sessions cannot be borrowed by
            # another token or profile even when the human actor happens to be the same.
            scope["user"] = AuthenticatedUser(
                AccessToken(
                    token=info["token_id"],
                    client_id=info["profileId"] + ":" + info["token_id"],
                    scopes=info["operations"],
                    subject=info["actor_id"],
                )
            )
            if request.method == "GET":
                response = Response(
                    status_code=405,
                    headers={"Allow": "POST, DELETE"},
                )
                await response(scope, receive, capture)
                return
            if request.headers.get("content-encoding", "identity") != "identity":
                raise DomainError("CONTENT_ENCODING_UNSUPPORTED", "不接受压缩请求体", 415)
            if (
                request.method == "POST"
                and request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
                != "application/json"
            ):
                raise DomainError(
                    "CONTENT_TYPE_UNSUPPORTED", "MCP POST 仅接受 application/json", 415
                )
            length = request.headers.get("content-length")
            if length is not None:
                try:
                    size = int(length)
                except ValueError as exc:
                    raise DomainError("SCHEMA_INVALID", "Content-Length 无效", 400) from exc
                if size < 0:
                    raise DomainError("SCHEMA_INVALID", "Content-Length 无效", 400)
                if size > MAX_BYTES:
                    raise DomainError("BODY_TOO_LARGE", "MCP 请求体超过 2 MB", 413)
            with anyio.fail_after(READ_TIMEOUT):
                chunks = []
                actual_size = 0
                async for chunk in request.stream():
                    actual_size += len(chunk)
                    if actual_size > MAX_BYTES:
                        raise DomainError("BODY_TOO_LARGE", "MCP 请求体超过 2 MB", 413)
                    chunks.append(chunk)
                raw = b"".join(chunks)
            if request.method == "DELETE" and raw:
                raise DomainError("SCHEMA_INVALID", "MCP DELETE 不接受请求体", 400)
            # Reject dangerous control fields without ever treating strings as instructions.
            # Malformed JSON remains the SDK's JSON-RPC parse/invalid-request error.
            if request.method == "POST":
                try:
                    value = parse_json(raw.decode("utf-8"))
                except (DomainError, UnicodeError):
                    pass
                else:
                    if isinstance(value, dict):
                        reject_claims({k: v for k, v in value.items() if k != "params"})
                        params = value.get("params")
                        if isinstance(params, dict):
                            reject_claims(
                                {
                                    k: v
                                    for k, v in params.items()
                                    if k != "arguments" or value.get("method") != "tools/call"
                                }
                            )
            delivered = False

            async def replay() -> Message:
                nonlocal delivered
                if not delivered:
                    delivered = True
                    return {"type": "http.request", "body": raw, "more_body": False}
                return await receive()

            with anyio.fail_after(CALL_TIMEOUT + 5):
                await self.app(scope, replay, capture)
        except TimeoutError:
            if not started:
                await error_response(DomainError("MCP_TIMEOUT", "MCP 请求超时", 408), request_id)(
                    scope, receive, capture
                )
        except DomainError as exc:
            if not started:
                response = error_response(exc, request_id)
                if exc.status == 401:
                    response.headers["WWW-Authenticate"] = "Bearer"
                await response(scope, receive, capture)
        finally:
            if admitted:
                self.active -= 1


def make_server(manager: ProfileManager, surface: str) -> Server[None]:
    specs = {spec.name: spec for spec in (CONSUME if surface == "consume" else MODEL)}

    async def list_tools(
        context: ServerRequestContext[None],
        params: types.PaginatedRequestParams | None,
    ) -> types.ListToolsResult:
        if context.request is None:
            raise MCPError(-32600, "缺少 HTTP 请求上下文")
        service, ctx = connection(context.request, manager)
        await run_in_threadpool(check_role, service, ctx, surface)
        items = await run_in_threadpool(available, service, ctx, surface)
        return types.ListToolsResult(tools=[spec.contract() for spec in items])

    async def call_tool(
        context: ServerRequestContext[None],
        params: types.CallToolRequestParams,
    ) -> types.CallToolResult:
        spec = specs.get(params.name)
        dynamic = surface == "consume" and params.name.startswith(FUNCTION_TOOL_PREFIX)
        if spec is None and not dynamic:
            raise MCPError(-32602, "此服务器没有该工具")
        if context.request is None:
            raise MCPError(-32600, "缺少 HTTP 请求上下文")
        service, ctx = connection(context.request, manager)

        def perform() -> dict[str, Any]:
            deadline = time.monotonic() + CALL_TIMEOUT

            def dispatch(db: sqlite3.Connection) -> tuple[dict[str, Any], DomainError | None]:
                refusal: DomainError | None = None
                result: dict[str, Any] = {}
                info = check_role(service, ctx, surface)
                if spec is None:
                    documents = current_documents(db)
                    tool = function_tools(
                        info["operations"],
                        info.get("scope") or {},
                        documents,
                    ).get(params.name)
                    if tool is None:
                        raise DomainError(
                            "TOOL_DEFINITION_STALE", "工具已变，请重新获取工具列表", 409
                        )
                    principal = service.authorize(ctx, "functions:run")
                    operations = OPERATIONS

                    def action() -> dict[str, Any]:
                        assert tool is not None
                        return run_function_tool(
                            service,
                            ctx,
                            db,
                            principal,
                            tool,
                            params.arguments or {},
                            documents,
                        )
                else:
                    operations = spec.operations
                    args = parse_arguments(spec, params.arguments or {})

                    def dispatch_static() -> dict[str, Any]:
                        assert spec is not None
                        return invoke(service, ctx, spec.name, args)

                    action = dispatch_static
                for operation in operations:
                    service.authorize(ctx, operation)
                try:
                    result = execute(
                        service,
                        ctx,
                        sorted(operations)[0],
                        action,
                    )
                except DomainError as exc:
                    # Preserve the shared service's invalid/stale draft and report, just
                    # like REST. Timeout below still rolls back the entire transaction.
                    refusal = exc
                if time.monotonic() > deadline:
                    # Deadline refusal escapes the outer transaction, rolling back any work.
                    raise DomainError("MCP_TIMEOUT", "工具处理超时，事务已回滚", 408)
                service.whoami(ctx)
                return result, refusal

            result, refusal = service.store.request_transaction(
                dispatch, read_first=spec is None or not spec.writes_work
            )
            if refusal:
                raise refusal
            return {**result, "requestId": ctx.request_id}

        with (
            mcp_span(
                params.name,
                context.request.headers,
                service.store.profile_id,
                ctx.token,
                ctx.request_id,
            )
            if surface == "consume"
            else nullcontext(None) as span
        ):
            try:
                value = await run_in_threadpool(perform)
                is_error = False
            except DomainError as exc:
                value = error_payload(
                    exc, ctx.request_id, tool_writes=bool(spec and spec.writes_work)
                )
                is_error = True
            if span is not None:
                mcp_result(span, value)
        value = normalize(value, metadata_aliases=False, preserve_text=True)
        return types.CallToolResult(
            content=[
                types.TextContent(
                    type="text",
                    text=json.dumps(
                        value,
                        ensure_ascii=False,
                        sort_keys=True,
                        separators=(",", ":"),
                        allow_nan=False,
                    ),
                )
            ],
            structured_content=value,
            is_error=is_error,
        )

    return Server[None](
        "ontology-" + surface,
        version="0.5.1",
        description="Ontology Platform 本机"
        + ("消费" if surface == "consume" else "建模")
        + "工具",
        on_list_tools=list_tools,
        on_call_tool=call_tool,
        get_tool_input_schema=lambda name: specs[name].input_schema() if name in specs else None,
    )


class DelegatedResponse(Response):
    def __init__(self, app: ASGIApp) -> None:
        super().__init__()
        self.delegate = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        await self.delegate(scope, receive, send)


def install_mcp(app: FastAPI, manager: ProfileManager) -> None:
    children = []
    for surface in ("consume", "model"):
        path = "/mcp/" + surface
        sdk = make_server(manager, surface)
        child = sdk.streamable_http_app(
            streamable_http_path=path,
            json_response=True,
            max_request_body_size=MAX_BYTES,
            session_idle_timeout=300,
            max_sessions=64,
            transport_security=TransportSecuritySettings(
                allowed_hosts=["127.0.0.1:*", "localhost:*"],
                allowed_origins=["http://127.0.0.1:*", "http://localhost:*"],
            ),
        )
        children.append(child)
        ingress = Ingress(child, manager, surface)

        def endpoint_for(boundary: Ingress) -> Any:
            async def endpoint(request: Request) -> Response:
                return DelegatedResponse(boundary)

            return endpoint

        for method in ("GET", "POST", "DELETE"):
            app.add_api_route(
                path,
                endpoint_for(ingress),
                methods=[method],
                operation_id=f"mcp_{surface}_{method.lower()}",
                summary="MCP Streamable HTTP："
                + ("消费" if surface == "consume" else "建模（默认关闭）"),
                openapi_extra={
                    "x-permission": "consumer" if surface == "consume" else "modelerMcp",
                },
            )
    original = app.router.lifespan_context

    @asynccontextmanager
    async def lifespan(application: FastAPI) -> AsyncIterator[None]:
        async with AsyncExitStack() as stack:
            await stack.enter_async_context(original(application))
            for child in children:
                await stack.enter_async_context(child.router.lifespan_context(child))
            yield

    app.router.lifespan_context = lifespan
