"""投影和读取 REST 与 MCP 共用的元数据目录。"""

from typing import Any

from server.kernel import AuthContext, DomainError, OntologyService
from server.kernel.ontology.models import ENABLED_KINDS, object_properties
from server.kernel.storage.read_limits import DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE
from server.mcp.capabilities import capabilities

from .catalog_ranking import rank_types
from .pagination import page
from .support import integer

PAGE_FIELDS = {"pageSize", "cursor"}


def catalog_resources(
    service: OntologyService,
    ctx: AuthContext,
    params: dict[str, str],
    *,
    include_capabilities: bool = False,
    include_guidance: bool = False,
) -> dict[str, Any]:
    principal = None
    if include_capabilities or include_guidance:
        principal = service.authorize(ctx, "metadata:read")
        if principal.role != "consumer":
            raise DomainError("OPERATION_FORBIDDEN", "消费能力说明需要消费令牌", 403)
    kind = params.get("kind")
    if kind and kind not in ENABLED_KINDS | {"property"}:
        raise DomainError("RESOURCE_KIND_DISABLED", "不支持此资源种类")
    status = params.get("status")
    if status and status not in {"experimental", "active", "deprecated"}:
        raise DomainError("SCHEMA_INVALID", "未知资源状态")
    documents = list(service.metadata(ctx).values())
    selected = documents
    if "group" in params:
        group = next(
            (
                d
                for d in documents
                if d["kind"] == "typeGroup" and params["group"] in {d["rid"], d["apiName"]}
            ),
            None,
        )
        if group is None:
            raise DomainError("RESOURCE_NOT_FOUND", "分组不存在", 404)
        selected = [
            d
            for d in documents
            if d["apiName"] in group["members"]
            or d["rid"] == group["rid"]
            or (
                d["kind"] == "linkType"
                and d["source"] in group["members"]
                and d["target"] in group["members"]
            )
        ]
    if kind == "property":
        items = [{**p, "objectTypeRid": d["rid"]} for d in selected for p in object_properties(d)]
    else:
        items = [d for d in selected if kind is None or d["kind"] == kind]
    if status:
        items = [d for d in items if d["status"] == status]
    if params.get("rankForQuestion"):
        if kind != "objectType" or not params.get("q"):
            raise DomainError("SCHEMA_INVALID", "按问题检索需要 kind=objectType 和非空 q")
        items = rank_types(items, documents, params["q"])
    elif params.get("q"):
        items = [
            d
            for d in items
            if params["q"].casefold()
            in (d["apiName"] + d["displayName"] + d["description"]).casefold()
        ]
    result = page(
        service,
        ctx,
        items if params.get("rankForQuestion") else sorted(items, key=lambda d: d["rid"]),
        operation="metadata:read",
        scope="resources",
        parameters={k: v for k, v in params.items() if k not in PAGE_FIELDS},
        size=integer(
            params.get("pageSize"), default=DEFAULT_PAGE_SIZE, minimum=1, maximum=MAX_PAGE_SIZE
        ),
        cursor=params.get("cursor"),
    )
    if include_guidance and principal and (guidance := (principal.scope or {}).get("guidance")):
        result["guidance"] = guidance
    if include_capabilities and principal:
        result["capabilities"] = capabilities(principal).model_dump(exclude_none=True)
    return result


def lookup_type(
    service: OntologyService, ctx: AuthContext, api_name: str, *, include_links: bool = False
) -> dict[str, Any]:
    doc = next(
        (
            d
            for d in service.metadata(ctx).values()
            if d["kind"] in ({"objectType", "linkType"} if include_links else {"objectType"})
            and d["apiName"] == api_name
        ),
        None,
    )
    if doc is None:
        raise DomainError("RESOURCE_NOT_FOUND", "类型不存在", 404)
    return dict(doc)
