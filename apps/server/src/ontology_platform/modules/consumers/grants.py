"""按签发方定位唯一客户端，核对开放资源、可用操作和连接依赖。"""

from collections.abc import Iterable, Mapping
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import ApplicationAccess, RequestContext, ResourceGrant
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data
from ..access import api as access
from ..ontology import api as ontology

type Grants = dict[UUID, ResourceGrant]
EXPOSED = {
    "objectType": {"read", "aggregate"},
    "interface": {"read", "aggregate"},
    "linkType": {"read"},
    "function": {"call"},
    "query": {"call"},
    "actionType": {"validate", "submit"},
}


def registered_function(doc: Data) -> bool:
    """只有已接入登记的实现能单独授权，分摊规则不单开。"""
    if doc.get("kind") == "query":
        return bool(doc["implementation"]["kind"] == "view")
    return doc.get("kind") == "function" and doc["implementation"]["kind"] in {
        "expression",
        "python",
    }


async def resources(conn: AsyncConnection, app: UUID) -> Grants:
    """只读授权表。发布的有效定义由目录按请求的发布号另取。"""
    rows = await conn.execute(
        text("""
            SELECT resource_id,domain_id,operations,properties,kind
            FROM platform.consumer_grant WHERE app_id=:app
        """),
        {"app": app},
    )
    return {
        row.resource_id: ResourceGrant(
            row.domain_id, frozenset(row.operations), frozenset(row.properties), row.kind
        )
        for row in rows
    }


async def resolve_app(
    conn: AsyncConnection, issuer: str, client_id: str
) -> ApplicationAccess | None:
    """在成员与发布号的同一个请求快照中取授权。停用和移除不依赖缓存失效。"""
    row = (
        await conn.execute(
            text("""
                SELECT a.id,a.api_name,c.purpose,c.valid_after
                FROM platform.consumer_client c JOIN platform.consumer_app a ON a.id=c.app_id
                WHERE c.issuer=:issuer AND c.client_id=:client AND c.removed_at IS NULL
                  AND a.status='active'
            """),
            {"issuer": issuer, "client": client_id},
        )
    ).first()
    if row is None:
        return None
    return ApplicationAccess(
        row.id, True, await resources(conn, row.id), row.api_name, row.purpose, row.valid_after
    )


def application_resolver(issuer: str) -> access.ApplicationResolver:
    """签发方固定为令牌验证器的配置，不读取调用者自报的请求参数。"""

    async def resolve(conn: AsyncConnection, client_id: str) -> ApplicationAccess | None:
        return await resolve_app(conn, issuer, client_id)

    return resolve


def tool_names(grants: Mapping[UUID, ResourceGrant], submit: bool) -> list[str]:
    """计算开放操作允许的固定工具名。预览上限和实际部署的工具登记分开。"""
    names = {"list_definitions", "search_definitions", "get_definitions", "review_references"}
    for grant in grants.values():
        ops = grant.operations
        if grant.kind in {"objectType", "interface"}:
            if "read" in ops:
                names.update(("lookup_objects", "query_objects"))
            if "aggregate" in ops:
                names.add("aggregate_objects")
        if "call" in ops:
            names.update(("call_function", "get_rule", "get_metrics"))
            if grant.kind == "query":
                names.update(("get_measure", "get_measure_v2", "get_measure_v3"))
        if "validate" in ops:
            names.update(
                ("describe_action", "validate_action", "validate_actions", "list_action_candidates")
            )
        if "submit" in ops and submit:
            names.update(("submit_action", "check_action"))
    return sorted(names)


def visible_tools(ctx: RequestContext, visible: set[str]) -> list[str]:
    """从成员可见的授权计算上限，避免从工具名推知被遮蔽的能力。"""
    app = ctx.authorization
    if not app or not app.active or ctx.application != app.id or "platform:read" not in ctx.scopes:
        return []
    grants = {key: grant for key, grant in app.resources.items() if str(key) in visible}
    return tool_names(grants, app.purpose == "submit" and "platform:submit" in ctx.scopes)


def link_dependencies(doc: Data, graph: ontology.DefinitionGraph) -> set[str]:
    """外键属性由持有它的类型开放。经中间对象时还需两条组成链接。"""
    source = doc["source"]
    fields = {doc["from"], doc["to"]} | {
        source[k] for k in ("property", "objectType", "fromLink", "toLink") if k in source
    }
    if doc.get("attribution") and (weight := graph.attribution_weight(doc)):
        fields.add(weight)
    return fields


