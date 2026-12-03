"""提供改动单、校验、审阅和发布接口。"""

from typing import Any

from fastapi import APIRouter, Request
from starlette.responses import JSONResponse

from server.kernel import AuthContext, DomainError, OntologyService

from .contracts import (
    BaseRequest,
    BatchDeleteRequest,
    DraftRequest,
    EditRequest,
    MergeRequest,
    PublicationCheckRequest,
    PublishPolicyRequest,
    PublishRequest,
    ReviewRequest,
    SubmitRequest,
    ValidateRequest,
)
from .pagination import page
from .routing import register
from .support import body, call, integer, queries


def install(router: APIRouter) -> None:
    @register(
        router,
        "POST",
        "/changesets",
        "changeset_create",
        "models:propose",
        model=DraftRequest,
        status=201,
        idempotent=True,
    )
    async def create(request: Request, profileId: str) -> JSONResponse:
        """创建草稿改动单，不写当前定义"""
        data = body(request, DraftRequest)
        return await call(
            request,
            profileId,
            "models:propose",
            lambda s, c: s.create_changeset(c, data),
            payload=data,
            idempotent=True,
            status=201,
        )

    @register(router, "GET", "/changesets", "changesets", "models:read")
    async def changesets(request: Request, profileId: str) -> JSONResponse:
        """改动单列表"""
        params = queries(request, {"pageSize", "cursor", "state"})

        def action(service: OntologyService, ctx: AuthContext) -> Any:
            items = service.work_items(ctx, "changesets")
            if "state" in params:
                items = [item for item in items if item["state"] == params["state"]]
            return page(
                service,
                ctx,
                items,
                operation="models:read",
                scope="changesets",
                parameters={k: v for k, v in params.items() if k == "state"},
                size=integer(params.get("pageSize"), default=50, minimum=1, maximum=200),
                cursor=params.get("cursor"),
            )

        return await call(request, profileId, "models:read", action)

    @register(router, "GET", "/changesets/{identity}", "changeset", "models:read")
    async def detail(request: Request, profileId: str, identity: str) -> JSONResponse:
        """读取草稿及真实状态"""
        queries(request, set())
        return await call(request, profileId, "models:read", lambda s, c: s.changeset(c, identity))

    @register(
        router,
        "PUT",
        "/changesets/{identity}",
        "changeset_edit",
        "models:propose",
        model=EditRequest,
    )
    async def edit(request: Request, profileId: str, identity: str) -> JSONResponse:
        """完整改稿；送审中或已批准时必须先撤回"""
        data = body(request, EditRequest)
        return await call(
            request, profileId, "models:propose", lambda s, c: s.edit_changeset(c, identity, data)
        )

    @register(router, "GET", "/changesets/{identity}/diff", "changeset_diff", "models:read")
    async def diff(request: Request, profileId: str, identity: str) -> JSONResponse:
        """以 rid 定位的候选差异与影响资源"""
        queries(request, set())
        return await call(
            request, profileId, "models:read", lambda s, c: s.changeset_diff(c, identity)
        )

    @register(
        router,
        "GET",
        "/changesets/{identity}/status-suggestions",
        "changeset_status_suggestions",
        "models:read",
    )
    async def status_suggestions(request: Request, profileId: str, identity: str) -> JSONResponse:
        """只读状态联动建议；不修改草稿或当前定义"""
        queries(request, set())
        return await call(
            request,
            profileId,
            "models:read",
            lambda s, c: s.changeset_status_suggestions(c, identity),
        )

    @register(
        router,
        "POST",
        "/changesets/{identity}/validate",
        "changeset_validate",
        "models:validate",
        model=ValidateRequest,
    )
    async def validate(request: Request, profileId: str, identity: str) -> JSONResponse:
        """校验并持久化规则账本；valid=false 的草稿不会生效"""
        data = body(request, ValidateRequest)

        def action(service: OntologyService, ctx: AuthContext) -> Any:
            service.write_target(ctx, identity, data["base_version"], "models:validate")
            report = service.validate(ctx, identity, data["revision"])
            if not report["valid"]:
                raise DomainError(
                    "VALIDATION_FAILED",
                    "候选未通过校验；请读取校验报告后修正草稿",
                    422,
                    details=[
                        {
                            "validationRun": report["id"],
                            "ledger": report["ledger"],
                            "statusSuggestions": report["statusSuggestions"],
                        }
                    ],
                )
            return report

        return await call(request, profileId, "models:validate", action)

    @register(router, "GET", "/validations/{identity}", "validation", "models:read")
    async def validation(request: Request, profileId: str, identity: str) -> JSONResponse:
        """读取一次完整校验报告"""
        queries(request, set())
        return await call(request, profileId, "models:read", lambda s, c: s.validation(c, identity))

    @register(
        router,
        "POST",
        "/changesets/{identity}/submit",
        "changeset_submit",
        "models:propose",
        model=SubmitRequest,
        status=201,
        idempotent=True,
    )
    async def submit(request: Request, profileId: str, identity: str) -> JSONResponse:
        """送审并锁定 revision/digest，支持 Idempotency-Key"""
        data = body(request, SubmitRequest)

        def action(service: OntologyService, ctx: AuthContext) -> Any:
            service.write_target(ctx, identity, data["base_version"], "models:propose")
            return service.submit(
                ctx, identity, {k: v for k, v in data.items() if k != "base_version"}
            )

        return await call(
            request, profileId, "models:propose", action, payload=data, idempotent=True, status=201
        )

    @register(
        router,
        "POST",
        "/changesets/{identity}/withdraw",
        "changeset_withdraw",
        "models:propose",
        model=BaseRequest,
    )
    async def withdraw(request: Request, profileId: str, identity: str) -> JSONResponse:
        """撤回审阅，使旧校验和批准失效"""
        data = body(request, BaseRequest)

        def action(service: OntologyService, ctx: AuthContext) -> Any:
            service.write_target(ctx, identity, data["base_version"], "models:propose")
            return service.withdraw(ctx, identity)

        return await call(request, profileId, "models:propose", action)

    @register(
        router,
        "POST",
        "/changesets/{identity}/close",
        "changeset_close",
        "models:propose",
        model=BaseRequest,
    )
    async def close(request: Request, profileId: str, identity: str) -> JSONResponse:
        """关闭改动单并保留历史"""
        data = body(request, BaseRequest)

        def action(service: OntologyService, ctx: AuthContext) -> Any:
            service.write_target(ctx, identity, data["base_version"], "models:propose")
            return service.close(ctx, identity)

        return await call(request, profileId, "models:propose", action)

    @register(router, "GET", "/proposals", "proposals", "models:read")
    async def proposals(request: Request, profileId: str) -> JSONResponse:
        """审阅提案列表"""
        params = queries(request, {"pageSize", "cursor", "status"})

        def action(service: OntologyService, ctx: AuthContext) -> Any:
            items = service.work_items(ctx, "proposals")
            if "status" in params:
                items = [item for item in items if item["status"] == params["status"]]
            return page(
                service,
                ctx,
                items,
                operation="models:read",
                scope="proposals",
                parameters={k: v for k, v in params.items() if k == "status"},
                size=integer(params.get("pageSize"), default=50, minimum=1, maximum=200),
                cursor=params.get("cursor"),
            )

        return await call(request, profileId, "models:read", action)

    @register(router, "GET", "/proposals/{identity}", "proposal", "models:read")
    async def proposal(request: Request, profileId: str, identity: str) -> JSONResponse:
        """读取提案与不可伪造的审阅记录"""
        queries(request, set())
        return await call(request, profileId, "models:read", lambda s, c: s.proposal(c, identity))

    @register(
        router,
        "POST",
        "/proposals/{identity}/reviews",
        "proposal_review",
        "models:approve",
        model=ReviewRequest,
    )
    async def review(request: Request, profileId: str, identity: str) -> JSONResponse:
        """reviewer 批准或退回；批准不等于合并"""
        data = body(request, ReviewRequest)

        def action(service: OntologyService, ctx: AuthContext) -> Any:
            cs = service.write_target(
                ctx, identity, data["base_version"], "models:approve", proposal=True
            )
            review_data = {k: v for k, v in data.items() if k != "base_version"}
            return service.review(ctx, cs, review_data, proposal_id=identity)

        return await call(request, profileId, "models:approve", action)

    @register(
        router,
        "POST",
        "/proposals/{identity}/merge",
        "proposal_merge",
        "models:merge",
        model=MergeRequest,
        idempotent=True,
    )
    async def merge(request: Request, profileId: str, identity: str) -> JSONResponse:
        """原子合并已批准的提案，支持 Idempotency-Key"""
        data = body(request, MergeRequest)

        def action(service: OntologyService, ctx: AuthContext) -> Any:
            cs = service.write_target(
                ctx, identity, data["base_version"], "models:merge", proposal=True
            )
            return service.merge(ctx, cs, {"digest": data["digest"]}, proposal_id=identity)

        return await call(request, profileId, "models:merge", action, payload=data, idempotent=True)

    @register(router, "GET", "/settings", "profile_settings", "models:read")
    async def settings(request: Request, profileId: str) -> JSONResponse:
        """读取档案的发布方式"""
        queries(request, set())
        return await call(request, profileId, "models:read", lambda s, c: s.publish_settings(c))

    @register(
        router,
        "PUT",
        "/settings",
        "profile_settings_update",
        "profiles:configure",
        model=PublishPolicyRequest,
    )
    async def set_policy(request: Request, profileId: str) -> JSONResponse:
        """修改档案的发布方式"""
        data = body(request, PublishPolicyRequest)
        return await call(
            request,
            profileId,
            "profiles:configure",
            lambda s, c: s.set_publish_policy(c, data["publishPolicy"]),
        )

    @register(
        router,
        "POST",
        "/changesets/{identity}/check",
        "changeset_check",
        "models:validate",
        model=PublicationCheckRequest,
        read_only=True,
    )
    async def check(request: Request, profileId: str, identity: str) -> JSONResponse:
        """查看发布差异、影响和校验结果"""
        data = body(request, PublicationCheckRequest)
        return await call(
            request,
            profileId,
            "models:validate",
            lambda s, c: s.check_publication(c, identity, data.get("revision")),
        )

    @register(
        router,
        "POST",
        "/changesets/{identity}/publish",
        "changeset_publish",
        "models:publish",
        model=PublishRequest,
        idempotent="required",
    )
    async def publish(request: Request, profileId: str, identity: str) -> JSONResponse:
        """确认警告并发布当前改动单"""
        data = body(request, PublishRequest)
        return await call(
            request,
            profileId,
            "models:publish",
            lambda s, c: s.publish(c, identity, data),
            payload=data,
            idempotent=True,
        )

    @register(
        router,
        "DELETE",
        "/changesets/{identity}",
        "changeset_delete",
        "work:delete",
        idempotent="required",
    )
    async def delete_change(request: Request, profileId: str, identity: str) -> JSONResponse:
        """删除未合并的改动单"""
        return await call(
            request,
            profileId,
            "work:delete",
            lambda s, c: s.delete_changeset(c, identity),
            idempotent=True,
        )

    @register(
        router,
        "POST",
        "/changesets/batch-delete",
        "changeset_batch_delete",
        "work:delete",
        model=BatchDeleteRequest,
        idempotent="required",
    )
    async def delete_many(request: Request, profileId: str) -> JSONResponse:
        """逐项删除未合并的改动单"""
        data = body(request, BatchDeleteRequest)
        return await call(
            request,
            profileId,
            "work:delete",
            lambda s, c: s.delete_changesets(c, data["ids"]),
            payload=data,
            idempotent=True,
        )
