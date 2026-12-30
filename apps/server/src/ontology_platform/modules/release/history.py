"""从生效区间复原发布差异，以查看人现在的权限裁剪送审项、任务和影响。"""

from collections.abc import Sequence
from uuid import UUID

from sqlalchemy import RowMapping, text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra import audit, idempotency
from ...infra.config import CursorKeys
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data, Reference, Result
from ...infra.pagination import Cursor, page_size
from ..access import api as access
from ..consumers import api as consumers
from ..ontology import api as ontology
from .changes import load, require_author
from .impact import ReviewView
from .merges import start_merge
from .review_plan import Items
from .review_queue import review_snapshot
from .review_reads import read_tasks
from .submissions import frozen_items
from .writes import refresh

_SUMMARY = """
    SELECT r.release,r.published_by,r.change_id,r.version,c.title,c.main_domain_id,s.submitted_by
"""
_VISIBLE = """
    FROM platform.release_record r
    JOIN platform.change_set c ON c.id=r.change_id
    JOIN platform.change_submission s USING (change_id,version)
    WHERE r.release<=:head AND EXISTS (
        SELECT FROM platform.change_submission_item i
        WHERE i.change_id=r.change_id AND i.version=r.version
            AND i.read_domains <@ CAST(:readable AS uuid[])
            AND i.domain_id=ANY(CAST(:history AS uuid[]))
    )
"""


def scope(current: RequestContext) -> Data:
    history = access.permitted_domains(current, access.Operation.HISTORY)
    if not history:
        raise DomainError("forbidden")
    return {
        "readable": list(ontology.model_domains(current)),
        "history": list(history),
        "head": current.release,
    }


async def summaries(conn: AsyncConnection, rows: Sequence[RowMapping]) -> list[Data]:
    """列表只按页查成员和发布时刻，不恢复整张图。"""
    if not rows:
        return []
    times = await ontology.release_times(conn, (row["release"] for row in rows))
    names = await access.authors(
        conn,
        {
            (row[actor], row["main_domain_id"])
            for row in rows
            for actor in ("published_by", "submitted_by")
        },
    )
    return [
        {
            "release": row["release"],
            "publishedAt": times[row["release"]].isoformat(),
            "changeId": str(row["change_id"]),
            "title": row["title"],
            "version": row["version"],
            "publishedBy": str(row["published_by"]),
            "publishedByName": names[row["published_by"], row["main_domain_id"]].name,
            "submittedBy": str(row["submitted_by"]),
            "submittedByName": names[row["submitted_by"], row["main_domain_id"]].name,
        }
        for row in rows
    ]


async def definition_versions(
    conn: AsyncConnection,
    ctx: RequestContext,
    item: UUID,
    *,
    limit: int,
    after: int | None = None,
    number: int | None = None,
    functions: bool = False,
) -> list[RowMapping]:
    """按稳定标识和版本时的可见范围倒查直接编辑，排除仅依赖变化引起的区间切换。"""
    # 函数下拉只取版本号，避免把历版正文和上一版内容都载入列表。
    columns = (
        ",src.body->'implementation'->>'version' AS implementation_version"
        if functions
        else ",src.saved_by,src.domain_id,src.body,prior.body AS previous"
    )
    result = await conn.execute(
        text(
            _SUMMARY
            + columns
            + """
            FROM platform.def_release_item i
            JOIN platform.def_content src ON src.id=i.content_id AND src.stable_id=i.stable_id
            JOIN platform.release_record r ON r.release=i.start_release
            JOIN platform.change_set c ON c.id=r.change_id
            JOIN platform.change_submission s USING (change_id,version)
            JOIN platform.change_submission_item t ON t.change_id=r.change_id
                AND t.version=r.version AND t.stable_id=i.stable_id AND t.content_id=i.content_id
            LEFT JOIN platform.def_release_item p ON p.stable_id=i.stable_id
                AND p.parent_id IS NULL AND p.end_release=i.start_release
            LEFT JOIN platform.def_content prior ON prior.id=p.content_id
                AND prior.domain_id=src.domain_id AND prior.kind=src.kind
                AND prior.stable_id=src.stable_id
            WHERE i.stable_id=:item AND i.parent_id IS NULL AND src.kind=ANY(CAST(:kinds AS text[]))
                AND src.domain_id=t.domain_id AND src.domain_id=ANY(CAST(:history AS uuid[]))
                AND t.read_domains <@ CAST(:readable AS uuid[])
                AND src.digest IS DISTINCT FROM prior.digest AND i.start_release<=:head
                AND (CAST(:after AS bigint) IS NULL OR i.start_release<:after)
                AND (CAST(:number AS bigint) IS NULL OR i.start_release=:number)
            ORDER BY i.start_release DESC LIMIT :limit
        """
        ),
        {
            **scope(ctx),
            "kinds": ["function", "query"] if functions else ["objectType"],
            "item": item,
            "limit": limit,
            "after": after,
            "number": number,
        },
    )
    return list(result.mappings())


