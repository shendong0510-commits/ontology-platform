"""将结构化聚合请求交给档案读取服务。"""

from fastapi import APIRouter, Request
from starlette.responses import JSONResponse

from server.api.aggregation_contracts import TimedAggregateQuery

from .routing import register
from .support import body, call, queries


def install(router: APIRouter) -> None:
    @register(
        router,
        "POST",
        "/objects/{type}/aggregate",
        "object_aggregate",
        "instances:read",
        model=TimedAggregateQuery,
        read_only=True,
    )
    async def aggregate(request: Request, profileId: str, type: str) -> JSONResponse:
        queries(request, set())
        data = body(request, TimedAggregateQuery)
        cutoff = data.pop("knownAt", None)
        return await call(
            request,
            profileId,
            "instances:read",
            lambda service, ctx: service.aggregate_instances(ctx, type, data, known_at=cutoff),
        )
