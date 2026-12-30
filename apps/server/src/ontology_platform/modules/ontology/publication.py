"""发布事务中的定义切换。调用方先锁发布号、再锁改动单，并在同一事务内写发布记录。"""

import json
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.canonical import digest
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.tracing import Trace
from .actions import condition_versions
from .effective import DefinitionGraph, affected_ids
from .indexes import refresh_indexes
from .release_tables import update_table_uses


async def lock_head(conn: AsyncConnection) -> int:
    """发布事务在 READ COMMITTED 下的第一句，等在途行动完成后再作核对。"""
    row = await conn.execute(text("SELECT release FROM platform.def_head FOR UPDATE"))
    return int(row.scalar_one())


async def lock_head_shared(conn: AsyncConnection) -> int:
    """行动提交持有共享锁到事务结束，允许其他行动并发提交。"""
    row = await conn.execute(text("SELECT release FROM platform.def_head FOR SHARE"))
    return int(row.scalar_one())


async def release_time(conn: AsyncConnection, release: int) -> datetime:
    """发布记录和查询读取期限共用平台库时钟。"""
    instant: datetime | None = await conn.scalar(
        text("SELECT released_at FROM platform.def_release WHERE release=:n"), {"n": release}
    )
    if instant is None:
        raise DomainError("not_found")
    return instant


async def release_times(conn: AsyncConnection, releases: Iterable[int]) -> dict[int, datetime]:
    """按页取清单时间，发布记录不重复存另一套时间。"""
    rows = await conn.execute(
        text("""
            SELECT release,released_at FROM platform.def_release
            WHERE release=ANY(CAST(:numbers AS bigint[]))
        """),
        {"numbers": list(releases)},
    )
    return {row.release: row.released_at for row in rows}


async def changed_since(conn: AsyncConnection, ids: Iterable[UUID], base: int) -> set[UUID]:
    """调用者给出顶层编号。区间结束也算变更，属性记在所属类型上。"""
    rows = await conn.scalars(
        text("""
            SELECT DISTINCT coalesce(parent_id,stable_id) FROM platform.def_release_item
            WHERE (start_release>:base OR end_release>:base)
              AND coalesce(parent_id,stable_id)=ANY(CAST(:ids AS uuid[]))
        """),
        {"ids": list(ids), "base": base},
    )
    return set(rows)


def removed_ids(before: DefinitionGraph, after: DefinitionGraph) -> dict[UUID, UUID | None]:
    """按实际差集核对开放范围。顶层定义没有父项，属性带上原来的类型。"""
    removed: dict[UUID, UUID | None] = {
        UUID(k): None for k in before.documents.keys() - after.documents.keys()
    }
    removed.update(
        {UUID(k): UUID(before.owners[k]) for k in before.owners.keys() - after.owners.keys()}
    )
    return removed


@dataclass(frozen=True)
class Publication:
    release: int
    changed: frozenset[UUID]
    removed: frozenset[UUID]


async def _changes(
    conn: AsyncConnection, before: DefinitionGraph, after: DefinitionGraph, manifest: Data
) -> tuple[list[UUID], list[tuple[Data, Data]], list[Data]]:
    """只为有效内容改变的项新开区间。属性引用当时的父项正文，独立比较有效摘要。"""
    if (
        after.content_ids != manifest["contents"]
        or after.documents.keys() != after.content_ids.keys()
    ):
        raise DomainError("state_conflict", "发布正文与核验清单不一致。")
    direct = {
        key
        for key in before.documents.keys() | after.documents.keys()
        if before.content_ids.get(key) != after.content_ids.get(key)
    }
    affected = sorted(affected_ids(before, after, direct))
    rows = await conn.execute(
        text("""
            SELECT stable_id::text,effective_digest FROM platform.def_release_item
            WHERE end_release IS NULL AND stable_id=ANY(CAST(:ids AS uuid[]))
        """),
        {"ids": [UUID(k) for k in affected]},
    )
    previous = {key: checksum for key, checksum in rows}
    expired: list[UUID] = []
    items: list[tuple[Data, Data]] = []
    opened: list[Data] = []
    for key in affected:
        owner = after.owners.get(key, key)
        if owner not in after.documents:
            if key in previous:
                expired.append(UUID(key))
            continue
        doc = after.effective(key)
        checksum = digest(doc)
        if owner == key and manifest["definitions"].get(key) != checksum:
            raise DomainError("state_conflict", "定义的有效内容已改变，请重新检查。")
        if previous.get(key) == checksum:
            continue
        if key in previous:
            expired.append(UUID(key))
        items.append((doc, after.documents[owner]))
        opened.append(
            {
                "id": UUID(key),
                "owner": UUID(owner) if key != owner else None,
                "content": UUID(after.content_ids[owner]),
                "digest": checksum,
            }
        )
    return expired, items, opened


async def apply_release(
    conn: AsyncConnection,
    current: int,
    before: DefinitionGraph,
    after: DefinitionGraph,
    *,
    trace: Trace,
    run_id: UUID,
    manifest: Data,
) -> Publication:
    """已经锁定当前发布且通过检查与审批。任何冲突须由外层回滚整笔事务。"""
    expired, items, opened = await _changes(conn, before, after, manifest)
    number = current + 1
    inserted = await conn.scalar(
        text("""
            INSERT INTO platform.def_release(release)
            SELECT :n FROM platform.def_head WHERE release=:current RETURNING release
        """),
        {"n": number, "current": current},
    )
    if inserted is None:
        raise DomainError("state_conflict", "当前发布已变化。")
    if expired:
        await conn.execute(
            text("""
                UPDATE platform.def_release_item SET end_release=:n
                WHERE stable_id=ANY(CAST(:ids AS uuid[])) AND end_release IS NULL
            """),
            {"ids": expired, "n": number},
        )
    if opened:
        for entry in opened:
            key = str(entry["id"])
            doc = after.documents.get(key, {})
            entry["versions"] = None
            if doc.get("kind") == "actionType":
                entry["versions"] = json.dumps(
                    condition_versions(
                        doc,
                        before.documents.get(key, {}),
                        before.action_versions.get(key, {}),
                        number,
                    )
                )
        await conn.execute(
            text("""
                INSERT INTO platform.def_release_item
                    (stable_id,parent_id,content_id,effective_digest,start_release,action_versions)
                VALUES (:id,:owner,:content,:digest,:n,CAST(:versions AS jsonb))
            """),
            [{**item, "n": number} for item in opened],
        )
    await refresh_indexes(conn, expired, items, after.foreign)
    await update_table_uses(conn, trace, number, after, run_id, manifest)
    await conn.execute(text("UPDATE platform.def_head SET release=:n"), {"n": number})
    updated = frozenset(entry["id"] for entry in opened)
    return Publication(number, updated, frozenset(expired) - updated)
