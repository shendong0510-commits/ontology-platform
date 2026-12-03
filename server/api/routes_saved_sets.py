"""管理用户自己的保存集合及其查询。"""

from typing import Any

from fastapi import APIRouter, Request
from starlette.responses import JSONResponse

from server.api.saved_set_contracts import SaveObjectSet
from server.kernel import AuthContext, OntologyService
from server.kernel.storage.read_limits import DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE

from .pagination import page
from .routing import register
from .support import body, call, integer, queries

OPERATION = "instances:read"


def saved_set_page(
    service: OntologyService, ctx: AuthContext, page_size: int, cursor: str | None
) -> dict[str, Any]:
    return page(
        service,
        ctx,
        service.saved_object_sets(ctx),
        operation=OPERATION,
        scope="saved-object-sets",
        parameters={},
        size=page_size,
        cursor=cursor,
    )


def install(router: APIRouter) -> None:
    @register(
        router,
        "POST",
        "/saved-object-sets",
        "saved_object_set_create",
        OPERATION,
        model=SaveObjectSet,
        status=201,
        idempotent=True,
    )
    async def create(request: Request, profileId: str) -> JSONResponse:
        """保存本人查询定义与显示配置"""
        spec = body(request, SaveObjectSet)
        return await call(
            request,
            profileId,
            OPERATION,
            lambda s, c: s.save_object_set(c, spec),
            payload=spec,
            status=201,
            idempotent=True,
        )

    @register(router, "GET", "/saved-object-sets", "saved_object_sets", OPERATION)
    async def list_saved(request: Request, profileId: str) -> JSONResponse:
        """分页查看本人保存的集合"""
        params = queries(request, {"pageSize", "cursor"})
        size = integer(
            params.get("pageSize"), default=DEFAULT_PAGE_SIZE, minimum=1, maximum=MAX_PAGE_SIZE
        )
        return await call(
            request,
            profileId,
            OPERATION,
            lambda s, c: saved_set_page(s, c, size, params.get("cursor")),
        )

    @register(
        router,
        "GET",
        "/saved-object-sets/{id}",
        "saved_object_set",
        OPERATION,
    )
    async def detail(request: Request, profileId: str, id: str) -> JSONResponse:
        """按当前权限读取本人集合定义及依赖变化"""
        queries(request, set())
        return await call(request, profileId, OPERATION, lambda s, c: s.saved_object_set(c, id))

    @register(
        router,
        "DELETE",
        "/saved-object-sets/{id}",
        "saved_object_set_delete",
        OPERATION,
        idempotent=True,
    )
    async def delete(request: Request, profileId: str, id: str) -> JSONResponse:
        """删除本人保存的集合定义"""
        return await call(
            request, profileId, OPERATION, lambda s, c: s.delete_object_set(c, id), idempotent=True
        )
