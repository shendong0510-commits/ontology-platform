"""提供档案索引设置、同步状态和对象库导出的人工操作接口。"""

from typing import Annotated, Literal

from fastapi import APIRouter, Request
from pydantic import Field
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse

from server.kernel import AuthContext, DomainError
from server.kernel.binding.index_sync import IndexSync
from server.kernel.ontology.models import StrictModel
from server.kernel.storage.profile_store import head_version
from server.kernel.storage.read_limits import DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE

from .contracts import IndexCounts
from .routes_actions import command_key
from .routing import register
from .support import body, call, credential, integer, queries


class IndexSettings(StrictModel):
    enabled: bool
    intervalSeconds: int = Field(ge=30)
    paused: bool


class IndexErrorInfo(StrictModel):
    code: str
    message: str


class IndexStatusItem(StrictModel):
    target: str
    kind: Literal["objectType", "linkType"]
    state: str
    sourceObservedAt: str | None = None
    sourceVersion: str | None = None
    indexedSourceVersion: str | None = None
    indexVersion: str | None = None
    indexedAt: str | None = None
    durationMs: int | None = None
    method: Literal["full", "incremental"] | None = None
    rowCount: int | None = None
    changes: IndexCounts | None = None
    lagSeconds: int | None = None
    nextScheduledAt: str | None = None
    lastError: IndexErrorInfo | None = None


class IndexStatusPage(StrictModel):
    items: list[IndexStatusItem]
    total: int
    pageSize: int
    nextCursor: str | None


class ObjectExportInput(StrictModel):
    objectTypes: list[Annotated[str, Field(pattern=r"^[A-Z][A-Za-z0-9]{0,99}$")]] = Field(
        min_length=1, max_length=128
    )


async def _export(
    request: Request, profile: str, names: list[str] | None, identity: str | None, status: int = 200
) -> JSONResponse:
    from server.kernel.objects.object_export import ObjectExports

    ctx = AuthContext(credential(request), request.state.request_id)
    key = command_key(request) if request.method != "GET" else ""
    manager = request.app.state.profile_manager

    def perform() -> JSONResponse:
        store = manager.open(profile)
        service = ObjectExports(store)
        if names is not None:
            data = service.create(ctx, names, key)
        elif identity is not None:
            data = service.delete(ctx, identity, key)
        else:
            data = service.listing(ctx)
        with store.read() as db:
            version = head_version(db)
        return JSONResponse(
            {
                "data": data,
                "warnings": [],
                "requestId": ctx.request_id,
                "readContext": {"profileId": profile, "ontologyVersion": version},
            },
            status_code=status,
        )

    try:
        return await run_in_threadpool(perform)
    except OSError:
        raise DomainError(
            "EXPORT_WRITE_FAILED", "导出文件操作失败，请检查文件占用及磁盘空间", 409
        ) from None


def install(router: APIRouter) -> None:
    @register(router, "GET", "/sync/settings", "index_settings", "profiles:configure")
    async def settings(request: Request, profileId: str) -> JSONResponse:
        """读取本档案的自动索引设置"""
        queries(request, set())
        return await call(
            request,
            profileId,
            "profiles:configure",
            lambda s, c: IndexSync(s.store).configuration(c),
        )

    @register(
        router,
        "PUT",
        "/sync/settings",
        "index_configure",
        "profiles:configure",
        model=IndexSettings,
    )
    async def configure(request: Request, profileId: str) -> JSONResponse:
        """设置自动索引开关、暂停和最短间隔"""
        config = body(request, IndexSettings)
        return await call(
            request,
            profileId,
            "profiles:configure",
            lambda s, c: IndexSync(s.store).configure(c, config),
        )

    @register(router, "GET", "/sync/status", "index_status", "assets:read")
    async def status(request: Request, profileId: str) -> JSONResponse:
        """分页查看各类型的来源观察与索引进度"""
        params = queries(request, {"pageSize", "cursor", "state"})
        size = integer(
            params.get("pageSize"), default=DEFAULT_PAGE_SIZE, minimum=1, maximum=MAX_PAGE_SIZE
        )
        return await call(
            request,
            profileId,
            "assets:read",
            lambda s, c: IndexSync(s.store).statuses(
                c, size, params.get("cursor"), params.get("state")
            ),
        )

    @register(
        router,
        "POST",
        "/sync/exports",
        "index_export_create",
        "assets:read",
        model=ObjectExportInput,
        status=201,
        idempotent="required",
    )
    async def create(request: Request, profileId: str) -> JSONResponse:
        """将有效对象导出为新 DuckDB 文件"""
        return await _export(
            request, profileId, body(request, ObjectExportInput)["objectTypes"], None, 201
        )

    @register(router, "GET", "/sync/exports", "index_exports", "assets:read")
    async def listing(request: Request, profileId: str) -> JSONResponse:
        """列出档案已完成的导出"""
        queries(request, set())
        return await _export(request, profileId, None, None)

    @register(
        router,
        "DELETE",
        "/sync/exports/{identity}",
        "index_export_delete",
        "assets:read",
        idempotent="required",
    )
    async def delete(request: Request, profileId: str, identity: str) -> JSONResponse:
        """按导出编号删除文件"""
        return await _export(request, profileId, None, identity)
