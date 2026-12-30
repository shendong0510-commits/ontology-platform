"""按读取清单的提交上限投影行动值。行权限和业务条件继续在外层对象查询上生效。"""

from typing import Any

from ...infra.context import RequestContext
from ...infra.idempotency import Data
from ..data import api as data
from ..ontology import api as ontology

_SCHEMA = "`platform_pg`.`action_data`"
_TYPES = {
    "integer": "BIGINT",
    "boolean": "BOOLEAN",
    "date": "DATE",
    "timestamp": "DATETIME(6)",
}


async def compare_edited_keys(
    catalog: data.Catalog,
    ctx: RequestContext,
    type_id: str,
    upper: int,
    target: data.TableAt,
    table_uuid: str | None,
) -> data.Counted:
    """与正式读取共用主键转换。按对象去重，包括写空值和多次编辑的对象，只交付计数。"""
    async with data.snapshot_key(catalog, ctx, target, table_uuid) as (source, key):
        sql = f"""
            SELECT COUNT(*), COUNT(IF(hits <> 1, 1, NULL))
            FROM (
                SELECT ed.object_key, COUNT(candidate.k) AS hits
                FROM (
                    SELECT DISTINCT object_key FROM {_SCHEMA}.`property_edit_v`
                    WHERE type_id = %s AND commit_seq <= %s
                ) AS ed
                LEFT JOIN (SELECT CAST({key} AS STRING) AS k FROM {source}) AS candidate
                    ON ed.object_key = candidate.k
                GROUP BY ed.object_key
            ) AS checked_keys
        """
        [(total, unmatched)] = await catalog.probe.query(ctx.trace, sql, type_id, upper)
    return data.Counted(total, {"unmatched": unmatched})


def _typed(prop: Data, column: str) -> str:
    kind = prop["baseType"]
    if kind == "string":
        return column
    if kind == "decimal":
        scale = ontology.action_decimal_scale(prop)
        target = f"DECIMAL(38,{scale})"
    else:
        target = _TYPES[kind]
    return f"CAST({column} AS {target})"


def created(doc: Data, upper: int, fields: dict[str, str]) -> tuple[str, list[Any]]:
    """行动新建的对象按创建时确定的主键和厂归属读取，不依赖可选属性是否写过。"""
    fields[doc["primaryKey"]] = "t0.object_key"
    if doc.get("plantPropertyId"):
        plant = next(p for p in doc["properties"] if p["stableId"] == doc["plantPropertyId"])
        fields[plant["stableId"]] = _typed(plant, "t0.plant_key")
    sql = (
        f"(SELECT object_key, plant_key FROM {_SCHEMA}.`created_object_v` "
        "WHERE type_id = %s AND commit_seq <= %s) AS t0"
    )
    return sql, [doc["stableId"], upper]


def edits(
    type_id: str,
    upper: int,
    key: str,
    props: list[Data],
    fields: dict[str, str],
) -> tuple[str, list[Any]]:
    """先按对象、属性取最后一行，再转为列，保留显式清空产生的 NULL。"""
    changed = {
        p["stableId"]: p
        for p in props
        if p["source"]["kind"] == "action" and p["stableId"] not in fields
    }
    if not changed:
        return "", []
    if upper == 0:
        for property_id, prop in changed.items():
            fields[property_id] = _typed(prop, "CAST(NULL AS STRING)")
        return "", []
    columns = []
    for index, (property_id, prop) in enumerate(changed.items()):
        columns.append(f"MAX(CASE WHEN property_id = %s THEN value_text END) AS v{index}")
        fields[property_id] = _typed(prop, f"ed.v{index}")
    slots = ", ".join("%s" for _ in changed)
    sql = f"""
        LEFT JOIN (
            SELECT object_key, {", ".join(columns)}
            FROM (
                SELECT object_key, property_id, value_text,
                       ROW_NUMBER() OVER (
                           PARTITION BY object_key, property_id ORDER BY commit_seq DESC
                       ) AS rn
                FROM {_SCHEMA}.`property_edit_v`
                WHERE type_id = %s AND commit_seq <= %s AND property_id IN ({slots})
            ) AS ranked
            WHERE rn = 1
            GROUP BY object_key
        ) AS ed ON ed.object_key = CAST({key} AS STRING)"""
    return sql, [*changed, type_id, upper, *changed]
