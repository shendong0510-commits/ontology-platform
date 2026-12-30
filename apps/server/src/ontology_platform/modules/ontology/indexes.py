"""发布时维护当前定义的可检索字段、名称和显式引用，历史读取不依赖这些表。"""

from collections.abc import Iterable
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.errors import DomainError
from ...infra.idempotency import Data
from .effective import reference_pairs


def index_entry(doc: Data, owner: Data) -> Data:
    """属性的域来自所属类型。顶层和属性使用同一种当前项结构。"""
    return {
        "id": UUID(doc["stableId"]),
        "parent": UUID(owner["stableId"]) if "owner" in doc else None,
        "domain": UUID(owner["domainId"]),
        "kind": doc.get("kind", "property"),
        "name": doc["name"],
        "status": doc.get("status", owner["status"]),
        "visibility": doc.get("visibility", "normal"),
        "label": doc.get("labels", {}).get("primary", ""),
        "aliases": doc.get("aliases", []),
    }


def names(doc: Data) -> Iterable[Data]:
    """顶层定义共用命名空间，链接两端分别占用起点对象的属性命名空间。"""
    key = UUID(doc["stableId"])
    if name := doc.get("apiName"):
        yield {"namespace": doc.get("owner", ""), "name": name.lower(), "id": key}
    if doc.get("kind") == "linkType":
        for side, end in doc["ends"].items():
            yield {"namespace": doc[side], "name": end["apiName"].lower(), "id": key}


async def refresh_indexes(
    conn: AsyncConnection,
    affected: list[UUID],
    items: list[tuple[Data, Data]],
    foreign: dict[str, str],
) -> None:
    """先释放整批旧名字以允许交换。只删除发出的旧引用，保留外部指向移除项的边。"""
    for table, field in (
        ("def_ref", "source_id"),
        ("def_name", "stable_id"),
        ("def_current", "stable_id"),
    ):
        await conn.execute(
            text(f"DELETE FROM platform.{table} WHERE {field}=ANY(CAST(:ids AS uuid[]))"),
            {"ids": affected},
        )
    if items:
        await conn.execute(
            text("""
                INSERT INTO platform.def_current
                    (stable_id,parent_id,domain_id,kind,name,status,visibility,label,aliases)
                VALUES (:id,:parent,:domain,:kind,:name,:status,:visibility,:label,:aliases)
            """),
            [index_entry(doc, owner) for doc, owner in items],
        )
    identifiers = [name for doc, _ in items for name in names(doc)]
    if identifiers:
        try:
            await conn.execute(
                text("""
                    INSERT INTO platform.def_name(namespace,api_name,stable_id)
                    VALUES (:namespace,:name,:id)
                """),
                identifiers,
            )
        except IntegrityError as exc:
            raise DomainError("state_conflict", "发布中有重名的 API 名，请重新检查。") from exc
    refs = [
        {"source": UUID(doc["stableId"]), "target": UUID(target), "kind": kind}
        for doc, _ in items
        for target, kind in reference_pairs(doc, foreign)
    ]
    if refs:
        await conn.execute(
            text("""
                INSERT INTO platform.def_ref(source_id,target_id,kind)
                VALUES (:source,:target,:kind)
            """),
            refs,
        )
    dangling = await conn.scalar(
        text("""
            SELECT EXISTS (
                SELECT FROM platform.def_ref r
                LEFT JOIN platform.def_current t ON t.stable_id=r.target_id
                WHERE t.stable_id IS NULL
            )
        """)
    )
    if dangling:
        raise DomainError("state_conflict", "仍有定义引用已移除的项，请先处理引用。")
