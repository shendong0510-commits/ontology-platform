"""将结构化聚合请求交给档案读取服务。"""

from fastapi import APIRouter, Request
from starlette.responses import JSONResponse

from server.api.aggregation_contracts import AggregateQuery

from .routing import register
from .support import body, call, queries


def install(router: APIRouter) -> None:
    @register(
        router,
        "POST",
        "/objects/{type}/aggregate",
        "object_aggregate",
        "instances:read",
        model=AggregateQuery,
        read_only=True,
    )
    async def aggregate(request: Request, profileId: str, type: str) -> JSONResponse:
        queries(request, set())
        data = body(request, AggregateQuery)
        return await call(
            request,
            profileId,
            "instances:read",
            lambda service, ctx: service.aggregate_instances(ctx, type, data),
        )