async def list_releases(
    engine: AsyncEngine,
    ctx: RequestContext,
    keys: CursorKeys,
    *,
    size: int | None,
    cursor: str | None,
    function_id: UUID | None = None,
) -> Data:
    """先裁剪不可见的单，再按发布号倒序续读。"""
    async with review_snapshot(engine, ctx) as (conn, current):
        args = scope(current)
        filters = {"list": "releases"}
        if function_id is not None:
            filters["functionId"] = str(function_id)
        binding = Cursor(current, keys, filters)
        after = (await binding.read(cursor))[0] if cursor is not None else None
        if function_id is not None:
            versions = await definition_versions(
                conn,
                current,
                function_id,
                functions=True,
                limit=page_size(size) + 1,
                after=after,
            )
            items = await summaries(conn, versions)
            for item, row in zip(items, versions, strict=True):
                if version := row["implementation_version"]:
                    item["implementationVersion"] = version
            return binding.page(items, size, ["release"])
        page = """
            AND (CAST(:after AS bigint) IS NULL OR r.release<:after)
            ORDER BY r.release DESC LIMIT :limit
        """
        result = await conn.execute(
            text(_SUMMARY + _VISIBLE + page),
            {**args, "after": after, "limit": page_size(size) + 1},
        )
        rows = result.mappings().all()
        return binding.page(await summaries(conn, rows), size, ["release"])


def differences(view: ReviewView, impact: Data, changed: set[UUID]) -> list[Data]:
    """逐字段展示可见的实际变化。仅受影响、有效内容未变的定义只进影响清单。"""
    result = []
    for definition in impact["definitions"]:
        key = definition["stableId"]
        if UUID(key) not in changed or not definition["effectiveChanged"]:
            continue
        difference = "changed"
        if key not in view.before.documents:
            difference = "created"
        elif key not in view.after.documents:
            difference = "removed"
        result.append(
            {
                **{k: v for k, v in definition.items() if k != "effectiveChanged"},
                "difference": difference,
                **ontology.review_fields(view.before, view.after, key),
            }
        )
    return result


def can_rollback(ctx: RequestContext, items: Items) -> bool:
    """反向单不继承原发布人的资格。跨域发布必须逐项有权。"""
    readable = ontology.model_domains(ctx)
    return bool(items) and all(
        item.read_domains <= readable
        and access.can(ctx, access.Operation.EDIT, access.ResourceRef(item.domain_id))
        for item in items.values()
    )


