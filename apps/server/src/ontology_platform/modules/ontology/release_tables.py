"""按发布前后的整套映射确定表用途。新增一对一链接也能改变未编辑对象的键约束。"""

from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import jobs
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.tracing import Trace
from .effective import DefinitionGraph
from .table_specs import TABLE_RULE_VERSION, declared_tables


def table_owners(graph: DefinitionGraph) -> dict[UUID, Data]:
    """用途对应顶层定义。共用正式读取的约束摘要，不能从对象是否改名推断表是否要重查。"""
    docs = graph.documents.values()
    unique = {
        d["source"]["property"]
        for d in docs
        if d["kind"] == "linkType"
        and d["cardinality"] == "oneToOne"
        and d["source"]["kind"] == "fk"
    }
    specs = declared_tables(docs, unique)
    uses: dict[UUID, Data] = {}

    def bind(table: Data, role: str, key: str) -> None:
        identifier = UUID(table["tableId"])
        uses[identifier] = {
            "table": identifier,
            "owner": UUID(key),
            "role": role,
            "digest": specs[identifier]["digest"],
        }

    for key, doc in graph.documents.items():
        source = doc.get("source", {})
        if doc["kind"] == "objectType" and source.get("kind") == "table":
            bind(source["main"], "primary", key)
            for ext in source["extensions"]:
                bind(ext["table"], "extension", key)
        elif doc["kind"] == "linkType" and source.get("kind") == "joinTable":
            bind(source["table"], "joinTable", key)
    return uses


async def update_table_uses(
    conn: AsyncConnection,
    trace: Trace,
    release: int,
    graph: DefinitionGraph,
    run_id: UUID,
    manifest: Data,
) -> None:
    """在发布事务内入队送审快照。只比较平台库中的映射，不在发布锁内查询湖表。"""
    uses = table_owners(graph)
    previous = {
        row["table"]: dict(row)
        for row in (
            await conn.execute(
                text("""
            SELECT table_id AS "table",stable_id AS owner,role,digest FROM platform.def_table_use
        """)
            )
        ).mappings()
    }
    changed = sorted(
        key for key in uses.keys() | previous.keys() if uses.get(key) != previous.get(key)
    )
    if not changed:
        return
    await conn.execute(
        text("DELETE FROM platform.def_table_use WHERE table_id=ANY(CAST(:ids AS uuid[]))"),
        {"ids": changed},
    )
    active = [uses[key] for key in changed if key in uses]
    if not active:
        return
    await conn.execute(
        text("""
            INSERT INTO platform.def_table_use(table_id,stable_id,role,digest)
            VALUES (:table,:owner,:role,:digest)
        """),
        active,
    )
    pending = []
    for item in active:
        table = str(item["table"])
        snap = manifest["snapshots"].get(table, {}).get("id")
        if snap is None or manifest["tableRuleVersion"] != TABLE_RULE_VERSION:
            raise DomainError("state_conflict", "表用途缺少有效的检查快照，请重新检查。")
        pending.append({"tableId": table, "digest": item["digest"], "snapshotId": str(snap)})
    await jobs.enqueue(
        conn,
        "data.table_uses_changed",
        str(release),
        {"release": release, "runId": str(run_id), "tables": pending},
        trace,
    )
