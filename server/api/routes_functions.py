"""提供函数运行和可信实现目录接口。"""

from fastapi import APIRouter, Request
from starlette.responses import JSONResponse

from server.api.function_contracts import FunctionRunInput

from .routing import register
from .support import body, call, queries


def install(router: APIRouter) -> None:
    @register(
        router,
        "GET",
        "/functions/trusted-implementations",
        "trusted_implementations",
        "models:read",
        read_only=True,
    )
    async def trusted_implementations(request: Request, profileId: str) -> JSONResponse:
        """列出本机已登记的实现版本、摘要、签名和受控读取声明"""
        queries(request, set())
        return await call(
            request, profileId, "models:read", lambda s, c: s.trusted_implementations(c)
        )

    @register(
        router,
        "POST",
        "/functions/{apiName}/run",
        "function_run",
        "functions:run",
        model=FunctionRunInput,
        read_only=True,
    )
    async def run_function(request: Request, profileId: str, apiName: str) -> JSONResponse:
        """按精确实现版本读取获准对象及关系并运行只读函数"""
        queries(request, set())
        data = body(request, FunctionRunInput, metadata_aliases=False)
        return await call(
            request, profileId, "functions:run", lambda s, c: s.run_function(c, apiName, data)
        )