async def get_release(
    engine: AsyncEngine,
    ctx: RequestContext,
    number: int,
    *,
    usage: consumers.UsageReader | None = None,
) -> Data:
    """审批证据固定在送审版。实际生效的差异以发布前一版为准，二者的基线可能不同。"""
    async with review_snapshot(engine, ctx) as (conn, current):
        args = scope(current)
        if not 1 <= number <= current.release:
            raise DomainError("not_found")
        evidence = ",r.changed_ids,r.verification,s.direct_reason,s.revision"
        result = await conn.execute(
            text(_SUMMARY + evidence + _VISIBLE + " AND r.release=:n"),
            {**args, "n": number},
        )
        row = result.mappings().one_or_none()
        if row is None:
            raise DomainError("not_found")
        change, version = row["change_id"], row["version"]
        items = await frozen_items(conn, change, version)
        allowed = set(args["history"])
        readable = frozenset(args["readable"])
        visible = {
            k: item
            for k, item in items.items()
            if item.domain_id in allowed and item.read_domains <= readable
        }
        tasks, _ = await read_tasks(conn, current, change, version, visible, row["submitted_by"])
        view = ReviewView(
            ontology.review_view(await ontology.definition_graph(conn, number - 1), readable),
            ontology.review_view(await ontology.definition_graph(conn, number), readable),
            {str(k) for k in visible},
        )
        impact = await view.impact(
            conn,
            current,
            change,
            row["revision"],
            number - 1,
            definition_domains=allowed,
            usage=usage,
        )
        return {
            "record": (await summaries(conn, [row]))[0],
            "canRollback": can_rollback(current, items),
            "verification": row["verification"],
            "directReason": row["direct_reason"],
            "tasks": tasks,
            "items": differences(view, impact, set(row["changed_ids"])),
            "impact": impact,
        }


async def rollback_release(
    engine: AsyncEngine,
    ctx: RequestContext,
    key: str,
    number: int,
) -> Result:
    """锁定最新发布后反转一次生效差异，原发布、审批和行动数据都保留。"""
    access.web_only(ctx)
    source: RowMapping

    async def lock(conn: AsyncConnection, caller: RequestContext) -> None:
        caller.release = await ontology.lock_head_shared(conn)
        await refresh(conn, caller)

    async def authorize(conn: AsyncConnection, caller: RequestContext) -> None:
        nonlocal source
        if not 1 <= number <= caller.release:
            raise DomainError("not_found")
        row = (
            (
                await conn.execute(
                    text("""
                        SELECT r.change_id,r.version,c.title,c.main_domain_id
                        FROM platform.release_record r JOIN platform.change_set c ON c.id=r.change_id
                        WHERE r.release=:n
                    """),
                    {"n": number},
                )
            )
            .mappings()
            .first()
        )
        if not row:
            raise DomainError("not_found")
        source = row
        if not can_rollback(caller, await frozen_items(conn, row["change_id"], row["version"])):
            raise DomainError("forbidden")

    async def apply(conn: AsyncConnection, caller: RequestContext, params: Data) -> Reference:
        plan = await ontology.merge_plan(conn, caller, caller.release, rollback=number)
        main = source["main_domain_id"]
        if main not in plan.domains:
            main = plan.domains[0]
        ident = await conn.scalar(
            text("""
                INSERT INTO platform.change_set(
                    title,main_domain_id,item_domains,author_id,base_release,rollback_of
                ) VALUES (:title,:domain,CAST(:domains AS uuid[]),:actor,:base,:number)
                RETURNING id
            """),
            {
                "title": f"回退发布 {number} · {source['title']}"[:200],
                "domain": main,
                "domains": plan.domains,
                "actor": caller.actor,
                "base": caller.release,
                "number": number,
            },
        )
        change = await load(conn, ident)
        assert change is not None
        result = await start_merge(conn, caller, change, plan, rollback=True)
        await audit.append(
            conn,
            caller,
            operation="release.rollback",
            object_ref=str(change.id),
            decision="allow",
            reason="authorized",
        )
        return Reference(result, 200, caller.release)

    async def render(conn: AsyncConnection, caller: RequestContext, ref: Data) -> Data:
        change = await load(conn, UUID(ref["id"]))
        if not change:
            raise DomainError("not_found")
        await require_author(conn, caller, change)
        return ref

    return await idempotency.Operation("release.rollback", authorize, apply, render, lock).run(
        engine, ctx, key, {"release": number}
    )