def readable_keys(graph: ontology.DefinitionGraph, grants: Grants) -> set[str]:
    """按本次视图核对主键和标题，避免换版后拿旧勾选项作为新类型的读取凭据。"""
    readable: set[str] = set()
    for resource, grant in grants.items():
        key = str(resource)
        doc = graph.documents.get(key)
        if not doc or "read" not in grant.operations or str(grant.domain_id) != doc["domainId"]:
            continue
        if grant.kind == "objectType":
            props = {str(p) for p in grant.properties if graph.owners.get(str(p)) == key}
            if not {doc["primaryKey"], doc["title"]} <= props:
                continue
            readable.update(props)
        readable.add(key)
    return readable


def missing_inputs(
    graph: ontology.DefinitionGraph, doc: Data, grants: Grants, readable: set[str]
) -> tuple[set[str], set[str]]:
    """校验应用的结构授权。此处不代入操作者的域、厂或敏感放行。"""
    if doc["kind"] == "actionType":
        models, fields = ontology.action_dependencies(doc, graph)
        missing = (models | fields) - readable
        for key in models:
            target = graph.documents.get(key, {})
            if target.get("kind") not in {"function", "query"}:
                continue
            grant = grants.get(UUID(key))
            if grant and "call" in grant.operations and str(grant.domain_id) == target["domainId"]:
                missing.discard(key)
        return missing, set()
    models, fields = ontology.function_dependencies(doc, graph.documents)
    aggregate = {
        key
        for key in ontology.function_aggregates(doc)
        if UUID(key) not in grants or "aggregate" not in grants[UUID(key)].operations
    }
    return (models | fields) - readable, aggregate


def validate_grant(
    graph: ontology.DefinitionGraph, current: Grants, resource: UUID, body: Data | None
) -> ResourceGrant | None:
    """用替换后的整份范围检查双向依赖。应用停用期间也不能留下失效依赖。"""
    old = current.get(resource)
    doc = graph.documents.get(str(resource))
    if not doc or doc["kind"] not in EXPOSED or (body is None and not old):
        raise DomainError("not_found")
    if doc["kind"] in {"function", "query"} and not registered_function(doc):
        raise DomainError("not_found")
    updated = current.copy()
    updated.pop(resource, None)
    grant = None
    if body is not None:
        ops = frozenset(body["operations"])
        props = frozenset(UUID(p) for p in body.get("properties", []))
        if len(ops) != len(body["operations"]) or len(props) != len(body.get("properties", [])):
            raise DomainError("invalid_input", "操作和属性不能重复。")
        kind = doc["kind"]
        if not ops or not ops <= EXPOSED[kind]:
            raise DomainError("invalid_input", "请核对资源允许的操作。")
        if kind == "actionType" and "validate" not in ops:
            raise DomainError("invalid_input", "请先开放行动预检。")
        if kind == "objectType":
            allowed = {UUID(p["stableId"]) for p in doc["properties"]}
            if not {UUID(doc["primaryKey"]), UUID(doc["title"])} <= props <= allowed:
                raise DomainError(
                    "invalid_input",
                    fields=[field_error(["properties"], "请选择本类型的属性，包含主键和标题。")],
                )
            if any(
                p.get("status") == "deprecated"
                and UUID(p["stableId"]) in props
                and (not old or UUID(p["stableId"]) not in old.properties)
                for p in doc["properties"]
            ):
                raise DomainError("state_conflict", "停用的属性不能新开放。")
        elif props:
            raise DomainError("invalid_input", "只有对象类型可指定开放的属性。")
        if doc.get("status") == "deprecated" and (
            not old or ops - old.operations or props - old.properties
        ):
            raise DomainError("state_conflict", "停用的定义只能收窄或收回开放范围。")
        grant = ResourceGrant(UUID(doc["domainId"]), ops, props, kind)
        updated[resource] = grant

    readable = readable_keys(graph, updated)
    withdrawn = readable_keys(graph, current) - readable
    blocked = []
    for key, item in updated.items():
        if item.kind in ("function", "query", "actionType"):
            definition = graph.documents[str(key)]
            missing, aggregate = missing_inputs(graph, definition, updated, readable)
            if (
                (key == resource and (missing or aggregate))
                or missing & withdrawn
                or str(resource) in aggregate
                or str(resource) in missing
            ):
                needs = []
                calls = {
                    k
                    for k in missing
                    if graph.documents.get(k, {}).get("kind") in {"function", "query"}
                }
                for ids, operation in (
                    (missing - calls, "读取"),
                    (aggregate, "统计"),
                    (calls, "调用"),
                ):
                    if ids:
                        names = "、".join(sorted(graph.names[k] for k in ids))
                        needs.append(f"{names} 的{operation}权限")
                blocked.append(
                    field_error(
                        ["grants", key], f"“{definition['name']}”需要{'，以及'.join(needs)}。"
                    )
                )
            continue
        if item.kind != "linkType":
            continue
        link = graph.documents[str(key)]
        dependencies = link_dependencies(link, graph)
        if not dependencies <= readable and (key == resource or dependencies & withdrawn):
            blocked.append(
                field_error(
                    ["grants", key],
                    f"请核对“{link['name']}”两端类型、键属性、所经链接及分摊权重的读取权限。",
                )
            )
    if blocked:
        raise DomainError("state_conflict", "开放范围未覆盖所需的依赖。", fields=blocked)
    return grant


