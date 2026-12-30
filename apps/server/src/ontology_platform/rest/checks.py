"""工作台检查、复查和提醒管理。存活探针单独提供。"""

from uuid import UUID

from fastapi import APIRouter, Depends, Request
from starlette.responses import JSONResponse

from ..generated import models
from ..infra.idempotency import Data
from ..modules.health import api as health
from ..modules.release import api as release
from .auth import require_web_session
from .protocol import if_match
from .writes import idempotency_key, revision_response, write_response

router = APIRouter(dependencies=[Depends(require_web_session)])


@router.post("/health/reruns", operation_id="rerunHealthChecks")
async def rerun(request: Request, change: UUID | None = None) -> JSONResponse:
    engine, ctx = request.app.state.database, request.state.context
    key = idempotency_key(request)
    functions = request.app.state.functions.check_function
    if change:
        result = await release.start_draft_check(
            engine,
            ctx,
            key,
            change,
            if_match(request),
            functions,
            commits=request.app.state.objects.commits,
        )
    else:
        result = await health.rerun_published(engine, ctx, key, functions)
    return write_response(result)


@router.get("/checks/runs/{id}", operation_id="getCheckRun")
async def get_run(
    request: Request, id: UUID, pageSize: int | None = None, cursor: str | None = None
) -> Data:
    return await health.report(
        request.app.state.definitions, request.state.context, run=id, size=pageSize, cursor=cursor
    )


@router.get("/health/findings", operation_id="listHealthFindings")
async def list_findings(
    request: Request,
    change: UUID | None = None,
    domainId: UUID | None = None,
    definitionId: UUID | None = None,
    severity: models.FindingSeverity | None = None,
    includeSnoozed: bool = False,
    pageSize: int | None = None,
    cursor: str | None = None,
) -> Data:
    return await health.report(
        request.app.state.definitions,
        request.state.context,
        change=change,
        domain=domainId,
        definition=definitionId,
        severity=severity.value if severity else None,
        include_snoozed=includeSnoozed,
        size=pageSize,
        cursor=cursor,
    )


@router.post("/health/findings/{key}/snooze", operation_id="snoozeFinding")
async def snooze(request: Request, key: UUID, body: models.SnoozeRequest) -> JSONResponse:
    result = await health.set_snooze(
        request.app.state.definitions,
        request.state.context,
        idempotency_key(request),
        key,
        reason=body.reason,
        until=body.until,
    )
    return revision_response(result)


@router.delete("/health/findings/{key}/snooze", operation_id="unsnoozeFinding")
async def unsnooze(request: Request, key: UUID) -> JSONResponse:
    return write_response(
        await health.set_snooze(
            request.app.state.definitions,
            request.state.context,
            idempotency_key(request),
            key,
            cancel_revision=if_match(request),
        )
    )
