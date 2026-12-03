"""为对象查询和保存定义检查对象、关系、字段及投影。"""

from collections.abc import Iterable
from typing import Any

from server.kernel.storage.errors import DomainError

type Document = dict[str, Any]
type RootedPath = tuple[str, tuple[str, ...]]
type LinkSide = tuple[Document, str, str]


def visible_object_type(
    by_name: dict[str, Document], scope: Document | None, name: str
) -> Document:
    obj = by_name.get(name)
    if (
        obj is None
        or obj["kind"] != "objectType"
        or (scope is not None and name not in scope["objectTypes"])
    ):
        raise DomainError("RESOURCE_NOT_FOUND", "对象类型不存在", 404)
    return obj


def visible_link_sides(
    documents: Iterable[Document], scope: Document | None, name: str
) -> list[LinkSide]:
    result = []
    for link in documents:
        if link["kind"] != "linkType":
            continue
        if scope is not None and (
            link["apiName"] not in scope["linkTypes"]
            or not {link["source"], link["target"]} <= set(scope["objectTypes"])
        ):
            continue
        for start, end, side in (
            ("source", "target", "sourceToTarget"),
            ("target", "source", "targetToSource"),
        ):
            if link[start] == name:
                result.append((link, side, link[end]))
    return sorted(result, key=lambda item: (item[0]["rid"], item[1]))


def selected_output_fields(
    obj: Document,
    scope: Document | None,
    select: Any,
    *,
    error_message: str = "select 必须属于可见返回字段白名单",
) -> set[str]:
    allowed = (
        {prop["apiName"] for prop in obj["properties"]}
        if scope is None
        else set(scope["properties"].get(obj["apiName"], []))
    )
    if select is None:
        return allowed
    if (
        not isinstance(select, list)
        or not all(isinstance(field, str) for field in select)
        or len(set(select)) != len(select)
        or not set(select) <= allowed
    ):
        raise DomainError("QUERY_SELECT_FIELDS", error_message)
    return set(select)


class QueryMetadata:
    def __init__(self, documents: dict[str, Document], scope: Document | None) -> None:
        self.documents = documents
        self.scope = scope
        self.by_name = {doc["apiName"]: doc for doc in documents.values()}

    def object_type(self, name: str) -> Document:
        return visible_object_type(self.by_name, self.scope, name)

    def sides(self, name: str) -> list[LinkSide]:
        return visible_link_sides(self.documents.values(), self.scope, name)
