"""试运行、行动记录和收件箱仅限工作台。候选、预检、提交与查证也对获准的应用开放。"""

from datetime import datetime
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Request
from starlette.responses import JSONResponse

from ..generated import models
from ..infra.errors import DomainError
from ..infra.idempotency import Data
from ..modules.actions import api as actions
from .auth import require_web_session
from .writes import idempotency_key, write_response

router = APIRouter()
workspace = APIRouter(dependencies=[Depends(require_web_session)])


async def published_request(request: Request) -> Data:
    """保留参数原值。只有参数值可以显式置空，不能把布尔值转成整数。"""
    if not request.state.context.actor:
        raise DomainError("unauthenticated")
    raw: Data = await request.json()
    if any(v is None for v in raw.values()) or (
        any(type(raw[k]) is not int for k in ("release", "pageSize") if k in raw)
        or isinstance(raw.get("from"), bool)
    ):
        raise DomainError("invalid_input")
    return raw


@router.post("/actions/describe", operation_id="describeAction")
async def describe(request: Request, body: models.ActionDescriptionInput) -> JSONResponse:
    ctx = request.state.context
    result = await request.app.state.action_validation.describe(
        ctx, await published_request(request)
    )
    ctx.release = result["release"]
    return JSONResponse(result)


@router.post("/actions/validate", operation_id="validateAction")
async def validate(request: Request, body: models.ActionValidationInput) -> JSONResponse:
    ctx = request.state.context
    result = await request.app.state.action_validation.validate(
        ctx, await published_request(request)
    )
    ctx.release = result["release"]
    return JSONResponse(result)


@router.post("/actions/candidates", operation_id="listActionCandidates")
async def candidates(request: Request, body: models.ActionCandidatePageInput) -> JSONResponse:
    ctx = request.state.context
    result = await request.app.state.action_validation.candidates(
        ctx, await published_request(request)
    )
    ctx.release = result["release"]
    return JSONResponse(result)


@router.post("/actions/validate-batch", operation_id="validateActions")
async def validate_batch(request: Request, body: models.ActionBatchValidationInput) -> JSONResponse:
    ctx = request.state.context
    result = await request.app.state.action_validation.validate_batch(
        ctx, await published_request(request)
    )
    ctx.release = result["release"]
    return JSONResponse(result)


@router.post("/actions/submit", operation_id="submitAction")
async def submit(
    request: Request, body: models.ActionSubmissionInput, key: str = Depends(idempotency_key)
) -> JSONResponse:
    return write_response(
        await request.app.state.action_submissions.submit(
            request.state.context, await published_request(request), key
        )
    )


@router.post("/actions/check", operation_id="checkAction")
async def check(request: Request, body: models.ActionCheckInput) -> JSONResponse:
    return JSONResponse(
        await request.app.state.action_submissions.check(
            request.state.context, await published_request(request)
        )
    )


@router.post(
    "/action-types/{id}/trial-runs",
    operation_id="runActionTrial",
    dependencies=[Depends(require_web_session)],
)
async def trial(request: Request, id: UUID, body: models.ActionTrialInput) -> JSONResponse:
    """保留原始标量，禁止把布尔强转成整数或把空值当成未填写。"""
    raw = await request.json()
    if any(v is None for v in raw.values()) or (
        "changeRevision" in raw and type(raw["changeRevision"]) is not int
    ):
        raise DomainError("invalid_input")
    return JSONResponse(
        await actions.run_trial(
            request.app.state.definitions,
            request.state.context,
            id,
            raw,
            request.app.state.action_reader,
        )
    )


@workspace.get("/action-operations", operation_id="listActionOperations")
async def records(
    request: Request,
    start: datetime | None = None,
    end: datetime | None = None,
    action: str | None = None,
    object: str | None = None,
    actor: str | None = None,
    source: Literal["browse", "api", "agent"] | None = None,
    status: Literal["applied", "invalid"] | None = None,
    pageSize: int | None = None,
    cursor: str | None = None,
) -> JSONResponse:
    fields = {
        "start": start,
        "end": end,
        "action": action,
        "object": object,
        "actor": actor,
        "source": source,
        "status": status,
    }
    filters = {k: v for k, v in fields.items() if v is not None and v != ""}
    return JSONResponse(
        await request.app.state.action_history.records(
            request.state.context, filters, pageSize, cursor
        )
    )


@workspace.get("/action-operations/{id}", operation_id="getActionOperation")
async def receipt(request: Request, id: UUID) -> JSONResponse:
    return JSONResponse(await request.app.state.action_history.detail(request.state.context, id))


@workspace.post(
    "/action-operations/{id}/notifications/redeliver", operation_id="redeliverActionNotifications"
)
async def redeliver(
    request: Request, id: UUID, key: str = Depends(idempotency_key)
) -> JSONResponse:
    return write_response(
        await request.app.state.action_history.update(request.state.context, key, operation=id)
    )


@workspace.get("/notifications", operation_id="listNotifications")
async def notifications(
    request: Request, pageSize: int | None = None, cursor: str | None = None
) -> JSONResponse:
    return JSONResponse(
        await request.app.state.action_history.messages(request.state.context, pageSize, cursor)
    )


@workspace.post("/notifications/read-all", operation_id="readAllNotifications")
async def read_all(request: Request, key: str = Depends(idempotency_key)) -> JSONResponse:
    return write_response(await request.app.state.action_history.update(request.state.context, key))


@workspace.post("/notifications/{id}/read", operation_id="readNotification")
async def read_message(
    request: Request, id: UUID, key: str = Depends(idempotency_key)
) -> JSONResponse:
    return write_response(
        await request.app.state.action_history.update(request.state.context, key, message=id)
    )


router.include_router(workspace)
