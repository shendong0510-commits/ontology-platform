"""统一 REST 的条件请求、原始 JSON 校验、版本头和失败正文。"""

import logging
import re
from collections.abc import Awaitable, Callable
from typing import Any

from fastapi import Request
from fastapi.exception_handlers import http_exception_handler, request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from starlette.datastructures import MutableHeaders
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse, Response
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from ..infra.context import ReadVersion, RequestContext, read_snapshot
from ..infra.errors import CATALOG, DomainError, field_error, problem, validate_input
from ..modules.access import api as access
from ..modules.query import api as query
from .auth import check_write, prepare_web_session

logger = logging.getLogger(__name__)

# 只对有工具语义的已匹配路由计数，名称与 MCP 一致。排除工作台管理请求。
TOOLS = {
    "listCatalogDefinitions": "list_definitions",
    "searchCatalogDefinitions": "search_definitions",
    "getCatalogDefinitions": "get_definitions",
    "describeAction": "describe_action",
    "validateAction": "validate_action",
    "submitAction": "submit_action",
    "checkAction": "check_action",
    "lookupObjects": "lookup_objects",
    "queryObjects": "query_objects",
    "callFunction": "call_function",
    "getMetrics": "get_metrics",
    "getRule": "get_rule",
    "getMeasure": "get_measure",
    "getMeasureV2": "get_measure_v2",
    "getMeasureV3": "get_measure_v3",
    "reviewReferences": "review_references",
    "aggregateObjects": "aggregate_objects",
}


def etag(revision: int) -> str:
    """可编辑资源只接受本平台发出的强校验值。"""
    return f'"r{revision}"'


def if_match(request: Request) -> int:
    """仅缺失返回 428，其余不匹配的值交给条件更新返回当前 ETag。"""
    values = request.headers.getlist("If-Match")
    if not values:
        raise DomainError("precondition_required")
    if len(values) == 1 and re.fullmatch(r'"r(0|[1-9][0-9]{0,18})"', values[0]):
        revision = int(values[0][2:-1])
        if revision < 2**63:
            return revision
    return -1


def raw_body(schema: dict[str, Any]) -> Callable[[Request], Awaitable[None]]:
    """挂为路由依赖，在生成的请求模型补默认值前校验 JSON。"""

    async def check(request: Request) -> None:
        try:
            body = await request.json()
        except ValueError as exc:
            raise DomainError("invalid_input", fields=[field_error([], "请提供 JSON。")]) from exc
        validate_input(schema, body)

    return check


def failure(request: Request, error: DomainError) -> JSONResponse:
    """版本和请求编号由外层统一补齐。"""
    request.state.problem_code = error.code
    result = problem(request.state.context, error)
    headers = {}
    if error.revision is not None:
        headers["ETag"] = etag(error.revision)
    if error.code in {"rate_limited", "data_not_ready"}:
        headers["Retry-After"] = str(error.retry_after)
    return JSONResponse(
        result.model_dump(mode="json", exclude_none=True),
        status_code=result.status,
        media_type="application/problem+json",
        headers=headers,
    )


async def invalid_request(request: Request, exc: Exception) -> Response:
    """框架参数错误也不暴露入参原文。"""
    assert isinstance(exc, RequestValidationError)
    if not hasattr(request.state, "context"):
        return await request_validation_exception_handler(request, exc)
    locations = [tuple(e["loc"]) for e in exc.errors()]
    operation = getattr(request.scope.get("route"), "operation_id", "")
    if (
        operation in {"createDefinitionDraft", "saveDefinitionDraft"}
        and isinstance(exc.body, dict)
        and exc.body.get("kind") == "objectType"
    ):
        # 新建与替换的联合类型层数不同。只保留对象分支及正文之外的参数错误。
        paths = [
            ("body", *loc[len(prefix) :])
            for loc in locations
            for prefix in (("body", "ObjectDraft"), ("body", "DefinitionDraft", "ObjectDraft"))
            if loc[: len(prefix)] == prefix
        ]
        if paths:
            locations = [loc for loc in locations if loc[:1] != ("body",)] + paths
    fields = [field_error(loc[1:], "请检查此项。") for loc in locations]
    return failure(request, DomainError("invalid_input", fields=fields))


