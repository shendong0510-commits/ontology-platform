"""数据资产管理入口。预检不持久化，登记和修改只返回可重放的结果引用。"""

from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, Query, Request
from pydantic import ValidationError
from starlette.responses import JSONResponse

from ..generated import models
from ..infra.errors import DomainError, field_error
from ..modules.access import api as access
from ..modules.data import api as data
from .protocol import etag, if_match
from .writes import idempotency_key, revision_response, write_response

router = APIRouter(prefix="/data")
type Body = dict[str, Any]


def service(request: Request) -> data.Connections:
    connections: data.Connections = request.app.state.connections
    return connections


async def config(request: Request, *, partial: bool = False) -> Body:
    """保留显式清除的可空字段，校验错误不回显入参。"""
    access.web_only(request.state.context)
    model = models.ConnectionChange if partial else models.ConnectionInput
    try:
        parsed = model.model_validate_json(await request.body(), strict=True)
    except ValidationError as exc:
        fields = [
            field_error(e["loc"], "请核对字段和取值。") for e in exc.errors(include_input=False)
        ]
        raise DomainError("invalid_input", fields=fields) from None
    values = parsed.model_dump(mode="json", exclude_unset=True)
    if not values or any(
        values[k] is None for k in ("namespaces", "enabled", "name") if k in values
    ):
        raise DomainError("invalid_input")
    if values.get("enabled") is False and len(values) > 1:
        raise DomainError("invalid_input", "停用时请单独提交启用状态。")
    return values


async def write(
    request: Request, action: str, item: UUID | None = None, body: Body | None = None
) -> JSONResponse:
    ctx = request.state.context
    access.web_only(ctx)
    key = idempotency_key(request)
    params = body or {}
    if item:
        params.update(id=str(item), expected=if_match(request))
    result = await service(request).write(ctx, action, key, params)
    return revision_response(result) if "revision" in result.body else write_response(result)


@router.get("/catalogs", operation_id="listDataCatalogs")
async def catalogs(request: Request) -> Body:
    return await service(request).catalogs(request.state.context)


@router.get("/metadata-services", operation_id="listMetadataServices")
async def services(request: Request) -> Body:
    return service(request).services(request.state.context)


@router.post("/connections/probe", operation_id="previewConnection")
async def preview(request: Request) -> Body:
    return await service(request).preview(request.state.context, await config(request))


@router.get("/connections", operation_id="listDataConnections")
async def page(
    request: Request,
    domain: UUID | None = None,
    status: Literal["enabled", "disabled"] | None = None,
    pageSize: int | None = None,
    cursor: str | None = None,
) -> Body:
    return await service(request).page(
        request.state.context, request.app.state.cursor_keys, domain, status, pageSize, cursor
    )


@router.post("/connections", operation_id="createDataConnection")
async def create(request: Request) -> JSONResponse:
    return await write(request, "create", body=await config(request))


@router.get("/connections/{id:uuid}", operation_id="getDataConnection")
async def detail(request: Request, id: UUID, domain: UUID | None = None) -> JSONResponse:
    row = await service(request).detail(request.state.context, id, domain)
    return JSONResponse(row, headers={"ETag": etag(row["revision"])})


@router.patch("/connections/{id:uuid}", operation_id="updateDataConnection")
async def update(request: Request, id: UUID) -> JSONResponse:
    return await write(request, "update", id, await config(request, partial=True))


@router.delete("/connections/{id:uuid}", operation_id="deleteDataConnection")
async def delete(request: Request, id: UUID) -> JSONResponse:
    return await write(request, "delete", id)


@router.post("/connections/{id:uuid}/probe", operation_id="probeDataConnection", status_code=202)
async def probe(request: Request, id: UUID) -> JSONResponse:
    return await write(request, "probe", id)


@router.get("/jobs/{id}", operation_id="getDataJob")
async def job(request: Request, id: UUID) -> Body:
    return await service(request).job(request.state.context, id)


@router.post("/connections/{id:uuid}/sync", operation_id="syncDataCatalog", status_code=202)
async def sync(request: Request, id: UUID) -> JSONResponse:
    return await write(request, "sync", id)


def catalog(request: Request) -> data.Catalog:
    store: data.Catalog = request.app.state.catalog
    return store


@router.get("/namespaces", operation_id="listDataNamespaces")
async def namespaces(request: Request, connection: UUID, domain: UUID | None = None) -> Body:
    return await catalog(request).namespaces(request.state.context, domain, connection)


