"""目录读取接受成员会话或消费令牌。应用管理只接受工作台会话。"""

from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel
from starlette.background import BackgroundTask
from starlette.responses import JSONResponse

from ..generated import models
from ..infra.errors import DomainError
from ..modules.access import api as access
from ..modules.consumers import api as consumers
from .auth import require_web_session
from .protocol import etag, if_match
from .writes import idempotency_key, revision_response

router = APIRouter()
management = APIRouter(prefix="/consumers", dependencies=[Depends(require_web_session)])


async def catalog(request: Request, body: BaseModel) -> JSONResponse:
    """原样回显参数，不把生成模型的默认值或隐式转换当作客户端请求。"""
    raw = await request.json()
    if (
        any(v is None for v in raw.values())
        or isinstance(raw.get("release"), bool)
        or raw != body.model_dump(mode="json", exclude_unset=True)
    ):
        raise DomainError("invalid_input")
    return JSONResponse(await request.app.state.consumer_catalog.read(request.state.context, raw))


@router.post("/catalog/list", operation_id="listCatalogDefinitions")
async def list_definitions(request: Request, body: models.CatalogList) -> JSONResponse:
    return await catalog(request, body)


@router.post("/catalog/search", operation_id="searchCatalogDefinitions")
async def search_definitions(request: Request, body: models.CatalogSearch) -> JSONResponse:
    return await catalog(request, body)


@router.post("/catalog/get", operation_id="getCatalogDefinitions")
async def get_definitions(request: Request, body: models.CatalogGet) -> JSONResponse:
    return await catalog(request, body)


async def _measure(request: Request, body: models.MeasureRequest, *, protocol: int) -> JSONResponse:
    raw = await request.json()
    if raw != body.model_dump(mode="json", exclude_unset=True):
        raise DomainError("invalid_input")
    return JSONResponse(
        await request.app.state.consumer_catalog.measure(
            request.state.context, raw, protocol=protocol
        )
    )


@router.post("/functions/measure", operation_id="getMeasure")
async def get_measure(request: Request, body: models.MeasureRequest) -> JSONResponse:
    return await _measure(request, body, protocol=1)


@router.post("/functions/measure-v2", operation_id="getMeasureV2")
async def get_measure_v2(request: Request, body: models.MeasureRequest) -> JSONResponse:
    return await _measure(request, body, protocol=2)


@router.post("/functions/measure-v3", operation_id="getMeasureV3")
async def get_measure_v3(request: Request, body: models.MeasureRequest) -> JSONResponse:
    return await _measure(request, body, protocol=3)


async def read(request: Request, part: str, **options: Any) -> JSONResponse:
    data = await request.app.state.consumers.read(request.state.context, part, **options)
    headers = {"ETag": etag(data["revision"])} if "revision" in data else {}
    return JSONResponse(data, headers=headers)


async def write(
    request: Request, command: access.Command, body: BaseModel | None = None, **options: Any
) -> JSONResponse:
    """开放范围和客户端都在同一应用上做条件写入。"""
    params: dict[str, Any] = {k: str(v) for k, v in request.path_params.items()} | options
    if "app" in params:
        params["expected"] = if_match(request)
    if body is not None:
        values = body.model_dump(mode="json", exclude_unset=True)
        if any(
            v is None and not (isinstance(body, models.UpdateConsumer) and k == "runUrlTemplate")
            for k, v in values.items()
        ):
            raise DomainError("invalid_input")
        params["body"] = values
    result = await command.run(
        request.app.state.database, request.state.context, idempotency_key(request), params
    )
    response = revision_response(result)
    if not result.replayed and command in (
        consumers.GRANT,
        consumers.STATUS,
        consumers.REGISTER,
        consumers.REMOVE,
    ):
        app = UUID(params["app"])
        response.background = BackgroundTask(
            request.app.state.tools_changed, lambda audience: audience[1] == app
        )
    return response


@management.get("", operation_id="listConsumers")
async def list_consumers(
    request: Request, q: str = "", pageSize: int | None = None, cursor: str | None = None
) -> JSONResponse:
    return await read(request, "apps", q=q, size=pageSize, cursor=cursor)


