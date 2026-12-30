"""网页改动单管理接口，选择和恢复均按地址中的目标读取。"""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Path, Request
from starlette.responses import JSONResponse

from ..generated import models
from ..modules.release import api as release
from .auth import require_web_session
from .protocol import etag, if_match
from .writes import idempotency_key, revision_response, write_response

router = APIRouter(dependencies=[Depends(require_web_session)])


@router.get("/changes", operation_id="listChanges")
async def list_changes(
    request: Request,
    mine: bool = False,
    awaitingMe: bool = False,
    status: models.ChangeStatus | None = None,
    mainDomainId: UUID | None = None,
    q: str = "",
    pageSize: int | None = None,
    cursor: str | None = None,
) -> JSONResponse:
    """按本人、状态、主域和标题搜索，原条件续读下一页。"""
    return JSONResponse(
        await release.list_changes(
            request.app.state.database,
            request.state.context,
            request.app.state.cursor_keys,
            mine=mine,
            awaiting_me=awaitingMe,
            status=status.value if status else None,
            domain=mainDomainId,
            q=q,
            size=pageSize,
            cursor=cursor,
        )
    )


@router.post("/changes", operation_id="createChange")
async def create_change(request: Request, body: models.CreateChange) -> JSONResponse:
    """创建一张独立的改动单。"""
    return revision_response(
        await release.create_change(
            request.app.state.database,
            request.state.context,
            idempotency_key(request),
            body.model_dump(mode="json", exclude_unset=True),
        )
    )


@router.post("/changes/working-draft", operation_id="getOrCreateWorkingDraft")
async def working_draft(request: Request, body: models.WorkingDraftRequest) -> JSONResponse:
    """用户开始建模时，取回本人在目标分组的工作草稿。"""
    return revision_response(
        await release.create_change(
            request.app.state.database,
            request.state.context,
            idempotency_key(request),
            body.model_dump(mode="json"),
            working=True,
        )
    )


@router.get("/changes/summary", operation_id="getChangeSummary")
async def change_summary(request: Request) -> JSONResponse:
    """按当前身份计数，任务数和待审单数分别计算。"""
    return JSONResponse(
        await release.change_summary(request.app.state.database, request.state.context)
    )


@router.get("/changes/{id:uuid}", operation_id="getChange")
async def get_change(request: Request, id: UUID) -> JSONResponse:
    """重新核对可见性和操作资格，返回整单条件写入所需的强 ETag。"""
    data = await release.get_change(request.app.state.database, request.state.context, id)
    return JSONResponse(data, headers={"ETag": etag(data["revision"])})


@router.patch("/changes/{id:uuid}", operation_id="updateChange")
async def update_change(request: Request, id: UUID, body: models.UpdateChange) -> JSONResponse:
    """只改显式提交的标题或说明。"""
    return revision_response(
        await release.update_change(
            request.app.state.database,
            request.state.context,
            idempotency_key(request),
            id,
            "edit",
            if_match(request),
            body.model_dump(mode="json", exclude_unset=True),
        )
    )


@router.get("/changes/{id}/transfer-candidates", operation_id="listTransferCandidates")
async def transfer_candidates(
    request: Request, id: UUID, q: str = "", pageSize: int | None = None, cursor: str | None = None
) -> JSONResponse:
    """按当前改动单查询接手人。"""
    return JSONResponse(
        await release.transfer_candidates(
            request.app.state.database,
            request.state.context,
            request.app.state.cursor_keys,
            id,
            q=q,
            size=pageSize,
            cursor=cursor,
        )
    )


@router.post("/changes/{id}/transfer", operation_id="transferChange")
async def transfer_change(request: Request, id: UUID, body: models.TransferChange) -> JSONResponse:
    """按成员标识转交，不按显示名选择作者。"""
    return revision_response(
        await release.update_change(
            request.app.state.database,
            request.state.context,
            idempotency_key(request),
            id,
            "transfer",
            if_match(request),
            body.model_dump(mode="json"),
        )
    )


