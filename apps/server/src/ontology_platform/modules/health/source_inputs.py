"""在调用者的平台库事务中一次冻结相关来源，不连接查询引擎。"""

from collections.abc import Iterable, Iterator, Mapping
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.idempotency import Data
from ..data import api as data
from ..ontology import api as ontology


def bindings(document: Data) -> Iterator[tuple[str, Data]]:
    source = document.get("source", {})
    if document["kind"] == "objectType" and source.get("kind") == "table":
        yield "/source/main", source["main"]
        for index, entry in enumerate(source["extensions"]):
            yield f"/source/extensions/{index}/table", entry["table"]
    elif document["kind"] == "linkType" and source.get("kind") == "joinTable":
        yield "/source/table", source["table"]


def unique_keys(documents: Iterable[Data]) -> dict[str, Data]:
    return {
        doc["source"]["property"]: doc
        for doc in documents
        if doc["kind"] == "linkType"
        and doc["cardinality"] == "oneToOne"
        and doc["source"]["kind"] == "fk"
    }


def _structure(columns: Iterable[Data]) -> list[Data]:
    """只需要可核对字段身份和类型的元数据，舍去列说明、统计和样例。"""
    return [
        {k: c[k] for k in ("fieldId", "name", "nativeType", "supported") if k in c} for c in columns
    ]


async def source_inputs(
    tx: AsyncConnection, documents: Mapping[str, Data], *, published: bool = False
) -> Data:
    """候选取主分支，正式健康检查按已发布用途取最近的合格快照。"""
    ids = {UUID(t["tableId"]) for d in documents.values() for _, t in bindings(d)}
    tables: Data = {}
    snapshots: Data = {}
    sources = await data.check_sources(tx, ids) if ids else {}
    points = {}
    if published and ids:
        specs = ontology.declared_tables(documents.values(), set(unique_keys(documents.values())))
        points = await data.read_points(tx, {key: spec["digest"] for key, spec in specs.items()})
    for key, table in sources.items():
        identifier = str(key)
        columns = _structure(table["columns"])
        tables[identifier] = {
            name: value
            for name, value in table.items()
            if name not in {"columns", "snapshotColumns", "snapshotId", "snapshotSchemaId"}
        } | {"columns": columns}
        if published:
            point = points[key]
            snapshot, schema = point.snapshot, point.schema_id
            actual = [
                {
                    "fieldId": c.field_id,
                    "name": c.name,
                    "nativeType": c.native_type,
                    "supported": True,
                }
                for c in point.columns.values()
            ]
        else:
            snapshot, schema = table["snapshotId"], table["snapshotSchemaId"]
            actual = _structure(table["snapshotColumns"])
        # 不把当前目录里刚添加的列错误地带入旧快照。
        reading: Data = {"id": snapshot, "schemaId": schema}
        if schema != table["schemaId"] or not actual:
            reading["columns"] = actual
        snapshots[identifier] = reading
    return {
        "tableRuleVersion": ontology.TABLE_RULE_VERSION,
        "tables": tables,
        "snapshots": snapshots,
    }
