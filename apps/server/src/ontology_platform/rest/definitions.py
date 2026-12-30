"""工作台定义的读写入口。改动单条件和单项保存条件互相独立。"""

from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request
from starlette.responses import JSONResponse

from ..generated import models
from ..infra.context import RequestContext
from ..infra.errors import DomainError, validate_input
from ..modules.health import api as health
from ..modules.ontology import api as ontology
from ..modules.release import api as release
from .auth import require_web_session
from .protocol import etag, if_match
from .writes import idempotency_key, revision_response

router = APIRouter(dependencies=[Depends(require_web_session)])


async def save(
    request: Request,
    change: UUID,
    body: models.DefinitionDraft,
    item: UUID | None = None,
    expected: int | None = None,
) -> JSONResponse:
    """只有客户端明确提交的字段参与保存和幂等判断。"""
    if isinstance(body.root, models.ObjectDraft):
        schema = ontology.OBJECT_INPUT
    elif isinstance(body.root, models.LinkDraft):
        schema = ontology.LINK_INPUT
    elif isinstance(body.root, models.ActionDraft):
        schema = ontology.ACTION_INPUT
    elif isinstance(body.root, models.QueryDraft):
        schema = ontology.QUERY_INPUT
    elif isinstance(body.root, (models.FunctionDraft, models.AttributionDraft)):
        schema = ontology.FUNCTION_INPUT
    else:
        schema = ontology.REUSABLE_INPUT
    validate_input(schema, await request.json())
    return revision_response(
        await release.save_draft(
            request.app.state.database,
            request.state.context,
            idempotency_key(request),
            change,
            check_sources=health.source_check(request.app.state.catalog),
            functions=request.app.state.functions.check_function,
            params={
                "id": str(item) if item else None,
                "expected": expected,
                # 清单时间保留原始偏移写法，不能经日期序列化改变已确认的字段。
                "document": await request.json()
                if isinstance(
                    body.root, (models.FunctionDraft, models.QueryDraft, models.ActionDraft)
                )
                else body.model_dump(mode="json", by_alias=True, exclude_unset=True),
            },
        )
    )


@router.post("/changes/{id}/drafts", operation_id="createDefinitionDraft")
async def create_definition(
    request: Request, id: UUID, body: models.DefinitionDraft
) -> JSONResponse:
    """同一幂等键重试可找回首次分配的对象和属性标识。"""
    return await save(request, id, body)


def save_condition(request: Request) -> int | None:
    """星号只允许首次创建。已有资源使用该资源的强校验值。"""
    absent = request.headers.getlist("If-None-Match")
    if absent and (absent != ["*"] or "If-Match" in request.headers):
        raise DomainError("invalid_input", "请仅提供一项有效的保存条件。")
    return None if absent else if_match(request)


@router.put("/changes/{id}/drafts/{stableId}", operation_id="saveDefinitionDraft")
async def update_definition(
    request: Request,
    id: UUID,
    stableId: UUID,
    body: models.DefinitionDraft | models.DraftRemoval | models.ObjectRestoreRequest,
) -> JSONResponse:
    """首次编辑已发布项用星号，已有草稿用单项 ETag。"""
    if isinstance(body, models.ObjectRestoreRequest):
        raw = await request.json()
        if (
            type(raw["restoreRelease"]) is not int
            or type(raw["currentRelease"]) is not int
            or ("withdrawDraft" in raw and raw["withdrawDraft"] is not True)
        ):
            raise DomainError("invalid_input")
        return revision_response(
            await release.restore_object(
                request.app.state.database,
                request.state.context,
                idempotency_key(request),
                id,
                params={
                    "id": str(stableId),
                    "expected": save_condition(request),
                    "restoreRelease": body.restoreRelease,
                    "currentRelease": body.currentRelease,
                    **({"withdrawDraft": True} if body.withdrawDraft else {}),
                },
                check_sources=health.source_check(request.app.state.catalog),
            )
        )
    if isinstance(body, models.DraftRemoval):
        raw = await request.json()
        if list(raw) != ["remove"] or raw["remove"] is not True:
            raise DomainError("invalid_input")
        return await adjust_item(request, id, stableId, save_condition(request), withdraw=False)
    return await save(request, id, body, stableId, save_condition(request))


