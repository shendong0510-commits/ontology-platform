"""查证某次读取、重读原页、按当前信息复核引用。"""

from uuid import UUID

from fastapi import APIRouter, Path, Request
from starlette.responses import JSONResponse

from ..generated import models
from ..modules.query import api as query
from .objects import read_body

router = APIRouter()


@router.get("/receipts/{id}", operation_id="getReadReceipt")
async def get_receipt(request: Request, id: UUID) -> JSONResponse:
    ctx = request.state.context
    result = await query.describe(request.app.state.objects, ctx, id)
    ctx.release = result["release"]
    return JSONResponse(result)


@router.post("/receipts/{id}/pages/{page}/reread", operation_id="rereadPage")
async def reread_page(request: Request, id: UUID, page: int = Path(ge=1)) -> JSONResponse:
    ctx = request.state.context
    result = await query.reread(request.app.state.objects, ctx, id, page)
    ctx.release = result["release"]
    return JSONResponse(result)


@router.post("/references/review", operation_id="reviewReferences")
async def review(request: Request, body: models.ReviewReferences) -> JSONResponse:
    result = await request.app.state.reviews.review(
        request.state.context, await read_body(request, body)
    )
    return JSONResponse(result)
