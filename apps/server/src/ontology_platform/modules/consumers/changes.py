"""在开放范围或发布所在事务里保留应用内有序记录，审批只展示可见项涉及的应用。"""

import json
from collections.abc import Iterable
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.idempotency import Data
from ..access import api as access
from ..ontology import api as ontology


def can_read_apps(ctx: RequestContext) -> bool:
    """平台管理员和至少一个域的负责人可以查看应用。"""
    return bool(access.can(ctx, access.Operation.APPS)) or any(
        access.can(ctx, access.Operation.READ_APP, access.ResourceRef(domain))
        for domain in ctx.domains
    )


async def impact(
    conn: AsyncConnection, ctx: RequestContext, visible: Iterable[str]
) -> list[Data] | None:
    """输入已在两版图中裁剪。没有查看权时不返回数量，空清单与未采集使用情况分开。"""
    if not can_read_apps(ctx):
        return None
    rows = await conn.execute(
        text("""
            SELECT a.id,a.name,m.name AS owner
            FROM platform.consumer_app a JOIN platform.member m ON m.id=a.owner_id
            WHERE EXISTS (
                SELECT FROM platform.consumer_grant g WHERE g.app_id=a.id
                AND (g.resource_id=ANY(CAST(:ids AS uuid[])) OR g.properties && CAST(:ids AS uuid[]))
            ) ORDER BY a.name,a.id
        """),
        {"ids": [UUID(k) for k in visible]},
    )
    return [{"id": str(r.id), "name": r.name, "ownerName": r.owner} for r in rows]


async def record_change(
    conn: AsyncConnection, app: UUID, release: int, kind: str, summary: Data, tools: bool
) -> None:
    """只记录稳定标识和变化事实，读取记录时再按当时的访问权限筛选。"""
    await conn.execute(
        text("""
            WITH changed AS (
                UPDATE platform.consumer_app SET change_seq=change_seq+1 WHERE id=:app
                RETURNING id,change_seq
            )
            INSERT INTO platform.consumer_change(app_id,seq,release,kind,summary,tools_changed)
            SELECT id,change_seq,:release,:kind,CAST(:summary AS jsonb),:tools FROM changed
        """),
        {
            "app": app,
            "release": release,
            "kind": kind,
            "summary": json.dumps(summary),
            "tools": tools,
        },
    )


async def record_release(
    conn: AsyncConnection, result: ontology.Publication, graph: ontology.DefinitionGraph
) -> None:
    """从实际变化的区间反查受影响的在用应用，未开放的属性不进入摘要。"""
    ids = result.changed | result.removed
    if not ids:
        return
    rows = await conn.execute(
        text("""
            SELECT g.app_id,array_agg(DISTINCT k ORDER BY k) AS affected
            FROM platform.consumer_grant g JOIN platform.consumer_app a ON a.id=g.app_id
            CROSS JOIN LATERAL unnest(array_append(g.properties,g.resource_id)) AS item(k)
            WHERE a.status='active' AND k=ANY(CAST(:ids AS uuid[]))
            GROUP BY g.app_id ORDER BY g.app_id
        """),
        {"ids": sorted(ids)},
    )
    deprecated = {
        d["stableId"]
        for doc in graph.documents.values()
        for d in (doc, *doc.get("properties", []))
        if d.get("status") == "deprecated"
    }
    for row in rows:
        summary: Data = {"changed": [], "removed": [], "deprecated": []}
        for key in row.affected:
            category = (
                "removed"
                if key in result.removed
                else ("deprecated" if str(key) in deprecated else "changed")
            )
            summary[category].append(str(key))
        await record_change(conn, row.app_id, result.release, "release", summary, False)