@router.delete("/changes/{id}/drafts/{stableId}", operation_id="withdrawDefinitionDraft")
async def withdraw_definition(request: Request, id: UUID, stableId: UUID) -> JSONResponse:
    """撤回本单的整项修改。"""
    return await adjust_item(request, id, stableId, if_match(request), withdraw=True)


async def adjust_item(
    request: Request, change: UUID, item: UUID, expected: int | None, *, withdraw: bool
) -> JSONResponse:
    return revision_response(
        await release.save_draft(
            request.app.state.database,
            request.state.context,
            idempotency_key(request),
            change,
            params={"id": str(item), "expected": expected, "withdraw": withdraw},
        )
    )


@router.get("/graph", operation_id="getTypeGraph")
async def type_graph(
    request: Request,
    domainId: UUID | None = None,
    change: UUID | None = None,
    label: str | None = Query(None, max_length=100),
    focus: UUID | None = None,
) -> JSONResponse:
    """图中只显示定义和关系。对象数量由授权查询提供。"""
    graph = await ontology.type_graph(
        request.app.state.definitions, request.state.context, change, domainId, label, focus
    )
    # 计数由工作台按可见的已发布节点另取，避免首连或慢表阻塞图与草稿。
    return JSONResponse(graph)


@router.get("/graph/views", operation_id="listGraphViews")
async def list_views(
    request: Request, domainId: UUID | None = None, change: UUID | None = None
) -> JSONResponse:
    return JSONResponse(
        await ontology.list_graph_views(
            request.app.state.definitions, request.state.context, domainId, change
        )
    )


@router.put("/graph/views/{viewId}", operation_id="saveGraphView")
async def save_view(
    request: Request,
    viewId: UUID,
    body: models.GraphViewUpdate,
    domainId: UUID | None = None,
    change: UUID | None = None,
) -> JSONResponse:
    return revision_response(
        await ontology.write_graph_view(
            request.app.state.definitions,
            request.state.context,
            idempotency_key(request),
            viewId,
            domainId,
            change,
            save_condition(request),
            body.model_dump(mode="json"),
        )
    )


@router.delete("/graph/views/{viewId}", operation_id="deleteGraphView")
async def delete_view(request: Request, viewId: UUID, domainId: UUID | None = None) -> JSONResponse:
    return revision_response(
        await ontology.write_graph_view(
            request.app.state.definitions,
            request.state.context,
            idempotency_key(request),
            viewId,
            domainId,
            None,
            if_match(request),
            None,
        )
    )


@router.put("/graph/layouts/{domain}/{label}", operation_id="saveGraphLayout")
async def save_graph_layout(
    request: Request,
    domain: UUID,
    label: str,
    body: models.GraphLayoutUpdate,
    change: UUID | None = None,
) -> JSONResponse:
    """坐标的写入条件只使用布局修订，与改动单和定义分开。"""
    return revision_response(
        await ontology.save_layout(
            request.app.state.definitions,
            request.state.context,
            idempotency_key(request),
            domain,
            label,
            change,
            save_condition(request),
            body.model_dump()["positions"],
        )
    )


@router.get("/changes/{id}/workspace", operation_id="getChangeWorkspace")
async def workspace(
    request: Request,
    id: UUID,
    domainId: UUID | None = None,
    q: str = "",
    pageSize: int | None = None,
    cursor: str | None = None,
) -> JSONResponse:
    """从地址中的改动单恢复可见列表。"""
    return JSONResponse(
        await request.app.state.definitions.page(
            reading(request, id, None), id, domainId, q, pageSize, cursor, workspace=True
        )
    )


type Kind = Literal[
    "objectType",
    "linkType",
    "interface",
    "sharedProperty",
    "valueType",
    "function",
    "query",
    "actionType",
]
type Status = Literal["trial", "active", "deprecated"]


def reading(request: Request, change: UUID | None, number: int | None) -> RequestContext:
    """历史只认对应发布。网页协议响应头也使用实际读到的发布号。"""
    ctx: RequestContext = request.state.context
    if number is not None:
        if change is not None:
            raise DomainError("invalid_input", "历史发布不能叠加改动单。")
        if number < 0 or number > ctx.release:
            raise DomainError("not_found")
        ctx.release = number
    return ctx


