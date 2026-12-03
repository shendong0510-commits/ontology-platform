"""在读取前确定接口的可见实现类型、字段和查询计划。"""

from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from server.kernel.binding.source_reader import RegisteredSourceReader, SourceSnapshot
from server.kernel.ontology.interface_types import InterfaceIndex, InterfaceMember, InterfaceShape
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json, fingerprint
from server.kernel.storage.read_limits import DEFAULT_PAGE_SIZE, MAX_INTERFACE_ROWS, MAX_PAGE_SIZE

from .query_dsl import compile_filter, sort_projected

if TYPE_CHECKING:
    from .object_reader import ObjectReader


@dataclass(frozen=True)
class InterfaceReadPlan:
    shape: InterfaceShape
    members: tuple[InterfaceMember, ...]
    visible_properties: tuple[str, ...]
    contract_fingerprints: dict[str, str]

    @property
    def object_types(self) -> tuple[str, ...]:
        return tuple(member.definition["apiName"] for member in self.members)


def plan_interface_read(
    index: InterfaceIndex, name: str, scope: dict[str, Any] | None
) -> InterfaceReadPlan:
    shape = index.shapes.get(name)
    if shape is None or (scope is not None and name not in scope["interfaceTypes"]):
        raise DomainError("RESOURCE_NOT_FOUND", "接口类型不存在", 404)
    if index.issues:
        raise DomainError("INTERFACE_INVALID", "当前接口契约或实施映射无效", 409)

    members = tuple(
        sorted(
            (
                member
                for member in index.members(name)
                if scope is None or member.definition["apiName"] in scope["objectTypes"]
            ),
            key=lambda member: member.definition["apiName"],
        )
    )
    fields = set(shape.properties)
    if scope is not None:
        for member in members:
            allowed = set(scope["properties"][member.definition["apiName"]])
            fields.difference_update(
                alias for alias, prop in member.property_mapping.items() if prop not in allowed
            )
    definitions = [index.shapes[parent].definition for parent in sorted(shape.ancestors)]
    return InterfaceReadPlan(
        shape,
        members,
        tuple(alias for alias in shape.properties if alias in fields),
        {
            definition["rid"]: fingerprint(definition)
            for definition in (*definitions, shape.definition)
        },
    )


def scoped_interface_definition(plan: InterfaceReadPlan, scope: dict[str, Any]) -> dict[str, Any]:
    visible_links = set(scope["linkTypes"])
    linked = {
        alias
        for member in plan.members
        for alias, link in member.link_mapping.items()
        if link.definition["apiName"] in visible_links
    }
    return {
        **plan.shape.definition,
        "properties": [
            {**plan.shape.properties[alias], "sharedPropertyType": None, "valueType": None}
            for alias in plan.visible_properties
        ],
        "extends": [
            parent
            for parent in plan.shape.definition["extends"]
            if parent in scope["interfaceTypes"]
        ],
        "linkConstraints": [
            constraint
            for alias, constraint in plan.shape.links.items()
            if alias in linked
            and constraint["target"]
            in scope[
                "interfaceTypes" if constraint["targetKind"] == "interfaceType" else "objectTypes"
            ]
        ],
    }


def _check_rows(rows: int) -> None:
    if rows > MAX_INTERFACE_ROWS:
        raise DomainError("QUERY_BUDGET_EXCEEDED", f"接口完整查询最多读取 {MAX_INTERFACE_ROWS} 行")


class InterfaceSourceReader(RegisteredSourceReader):
    def snapshot(
        self,
        asset_ids: set[str] | None,
        *,
        allow_uninitialized: bool = False,
        tolerate_unavailable: bool = False,
        account_table: Callable[[dict[str, Any]], None] | None = None,
    ) -> SourceSnapshot:
        rows = 0

        def account(table: dict[str, Any]) -> None:
            nonlocal rows
            rows += len(table["rows"])
            _check_rows(rows)
            if account_table is not None:
                account_table(table)

        return super().snapshot(
            asset_ids,
            allow_uninitialized=allow_uninitialized,
            tolerate_unavailable=tolerate_unavailable,
            account_table=account,
        )


@dataclass(frozen=True)
class _InterfaceRow:
    member: InterfaceMember
    object_row: dict[str, Any]
    aliases: dict[str, Any]

    @property
    def identity(self) -> tuple[str, str | int]:
        definition = self.member.definition
        return definition["apiName"], self.object_row[definition["primaryKey"]]


