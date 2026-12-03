"""提供资源清理建议和暂存接口。"""

from typing import Any, Literal

from fastapi import APIRouter, Request
from pydantic import Field
from starlette.responses import JSONResponse

from server.kernel import AuthContext, DomainError, OntologyService
from server.kernel.governance.cleanup import REASONS, cleanup_suggestions, stage_cleanup
from server.kernel.ontology.models import StrictModel
from server.kernel.storage.read_limits import DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE

from .contracts import BaseRequest
from .pagination import page
from .routing import register
from .support import body, call, integer, queries


class CleanupSelection(StrictModel):
    rid: str = Field(min_length=1, max_length=150)
    action: Literal["deprecate", "delete"]


class CleanupRequest(BaseRequest):
    summary: str = Field(default="暂存本体清理建议", min_length=1, max_length=500)
    items: list[CleanupSelection] = Field(min_length=1, max_length=500)


def install(router: APIRouter) -> None:
    @register(
        router,
        "GET",
        "/cleanup/suggestions",
        "cleanup_suggestions",
        "models:read",
    )
    async def suggestions(request: Request, profileId: str) -> JSONResponse:
        """查看当前定义可执行的清理建议，可按需包含保留项"""
        params = queries(request, {"reason", "includeRetained", "pageSize", "cursor"})
        reason = params.get("reason")
        if reason is not None and reason not in REASONS:
            raise DomainError("SCHEMA_INVALID", "清理旗标无效")
        include_retained = params.get("includeRetained", "false")
        if include_retained not in {"true", "false"}:
            raise DomainError("SCHEMA_INVALID", "includeRetained 必须为 true 或 false")
        size = integer(
            params.get("pageSize"), default=DEFAULT_PAGE_SIZE, minimum=1, maximum=MAX_PAGE_SIZE
        )

        def action(service: OntologyService, ctx: AuthContext) -> dict[str, Any]:
            items = cleanup_suggestions(service, ctx, include_retained=include_retained == "true")
            if reason:
                items = [i for i in items if any(r["code"] == reason for r in i["reasons"])]
            return page(
                service,
                ctx,
                items,
                operation="models:read",
                scope="cleanup",
                parameters={"reason": reason or "", "includeRetained": include_retained},
                size=size,
                cursor=params.get("cursor"),
            )

        return await call(request, profileId, "models:read", action)

    @register(
        router,
        "POST",
        "/cleanup/stage",
        "cleanup_stage",
        "models:propose",
        model=CleanupRequest,
        idempotent=True,
        status=201,
    )
    async def stage(request: Request, profileId: str) -> JSONResponse:
        """将选中的建议原子地暂存为一个新草稿"""
        data = body(request, CleanupRequest)
        return await call(
            request,
            profileId,
            "models:propose",
            lambda s, c: stage_cleanup(s, c, data),
            payload=data,
            idempotent=True,
            status=201,
        )
