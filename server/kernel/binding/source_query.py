"""将可安全等价的结构化查询条件转换成来源 SQL。"""

from typing import Any

from server.kernel.objects.query_dsl import compile_filter, literal, sort_objects
from server.kernel.storage.normalization import comparison_key

from .warehouse import identifier


def compile_source_query(
    definition: dict[str, Any], binding: dict[str, Any], query: dict[str, Any]
) -> tuple[str, str, list[Any]] | None:
    props = {p["apiName"]: p for p in definition["properties"]}
    compile_filter(query.get("filter"), props)
    sort_objects([], query.get("sort", []), definition)
    mapping = binding["propertyMappings"]
    values: list[Any] = []

    class NotEquivalent(Exception):
        pass

    def column(name: str) -> tuple[str, dict[str, Any]]:
        kind = props[name]["dataType"]
        if (
            name not in mapping
            or kind["array"]
            or kind["base"] not in {"integer", "double", "boolean", "string", "timestamp"}
        ):
            raise NotEquivalent
        quoted = "_source." + identifier(mapping[name])
        if kind["base"] == "timestamp":
            quoted = f"epoch_us({quoted})"
        if kind["base"] == "double":
            quoted = f"CAST({quoted} AS DOUBLE)"
        # Binary UTF-8 preserves Python string ordering, independent of source collation.
        return (f"encode({quoted})" if kind["base"] == "string" else quoted), kind

    def parameter(value: Any, kind: dict[str, Any]) -> str:
        values.append(comparison_key(literal(value, kind)))
        if kind["base"] == "timestamp":
            return "epoch_us(CAST(? AS TIMESTAMPTZ))"
        return "encode(CAST(? AS VARCHAR))" if kind["base"] == "string" else "?"

    def node(value: Any) -> str:
        if value is None:
            return "TRUE"
        if "all" in value or "any" in value:
            key = "all" if "all" in value else "any"
            return (
                "(" + (" AND " if key == "all" else " OR ").join(node(v) for v in value[key]) + ")"
            )
        field, kind = column(value["property"])
        op = value["op"]
        if op == "isNull":
            return field + (" IS NULL" if value.get("value", True) else " IS NOT NULL")
        if op in {"contains", "startsWith"}:
            raise NotEquivalent  # Text matching uses the bounded object view.
        if op == "in":
            return (
                "("
                + " OR ".join(
                    field + " IS NOT DISTINCT FROM " + parameter(v, kind) for v in value["value"]
                )
                + ")"
                if value["value"]
                else "FALSE"
            )
        operator = {
            "eq": "IS NOT DISTINCT FROM",
            "ne": "IS DISTINCT FROM",
            "gt": ">",
            "gte": ">=",
            "lt": "<",
            "lte": "<=",
        }[op]
        return field + " " + operator + " " + parameter(value["value"], kind)

    try:
        where = node(query.get("filter"))
        sorts = [*query.get("sort", []), {"property": definition["primaryKey"], "direction": "asc"}]
        ordering = ", ".join(
            column(s["property"])[0] + " " + s["direction"].upper() + " NULLS LAST" for s in sorts
        )
        return where, ordering, values
    except NotEquivalent:
        return None
