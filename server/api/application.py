"""组装本体平台的 HTTP 路由，统一处理错误和 OpenAPI 文档。"""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

import anyio
from fastapi import APIRouter, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.openapi.utils import get_openapi
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse

from server.exchange import routes as routes_exchange
from server.kernel import DomainError, ProfileManager

from . import (
    routes_actions,
    routes_agent,
    routes_aggregation,
    routes_candidate_preview,
    routes_changes,
    routes_cleanup,
    routes_data,
    routes_functions,
    routes_history_restore,
    routes_identity,
    routes_interfaces,
    routes_metadata,
    routes_models,
    routes_read_models,
    routes_rebase,
    routes_result_export,
    routes_saved_sets,
    routes_sources,
    routes_sync,
)
from .security import RequestBoundary, error_response


def install_api(app: FastAPI, manager: ProfileManager) -> None:
    app.state.profile_manager = manager
    app.add_middleware(RequestBoundary)

    @app.exception_handler(DomainError)
    async def domain_error(request: Request, error: DomainError) -> JSONResponse:
        return error_response(error, request.state.request_id)

    @app.exception_handler(HTTPException)
    async def http_error(request: Request, error: HTTPException) -> JSONResponse:
        code = "ROUTE_NOT_FOUND" if error.status_code == 404 else "HTTP_ERROR"
        return error_response(
            DomainError(code, "路由不存在或不支持此操作", error.status_code),
            request.state.request_id,
        )

    @app.exception_handler(RequestValidationError)
    async def request_error(request: Request, error: RequestValidationError) -> JSONResponse:
        return error_response(
            DomainError("SCHEMA_INVALID", "路径或请求参数无效"), request.state.request_id
        )

    router = APIRouter()
    for module in (
        routes_metadata,
        routes_changes,
        routes_cleanup,
        routes_identity,
        routes_agent,
        routes_exchange,
        routes_data,
        routes_aggregation,
        routes_interfaces,
        routes_candidate_preview,
        routes_models,
        routes_rebase,
        routes_result_export,
        routes_saved_sets,
        routes_sources,
        routes_sync,
        routes_read_models,
        routes_actions,
        routes_functions,
        routes_history_restore,
    ):
        module.install(router)
    app.include_router(router)
    from server.mcp.transport import install_mcp

    install_mcp(app, manager)
    from server.assist.jobs import install_runner

    install_runner(app, manager)
    original = app.router.lifespan_context

    @asynccontextmanager
    async def lifespan(application: FastAPI) -> AsyncIterator[None]:
        from server.agent.history import prune_profiles
        from server.kernel.binding.index_sync import IndexScheduler

        async def prune_history() -> None:
            while True:
                await run_in_threadpool(prune_profiles, manager)
                await anyio.sleep(3600)

        async with original(application):
            scheduler = IndexScheduler(manager)
            app.state.index_scheduler = scheduler
            scheduler.thread.start()
            try:
                async with anyio.create_task_group() as tasks:
                    tasks.start_soon(prune_history)
                    try:
                        yield
                    finally:
                        tasks.cancel_scope.cancel()
            finally:
                await run_in_threadpool(scheduler.stop)

    app.router.lifespan_context = lifespan

    def schema() -> dict[str, Any]:
        if app.openapi_schema is not None:
            return app.openapi_schema
        result = get_openapi(title=app.title, version=app.version, routes=app.routes)
        from .documentation import enrich_openapi

        enrich_openapi(result)
        components = result.setdefault("components", {}).setdefault("schemas", {})

        def visit(value: Any) -> None:
            if isinstance(value, dict):
                # FastAPI omits null defaults in openapi_extra; direct domain schemas
                # retain them. They are annotations, so normalize them before deduping.
                if "default" in value and value["default"] is None:
                    value.pop("default")
                definitions = value.pop("$defs", {})
                for name, definition in definitions.items():
                    visit(definition)
                    if name in components and components[name] != definition:
                        raise ValueError("接口 schema 名称冲突：" + name)
                    components[name] = definition
                ref = value.get("$ref")
                if isinstance(ref, str) and ref.startswith("#/$defs/"):
                    value["$ref"] = ref.replace("#/$defs/", "#/components/schemas/")
                for child in list(value.values()):
                    visit(child)
            elif isinstance(value, list):
                for child in value:
                    visit(child)

        visit(result["paths"])
        # Resource schemas share the exact domain models rather than an exchange-only copy.
        from server.kernel.ontology.models import RESOURCE_MODELS

        for name, model in RESOURCE_MODELS.items():
            resource_schema = model.model_json_schema()
            visit(resource_schema)
            components[name] = resource_schema
        result.setdefault("components", {})["securitySchemes"] = {
            "Bearer": {"type": "http", "scheme": "bearer"}
        }
        for path, operations in result["paths"].items():
            for operation in operations.values():
                if isinstance(operation, dict) and path.startswith(("/api/v1/", "/mcp/")):
                    operation["security"] = [{"Bearer": []}]
        app.openapi_schema = result
        return result

    app.openapi = schema  # type: ignore[method-assign]
