"""装配服务进程的配置、连接池和协议入口。"""

from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from datetime import datetime
from functools import partial

import httpx2
import uvicorn
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from starlette.exceptions import HTTPException
from starlette.routing import Route

from .infra.clock import now
from .infra.config import ServiceSettings, startup
from .infra.context import ReadVersion, RequestContext, read_snapshot
from .infra.database import create_pool
from .infra.tracing import RequestTracing
from .mcp.server import Endpoint
from .mcp.tools import actions as action_tools
from .mcp.tools import catalog as catalog_tools
from .mcp.tools import logic as function_tools
from .mcp.tools import objects as object_tools
from .modules.access import api as access
from .modules.actions import api as actions
from .modules.consumers import api as consumers
from .modules.data import api as data
from .modules.logic import api as logic
from .modules.ontology import api as ontology
from .modules.query import api as query
from .modules.release import api as release
from .rest.access import router as access_router
from .rest.actions import router as actions_router
from .rest.auth import router as auth_router
from .rest.checks import router as checks_router
from .rest.consumers import router as consumers_router
from .rest.data import router as data_router
from .rest.definitions import router as definitions_router
from .rest.health import router as health_router
from .rest.jobs import router as jobs_router
from .rest.logic import router as logic_router
from .rest.metadata import router as metadata_router
from .rest.modeling import router as modeling_router
from .rest.objects import router as objects_router
from .rest.protocol import RestProtocol, http_error, invalid_request
from .rest.receipts import router as receipts_router
from .rest.release import router as release_router


def create_app(
    settings: ServiceSettings | None = None,
    *,
    read_access: ReadVersion = access.read_access,
    read_release: ReadVersion = ontology.current_release,
    mcp: Endpoint | None = None,
    clock: Callable[[], datetime] = now,
    identity_transport: httpx2.AsyncBaseTransport | None = None,
    action_reader: actions.ReadObjects | None = None,
    property_catalog: access.PropertyCatalog = ontology.property_info,
    resolve_application: access.ApplicationResolver | None = None,
    connection_probe: data.Probe | None = None,
    table_uses: data.TableUses | None = None,
    connection_in_use: data.ConnectionInUse = data.no_published_tables,
) -> RequestTracing:
    """入口统一验证配置，连接池仅在服务生命周期内有效。"""
    config = settings or ServiceSettings()
    # 单部署只有一个受信签发方。注入的解析器与正式实现共用相同的令牌校验。
    resolver = resolve_application or (
        consumers.application_resolver(config.identity.issuer)
        if config.identity
        else access.unregistered
    )
    probe = connection_probe or data.Probe()
    endpoint = mcp or Endpoint()
    transport = endpoint.transport

    async def authenticate_mcp(request: Request) -> RequestContext:
        ctx = RequestContext(request.state.trace, clock=clock)
        read = await access.bearer(
            request.app.state.provider,
            request.headers.getlist("authorization"),
            "mcp",
            int(ctx.clock().timestamp()),
            resolver,
        )
        await read_snapshot(request.app.state.database, ctx, read, read_release)
        return ctx

    if endpoint.authenticate is None:
        endpoint.authenticate = authenticate_mcp

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        engine = create_pool(config)
        app.state.database = engine
        app.state.consumer_catalog = consumers.Catalog(
            engine, config.cursor_keys, config.ontology_id
        )
        if mcp is None:
            endpoint.allowed = app.state.consumer_catalog.allowed_tools
            endpoint.record_call = partial(query.record_call, engine)
            catalog_tools.register(endpoint, app.state.consumer_catalog)
        app.state.consumers = consumers.Applications(app.state.consumer_catalog, config.identity)
        app.state.usage_reader = query.usage_summary
        app.state.objects = query.ObjectReader(
            engine,
            config.cursor_keys,
            config.ontology_id,
            probe,
            config.query_limit,
            commits=actions.commit_seq,
        )
        app.state.reviews = query.Reviews(
            app.state.objects, partial(consumers.review_definitions, app.state.consumer_catalog)
        )
        app.state.action_reader = action_reader or app.state.objects.read_objects
        app.state.action_validation = actions.Validation(
            app.state.objects, app.state.consumer_catalog.read
        )
        app.state.action_data_summary = actions.action_data_summary
        app.state.action_submissions = actions.Submissions(app.state.objects, resolver)
        app.state.action_history = actions.History(
            app.state.action_submissions, consumers.action_apps, release.inbox_scope
        )
        if mcp is None:
            object_tools.register(endpoint, app.state.objects, app.state.reviews)
            action_tools.register(
                endpoint, app.state.action_validation, app.state.action_submissions
            )
        app.state.catalog = data.Catalog(
            engine,
            probe,
            table_uses or ontology.PublishedTableUses(),
            specs=ontology.PublishedTableSpecs(),
        )
        app.state.connections = data.Connections(
            engine, probe, connection_in_use, app.state.catalog.uses
        )
        app.state.definitions = ontology.Definitions(
            engine, config.cursor_keys, release.read_context
        )
        app.state.execution = logic.Execution(
            app.state.objects, app.state.definitions, app.state.functions, config.executor_address
        )
        app.state.objects.replayer = app.state.execution
        if mcp is None:
            function_tools.register(endpoint, app.state.execution)
        try:
            async with probe.stack, transport.router.lifespan_context(transport):
                yield
        finally:
            await engine.dispose()

    app = FastAPI(lifespan=lifespan, openapi_url=None)
    app.state.cursor_keys = config.cursor_keys
    app.state.functions = logic.Registration(
        logic.Repository(config.function_repository, config.function_artifacts),
        partial(query.describe_view, probe),
    )
    app.state.clock = clock
    app.state.workspace = config.workspace
    app.state.ontology_id = config.ontology_id
    app.state.tools_changed = endpoint.changed
    app.state.property_catalog = property_catalog
    app.state.resolve_application = resolver
    app.state.provider = (
        access.Provider(config.identity, identity_transport) if config.identity else None
    )
    app.include_router(metadata_router)
    app.include_router(access_router, prefix="/api/v1")
    app.include_router(actions_router, prefix="/api/v1")
    app.include_router(auth_router, prefix="/api/v1")
    app.include_router(checks_router, prefix="/api/v1")
    app.include_router(consumers_router, prefix="/api/v1")
    app.include_router(data_router, prefix="/api/v1")
    app.include_router(definitions_router, prefix="/api/v1")
    app.include_router(modeling_router, prefix="/api/v1")
    app.include_router(health_router, prefix="/api/v1")
    app.include_router(logic_router, prefix="/api/v1")
    app.include_router(jobs_router, prefix="/api/v1")
    app.include_router(objects_router, prefix="/api/v1")
    app.include_router(receipts_router, prefix="/api/v1")
    app.include_router(release_router, prefix="/api/v1")
    app.add_exception_handler(RequestValidationError, invalid_request)
    app.add_exception_handler(HTTPException, http_error)
    app.add_middleware(RestProtocol, access=read_access, release=read_release)
    app.router.routes.append(Route("/mcp", endpoint=endpoint))
    return RequestTracing(app)


def main() -> None:
    """本机服务只监听回环地址，避免输出请求参数和重复访问日志。"""
    app = create_app(startup())
    # psycopg 异步连接需要监听套接字可读事件，Windows 默认的 Proactor 不支持。
    uvicorn.run(
        app,
        host="127.0.0.1",
        port=8000,
        loop="asyncio:SelectorEventLoop",
        log_config=None,
        access_log=False,
    )


if __name__ == "__main__":
    main()
