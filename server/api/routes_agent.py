"""对话界面的只读业务查询入口。"""

import asyncio
import json
from collections.abc import AsyncIterator, Callable
from typing import Annotated, Any

from anyio import CancelScope
from fastapi import APIRouter, Depends, Request
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse, StreamingResponse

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
from server.agent.trace_store import TraceReplay, replay
from server.agent.tracing import chat_trace
from server.agent.worker_stream import ProgressHandler
from server.kernel import AuthContext, DomainError, OntologyService

from .routing import register
from .support import body, call, credential, queries

ChatTurn = tuple[dict[str, Any], dict[str, Any]]
EventQueue = asyncio.Queue[tuple[str, dict[str, Any]]]


def install(router: APIRouter) -> None:
    conversations = Conversations()

    @register(
        router,
        "GET",
        "/agent/receipts/{receiptId}/trace",
        "agent_receipt_trace",
        "authenticated",
        read_only=True,
    )
    async def receipt_trace(request: Request, profileId: str, receiptId: str) -> JSONResponse:
        """按开始时间返回本轮提问人可见的追踪。"""
        queries(request, set())
        ctx = AuthContext(credential(request), request.state.request_id)

        def load() -> TraceReplay:
            service = OntologyService(
                request.app.state.profile_manager.open(profileId), initialize_schema=False
            )
            return replay(profileId, service.whoami(ctx)["token_id"], receiptId)

        return JSONResponse((await run_in_threadpool(load)).model_dump())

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

    async def chat_turn(
        request: Request,
        profileId: str,
        on_progress: ProgressHandler | None = None,
        on_started: Callable[[], None] | None = None,
    ) -> ChatTurn:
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

        with chat_trace(profileId, ctx.request_id, on_progress is not None, request.headers):
            return await conversations.turn(
                svc,
                ctx,
                data,
                request.headers["idempotency-key"].strip(),
                origin,
                request.is_disconnected,
                on_progress,
                on_started,
            )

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
        reply, context = await chat_turn(request, profileId)
        return JSONResponse(
            {
                "data": reply,
                "readContext": context,
                "warnings": [],
                "requestId": request.state.request_id,
            }
        )

    async def open_stream(request: Request, profileId: str) -> AsyncIterator[EventQueue]:
        queue: EventQueue = asyncio.Queue()
        started = asyncio.Event()

        async def execute() -> None:
            try:
                reply, _ = await chat_turn(
                    request,
                    profileId,
                    lambda step: queue.put_nowait(("progress", step.model_dump())),
                    started.set,
                )
                queue.put_nowait(("reply", reply))
            except Exception as exc:
                if not started.is_set():
                    raise
                error = (
                    exc
                    if isinstance(exc, DomainError)
                    else DomainError("INTERNAL_ERROR", "服务内部错误", 500)
                )
                queue.put_nowait(
                    (
                        "error",
                        {"code": error.code, "message": error.message, "status": error.status},
                    )
                )
            finally:
                # Replays and preflight failures finish without starting a worker.
                started.set()

        task = asyncio.create_task(execute())
        try:
            await started.wait()
            if task.done():
                task.result()
            yield queue
        finally:
            task.cancel()
            with CancelScope(shield=True):
                await asyncio.gather(task, return_exceptions=True)

    @register(
        router,
        "POST",
        "/agent/chat/stream",
        "agent_chat_stream",
        "instances:read",
        model=ChatRequest,
        idempotent="required",
        read_only=True,
    )
    async def chat_stream(
        queue: Annotated[EventQueue, Depends(open_stream, scope="request")],
    ) -> StreamingResponse:
        """逐步返回当前查询进度及经过核验的最终答复。"""

        async def events() -> AsyncIterator[str]:
            while True:
                event, document = await queue.get()
                yield f"event: {event}\ndata: {json.dumps(document, ensure_ascii=False)}\n\n"
                if event != "progress":
                    break

        return StreamingResponse(
            events(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "X-Accel-Buffering": "no",
            },
        )
