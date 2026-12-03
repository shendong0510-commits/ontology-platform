"""提供历史定义的恢复预览和改动单接口。"""

from fastapi import APIRouter, Request
from pydantic import Field
from starlette.responses import JSONResponse

from server.kernel.ontology.models import StrictModel
from server.kernel.storage.normalization import MAX_SAFE_INTEGER

from .routing import register
from .support import body, call, integer, queries


class HistorySelection(StrictModel):
    rid: str = Field(min_length=1, max_length=200)
    version: int = Field(ge=1, le=MAX_SAFE_INTEGER)


class RestoreSelections(StrictModel):
    selections: list[HistorySelection] = Field(min_length=1, max_length=500)


class RestoreConfirmation(StrictModel):
    base_version: int = Field(ge=0, le=MAX_SAFE_INTEGER)
    previewHash: str = Field(pattern=r"^[0-9a-f]{64}$")


class RestoreDraftRequest(RestoreConfirmation, RestoreSelections):
    pass


def install(router: APIRouter) -> None:
    @register(
        router,
        "POST",
        "/history/restore/preview",
        "history_restore_preview",
        "models:read",
        model=RestoreSelections,
    )
    async def preview(request: Request, profileId: str) -> JSONResponse:
        """比较当前与选定资源版本，运行现行校验，返回预览摘要"""
        data = body(request, RestoreSelections)
        return await call(
            request, profileId, "models:read", lambda s, c: s.preview_restore(c, data["selections"])
        )

    @register(
        router,
        "POST",
        "/history/restore",
        "history_restore_batch",
        "models:propose",
        model=RestoreDraftRequest,
        status=201,
        idempotent=True,
    )
    async def restore(request: Request, profileId: str) -> JSONResponse:
        """从多项已预览的历史选择创建一个新改动单"""
        data = body(request, RestoreDraftRequest)
        return await call(
            request,
            profileId,
            "models:propose",
            lambda s, c: s.create_restore(c, data),
            payload=data,
            status=201,
            idempotent=True,
        )

    @register(
        router,
        "POST",
        "/history/{rid}/{version}/restore",
        "history_restore",
        "models:propose",
        model=RestoreConfirmation,
        status=201,
        idempotent=True,
    )
    async def restore_one(request: Request, profileId: str, rid: str, version: str) -> JSONResponse:
        """从单项已预览的历史选择创建一个新改动单"""
        data = body(request, RestoreConfirmation)
        data["selections"] = [{"rid": rid, "version": integer(version, minimum=1)}]
        return await call(
            request,
            profileId,
            "models:propose",
            lambda s, c: s.create_restore(c, data),
            payload=data,
            status=201,
            idempotent=True,
        )

    @register(
        router,
        "GET",
        "/history/commits/{version}/revert/preview",
        "history_commit_revert_preview",
        "models:read",
        read_only=True,
    )
    async def preview_revert(request: Request, profileId: str, version: str) -> JSONResponse:
        """按字段比较提交前、提交后和当前定义，预览整次撤销"""
        queries(request, set())
        number = integer(version, minimum=1)
        return await call(
            request, profileId, "models:read", lambda s, c: s.preview_revert(c, number)
        )

    @register(
        router,
        "POST",
        "/history/commits/{version}/revert",
        "history_commit_revert",
        "models:propose",
        model=RestoreConfirmation,
        status=201,
        idempotent=True,
    )
    async def revert(request: Request, profileId: str, version: str) -> JSONResponse:
        """从已预览且无冲突的提交反向差异创建新改动单"""
        number = integer(version, minimum=1)
        data = body(request, RestoreConfirmation)
        return await call(
            request,
            profileId,
            "models:propose",
            lambda s, c: s.create_restore(c, data, revert_commit=number),
            payload=data,
            status=201,
            idempotent=True,
        )
