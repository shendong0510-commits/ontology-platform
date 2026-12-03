"""提供未发布本体候选的只读预览接口。"""

from collections.abc import Callable
from typing import Any

from fastapi import APIRouter, Request
from pydantic import Field
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse

from server.api.aggregation_contracts import AggregateQuery
from server.kernel import AuthContext
from server.kernel.governance.candidate_preview import CandidatePreviewService
from server.kernel.ontology.models import StrictModel
from server.kernel.storage.normalization import normalize

from .contracts import SearchRequest
from .routing import register
from .support import body, credential, integer, queries

ROOT = "/changesets/{identity}/preview"


class CandidateSearchRequest(StrictModel):
    revision: int = Field(ge=1)
    query: SearchRequest = Field(default_factory=SearchRequest)


class CandidateObjectRequest(CandidateSearchRequest):
    key: str = Field(max_length=4096)


class CandidateNeighborsRequest(CandidateObjectRequest):
    depth: int = Field(default=1, ge=1, le=2)


class CandidateAggregateRequest(StrictModel):
    revision: int = Field(ge=1)
    query: AggregateQuery


async def readonly_call(
    request: Request,
    profile: str,
    action: Callable[[CandidatePreviewService, AuthContext], dict[str, Any]],
) -> JSONResponse:
    ctx = AuthContext(credential(request), request.state.request_id)

    def perform() -> dict[str, Any]:
        service = CandidatePreviewService(
            request.app.state.profile_manager.open(profile), initialize_schema=False
        )
        data = normalize(action(service, ctx), metadata_aliases=False)
        context = data["readContext"]
        warnings = (
            [{"code": "SOURCE_TIME_UNKNOWN", "message": "来源数据时点未知"}]
            if context.get("asOfBasis") == "unknown"
            else []
        )
        return {
            "data": data,
            "readContext": context,
            "warnings": warnings,
            "requestId": request.state.request_id,
        }

    return JSONResponse(await run_in_threadpool(perform))


def install(router: APIRouter) -> None:
    @register(router, "GET", ROOT, "candidate_preview", "models:read", read_only=True)
    async def overview(request: Request, profileId: str, identity: str) -> JSONResponse:
        """检查未合并候选并取得临时资源视图；不会暂存、校验落库或执行"""
        params = queries(request, {"revision"})
        revision = integer(params.get("revision"), minimum=1)
        return await readonly_call(
            request, profileId, lambda s, c: s.candidate_preview(c, identity, revision)
        )

    @register(
        router,
        "GET",
        ROOT + "/dependents/{rid}",
        "candidate_dependents",
        "models:read",
        read_only=True,
    )
    async def dependents(request: Request, profileId: str, identity: str, rid: str) -> JSONResponse:
        """查看指定改动单修订中直接引用该资源的定义"""
        params = queries(request, {"revision"})
        revision = integer(params.get("revision"), minimum=1)
        return await readonly_call(
            request, profileId, lambda s, c: s.candidate_dependents(c, identity, revision, rid)
        )

    @register(
        router,
        "POST",
        ROOT + "/objects/{type}/search",
        "candidate_search",
        "models:read",
        model=CandidateSearchRequest,
        read_only=True,
    )
    async def search(request: Request, profileId: str, identity: str, type: str) -> JSONResponse:
        data = body(request, CandidateSearchRequest)
        return await readonly_call(
            request,
            profileId,
            lambda s, c: s.candidate_instances(
                c, identity, data["revision"], type, data["query"], kind="search"
            ),
        )

    @register(
        router,
        "POST",
        ROOT + "/objects/{type}/read",
        "candidate_object",
        "models:read",
        model=CandidateObjectRequest,
        read_only=True,
    )
    async def one(request: Request, profileId: str, identity: str, type: str) -> JSONResponse:
        data = body(request, CandidateObjectRequest)
        return await readonly_call(
            request,
            profileId,
            lambda s, c: s.candidate_instances(
                c, identity, data["revision"], type, data["query"], kind="one", key=data["key"]
            ),
        )

    @register(
        router,
        "POST",
        ROOT + "/objects/{type}/links/{side}",
        "candidate_traverse",
        "models:read",
        model=CandidateObjectRequest,
        read_only=True,
    )
    async def links(
        request: Request, profileId: str, identity: str, type: str, side: str
    ) -> JSONResponse:
        data = body(request, CandidateObjectRequest)
        return await readonly_call(
            request,
            profileId,
            lambda s, c: s.candidate_instances(
                c,
                identity,
                data["revision"],
                type,
                data["query"],
                kind="links",
                key=data["key"],
                side=side,
            ),
        )

    @register(
        router,
        "POST",
        ROOT + "/objects/{type}/neighbors",
        "candidate_neighbors",
        "models:read",
        model=CandidateNeighborsRequest,
        read_only=True,
    )
    async def neighbors(request: Request, profileId: str, identity: str, type: str) -> JSONResponse:
        data = body(request, CandidateNeighborsRequest)
        return await readonly_call(
            request,
            profileId,
            lambda s, c: s.candidate_instances(
                c,
                identity,
                data["revision"],
                type,
                data["query"],
                kind="neighbors",
                key=data["key"],
                depth=data["depth"],
            ),
        )

    @register(
        router,
        "POST",
        ROOT + "/objects/{type}/aggregate",
        "candidate_aggregate",
        "models:read",
        model=CandidateAggregateRequest,
        read_only=True,
    )
    async def aggregate(request: Request, profileId: str, identity: str, type: str) -> JSONResponse:
        data = body(request, CandidateAggregateRequest)
        return await readonly_call(
            request,
            profileId,
            lambda s, c: s.candidate_instances(
                c, identity, data["revision"], type, data["query"], kind="aggregate"
            ),
        )