async def lock_resources(conn: AsyncConnection, ids: Iterable[UUID]) -> None:
    """开放和实际移除共用稳定的锁顺序，检查语句在拿齐锁后执行。"""
    values = sorted(set(ids))
    if values:
        await conn.execute(
            text("""
                SELECT pg_advisory_xact_lock(hashtextextended(id::text,0))
                FROM unnest(CAST(:keys AS uuid[])) AS target(id) ORDER BY id
            """),
            {"keys": values},
        )


async def opened_owners(conn: AsyncConnection, ids: set[UUID]) -> dict[UUID, set[UUID]]:
    """按实际开放范围查应用负责人。停用的应用只要保留授权，仍须参与迁移。"""
    owners: dict[UUID, set[UUID]] = {}
    if ids:
        rows = await conn.execute(
            text("""
            SELECT DISTINCT k.id,a.owner_id FROM platform.consumer_grant g
            JOIN platform.consumer_app a ON a.id=g.app_id
            CROSS JOIN LATERAL unnest(array_prepend(g.resource_id,g.properties)) k(id)
            WHERE k.id=ANY(CAST(:ids AS uuid[]))
        """),
            {"ids": list(ids)},
        )
        for item, owner in rows:
            owners.setdefault(item, set()).add(owner)
    return owners


async def lock_opened(conn: AsyncConnection, removed: Iterable[UUID]) -> set[UUID]:
    """既查顶层资源也查内嵌属性。已停用应用保留开放范围，仍阻止移除。"""
    ids = list(removed)
    if not ids:
        return set()
    await lock_resources(conn, ids)
    return set(
        await conn.scalars(
            text("""
            SELECT DISTINCT app_id FROM platform.consumer_grant
            WHERE resource_id=ANY(CAST(:keys AS uuid[])) OR properties && CAST(:keys AS uuid[])
        """),
            {"keys": ids},
        )
    )


async def check_removal(
    conn: AsyncConnection, before: ontology.DefinitionGraph, after: ontology.DefinitionGraph
) -> None:
    """送审与发布共同核对实际差集。拒绝信息不暴露应用或无权定义。"""
    if await lock_opened(conn, ontology.removed_ids(before, after)):
        raise DomainError(
            "publication_blocked", "仍有应用开放了待移除的定义或属性。", step="consumers"
        )


async def check_dependencies(
    conn: AsyncConnection, before: ontology.DefinitionGraph, after: ontology.DefinitionGraph
) -> None:
    """送审与发布均检查同一候选图。原位换版即使没有移除项，也可能引入未开放输入。"""
    await check_removal(conn, before, after)
    if not any(
        registered_function(doc) or doc.get("kind") == "actionType" or doc.get("attribution")
        for doc in after.documents.values()
    ):
        return
    rows = await conn.execute(
        text("""
        SELECT app_id,resource_id,domain_id,operations,properties,kind
        FROM platform.consumer_grant
        WHERE app_id IN (SELECT app_id FROM platform.consumer_grant
                         WHERE kind IN ('function','query','actionType','linkType'))
    """)
    )
    by_app: dict[UUID, Grants] = {}
    for row in rows:
        by_app.setdefault(row.app_id, {})[row.resource_id] = ResourceGrant(
            row.domain_id, frozenset(row.operations), frozenset(row.properties), row.kind
        )
    for grants in by_app.values():
        readable = readable_keys(after, grants)
        for key, grant in grants.items():
            doc = after.documents.get(str(key))
            if grant.kind == "linkType" and doc and doc.get("attribution"):
                missing = not link_dependencies(doc, after) <= readable
            elif grant.kind in ("function", "query", "actionType"):
                missing = doc is None or any(missing_inputs(after, doc, grants, readable))
            else:
                continue
            if missing:
                raise DomainError(
                    "publication_blocked",
                    "已有应用的开放范围未覆盖新版定义的依赖，请核对授权或先收回该定义。",
                    step="consumers",
                )
