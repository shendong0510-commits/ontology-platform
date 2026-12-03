"""为人工构建或刷新索引提交准备和发布事务。"""

from typing import Literal

from fastapi import APIRouter, Request
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse

from server.kernel import AuthContext, ProfileManager
from server.kernel.binding.materialization import MaterializationService

from .contracts import EmptyRequest
from .routing import register
from .support import body, credential, queries


async def _call(
    request: Request, profile_id: str, target: str, operation: Literal["status", "build", "refresh"]
) -> JSONResponse:
    ctx = AuthContext(credential(request), request.state.request_id)
    manager: ProfileManager = request.app.state.profile_manager

    def perform() -> JSONResponse:
        service = MaterializationService(manager.open(profile_id))
        action = {"status": service.status, "build": service.build, "refresh": service.refresh}[
            operation
        ]
        data, version = action(ctx, target)
        return JSONResponse(
            {
                "data": data,
                "readContext": {"profileId": profile_id, "ontologyVersion": version},
                "warnings": [],
                "requestId": ctx.request_id,
            }
        )

    return await run_in_threadpool(perform)


def install(router: APIRouter) -> None:
    @register(
        router,
        "GET",
        "/read-models/{target}",
        "read_model_status",
        "models:read",
    )
    async def read_model_status(request: Request, profileId: str, target: str) -> JSONResponse:
        """获取当前物化对象或关系的构建状态"""
        queries(request, set())
        return await _call(request, profileId, target, "status")

    @register(
        router,
        "POST",
        "/read-models/{target}/build",
        "read_model_build",
        "models:validate",
        model=EmptyRequest,
    )
    async def read_model_build(request: Request, profileId: str, target: str) -> JSONResponse:
        """按已合并挂接首次构建对象读模型"""
        body(request, EmptyRequest)
        return await _call(request, profileId, target, "build")

    @register(
        router,
        "POST",
        "/read-models/{target}/refresh",
        "read_model_refresh",
        "models:validate",
        model=EmptyRequest,
    )
    async def read_model_refresh(request: Request, profileId: str, target: str) -> JSONResponse:
        """复核来源并一次发布受影响的对象和关系读模型"""
        body(request, EmptyRequest)
        return await _call(request, profileId, target, "refresh")