async def http_error(request: Request, exc: Exception) -> Response:
    """将框架的未知地址、错误方法和解析失败映射到公共错误。"""
    assert isinstance(exc, HTTPException)
    if not hasattr(request.state, "context"):
        return await http_exception_handler(request, exc)
    code = next((k for k, v in CATALOG.items() if v["status"] == exc.status_code), "invalid_input")
    response = failure(request, DomainError(code))
    if exc.headers:
        response.headers.update(exc.headers)
    return response


class RestProtocol:
    """快照事务在进入处理函数之前结束，响应取模块最终写回的版本。"""

    def __init__(self, app: ASGIApp, access: ReadVersion, release: ReadVersion) -> None:
        self.app = app
        self.access = access
        self.release = release

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not scope["path"].startswith(
            ("/api/", "/.well-known/oauth-protected-resource/")
        ):
            await self.app(scope, receive, send)
            return
        request = Request(scope)
        ctx = RequestContext(request.state.trace, clock=request.app.state.clock)
        request.state.context = ctx
        started = False

        async def respond(message: Message) -> None:
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
                if ctx.application is not None:
                    operation = getattr(scope.get("route"), "operation_id", "")
                    if tool := TOOLS.get(operation):
                        result = getattr(request.state, "problem_code", "ok")
                        await query.record_call(request.app.state.database, ctx, tool, result)
                headers = MutableHeaders(scope=message)
                headers["X-Release"] = str(ctx.release)
                headers["X-Authz-Generation"] = str(ctx.authz_generation)
                if message["status"] == 401:
                    provider = request.app.state.provider
                    headers["WWW-Authenticate"] = (
                        f'Bearer resource_metadata="{provider.config.metadata_url("api/v1")}"'
                        if provider
                        else "Bearer"
                    )
                if scope["path"].startswith(
                    (
                        "/api/v1/definitions",
                        "/api/v1/catalog/",
                        "/api/v1/objects/",
                        "/api/v1/actions/",
                        "/api/v1/action-operations",
                        "/api/v1/notifications",
                        "/api/v1/functions/",
                        "/api/v1/receipts/",
                        "/api/v1/references/",
                        "/api/v1/modeling/title-preview",
                        "/api/v1/consumers",
                        "/api/v1/usage",
                        "/api/v1/changes",
                        "/api/v1/tasks",
                        "/api/v1/releases",
                        "/api/v1/checks/",
                        "/api/v1/health/",
                    )
                ):
                    headers["Cache-Control"] = "no-store"
                if scope["path"] == "/api/v1/session":
                    headers["Cache-Control"] = "no-store"
                    headers["Referrer-Policy"] = "no-referrer"
            await send(message)

        try:
            # 存活检查只探测进程。库的可用性由依赖检查单独报告。
            if scope["path"].startswith("/api/") and scope["path"] != "/api/v1/health":
                if "authorization" in request.headers:
                    read = await access.bearer(
                        request.app.state.provider,
                        request.headers.getlist("authorization"),
                        "api/v1",
                        int(ctx.clock().timestamp()),
                        request.app.state.resolve_application,
                    )
                else:
                    prepare_web_session(request, ctx)
                    read = self.access
                await read_snapshot(request.app.state.database, ctx, read, self.release)
                check_write(request, ctx)
                if ctx.last_seen:
                    await access.touch(request.app.state.database, ctx)
            await self.app(scope, receive, respond)
        except Exception as exc:
            if started:
                raise
            if isinstance(exc, access.Denied):
                await exc.record(request.app.state.database, ctx)
            if isinstance(exc, DomainError) and exc.code in CATALOG:
                error = exc
            else:
                logger.exception("处理请求失败")
                error = DomainError("internal_error")
            await failure(request, error)(scope, receive, respond)