@router.get("/definitions", operation_id="listDefinitions")
async def definitions(
    request: Request,
    change: UUID | None = None,
    domainId: UUID | None = None,
    q: str = "",
    pageSize: int | None = None,
    cursor: str | None = None,
    kind: Kind = "objectType",
    objectType: UUID | None = None,
    label: str | None = None,
    status: Status | None = None,
    release: int | None = None,
) -> JSONResponse:
    """按当前身份和授权分页，不返回整份属性配置。"""
    return JSONResponse(
        await request.app.state.definitions.page(
            reading(request, change, release),
            change,
            domainId,
            q,
            pageSize,
            cursor,
            kind,
            objectType,
            label,
            status,
        )
    )


@router.get("/definitions/counts", operation_id="getDefinitionCounts")
async def get_definition_counts(
    request: Request,
    change: UUID | None = None,
    domainId: UUID | None = None,
    release: int | None = None,
) -> JSONResponse:
    return JSONResponse(
        await request.app.state.definitions.counts(
            reading(request, change, release), change, domainId
        )
    )


@router.get("/definitions/search", operation_id="searchDefinitions")
async def search_definitions(
    request: Request,
    change: UUID | None = None,
    domainId: UUID | None = None,
    q: str = "",
    pageSize: int | None = None,
    cursor: str | None = None,
    kind: Kind | None = None,
    label: str | None = None,
    status: Status | None = None,
    release: int | None = None,
) -> JSONResponse:
    """跨种类检索定义的业务名称、别名和可见 API 名。"""
    return JSONResponse(
        await request.app.state.definitions.page(
            reading(request, change, release),
            change,
            domainId,
            q,
            pageSize,
            cursor,
            kind,
            label=label,
            status=status,
            search=True,
        )
    )


@router.get("/definitions/{id}/history", operation_id="listObjectHistory")
async def object_history(
    request: Request,
    id: UUID,
    change: UUID | None = None,
    pageSize: int | None = None,
    cursor: str | None = None,
) -> JSONResponse:
    return JSONResponse(
        await release.list_object_history(
            request.app.state.database,
            request.state.context,
            request.app.state.cursor_keys,
            id,
            change,
            pageSize,
            cursor,
        )
    )


@router.get("/definitions/{id}/uses", operation_id="listDefinitionUses")
async def uses(
    request: Request,
    id: UUID,
    change: UUID | None = None,
    view: Literal["direct", "impact"] = "direct",
    pageSize: int | None = None,
    cursor: str | None = None,
    release: int | None = None,
) -> JSONResponse:
    """查当前引用或改动影响，只统计有权看到的顶层使用者。"""
    return JSONResponse(
        await request.app.state.definitions.uses(
            reading(request, change, release), change, id, view, pageSize, cursor
        )
    )


@router.get("/definitions/access-catalog", operation_id="listAccessDefinitions")
async def access_catalog(
    request: Request, pageSize: int | None = None, cursor: str | None = None
) -> JSONResponse:
    """数据范围管理只读已发布的按厂类型和敏感属性。"""
    return JSONResponse(
        await ontology.access_catalog(
            request.app.state.database,
            request.state.context,
            request.app.state.cursor_keys,
            pageSize,
            cursor,
        )
    )


@router.get("/definitions/name-check", operation_id="checkDefinitionName")
async def check_name(
    request: Request,
    change: UUID,
    apiName: str,
    stableId: UUID | None = None,
    objectType: UUID | None = None,
) -> JSONResponse:
    """判重只给提示，不预占未发布的名字。"""
    return JSONResponse(
        await request.app.state.definitions.name_check(
            request.state.context, change, apiName, stableId, objectType
        )
    )


@router.get("/definitions/{id}", operation_id="getDefinition")
async def definition(
    request: Request, id: str, change: UUID | None = None, release: int | None = None
) -> JSONResponse:
    """草稿重开时使用当前内容和对应的单项 ETag。"""
    data = await request.app.state.definitions.detail(reading(request, change, release), change, id)
    headers = {}
    if "revision" in data:
        headers["ETag"] = etag(data["revision"])
        data.setdefault("findings", []).extend(health.check_definition(data["document"]))
    if data["document"].get("source", {}).get("kind") == "table":
        data.setdefault("findings", []).extend(
            await health.mapping_findings(
                request.app.state.catalog, request.state.context, data["document"]
            )
        )
    return JSONResponse(data, headers=headers)
