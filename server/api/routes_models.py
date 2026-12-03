"""管理辅助建模任务和模型提供方。操作者身份由请求凭据确定。"""

import time
from typing import Any

from fastapi import APIRouter, Request
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse

from server.assist.contracts import (
    MOCK_NOTICE,
    ModelEmptyRequest,
    ModelJobRequest,
    ProviderConfig,
    ProviderRemoveRequest,
    ProviderTestRequest,
)
from server.assist.jobs import cancel_job, create_job, delete_job, get_job, list_jobs, propose_job
from server.assist.providers import (
    HttpJsonAdapter,
    configure,
    masked,
    provider,
    providers,
    removal_impact,
    remove_provider,
)
from server.kernel import AuthContext, DomainError, OntologyService

from .pagination import page
from .routing import register
from .support import body, call, credential, integer, queries


def install(router: APIRouter) -> None:
    @register(
        router,
        "POST",
        "/model-jobs",
        "job_create",
        "jobs:manage",
        model=ModelJobRequest,
        status=202,
        idempotent=True,
    )
    async def create(request: Request, profileId: str) -> JSONResponse:
        """显式选上下文，异步生成固定样例；完成仅为已校验草稿"""
        data = body(request, ModelJobRequest)
        prepared = None

        def action(service: OntologyService, ctx: AuthContext) -> Any:
            nonlocal prepared
            job, config, prompt = create_job(service, ctx, data)
            prepared = (ctx, job["id"], config, prompt)
            return job

        result = await call(
            request, profileId, "jobs:manage", action, payload=data, idempotent=True, status=202
        )
        if prepared:
            request.app.state.model_runner.start(profileId, *prepared)
        return result

    @register(router, "GET", "/model-jobs", "jobs", "jobs:manage")
    async def jobs(request: Request, profileId: str) -> JSONResponse:
        """建模者读取任务列表；支持状态筛选与稳定分页"""
        params = queries(request, {"state", "pageSize", "cursor"})

        def action(service: OntologyService, ctx: AuthContext) -> Any:
            items = list_jobs(service, ctx)
            if "state" in params:
                items = [item for item in items if item["state"] == params["state"]]
            return page(
                service,
                ctx,
                items,
                operation="jobs:manage",
                scope="model-jobs",
                parameters={k: v for k, v in params.items() if k == "state"},
                size=integer(params.get("pageSize"), default=50, minimum=1, maximum=200),
                cursor=params.get("cursor"),
            )

        return await call(request, profileId, "jobs:manage", action)

    @register(router, "GET", "/model-jobs/{identity}", "job", "jobs:manage")
    async def detail(request: Request, profileId: str, identity: str) -> JSONResponse:
        """读取状态、已解析输出与规则问题；不返回原始文档"""
        queries(request, set())
        return await call(request, profileId, "jobs:manage", lambda s, c: get_job(s, c, identity))

    @register(
        router,
        "POST",
        "/model-jobs/{identity}/cancel",
        "job_cancel",
        "jobs:manage",
        model=ModelEmptyRequest,
    )
    async def cancel(request: Request, profileId: str, identity: str) -> JSONResponse:
        """持久化取消；晚到结果不产生草稿或提案"""
        body(request, ModelEmptyRequest)
        return await call(
            request, profileId, "jobs:manage", lambda s, c: cancel_job(s, c, identity)
        )

    @register(
        router,
        "POST",
        "/model-jobs/{identity}/proposal",
        "job_proposal",
        "jobs:manage",
        model=ModelEmptyRequest,
        idempotent=True,
    )
    async def proposal(request: Request, profileId: str, identity: str) -> JSONResponse:
        """只送审已校验且未改稿的模型草稿；永不批准或合并"""
        data = body(request, ModelEmptyRequest)
        return await call(
            request,
            profileId,
            "jobs:manage",
            lambda s, c: propose_job(s, c, identity),
            payload=data,
            idempotent=True,
        )

    @register(
        router,
        "GET",
        "/model-providers",
        "providers",
        "providers:manage",
    )
    async def listing(request: Request, profileId: str) -> JSONResponse:
        """提供方配置列表；仅显示 masked 状态，不读取秘密"""
        params = queries(request, {"pageSize", "cursor"})
        return await call(
            request,
            profileId,
            "providers:manage",
            lambda s, c: page(
                s,
                c,
                providers(s, c),
                operation="providers:manage",
                scope="model-providers",
                parameters={},
                size=integer(params.get("pageSize"), default=50, minimum=1, maximum=200),
                cursor=params.get("cursor"),
            ),
        )

    @register(
        router,
        "GET",
        "/model-providers/{identity}",
        "provider",
        "providers:manage",
    )
    async def read_provider(request: Request, profileId: str, identity: str) -> JSONResponse:
        """读取非秘密配置与 masked 引用状态"""
        queries(request, set())
        return await call(
            request, profileId, "providers:manage", lambda s, c: masked(provider(s, c, identity))
        )

    @register(
        router,
        "PUT",
        "/model-providers/{identity}",
        "provider_configure",
        "providers:manage",
        model=ProviderConfig,
    )
    async def put_provider(request: Request, profileId: str, identity: str) -> JSONResponse:
        """显式保存非秘密配置；秘密只允许环境变量名或本地文件条目引用"""
        data = body(request, ProviderConfig)
        return await call(
            request, profileId, "providers:manage", lambda s, c: configure(s, c, identity, data)
        )

    @register(
        router,
        "GET",
        "/model-providers/{identity}/removal-impact",
        "provider_removal_impact",
        "providers:manage",
    )
    async def impact(request: Request, profileId: str, identity: str) -> JSONResponse:
        """查询进行中和历史任务引用及移除资格"""
        queries(request, set())
        return await call(
            request, profileId, "providers:manage", lambda s, c: removal_impact(s, c, identity)
        )

    @register(
        router,
        "DELETE",
        "/model-providers/{identity}",
        "provider_remove",
        "providers:manage",
        model=ProviderRemoveRequest,
    )
    async def delete(request: Request, profileId: str, identity: str) -> JSONResponse:
        """重验任务引用后移除配置，保留历史任务和审计"""
        data = body(request, ProviderRemoveRequest)
        return await call(
            request,
            profileId,
            "providers:manage",
            lambda s, c: remove_provider(s, c, identity, data.get("expectedConfigVersion")),
        )

    @register(
        router,
        "POST",
        "/model-providers/{identity}/test",
        "provider_test",
        "providers:manage",
        model=ProviderTestRequest,
    )
    async def test_provider(request: Request, profileId: str, identity: str) -> JSONResponse:
        """用户显式允许联网才测试 httpJson；mock 不联网、不读 key"""
        data = body(request, ProviderTestRequest)
        ctx = AuthContext(credential(request), request.state.request_id)
        manager = request.app.state.profile_manager
        service = OntologyService(manager.open(profileId))
        config = await run_in_threadpool(provider, service, ctx, identity)
        started = time.monotonic()
        error = None
        try:
            if config["kind"] == "httpJson":
                if not data["allowNetwork"]:
                    raise DomainError(
                        "MODEL_NETWORK_CONFIRMATION_REQUIRED",
                        "请显式设置 allowNetwork=true 后测试；可用 mock 离线验证",
                        409,
                    )
                await HttpJsonAdapter().test(service, config)
        except DomainError as exc:
            error = exc

        def result(s: OntologyService, c: AuthContext) -> dict[str, Any]:
            with s.store.transaction() as db:
                principal = s.authorize(c, "providers:manage")
                s._audit(
                    db,
                    c,
                    principal,
                    "modelProviderTested",
                    identity,
                    outcome=error.code if error else "ok",
                )
            if error:
                raise error
            return {
                "providerId": identity,
                "providerKind": config["kind"],
                "adapterVersion": config["adapterVersion"],
                "status": "ok",
                "networkUsed": config["kind"] == "httpJson",
                "durationMs": round((time.monotonic() - started) * 1000),
                "notice": MOCK_NOTICE
                if config["kind"] == "mock"
                else "仅本次 http-json-v1 测试协议通过；未核实任何厂商生成兼容性",
            }

        return await call(request, profileId, "providers:manage", result)

    @register(
        router,
        "DELETE",
        "/model-jobs/{identity}",
        "model_job_delete",
        "work:delete",
        idempotent="required",
    )
    async def remove(request: Request, profileId: str, identity: str) -> JSONResponse:
        """删除已结束的建模任务"""
        return await call(
            request,
            profileId,
            "work:delete",
            lambda s, c: delete_job(s, c, identity),
            idempotent=True,
        )
