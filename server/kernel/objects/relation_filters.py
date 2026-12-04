"""先确定关系筛选的授权依赖，再按同一视图计算结果。"""

from typing import TYPE_CHECKING, Any, Protocol

from server.kernel.storage.errors import DomainError
from server.kernel.storage.read_limits import MAX_RELATION_FILTER_PAIRS, MAX_RELATION_FILTER_TYPES

from .query_dsl import Predicate, RelatedFilterTarget, compile_filter
from .query_metadata import LinkSide

if TYPE_CHECKING:
    from .object_reader import ObjectReader


class FilterMetadata(Protocol):
    def object_type(self, name: str) -> dict[str, Any]: ...

    def sides(self, name: str) -> list[LinkSide]: ...


def selected_side(reader: FilterMetadata, name: str, side: str) -> LinkSide:
    selected = next((s for s in reader.sides(name) if s[0][s[1]]["apiName"] == side), None)
    if selected is None:
        # The same answer for missing and out-of-scope paths avoids revealing hidden metadata.
        raise DomainError("RESOURCE_NOT_FOUND", "链接侧不存在或不可见", 404)
    return selected


def filter_dependencies(
    reader: FilterMetadata, name: str, value: Any
) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    objects = {name: reader.object_type(name)}
    links: dict[str, dict[str, Any]] = {}

    def resolve(current: str, side: str) -> RelatedFilterTarget:
        link, _, target = selected_side(reader, current, side)
        objects[target] = reader.object_type(target)
        links[link["rid"]] = link
        if len(objects) > MAX_RELATION_FILTER_TYPES:
            raise DomainError(
                "QUERY_COMPLEXITY", f"关联筛选最多涉及 {MAX_RELATION_FILTER_TYPES} 个对象类型"
            )
        return RelatedFilterTarget(
            target,
            {p["apiName"]: p for p in objects[target]["properties"]},
            lambda predicate, quantifier: lambda row: True,
        )

    compile_filter(
        value,
        {p["apiName"]: p for p in objects[name]["properties"]},
        type_name=name,
        resolve_relation=resolve,
    )
    return objects, links


def object_predicate(reader: "ObjectReader", name: str, value: Any) -> Predicate:
    counted: set[str] = set()

    def resolve(current: str, side: str) -> RelatedFilterTarget:
        link, direction, target = selected_side(reader, current, side)
        definition = reader.object_type(target)

        def match(predicate: Predicate, quantifier: str) -> Predicate:
            pairs = reader.link_pairs(link)
            if link["rid"] not in counted:
                counted.add(link["rid"])
                reader.derived.budget.pairs += len(pairs)
                if reader.derived.budget.pairs > MAX_RELATION_FILTER_PAIRS:
                    raise DomainError(
                        "QUERY_BUDGET_EXCEEDED",
                        f"关联筛选超过 {MAX_RELATION_FILTER_PAIRS} 条有效关系，"
                        "请缩小来源规模或关联范围",
                        422,
                    )
            target_pk = definition["primaryKey"]
            rows = (
                reader.derived.logical_row(target, row)
                for row in reader.view(target).rows
                if reader.known(target, row)
            )
            matching = {row[target_pk] for row in reader.derived.filter_rows(rows, predicate)}
            own_index, other_index = (0, 1) if direction == "sourceToTarget" else (1, 0)
            own_matches = {pair[own_index] for pair in pairs if pair[other_index] in matching}
            own_pk = reader.object_type(current)["primaryKey"]
            return lambda row: (row[own_pk] in own_matches) == (quantifier == "any")

        return RelatedFilterTarget(
            target, {p["apiName"]: p for p in definition["properties"]}, match
        )

    return compile_filter(
        value,
        {p["apiName"]: p for p in reader.object_type(name)["properties"]},
        type_name=name,
        resolve_relation=resolve,
    )
