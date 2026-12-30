"""从表推断、候选结构和样本预览均为只读请求。"""

from fastapi import APIRouter, Depends, Request

from ..generated import models
from ..infra.idempotency import Data
from ..modules.health import api as health
from .auth import require_web_session

router = APIRouter(prefix="/modeling", dependencies=[Depends(require_web_session)])


@router.post("/link-samples", operation_id="sampleLink")
async def link_samples(request: Request, body: models.LinkSampleRequest) -> Data:
    """只按本单可见的属性和路径取统计。"""
    return await health.sample_link(
        request.app.state.definitions,
        request.app.state.catalog,
        request.state.context,
        body.model_dump(mode="json", by_alias=True, exclude_none=True),
    )


@router.post("/title-preview", operation_id="previewObjectTitle")
async def title_preview(request: Request, body: models.ObjectDraft) -> Data:
    return await health.preview_title(
        request.app.state.objects,
        request.state.context,
        body.model_dump(mode="json", by_alias=True, exclude_none=True),
    )


@router.post("/proposals", operation_id="proposeObjectType")
async def propose(request: Request, body: models.ProposalRequest) -> Data:
    return await health.propose_from_table(
        request.app.state.catalog, request.state.context, body.domainId, body.tableId, body.revision
    )


@router.post("/extension-candidates", operation_id="listExtensionCandidates")
async def candidates(request: Request, body: models.ExtensionRequest) -> Data:
    return await health.extension_candidates(
        request.app.state.catalog,
        request.state.context,
        request.app.state.cursor_keys,
        body.domainId,
        body.main.model_dump(mode="json", exclude_none=True),
        body.revision,
        body.q,
        body.pageSize,
        body.cursor,
    )


@router.post("/previews", operation_id="previewExtensionMatch")
async def preview(request: Request, body: models.MatchRequest) -> Data:
    return await health.preview_match(
        request.app.state.catalog,
        request.state.context,
        body.domainId,
        body.main.model_dump(mode="json", exclude_none=True),
        body.revision,
        body.extension.model_dump(mode="json", exclude_none=True),
        body.extensionRevision,
    )
