"""对话界面的只读业务查询入口。"""

from fastapi import APIRouter, Request
from starlette.responses import JSONResponse

from server.agent.contracts import ChatRequest
from server.agent.examples import example_questions
from server.agent.model_probe import probe_models
from server.agent.model_settings import (
    SettingsInput,
    TestInput,
    available_models,
    save_settings,
    settings,
    test_credentials,
)
from server.agent.sessions import Conversations
from server.kernel import AuthContext, DomainError, OntologyService

from .routing import register
from .support import body, call, credential, queries


def install(router: APIRouter) -> None:
    conversations = Conversations()

    @register(router, "GET", "/agent/models", "agent_models", "instances:read", read_only=True)
    async def models(request: Request, profileId: str) -> JSONResponse:
        """列出当前消费身份可用的问答模型。"""
        queries(request, set())
        return await call(request, profileId, "instances:read", available_models)

    @register(
        router,
        "GET",
        "/agent/model-settings",
        "agent_model_settings",
        "providers:manage",
        read_only=True,
    )
    async def get_settings(request: Request, profileId: str) -> JSONResponse:
        """读取档案问答模型及提供方预设。"""
        queries(request, set())
        return await call(request, profileId, "providers:manage", settings)

    @register(
        router,
        "PUT",
        "/agent/model-settings",
        "agent_model_save",
        "providers:manage",
        model=SettingsInput,
        idempotent="required",
    )
    async def put_settings(request: Request, profileId: str) -> JSONResponse:
        """保存新修订，同一幂等键只生效一次。"""
        data = body(request, SettingsInput, metadata_aliases=False, exact_strings=True)
        return await call(
            request,
            profileId,
            "providers:manage",
            lambda service, ctx: save_settings(service, ctx, data),
            payload=data,
            idempotent=True,
        )

    @register(
        router,
        "POST",
        "/agent/model-settings/test",
        "agent_model_test",
        "providers:manage",
        model=TestInput,
        read_only=True,
    )
    async def test_settings(request: Request, profileId: str) -> JSONResponse:
        """向表单所选模型发送一条独立的工具调用测试。"""
        data = body(request, TestInput, metadata_aliases=False, exact_strings=True)
        service = OntologyService(
            request.app.state.profile_manager.open(profileId), initialize_schema=False
        )
        ctx = AuthContext(credential(request), request.state.request_id)
        url, secret = test_credentials(service, ctx, data)
        result = await probe_models(
            url, secret, data["provider"]["kind"], [m["modelId"] for m in data["models"]]
        )
        return JSONResponse({"data": result, "requestId": ctx.request_id})

    @register(router, "GET", "/agent/examples", "agent_examples", "instances:read", read_only=True)
    async def examples(request: Request, profileId: str) -> JSONResponse:
        """返回当前档案和消费范围中的示例问题"""
        queries(request, set())
        return await call(request, profileId, "instances:read", example_questions)

    @register(
        router,
        "POST",
        "/agent/chat",
        "agent_chat",
        "instances:read",
        model=ChatRequest,
        idempotent="required",
        read_only=True,
    )
    async def chat(request: Request, profileId: str) -> JSONResponse:
        """在调用者获准的消费范围内回答问题并返回本轮业务凭证。"""
        data = body(request, ChatRequest, metadata_aliases=False)
        bound = request.scope.get("server")
        if not bound or not isinstance(bound[1], int) or not 0 < bound[1] < 65536:
            raise DomainError("AGENT_UNAVAILABLE", "本机 MCP 监听端口不可用", 503)
        # 消费令牌只发回本机监听端口。Host 和转发头由客户端提供，不能用来拼 MCP 地址。
        origin = f"http://127.0.0.1:{bound[1]}"
        svc = OntologyService(
            request.app.state.profile_manager.open(profileId), initialize_schema=False
        )
        ctx = AuthContext(credential(request), request.state.request_id)
        reply, context = await conversations.turn(
            svc,
            ctx,
            data,
            request.headers["idempotency-key"].strip(),
            origin,
            request.is_disconnected,
        )
        return JSONResponse(
            {"data": reply, "readContext": context, "warnings": [], "requestId": ctx.request_id}
        )
