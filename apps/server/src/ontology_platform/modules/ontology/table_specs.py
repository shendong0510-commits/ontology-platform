"""按发布区间读取映射。占用、可见依赖和逐表核验分别投影。"""

from collections.abc import Iterable
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.canonical import digest
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from .mappings import base_type
from .view import LINKS, query_args

TABLE_RULE_VERSION = 2

_RELEASE = """
    SELECT c.stable_id,c.domain_id,c.body
    FROM platform.def_release_item i
    JOIN platform.def_content c ON c.id=i.content_id AND c.stable_id=i.stable_id
    WHERE i.parent_id IS NULL AND i.start_release<=:release
      AND (i.end_release IS NULL OR :release<i.end_release)
"""
_PHYSICAL = """
    AND ((c.kind='objectType' AND c.body#>>'{source,kind}'='table')
      OR (c.kind='linkType' AND c.body#>>'{source,kind}'='joinTable'))
"""
_PUBLISHED = _RELEASE + _PHYSICAL

_CURRENT = _PUBLISHED.replace(":release", "(SELECT release FROM platform.def_head)")
_BINDINGS = """
    SELECT coalesce(doc.body#>>'{source,main,tableId}',doc.body#>>'{source,table,tableId}')::uuid AS table_id
    UNION ALL
    SELECT (ext#>>'{table,tableId}')::uuid
    FROM jsonb_array_elements(doc.body#>'{source,extensions}') ext
"""


def _columns(doc: Data, table: str) -> list[Data]:
    """扩展键未必也映射为属性。相同列只核验一次。"""
    if doc["kind"] == "linkType":
        return [
            {**col, "baseType": base_type({**col, "supported": True})}
            for col in (doc["source"]["fromColumn"], doc["source"]["toColumn"])
        ]
    columns = {
        prop["source"]["name"]: {**prop["source"], "baseType": prop["baseType"]}
        for prop in doc["properties"]
        if prop.get("source", {}).get("tableId") == table
    }
    for ext in doc["source"]["extensions"]:
        if ext["table"]["tableId"] == table:
            columns[ext["key"]["name"]] = {**ext["key"], "baseType": ext["baseType"]}
    return [columns[name] for name in sorted(columns)]


async def table_specs(conn: AsyncConnection, release: int) -> dict[UUID, Data]:
    """只把映射和键约束纳入摘要。改说明、改展示顺序或重命名属性不影响检查。"""
    unique = set(
        await conn.scalars(
            text(
                "SELECT body#>>'{source,property}' FROM ("
                + _RELEASE
                + """
            AND c.kind='linkType' AND c.body->>'cardinality'='oneToOne'
            AND c.body#>>'{source,kind}'='fk') fk
        """
            ),
            {"release": release},
        )
    )

    documents = await conn.scalars(
        text("SELECT body FROM (" + _PUBLISHED + ") doc ORDER BY stable_id"), {"release": release}
    )
    return declared_tables(documents, unique)


def declared_tables(documents: Iterable[Data], unique: set[str]) -> dict[UUID, Data]:
    """候选和发布使用同一份键约束。unique 包含一对一链接的外键属性编号。"""
    specs: dict[UUID, Data] = {}

    def add(table: Data, columns: list[Data], **constraints: object) -> None:
        table_id = UUID(table["tableId"])
        if table_id in specs:
            raise DomainError("state_conflict", "同一张表被多个映射使用。")
        spec: Data = {
            "ruleVersion": TABLE_RULE_VERSION,
            "tableId": str(table_id),
            "tableUuid": table.get("tableUuid"),
            "columns": columns,
            **constraints,
        }
        specs[table_id] = {**spec, "digest": digest(spec)}

    for doc in documents:
        source = doc.get("source", {})
        if doc["kind"] == "linkType" and source.get("kind") == "joinTable":
            pair = _columns(doc, source["table"]["tableId"])
            add(source["table"], sorted(pair, key=lambda c: c["name"]), pair=pair)
        if doc["kind"] != "objectType" or source.get("kind") != "table":
            continue
        main = next((p for p in doc["properties"] if p["stableId"] == doc.get("primaryKey")), None)
        if main is None or main.get("source", {}).get("tableId") != source["main"]["tableId"]:
            raise DomainError("state_conflict", "主表没有可核验的主键。")
        bindings = [(source["main"], main["source"], "primary", main["baseType"])]
        bindings.extend(
            (e["table"], e["key"], "extension", e["baseType"]) for e in source["extensions"]
        )
        for table, key, role, kind in bindings:
            columns = _columns(doc, table["tableId"])
            names = {
                p["source"]["name"]
                for p in doc["properties"]
                if p["stableId"] in unique
                and p.get("source", {}).get("tableId") == table["tableId"]
            }
            extra = {"uniqueColumns": [c for c in columns if c["name"] in names]} if names else {}
            add(
                table,
                columns,
                key={**key, "baseType": kind, "role": role, "unique": True, "nonEmpty": True},
                **extra,
            )
    return specs


async def table_uses(conn: AsyncConnection, ctx: RequestContext, table: UUID) -> Data:
    """不可见域只标记有其他使用，名称、列和数量不对外返回。"""
    items = []
    hidden = False
    rows = await conn.execute(
        text(
            LINKS
            + "SELECT doc.*,permitted.stable_id IS NOT NULL AS can_read_link FROM ("
            + _PUBLISHED
            + ") doc CROSS JOIN LATERAL ("
            + _BINDINGS
            + """) refs LEFT JOIN links permitted ON permitted.stable_id=doc.stable_id
                    AND permitted.model
                WHERE refs.table_id=:table ORDER BY doc.stable_id"""
        ),
        {**query_args(ctx, None, None), "table": table},
    )
    for row in rows:
        if (row.body["kind"] == "linkType" and not row.can_read_link) or not access.can(
            ctx, access.Operation.READ_MODEL, access.ResourceRef(row.domain_id)
        ):
            hidden = True
            continue
        items.append(
            {
                "definitionId": str(row.stable_id),
                "name": row.body.get("name")
                or row.body.get("ends", {}).get("from", {}).get("name", ""),
                "columns": [col["name"] for col in _columns(row.body, str(table))],
            }
        )
    return {"available": True, "hidden": hidden, "items": items}


class PublishedTableUses:
    """服务和同步任务共享当前发布的占用判断。"""

    async def referenced(self, conn: AsyncConnection) -> set[UUID]:
        query = (
            "SELECT table_id FROM ("
            + _CURRENT
            + ") doc CROSS JOIN LATERAL ("
            + _BINDINGS
            + ") refs"
        )
        return set(await conn.scalars(text(query)))

    visible = staticmethod(table_uses)


async def occupied_tables(
    conn: AsyncConnection, change: UUID, item: UUID | None, tables: list[UUID]
) -> set[UUID]:
    """保存时在已锁定的单内判重，同时排除当前发布中其他对象的主表与扩展表。"""
    query = (
        """
        SELECT refs.table_id FROM ("""
        + _CURRENT
        + """
            UNION ALL
            SELECT c.stable_id,c.domain_id,c.body
            FROM platform.change_draft d JOIN platform.def_content c ON c.id=d.content_id
            WHERE d.change_id=:change AND d.is_open AND NOT d.is_removal
        """
        + _PHYSICAL
        + """
        ) doc CROSS JOIN LATERAL ("""
        + _BINDINGS
        + """) refs
        WHERE doc.stable_id IS DISTINCT FROM CAST(:item AS uuid)
          AND refs.table_id=ANY(CAST(:tables AS uuid[]))
    """
    )
    return set(await conn.scalars(text(query), {"item": item, "change": change, "tables": tables}))
