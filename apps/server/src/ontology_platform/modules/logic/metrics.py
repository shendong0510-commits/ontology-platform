"""从可比组的候选参数找主体。每个选项保留位置，重复主体只取数一次。"""

from dataclasses import dataclass
from uuid import UUID

from ...infra import option_key
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from ..ontology import api as ontology
from .inputs import reject


@dataclass(frozen=True)
class Selection:
    keys: list[str | int]
    actions: set[str]

    def results(self, tokens: list[str], page: Data) -> list[Data]:
        """整数主键在请求和响应中可能分别为数字和十进制字符串。"""
        rows = {str(row["key"]): row for row in page["items"]}
        missing = {str(row["key"]): row["reason"] for row in page.pop("missingKeys")}
        items: list[Data] = []
        for token, key in zip(tokens, self.keys, strict=True):
            row = rows.get(str(key))
            if row is None:
                status = missing.get(str(key), "unresolved")
                items.append({"optionKey": token, "key": key, "status": status})
            else:
                items.append(
                    {
                        "optionKey": token,
                        "key": row["key"],
                        "status": "ok",
                        "inputs": row["inputs"],
                        "metrics": row["outputs"],
                    }
                )
        return items


def select(
    ctx: RequestContext,
    group: Data,
    tokens: list[str],
    graph: ontology.DefinitionGraph,
    current: ontology.DefinitionGraph,
) -> Selection:
    if group.get("category") != "metric" or not group.get("group"):
        reject("no_group", "group")
    keys: list[str | int] = []
    seen: set[str] = set()
    actions: set[str] = set()
    for index, token in enumerate(tokens):
        if token in seen:
            reject("duplicate_option", "optionKeys", index)
        seen.add(token)
        try:
            aid, parameter, key = option_key.decode(token)
        except DomainError:
            reject("invalid_option", "optionKeys", index)
        stable = str(aid)
        doc = graph.documents.get(stable)
        active = current.documents.get(stable)
        if not doc or not active or doc["kind"] != "actionType" or active["kind"] != "actionType":
            raise DomainError("not_found")
        if stable not in actions:
            ref = access.ResourceRef(UUID(active["domainId"]), aid)
            access.require(ctx, access.Operation.READ_MANUAL, ref)
            access.require(ctx, access.Operation.VALIDATE, ref)
            if not ontology.action_permitted(ctx, doc, graph, current) or (
                graph is not current and not ontology.action_permitted(ctx, active, current)
            ):
                raise DomainError("not_found")
            if doc.get("comparableGroup") != group["stableId"]:
                reject("cross_group", "optionKeys", index)
            actions.add(stable)
        param = doc["parameters"].get(parameter)
        if (
            not param
            or "candidates" not in param
            or param["object"]["objectType"] != group["objectType"]
        ):
            reject("invalid_option", "optionKeys", index)
        keys.append(key)
    return Selection(keys, actions)