@router.post("/changes/{id}/abandon", operation_id="abandonChange")
async def abandon_change(request: Request, id: UUID) -> JSONResponse:
    """放弃指定修订的改动单。"""
    return revision_response(
        await release.update_change(
            request.app.state.database,
            request.state.context,
            idempotency_key(request),
            id,
            "abandon",
            if_match(request),
            {},
        )
    )


@router.post("/changes/{id}/checks", operation_id="startChangeCheck")
async def start_check(request: Request, id: UUID) -> JSONResponse:
    """按整单修订开始检查，运行状态由检查接口提供。"""
    return revision_response(
        await release.start_change_check(
            request.app.state.database,
            request.state.context,
            idempotency_key(request),
            id,
            if_match(request),
            functions=request.app.state.functions.check_function,
            commits=request.app.state.objects.commits,
        )
    )


@router.post("/changes/{id}/submit", operation_id="submitChange")
async def submit(request: Request, id: UUID, body: models.SubmitChange) -> JSONResponse:
    """提交指定运行，冻结前在单据锁内重建检查输入。"""
    return revision_response(
        await release.submit_change(
            request.app.state.database,
            request.state.context,
            idempotency_key(request),
            id,
            if_match(request),
            body.runId,
            direct_reason=body.directReason or "",
            action_data=request.app.state.action_data_summary,
            functions=request.app.state.functions.check_function,
        )
    )


@router.post("/changes/{id}/reopen", operation_id="reopenChange")
async def reopen(request: Request, id: UUID) -> JSONResponse:
    """重开为草稿，撤销原版待审任务。"""
    return revision_response(
        await release.update_change(
            request.app.state.database,
            request.state.context,
            idempotency_key(request),
            id,
            "reopen",
            if_match(request),
            {},
        )
    )


@router.get("/changes/{id}/impact", operation_id="getChangeImpact")
async def change_impact(request: Request, id: UUID) -> JSONResponse:
    """读取草稿当前修订下可见的影响。"""
    return JSONResponse(
        await release.get_impact(
            request.app.state.database,
            request.state.context,
            id,
            usage=request.app.state.usage_reader,
        )
    )


@router.get("/changes/{id}/submissions/{version}", operation_id="getChangeSubmission")
async def submission(request: Request, id: UUID, version: int) -> JSONResponse:
    """读取指定版本冻结的差异、影响、任务及意见。"""
    return JSONResponse(
        await release.get_submission(
            request.app.state.database,
            request.state.context,
            id,
            version,
            usage=request.app.state.usage_reader,
        )
    )


@router.get("/changes/{id}/tasks", operation_id="listChangeTasks")
async def tasks(request: Request, id: UUID, version: int | None = None) -> JSONResponse:
    """单独刷新指定送审版的审批任务和当前操作资格。"""
    return JSONResponse(
        await release.get_submission(
            request.app.state.database, request.state.context, id, version, tasks_only=True
        )
    )


@router.get("/tasks", operation_id="listPendingReviews")
async def pending_reviews(
    request: Request, pageSize: int | None = None, cursor: str | None = None
) -> JSONResponse:
    """只取当前有权处理的待办。"""
    return JSONResponse(
        await release.pending_reviews(
            request.app.state.database,
            request.state.context,
            request.app.state.cursor_keys,
            size=pageSize,
            cursor=cursor,
        )
    )


@router.post("/tasks/{id}/approve", operation_id="approveTask")
async def approve(
    request: Request, id: UUID, body: models.ApproveTask | None = None
) -> JSONResponse:
    """任务标识绑定送审版，锁内核对当前负责人及可见性。"""
    return write_response(
        await release.decide_task(
            request.app.state.database,
            request.state.context,
            idempotency_key(request),
            id,
            "approve",
            (body.comment or "") if body else "",
        )
    )