@router.get("/tables", operation_id="listDataTables")
async def tables(
    request: Request,
    domain: UUID | None = None,
    connection: UUID | None = None,
    namespace: str | None = None,
    q: str | None = None,
    inUse: bool | None = None,
    cursor: str | None = None,
    pageSize: int | None = None,
) -> Body:
    return await data.list_tables(
        catalog(request),
        request.state.context,
        request.app.state.cursor_keys,
        domain=domain,
        connection=connection,
        namespace=namespace,
        q=q,
        in_use=inUse,
        cursor=cursor,
        page_size_hint=pageSize,
    )


@router.get("/tables/{id}", operation_id="getDataTable")
async def table(request: Request, id: UUID, domain: UUID | None = None) -> JSONResponse:
    detail = await data.table_info(catalog(request), request.state.context, id, domain)
    return JSONResponse(detail, headers={"ETag": etag(detail["table"]["revision"])})


@router.get("/tables/{id}/profile", operation_id="profileDataTable")
async def profile(request: Request, id: UUID, revision: int, domain: UUID | None = None) -> Body:
    return await data.table_profile(catalog(request), request.state.context, id, revision, domain)


@router.get("/status", operation_id="listDataStatus")
async def status(
    request: Request,
    domain: UUID | None = None,
    cursor: str | None = None,
    pageSize: int | None = None,
    tableId: Annotated[list[UUID] | None, Query(min_length=1, max_length=200)] = None,
    q: Annotated[str | None, Query(max_length=200)] = None,
) -> Body:
    return await data.status(
        catalog(request),
        request.state.context,
        request.app.state.cursor_keys,
        domain,
        cursor,
        pageSize,
        tables=tableId,
        q=q,
    )


@router.get("/tables/{id}/snapshots", operation_id="listDataSnapshots")
async def snapshots(
    request: Request,
    id: UUID,
    domain: UUID | None = None,
    cursor: str | None = None,
    pageSize: int | None = None,
) -> Body:
    return await data.snapshots(
        catalog(request),
        request.state.context,
        request.app.state.cursor_keys,
        id,
        domain,
        cursor,
        pageSize,
    )


@router.patch("/tables/{id}", operation_id="updateDataTable")
async def settings(request: Request, id: UUID) -> JSONResponse:
    ctx = request.state.context
    access.web_only(ctx)
    try:
        model = models.DataTableSettings.model_validate_json(await request.body(), strict=True)
    except ValidationError:
        raise DomainError("invalid_input", "请核对时区、水位来源和陈旧阈值。") from None
    body = model.model_dump(mode="json", exclude_unset=True)
    if not body or any(body[k] is None for k in ("staleAfterMinutes", "watermark") if k in body):
        raise DomainError("invalid_input")
    result = await data.table_command(
        catalog(request),
        ctx,
        id,
        if_match(request),
        idempotency_key(request),
        "settings",
        settings=body,
    )
    return revision_response(result)


@router.post("/tables/{id}/recheck", operation_id="recheckDataTable", status_code=202)
async def recheck(request: Request, id: UUID, domain: UUID | None = None) -> JSONResponse:
    access.web_only(request.state.context)
    return write_response(
        await data.table_command(
            catalog(request),
            request.state.context,
            id,
            if_match(request),
            idempotency_key(request),
            "recheck",
            domain=domain,
        )
    )


@router.get("/tables/{id}/exact-count", operation_id="getDataExactCount")
async def exact_count(request: Request, id: UUID) -> Body:
    return await data.exact_count(catalog(request), request.state.context, id)


@router.post("/tables/{id}/exact-count", operation_id="countDataTable", status_code=202)
async def count(request: Request, id: UUID) -> JSONResponse:
    access.web_only(request.state.context)
    return write_response(
        await data.table_command(
            catalog(request),
            request.state.context,
            id,
            if_match(request),
            idempotency_key(request),
            "count",
        )
    )


@router.post("/tables/{id}/confirm-identity", operation_id="confirmDataTableIdentity")
async def confirm_identity(request: Request, id: UUID) -> JSONResponse:
    ctx = request.state.context
    access.web_only(ctx)
    try:
        fields = models.IdentityConfirmation.model_validate_json(await request.body(), strict=True)
    except ValidationError:
        raise DomainError("invalid_input", "请填写 1 至 1,000 字的确认依据。") from None
    result = await data.confirm_identity(
        catalog(request), ctx, id, if_match(request), fields.basis, idempotency_key(request)
    )
    return revision_response(result)


@router.get("/mappings", operation_id="listDataMappings")
async def mappings(request: Request, table: UUID, domain: UUID | None = None) -> Body:
    return await catalog(request).mappings(request.state.context, domain, table)
