"""工作台登记与试算。已发布的函数可由工作台和已授权的读取连接调用。"""

from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request
from starlette.responses import JSONResponse

from ..generated import models
from ..infra.errors import DomainError
from ..modules.logic import api as logic
from .auth import require_web_session
from .definitions import reading
from .objects import read_body

router = APIRouter()
workbench = APIRouter(dependencies=[Depends(require_web_session)])


@workbench.get("/function-repository", operation_id="listFunctionRepository")
async def entries(
    request: Request, pageSize: int | None = None, cursor: str | None = None
) -> JSONResponse:
    service: logic.Registration = request.app.state.functions
    return JSONResponse(
        await service.entries(
            request.app.state.definitions, request.state.context, pageSize, cursor
        )
    )


@workbench.post("/function-repository/preview", operation_id="previewFunction")
async def preview(request: Request, body: models.FunctionSelection) -> JSONResponse:
    service: logic.Registration = request.app.state.functions
    return JSONResponse(
        await service.preview(
            request.app.state.definitions,
            request.state.context,
            body.change,
            body.package.root,
            body.version.root,
            body.entry.root,
            body.stableId,
        )
    )


@workbench.get("/functions/{id}/source", operation_id="getFunctionSource")
async def source(
    request: Request,
    id: UUID,
    manifest: str = Query(pattern="^[0-9a-f]{64}$"),
    entry: str = Query(pattern="^[A-Za-z_][A-Za-z0-9_]{0,99}$"),
    change: UUID | None = None,
    release: int | None = None,
) -> JSONResponse:
    service: logic.Registration = request.app.state.functions
    ctx = reading(request, change, release)
    return JSONResponse(
        await service.source(request.app.state.definitions, ctx, id, change, manifest, entry),
        headers={"Cache-Control": "private, no-store"},
    )


@workbench.post("/functions/{id}/trial-runs", operation_id="trialFunction")
async def trial(
    request: Request, id: UUID, body: models.FunctionTrial | models.QueryTrial
) -> JSONResponse:
    service: logic.Execution = request.app.state.execution
    if isinstance(body, models.QueryTrial) or body.root.samples is None:
        args = await read_body(request, body)
    else:
        # 手填样例中可以用 null 明确表示空值，其余请求仍按读取契约严格核对。
        args = await request.json()
        if (
            args.keys() not in ({"change", "samples"}, {"release", "samples"})
            or ("change" in args and body.root.change is None)
            or ("release" in args and type(args["release"]) is not int)
        ):
            raise DomainError("invalid_input")
    return JSONResponse(await service.trial(request.state.context, id, args))


router.include_router(workbench)


@router.post("/functions/call", operation_id="callFunction")
async def call(request: Request, body: models.FunctionCall) -> JSONResponse:
    service: logic.Execution = request.app.state.execution
    ctx = request.state.context
    result = await service.call(ctx, await read_body(request, body))
    ctx.release = result["release"]
    return JSONResponse(result)


@router.post("/functions/metrics", operation_id="getMetrics")
async def metrics(request: Request, body: models.CandidateMetricsRequest) -> JSONResponse:
    service: logic.Execution = request.app.state.execution
    ctx = request.state.context
    result = await service.metrics(ctx, await read_body(request, body))
    ctx.release = result["release"]
    return JSONResponse(result)


@router.post("/functions/rule", operation_id="getRule")
async def get_rule(request: Request, body: models.RuleRequest) -> JSONResponse:
    service: logic.Execution = request.app.state.execution
    return JSONResponse(await service.rule(request.state.context, await read_body(request, body)))
