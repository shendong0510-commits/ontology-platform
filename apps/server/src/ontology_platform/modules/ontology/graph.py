"""先投影可见的对象与关系，再折叠主标签、合并两端相同的连线。"""

from base64 import urlsafe_b64encode
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from .browse import hit, link_summary
from .definitions import Definitions
from .view import LINKS, query_args

# 本组节点的直接关系及本组维护的链接可以带出端点，不经公共节点继续扩展。
_GRAPH = text(
    LINKS
    + """
    , roots AS (
        SELECT stable_id,domain_id FROM documents
        WHERE CAST(:domain AS uuid) IS NULL OR domain_id IN (:domain,CAST(:public AS uuid))
    ), attached AS (
        SELECT l.* FROM links l
        LEFT JOIN roots a ON a.stable_id=(l.body->>'from')::uuid
        LEFT JOIN roots b ON b.stable_id=(l.body->>'to')::uuid
        WHERE (CAST(:focus AS uuid) IS NULL
               OR :focus IN ((l.body->>'from')::uuid,(l.body->>'to')::uuid))
          AND (CAST(:domain AS uuid) IS NULL OR :domain IN (a.domain_id,b.domain_id,l.domain_id)
            OR (a.domain_id=:public AND b.domain_id=:public AND l.domain_id IN (:domain,:public)))
    ), cards AS (
        SELECT stable_id FROM roots WHERE CAST(:focus AS uuid) IS NULL OR stable_id=:focus
        UNION SELECT (body->>'from')::uuid FROM attached
        UNION SELECT (body->>'to')::uuid FROM attached
    )
    SELECT d.stable_id,d.body - 'properties' AS body,d.model,d.revision,
           NULL AS from_name,NULL AS to_name,NULL AS from_api,NULL AS to_api,
           NULL::jsonb AS endpoint_marks
    FROM documents d JOIN cards USING (stable_id)
    UNION ALL
    SELECT stable_id,body,model,revision,from_name,to_name,from_api,to_api,endpoint_marks FROM attached
    ORDER BY stable_id
"""
)


def label_key(label: str | None) -> str:
    """路径键区分全域、未分组和同名的自定义标签，斜杠不参与路由。"""
    if label is None:
        return "all"
    if not label:
        return "ungrouped"
    return "tag." + urlsafe_b64encode(label.encode()).decode().rstrip("=")


def group_cards(
    nodes: list[Data], domain: UUID | None, key: str
) -> tuple[list[Data], dict[str, str]]:
    """只折叠本域未选中的组，返回成员到折叠卡片的映射。"""
    groups: dict[str, Data] = {}
    folded: dict[str, str] = {}
    for node in nodes:
        owner = node["domainId"]
        if domain and owner != str(domain):
            continue
        label = node.get("labels", {}).get("primary", "")
        group_key = label_key(label)
        card = f"group:{owner}:{group_key}"
        if card not in groups:
            groups[card] = {
                "id": card,
                "domainId": owner,
                "label": label,
                "memberCount": 0,
                "collapsed": key not in ("all", group_key),
            }
        groups[card]["memberCount"] += 1
        if groups[card]["collapsed"]:
            folded[node["id"]] = card
    if key != "all" and f"group:{domain}:{key}" not in groups:
        raise DomainError("not_found")
    return list(groups.values()), folded


def bundle(links: list[Data], folded: dict[str, str]) -> list[Data]:
    """一条线可包含两个方向。只隐藏折叠组内部关系，保留对象的自环。"""
    edges: dict[frozenset[str], Data] = {}
    for link in links:
        source: str = link["from"]
        target: str = link["to"]
        start, end = folded.get(source, source), folded.get(target, target)
        if start == end and source in folded:
            continue
        pair = frozenset((start, end))
        if pair not in edges:
            edges[pair] = {"from": start, "to": end, "count": 0, "links": []}
        edges[pair]["links"].append(link)
        edges[pair]["count"] += 1
    return list(edges.values())


async def project(
    conn: AsyncConnection,
    ctx: RequestContext,
    change: UUID | None,
    domain: UUID | None,
    key: str,
    focus: UUID | None = None,
) -> Data:
    """读图和写布局共用同一套卡片范围。业务视图不包含关系的技术信息。"""
    if domain:
        access.require(ctx, access.Operation.READ_MANUAL, access.ResourceRef(domain))
    public = next((key for key, facts in ctx.domains.items() if facts.public), None)
    result = await conn.execute(
        _GRAPH,
        {**query_args(ctx, None, change), "domain": domain, "public": public, "focus": focus},
    )
    nodes, links = [], []
    for row in result:
        if row.body["kind"] == "objectType":
            nodes.append(hit(row.body, row.model, row.revision))
        else:
            links.append(link_summary(dict(row._mapping)))
    if focus and not nodes:
        raise DomainError("not_found")
    groups, folded = group_cards(nodes, domain, key)
    return {
        "nodes": [node for node in nodes if node["id"] not in folded],
        "groups": groups,
        "edges": bundle(links, folded),
        "labelKey": key,
        "canSave": bool(
            domain and access.can(ctx, access.Operation.EDIT, access.ResourceRef(domain))
        ),
    }


def card_ids(graph: Data) -> set[str]:
    """只允许操作在这张图上实际绘制的对象和折叠组。"""
    return {n["id"] for n in graph["nodes"]} | {g["id"] for g in graph["groups"] if g["collapsed"]}


async def type_graph(
    definitions: Definitions,
    ctx: RequestContext,
    change: UUID | None,
    domain: UUID | None,
    label: str | None,
    focus: UUID | None,
) -> Data:
    """在同一快照里校验改动单、聚合关系、读取独立布局。"""
    if label is not None and (not domain or focus):
        raise DomainError("invalid_input", "按标签查看时，请指定一个分组并退出聚焦。")
    key = label_key(label)
    async with definitions.view(ctx, change) as (conn, meta):
        graph = await project(conn, ctx, change, domain, key, focus)
        graph.update(meta, positions=[])
        if not domain:
            return graph
        graph["domainId"] = str(domain)
        layout = (
            await conn.execute(
                text("""
                    SELECT revision,positions FROM platform.graph_layout
                    WHERE domain_id=:domain AND label_key=:key
                """),
                {"domain": domain, "key": key},
            )
        ).one_or_none()
        if layout:
            allowed = card_ids(graph)
            graph["revision"] = layout.revision
            graph["positions"] = [
                {"id": card, **xy} for card, xy in layout.positions.items() if card in allowed
            ]
        return graph