class _InterfaceValues(dict[str, Any]):
    """Only compute aliases used in a predicate or sort before selecting the page."""

    def __init__(self, row: dict[str, Any], mapping: dict[str, str]) -> None:
        super().__init__()
        self.row, self.mapping = row, mapping

    def __getitem__(self, alias: str) -> Any:
        field = self.mapping.get(alias)
        return self.row[field] if field is not None else None


def search_interface(
    read: "ObjectReader", plan: InterfaceReadPlan, query: dict[str, Any]
) -> dict[str, Any]:
    data = dict(query)
    if data.keys() - {"filter", "sort", "select", "pageSize", "cursor"}:
        raise DomainError("QUERY_OPERATOR_TYPE", "接口只支持属性筛选、排序、字段选择与分页")
    cursor = data.pop("cursor", None)
    if cursor is not None and not isinstance(cursor, str):
        raise DomainError("CURSOR_INVALID", "游标必须为字符串")
    size = data.get("pageSize", DEFAULT_PAGE_SIZE)
    if type(size) is not int or not 1 <= size <= MAX_PAGE_SIZE:
        raise DomainError("SCHEMA_INVALID", f"pageSize 必须在 1–{MAX_PAGE_SIZE} 之间")
    fields = data.get("select")
    if fields is None:
        selected = set(plan.visible_properties)
    elif (
        not isinstance(fields, list)
        or not all(isinstance(field, str) for field in fields)
        or len(set(fields)) != len(fields)
        or not set(fields) <= set(plan.visible_properties)
    ):
        raise DomainError("QUERY_SELECT_FIELDS", "select 包含未授权、不存在或重复的接口属性")
    else:
        selected = set(fields)
    properties = plan.shape.properties
    predicate = compile_filter(data.get("filter"), properties)
    name = plan.shape.definition["apiName"]
    cursor_scope = "interface:" + canonical_json([name])
    offset, digest = read._cursor_offset(cursor, data, cursor_scope)

    candidates: list[_InterfaceRow] = []
    scanned = 0
    for member in plan.members:
        view = read.view(member.definition["apiName"])
        values = view.rows
        scanned += len(values)
        _check_rows(scanned)
        for row in values:
            row = read.derived.logical_row(member.definition["apiName"], row)
            projected = _InterfaceValues(row, member.property_mapping)
            candidates.append(_InterfaceRow(member, row, projected))
    matched = read.derived.filter_rows(candidates, lambda item: predicate(item.aliases))

    def prefetch(group: list[_InterfaceRow], alias: str) -> None:
        read.derived.require_fields(
            [
                (item.identity[0], item.object_row, {field})
                for item in group
                if (field := item.member.property_mapping.get(alias)) is not None
            ]
        )

    ordered = sort_projected(
        matched,
        data.get("sort", []),
        properties,
        lambda row: row.aliases,
        lambda row: row.identity,
        prefetch=prefetch if read.derived.plans else None,
    )
    read.derived.finish_selection()
    page = ordered[offset : offset + size]
    projections = [
        (
            item.identity[0],
            item.object_row,
            {field for alias, field in item.member.property_mapping.items() if alias in selected},
        )
        for item in page
    ]
    read.derived.evaluate_page(projections)
    outputs = []
    for item, projection in zip(page, projections, strict=True):
        rendered = read.output(*projection)
        result = (
            {
                key: rendered[key]
                for key in (
                    "objectTypeRid",
                    "objectType",
                    "primaryKey",
                    "objectRef",
                    "title",
                    "sourceState",
                    "generation",
                )
                if key in rendered
            }
            | {
                "properties": {
                    alias: rendered["properties"].get(field)
                    for alias in selected
                    if (field := item.member.property_mapping.get(alias)) is None
                    or field in rendered["properties"]
                }
            }
            | (
                {
                    "derived": {
                        alias: rendered["derived"][field]
                        for alias, field in item.member.property_mapping.items()
                        if alias in selected and field in rendered["derived"]
                    }
                }
                if rendered.get("derived")
                else {}
            )
        )
        if "propertySources" in rendered.get("provenance", {}):
            origins = rendered["provenance"]["propertySources"]
            property_sources = {}
            for alias in selected:
                origin = origins.get(item.member.property_mapping.get(alias), {"kind": "unmapped"})
                property_sources[alias] = {
                    key: origin[key] for key in ("kind", "sourceRef") if key in origin
                }
            result["provenance"] = {"propertySources": property_sources}
        outputs.append(result)
    return {
        "interfaceType": name,
        "interfaceVersion": plan.shape.definition["version"],
        "items": outputs,
        "total": len(ordered),
        "pageSize": size,
        "nextCursor": read.next_cursor(cursor_scope, digest, offset + size, len(ordered)),
        "readContext": read.context,
    }
