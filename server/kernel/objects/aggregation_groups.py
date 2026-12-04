"""解析授权的单值分组路径，从同一读取快照收集分组键与样本。"""

from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from server.kernel.storage.errors import DomainError
from server.kernel.storage.read_limits import MAX_RELATION_FILTER_PAIRS

from .query_metadata import RootedPath, selected_output_fields
from .relation_filters import selected_side

if TYPE_CHECKING:
    from .object_reader import ObjectReader

type Row = dict[str, Any]


def grouping_paths(name: str, query: Row) -> tuple[RootedPath, ...]:
    paths = []
    for item in query.get("groupBy", []):
        if isinstance(item, str):
            continue
        via = item.get("via") if isinstance(item, dict) else None
        if (
            not isinstance(via, list)
            or not 1 <= len(via) <= 2
            or not all(isinstance(s, str) and s for s in via)
        ):
            raise DomainError("QUERY_OPERATOR_TYPE", "关联分组需要一至两跳关系访问名")
        paths.append((name, tuple(via)))
    return tuple(paths)


@dataclass(frozen=True)
class Column:
    label: str
    data_type: Row
    value: Callable[[Row], Any]


def columns(read: "ObjectReader", name: str, items: list[Any]) -> list[Column]:
    result: list[Column] = []
    root = read.object_type(name)
    indices: dict[tuple[str, str], dict[Any, Row]] = {}
    scanned: set[str] = set()

    def field_column(parts: list[tuple[str, dict[Any, Row]]], field: str) -> Callable[[Row], Any]:
        def value(row: Row) -> Any:
            for key, index in parts:
                target = index.get(row[key])
                if target is None:
                    return None
                row = target
            return row[field]

        return value

    for item in items:
        current = name
        path = [] if isinstance(item, str) else item["via"]
        field = item if isinstance(item, str) else item["property"]
        hops = []
        for side in path:
            link, direction, target = selected_side(read, current, side)
            if link[direction]["cardinality"] != "ONE":
                raise DomainError("QUERY_OPERATOR_TYPE", "关联分组的每一跳都必须指向单个对象")
            index_key = (current, side)
            if index_key not in indices:
                pairs = read.link_pairs(link)
                if link["rid"] not in scanned:
                    scanned.add(link["rid"])
                    read.derived.budget.pairs += len(pairs)
                    if read.derived.budget.pairs > MAX_RELATION_FILTER_PAIRS:
                        raise DomainError("QUERY_BUDGET_EXCEEDED", "关联分组超过关系对预算")
                target_key = read.object_type(target)["primaryKey"]
                available = {
                    row[target_key]: read.derived.logical_row(target, row)
                    for row in read.view(target).rows
                    if read.known(target, row)
                }
                source_index, target_index = (0, 1) if direction == "sourceToTarget" else (1, 0)
                index = {}
                for pair in pairs:
                    source, dest = pair[source_index], pair[target_index]
                    if dest not in available:
                        continue
                    if source in index:
                        raise DomainError("QUERY_OPERATOR_TYPE", "单值关系实际对应多个可见对象")
                    index[source] = available[dest]
                indices[index_key] = index
            hops.append((read.object_type(current)["primaryKey"], indices[index_key]))
            current = target
        doc = root if current == name else read.object_type(current)
        allowed = selected_output_fields(doc, read.principal.scope, None)
        prop = next(
            (p for p in doc["properties"] if p["apiName"] == field and field in allowed), None
        )
        if prop is None:
            raise DomainError("RESOURCE_NOT_FOUND", "分组属性不存在或不可见", 404)
        if prop["dataType"]["array"]:
            raise DomainError("QUERY_OPERATOR_TYPE", "分组字段需要标量属性")
        label = ".".join([*path, field])
        if any(c.label == label for c in result):
            raise DomainError("QUERY_SELECT_FIELDS", "分组字段不能重复")
        result.append(Column(label, prop["dataType"], field_column(hops, field)))
    return result


def evidence(read: "ObjectReader", obj: Row, group: list[Row], size: int) -> Row:
    name, key = obj["apiName"], obj["primaryKey"]
    allowed = selected_output_fields(obj, read.principal.scope, None)
    if key not in allowed:
        raise DomainError("QUERY_SELECT_FIELDS", "样本主键未获返回权限")
    roles = {
        p["semanticRole"]: p["apiName"]
        for p in obj["properties"]
        if p.get("semanticRole") and p["apiName"] in allowed
    }
    rows = sorted(group, key=lambda row: row[key])[:size]
    read.derived.evaluate_page((name, row, set(roles.values())) for row in rows)
    sources = []
    for row in rows:
        source = {
            "primaryKey": row[key],
            "recordId": str(
                (row[roles["sourceRecordId"]] if "sourceRecordId" in roles else None) or row[key]
            ),
            "system": str(
                (row[roles["sourceSystem"]] if "sourceSystem" in roles else None) or name
            ),
        }
        for role, label in (("occurredAt", "occurredAt"), ("knowledgeTime", "ingestedAt")):
            if role in roles and (value := row[roles[role]]) is not None:
                source[label] = value
        sources.append(source)
    return {
        "sample": [row[key] for row in rows],
        "sampleComplete": len(group) <= size,
        "sampleSources": sources,
    }
