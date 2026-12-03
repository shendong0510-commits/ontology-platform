"""按类型接口查询可见的实现对象。"""

from fastapi import APIRouter, Request
from starlette.responses import JSONResponse

from server.kernel import DomainError

from .contracts import SearchRequest
from .routing import register
from .support import body, call, queries


def install(router: APIRouter) -> None:
    @register(
        router,
        "GET",
        "/metadata/interfaces/{apiName}",
        "interface_metadata",
        "metadata:read",
    )
    async def interface_metadata(request: Request, profileId: str, apiName: str) -> JSONResponse:
        """接口当前定义、有效槽位和获准实施类型"""
        queries(request, set())
        return await call(
            request, profileId, "metadata:read", lambda s, c: s.interface_metadata(c, apiName)
        )

    @register(
        router,
        "POST",
        "/interfaces/{type}/search",
        "interface_search",
        "instances:read",
        model=SearchRequest,
        read_only=True,
    )
    async def interface_search(request: Request, profileId: str, type: str) -> JSONResponse:
        """查询多个具体实施类型组成的完整接口集合"""
        queries(request, set())
        try:
            data = body(request, SearchRequest)
        except DomainError as exc:
            if exc.code == "SAFE_INTEGER":
                raise DomainError("QUERY_VALUE_TYPE", "查询值超出安全整数范围") from exc
            raise
        return await call(
            request, profileId, "instances:read", lambda s, c: s.interface_instances(c, type, data)
        )
