"""按检查或审批时冻结的正文编号恢复定义，不读取之后的草稿。"""

from collections.abc import Mapping
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from .actions import action_models
from .effective import DefinitionGraph
from .functions import function_models
from .review import model_domains


async def frozen_graph(conn: AsyncConnection, content_ids: Mapping[str, str]) -> DefinitionGraph:
    """仅供已授权的内部流程按保存的清单回读。核对正文与稳定编号一一对应。"""
    rows = (
        await conn.execute(
            text("""
                SELECT id,body FROM platform.def_content
                WHERE id=ANY(CAST(:contents AS uuid[]))
            """),
            {"contents": [UUID(key) for key in content_ids.values()]},
        )
    ).all()
    graph = DefinitionGraph(row.body for row in rows)
    graph.content_ids = {row.body["stableId"]: str(row.id) for row in rows}
    if graph.content_ids != content_ids:
        raise DomainError("state_conflict", "检查使用的定义版本无法完整恢复，请重新检查。")
    return graph


@dataclass(frozen=True)
class FrozenModel:
    content_id: UUID
    domain_id: UUID
    kind: str


async def frozen_models(
    conn: AsyncConnection, ctx: RequestContext, contents: Mapping[str, str]
) -> dict[UUID, FrozenModel]:
    """按当前权限裁剪冻结的正文编号。先核对链接路径，再核对引用它的规则。"""
    rows = await conn.execute(
        text("""
            SELECT c.id,c.stable_id,c.kind,c.domain_id,
                   CASE WHEN c.kind IN ('function','query','actionType') THEN c.body END AS calculation,
                   CASE WHEN c.kind='linkType' THEN
                       ARRAY[c.body->>'from',c.body->>'to',c.body#>>'{source,objectType}',
                             c.body#>>'{source,fromLink}',c.body#>>'{source,toLink}',c.body->>'attribution']
                   END AS endpoints
            FROM platform.def_content c
            WHERE c.id=ANY(CAST(:ids AS uuid[])) AND c.domain_id=ANY(CAST(:domains AS uuid[]))
        """),
        {"ids": [UUID(key) for key in contents.values()], "domains": list(model_domains(ctx))},
    )
    entries = {str(r.stable_id): r for r in rows if contents.get(str(r.stable_id)) == str(r.id)}
    if any(
        row.calculation and isinstance(row.calculation.get("basis"), dict)
        for row in entries.values()
    ):
        props = await conn.scalars(
            text("""
            SELECT p->>'stableId' FROM platform.def_content c
            CROSS JOIN LATERAL jsonb_array_elements(c.body->'properties') p
            WHERE c.id=ANY(CAST(:ids AS uuid[])) AND c.kind='objectType'
        """),
            {"ids": [row.id for row in entries.values() if row.kind == "objectType"]},
        )
        allowed = set(props)
        entries = {
            k: r
            for k, r in entries.items()
            if not r.calculation
            or not isinstance(r.calculation.get("basis"), dict)
            or r.calculation["basis"]["property"] in allowed
        }
    visible = {}
    for row in entries.values():
        if row.endpoints and any(ref not in entries for ref in row.endpoints if ref):
            continue
        visible[row.stable_id] = FrozenModel(row.id, row.domain_id, row.kind)
    for row in entries.values():
        if row.kind in {"function", "query"} and any(
            UUID(ref) not in visible for ref in function_models(row.calculation)
        ):
            del visible[row.stable_id]
    for row in entries.values():
        if row.kind == "actionType" and any(
            UUID(ref) not in visible for ref in action_models(row.calculation)
        ):
            del visible[row.stable_id]
    return visible
