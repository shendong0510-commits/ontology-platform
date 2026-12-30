"""从锁定的草稿和指定基线提取送审正文指针、链接两端和模型可见范围。"""

from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ..access import api as access


@dataclass(frozen=True)
class ReviewSource:
    """正文摘要只表示直接修改。链接的中间定义影响可见性，不增加第三方审批域。"""

    stable_id: UUID
    kind: str
    domain_id: UUID
    content_id: UUID | None
    body_digest: str | None
    base_digest: str | None
    endpoints: frozenset[UUID] = frozenset()
    references: frozenset[UUID] = frozenset()
    via_domains: frozenset[UUID] = frozenset()
    automatic: bool = False


def model_domains(ctx: RequestContext) -> frozenset[UUID]:
    """按工作区读取模型的资格裁剪冻结项，链接还需每一端及中间定义可读。"""
    return access.permitted_domains(ctx, access.Operation.READ_MODEL)


async def review_names(conn: AsyncConnection, contents: set[UUID]) -> dict[UUID, str]:
    """只接收调用方已核权的一页待办，按送审时的正文取名称。同一项可出现在多张单中。"""
    if not contents:
        return {}
    rows = await conn.execute(
        text("""
            SELECT id,body->>'name' AS name FROM platform.def_content
            WHERE id=ANY(CAST(:ids AS uuid[]))
        """),
        {"ids": list(contents)},
    )
    return {row.id: row.name or "" for row in rows}


async def removal_names(
    conn: AsyncConnection, entries: set[tuple[UUID, int]]
) -> dict[tuple[UUID, int], str]:
    """移除项没有新正文。按待审页中每一项的冻结基线查原名，不受后续发布影响。"""
    if not entries:
        return {}
    keys, releases = zip(*sorted(entries))
    rows = await conn.execute(
        text("""
            SELECT item.id,item.base,c.body->>'name' AS name
            FROM unnest(CAST(:keys AS uuid[]),CAST(:releases AS bigint[])) AS item(id,base)
            JOIN platform.def_release_item r ON r.stable_id=item.id AND r.parent_id IS NULL
                AND r.start_release<=item.base AND (r.end_release IS NULL OR item.base<r.end_release)
            JOIN platform.def_content c ON c.id=r.content_id
        """),
        {"keys": list(keys), "releases": list(releases)},
    )
    return {(r.id, r.base): r.name or "" for r in rows}


async def review_sources(
    conn: AsyncConnection, change_id: UUID, base: int
) -> tuple[ReviewSource, ...]:
    """调用方已锁单。只读本单正文和基线，不用当前成员能看见的局部视图派审。"""
    args = {"change": change_id, "base": base}
    rows = (
        await conn.execute(
            text("""
            SELECT d.stable_id, c.kind, c.domain_id, d.automatic,
                   CASE WHEN NOT d.is_removal THEN c.id END AS content_id,
                   CASE WHEN NOT d.is_removal THEN c.digest END AS digest,
                   b.digest AS base_digest, c.body->>'from' AS first, c.body->>'to' AS last,
                   CASE WHEN c.kind='linkType' THEN c.body->'source' END AS source,
                   CASE WHEN c.kind='actionType' THEN c.body->>'objectType' END AS output
            FROM platform.change_draft d JOIN platform.def_content c ON c.id=d.content_id
            LEFT JOIN platform.def_release_item i ON i.stable_id=d.stable_id
                AND i.start_release<=:base AND (i.end_release IS NULL OR i.end_release>:base)
            LEFT JOIN platform.def_content b ON b.id=i.content_id
            WHERE d.change_id=:change AND d.is_open ORDER BY d.stable_id
        """),
            args,
        )
    ).all()
    refs: dict[UUID, list[UUID]] = {}
    for row in rows:
        # 允许跨域选择对象，写入目标的所属域也必须批准。
        if row.kind == "actionType":
            refs[row.stable_id] = [UUID(row.output)]
            continue
        if row.kind != "linkType":
            continue
        source = row.source or {}
        ends = [row.first, row.last]
        if source.get("kind") == "via":
            ends.extend(source.get(k) for k in ("objectType", "fromLink", "toLink"))
        if not all(ends):
            raise DomainError("state_conflict", "请先补全链接的两端和中间定义。")
        refs[row.stable_id] = [UUID(value) for value in ends]
    domains: dict[UUID, UUID] = {}
    if refs:
        ids = {key for group in refs.values() for key in group}
        result = await conn.execute(
            text("""
                SELECT s.id,c.domain_id
                FROM unnest(CAST(:ids AS uuid[])) s(id)
                LEFT JOIN platform.change_draft d ON d.stable_id=s.id
                    AND d.change_id=:change AND d.is_open
                LEFT JOIN platform.def_release_item i ON i.stable_id=s.id
                    AND i.parent_id IS NULL AND i.start_release<=:base
                    AND (i.end_release IS NULL OR i.end_release>:base)
                JOIN platform.def_content c ON c.id=coalesce(d.content_id,i.content_id)
            """),
            {**args, "ids": sorted(ids)},
        )
        domains = {row.id: row.domain_id for row in result}
        if ids != domains.keys():
            raise DomainError("state_conflict", "引用的定义不在本次送审范围内，请重新检查。")
    return tuple(
        ReviewSource(
            row.stable_id,
            row.kind,
            row.domain_id,
            row.content_id,
            row.digest,
            row.base_digest,
            frozenset(domains[key] for key in refs.get(row.stable_id, [])[:2]),
            frozenset(refs.get(row.stable_id, [])),
            frozenset(domains[key] for key in refs.get(row.stable_id, [])[2:]),
            row.automatic,
        )
        for row in rows
    )