@management.post("", operation_id="createConsumer")
async def create_consumer(request: Request, body: models.CreateConsumer) -> JSONResponse:
    return await write(request, consumers.CREATE, body)


@management.get("/{app}", operation_id="getConsumer")
async def get_consumer(request: Request, app: UUID) -> JSONResponse:
    return await read(request, "detail", app=app)


@management.patch("/{app}", operation_id="updateConsumer")
async def update_consumer(request: Request, app: UUID, body: models.UpdateConsumer) -> JSONResponse:
    return await write(request, consumers.UPDATE, body)


@management.post("/{app}/disable", operation_id="disableConsumer")
async def disable_consumer(request: Request, app: UUID) -> JSONResponse:
    return await write(request, consumers.STATUS, status="disabled")


@management.post("/{app}/enable", operation_id="enableConsumer")
async def enable_consumer(request: Request, app: UUID) -> JSONResponse:
    return await write(request, consumers.STATUS, status="active")


@management.get("/{app}/grants", operation_id="listConsumerGrants")
async def list_grants(
    request: Request, app: UUID, pageSize: int | None = None, cursor: str | None = None
) -> JSONResponse:
    return await read(request, "grants", app=app, size=pageSize, cursor=cursor)


@management.put("/{app}/grants/{resource}", operation_id="setConsumerGrant")
async def set_grant(
    request: Request, app: UUID, resource: UUID, body: models.GrantInput
) -> JSONResponse:
    return await write(request, consumers.GRANT, body)


@management.delete("/{app}/grants/{resource}", operation_id="revokeConsumerGrant")
async def revoke_grant(request: Request, app: UUID, resource: UUID) -> JSONResponse:
    return await write(request, consumers.GRANT)


@management.get("/{app}/clients", operation_id="listConsumerClients")
async def list_clients(
    request: Request, app: UUID, pageSize: int | None = None, cursor: str | None = None
) -> JSONResponse:
    return await read(request, "clients", app=app, size=pageSize, cursor=cursor)


@management.post("/{app}/clients", operation_id="registerConsumerClient")
async def register_client(request: Request, app: UUID, body: models.RegisterClient) -> JSONResponse:
    return await write(
        request, consumers.REGISTER, body, issuer=request.app.state.provider.config.issuer
    )


@management.delete("/{app}/clients/{client}", operation_id="removeConsumerClient")
async def remove_client(request: Request, app: UUID, client: UUID) -> JSONResponse:
    return await write(request, consumers.REMOVE)


@management.get("/{app}/connection", operation_id="getConsumerConnection")
async def connection(request: Request, app: UUID) -> JSONResponse:
    return await read(request, "connection", app=app)


@management.get("/{app}/preview", operation_id="previewConsumer")
async def preview(request: Request, app: UUID, member: UUID, client: UUID) -> JSONResponse:
    return await read(request, "preview", app=app, member=member, client=client)


@router.get(
    "/usage", operation_id="getDefinitionUsage", dependencies=[Depends(require_web_session)]
)
async def definition_usage(request: Request, resource: UUID) -> JSONResponse:
    return JSONResponse(
        await consumers.usage(
            request.app.state.usage_reader,
            request.app.state.database,
            request.state.context,
            resource,
        )
    )


@router.get("/consumers/self/changes", operation_id="getOwnChanges")
async def own_changes(
    request: Request, after: int | None = Query(default=None, ge=0)
) -> JSONResponse:
    return JSONResponse(
        await consumers.own_changes(
            request.app.state.consumer_catalog, request.state.context, after
        )
    )


@management.get("/{app}/changes", operation_id="getConsumerChanges")
async def change_history(
    request: Request, app: UUID, after: int | None = Query(default=None, ge=0)
) -> JSONResponse:
    return JSONResponse(
        await request.app.state.consumers.read(request.state.context, "events", app, sequence=after)
    )


@management.get("/{app}/calls", operation_id="getConsumerCalls")
async def calls(request: Request, app: UUID) -> JSONResponse:
    return JSONResponse(await request.app.state.consumers.read(request.state.context, "calls", app))


router.include_router(management)
