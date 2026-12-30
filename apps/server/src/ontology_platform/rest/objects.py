"""候选和对象集只接收契约字段，读取来源与调用身份由服务端确定。"""

from typing import Any

from fastapi import APIRouter, Request
from pydantic import BaseModel
from starlette.responses import JSONResponse

from ..generated import models
from ..infra.errors import DomainError
from ..infra.idempotency import Data

router = APIRouter(prefix="/objects")


def _matches(raw: Any, parsed: Any) -> bool:
    """避免模型把布尔值当成整数主键，或把显式空值当成省略。"""
    if raw is None or (isinstance(raw, str) and "\x00" in raw):
        return False
    if isinstance(raw, dict):
        return (
            isinstance(parsed, dict)
            and raw.keys() == parsed.keys()
            and all(_matches(value, parsed[k]) for k, value in raw.items())
        )
    if isinstance(raw, list):
        return (
            isinstance(parsed, list)
            and len(raw) == len(parsed)
            and all(_matches(a, b) for a, b in zip(raw, parsed, strict=True))
        )
    return isinstance(raw, bool) == isinstance(parsed, bool) and raw == parsed


async def read_body(request: Request, body: BaseModel) -> Data:
    if not request.state.context.actor:
        raise DomainError("unauthenticated")
    raw: Data = await request.json()
    if not _matches(raw, body.model_dump(mode="json", by_alias=True, exclude_unset=True)):
        raise DomainError("invalid_input")
    return raw


@router.post("/lookup", operation_id="lookupObjects")
async def lookup(request: Request, body: models.ObjectLookup) -> JSONResponse:
    ctx = request.state.context
    result = await request.app.state.objects.lookup(ctx, await read_body(request, body))
    ctx.release = result["release"]
    return JSONResponse(result)


@router.post("/query", operation_id="queryObjects")
async def query(request: Request, body: models.ObjectQuery) -> JSONResponse:
    ctx = request.state.context
    result = await request.app.state.objects.query(ctx, await read_body(request, body))
    ctx.release = result["release"]
    return JSONResponse(result)


@router.post("/aggregate", operation_id="aggregateObjects")
async def aggregate(request: Request, body: models.ObjectAggregate) -> JSONResponse:
    ctx = request.state.context
    result = await request.app.state.objects.aggregate(ctx, await read_body(request, body))
    ctx.release = result["release"]
    return JSONResponse(result)


@router.post("/counts", operation_id="countObjects")
async def counts(request: Request, body: models.ObjectCountRequest) -> JSONResponse:
    args = await read_body(request, body)
    counts = await request.app.state.objects.counts(request.state.context, args["objectTypes"])
    return JSONResponse({"items": [{"objectType": k, "count": v} for k, v in counts.items()]})
