"""接收行动参数、预览、请求、审批及执行命令。"""

from typing import Any, Literal

from fastapi import APIRouter, Request
from pydantic import Field
from starlette.responses import JSONResponse

from server.kernel.actions.action_execution import ActionExecution
from server.kernel.actions.action_requests import ActionRequests
from server.kernel.ontology.models import StrictModel
from server.kernel.storage.errors import DomainError
from server.kernel.storage.read_limits import DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE

from .routing import register
from .support import body, call, integer, queries


class ActionInput(StrictModel):
    parameters: dict[str, Any]


class ActionDecisionInput(StrictModel):
    digest: str = Field(pattern=r"^[0-9a-f]{64}$")


class ActionSubmission(ActionDecisionInput):
    previewId: str = Field(min_length=1, max_length=100)


def command_key(request: Request) -> str:
    keys = request.headers.getlist("idempotency-key")
    if len(keys) != 1:
        raise DomainError("IDEMPOTENCY_KEY_REQUIRED", "请提供一个 Idempotency-Key 请求头")
    return keys[0]


class ActionReview(StrictModel):
    decision: Literal["approve", "reject"]
    digest: str = Field(pattern=r"^[0-9a-f]{64}$")
    comment: str = Field(default="", max_length=2000)


def install(router: APIRouter) -> None:
    @register(
        router,
        "POST",
        "/actions/{type}/validate",
        "action_validate",
        "actions:validate",
        model=ActionInput,
    )
    async def validate(request: Request, profileId: str, type: str) -> JSONResponse:
        """校验行动参数、目标与提交条件"""
        params = body(request, ActionInput, metadata_aliases=False)["parameters"]
        return await call(
            request,
            profileId,
            "actions:validate",
            lambda s, c: ActionRequests(s).preview(c, type, params, save=False),
        )

    @register(
        router,
        "POST",
        "/actions/{type}/preview",
        "action_preview",
        "actions:preview",
        model=ActionInput,
    )
    async def preview(request: Request, profileId: str, type: str) -> JSONResponse:
        """预览对象、属性及关系变化并绑定本次输入"""
        params = body(request, ActionInput, metadata_aliases=False)["parameters"]
        return await call(
            request,
            profileId,
            "actions:preview",
            lambda s, c: ActionRequests(s).preview(c, type, params, save=True),
        )

    @register(
        router,
        "POST",
        "/actions/{type}/proposals",
        "action_propose",
        "actions:propose",
        model=ActionSubmission,
        status=201,
    )
    async def submit(request: Request, profileId: str, type: str) -> JSONResponse:
        """用本人预览提交一次行动请求"""
        spec = body(request, ActionSubmission)
        return await call(
            request,
            profileId,
            "actions:propose",
            lambda s, c: ActionRequests(s).submit(c, type, spec),
            status=201,
        )

    @register(router, "GET", "/action-proposals", "action_proposals", "actions:read")
    async def proposals(request: Request, profileId: str) -> JSONResponse:
        """分页查看有权访问的行动请求"""
        params = queries(request, {"pageSize", "cursor"})
        size = integer(
            params.get("pageSize"), default=DEFAULT_PAGE_SIZE, minimum=1, maximum=MAX_PAGE_SIZE
        )
        return await call(
            request,
            profileId,
            "actions:read",
            lambda s, c: ActionRequests(s).listing(c, size, params.get("cursor")),
        )

    @register(
        router,
        "GET",
        "/action-proposals/{identity}",
        "action_proposal",
        "actions:read",
    )
    async def detail(request: Request, profileId: str, identity: str) -> JSONResponse:
        """读取请求并核对目标和定义的当前版本"""
        queries(request, set())
        return await call(
            request, profileId, "actions:read", lambda s, c: ActionRequests(s).detail(c, identity)
        )

    @register(
        router,
        "POST",
        "/action-proposals/{identity}/review",
        "action_review",
        "actions:approve",
        model=ActionReview,
    )
    async def review(request: Request, profileId: str, identity: str) -> JSONResponse:
        """独立审批一次行动请求"""
        spec = body(request, ActionReview)
        return await call(
            request,
            profileId,
            "actions:approve",
            lambda s, c: ActionRequests(s).review(c, identity, spec),
        )

    @register(
        router,
        "POST",
        "/action-proposals/{identity}/execute",
        "action_execute",
        "actions:execute",
        model=ActionDecisionInput,
    )
    async def execute(request: Request, profileId: str, identity: str) -> JSONResponse:
        """显式执行已批准的行动编辑批次"""
        digest = body(request, ActionDecisionInput)["digest"]
        key = command_key(request)
        return await call(
            request,
            profileId,
            "actions:execute",
            lambda s, c: ActionExecution(s).execute(c, identity, digest, key),
        )

    @register(
        router,
        "POST",
        "/action-proposals/{identity}/undo",
        "action_undo",
        "actions:undo",
        model=ActionDecisionInput,
    )
    async def undo(request: Request, profileId: str, identity: str) -> JSONResponse:
        """撤销本人最近一次仍可补偿的执行"""
        digest = body(request, ActionDecisionInput)["digest"]
        key = command_key(request)
        return await call(
            request,
            profileId,
            "actions:undo",
            lambda s, c: ActionExecution(s).undo(c, identity, digest, key),
        )

    @register(
        router,
        "GET",
        "/action-proposals/{identity}/logs",
        "action_logs",
        "actions:read",
    )
    async def logs(request: Request, profileId: str, identity: str) -> JSONResponse:
        """读取该请求的执行和撤销日志"""
        queries(request, set())
        return await call(
            request, profileId, "actions:read", lambda s, c: ActionExecution(s).logs(c, identity)
        )

    @register(
        router,
        "DELETE",
        "/action-proposals/{identity}",
        "action_request_delete",
        "work:delete",
        idempotent="required",
    )
    async def remove(request: Request, profileId: str, identity: str) -> JSONResponse:
        """删除未执行的行动请求"""
        return await call(
            request,
            profileId,
            "work:delete",
            lambda s, c: ActionRequests(s).delete(c, identity),
            idempotent=True,
        )