@router.post("/tasks/{id}/reject", operation_id="rejectTask")
async def reject(request: Request, id: UUID, body: models.RejectTask) -> JSONResponse:
    """驳回并向作者保留意见。"""
    return write_response(
        await release.decide_task(
            request.app.state.database,
            request.state.context,
            idempotency_key(request),
            id,
            "reject",
            body.comment,
        )
    )


@router.post("/changes/{id}/publish", operation_id="publishChange")
async def publish(request: Request, id: UUID, body: models.PublishChange) -> JSONResponse:
    """仅发布当前修订。回执中的运行编号指向实际采用的检查。"""
    return revision_response(
        await release.publish_change(
            request.app.state.database,
            request.state.context,
            idempotency_key(request),
            id,
            if_match(request),
            body.runId,
            functions=request.app.state.functions.check_function,
            action_data=request.app.state.action_data_summary,
            commits=request.app.state.objects.commits,
        )
    )


@router.get("/releases", operation_id="listReleases")
async def releases(
    request: Request,
    functionId: UUID | None = None,
    pageSize: int | None = None,
    cursor: str | None = None,
) -> JSONResponse:
    """按发布号从新到旧读取当前有权查看的记录。"""
    return JSONResponse(
        await release.list_releases(
            request.app.state.database,
            request.state.context,
            request.app.state.cursor_keys,
            function_id=functionId,
            size=pageSize,
            cursor=cursor,
        )
    )


@router.get("/releases/{release}", operation_id="getRelease")
async def release_detail(
    request: Request, number: Annotated[int, Path(alias="release", ge=1)]
) -> JSONResponse:
    """按发布号恢复证据和相对上一版的可见差异。"""
    return JSONResponse(
        await release.get_release(
            request.app.state.database,
            request.state.context,
            number,
            usage=request.app.state.usage_reader,
        )
    )


@router.post("/changes/{id}/rebase", operation_id="rebaseChange")
async def rebase_change(request: Request, id: UUID) -> JSONResponse:
    """无冲突时推进整单修订，其余返回批次入口。"""
    return revision_response(
        await release.rebase_change(
            request.app.state.database,
            request.state.context,
            idempotency_key(request),
            id,
            if_match(request),
        )
    )


@router.get("/changes/{id}/merges/{batch}", operation_id="getMergeBatch")
async def get_merge_batch(request: Request, id: UUID, batch: UUID) -> JSONResponse:
    """批次修订独立于整单修订。"""
    data = await release.get_merge(request.app.state.database, request.state.context, id, batch)
    return JSONResponse(data, headers={"ETag": etag(data["revision"])})


@router.put(
    "/changes/{id}/merges/{batch}/conflicts/{conflictId}", operation_id="resolveMergeConflict"
)
async def resolve_merge_conflict(
    request: Request, id: UUID, batch: UUID, conflictId: UUID, body: models.MergeChoice
) -> JSONResponse:
    """字段路径随请求体传入，不由路由切分。"""
    return revision_response(
        await release.update_merge(
            request.app.state.database,
            request.state.context,
            idempotency_key(request),
            id,
            batch,
            if_match(request),
            conflict_id=conflictId,
            choice=body.model_dump(mode="json", exclude_unset=True),
        )
    )


@router.post("/changes/{id}/merges/{batch}/complete", operation_id="completeMerge")
async def complete_merge(request: Request, id: UUID, batch: UUID) -> JSONResponse:
    """按已确认的批次修订完成合并，回执带新的整单修订。"""
    return revision_response(
        await release.update_merge(
            request.app.state.database,
            request.state.context,
            idempotency_key(request),
            id,
            batch,
            if_match(request),
        )
    )


@router.post("/releases/{release}/rollback", operation_id="rollbackRelease")
async def rollback_release(
    request: Request, number: Annotated[int, Path(alias="release", ge=1)]
) -> JSONResponse:
    """创建可重新送审的反向单。"""
    return revision_response(
        await release.rollback_release(
            request.app.state.database, request.state.context, idempotency_key(request), number
        )
    )
