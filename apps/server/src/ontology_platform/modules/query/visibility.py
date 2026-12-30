"""按稳定标识应用当前行列策略，历史属性只沿用原映射。"""

from dataclasses import dataclass, replace
from uuid import UUID

from ...infra import canonical
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from ..ontology import api as ontology
from .manifest import Read


@dataclass(frozen=True)
class View:
    doc: Data
    scope: access.DataScope
    by_id: dict[str, Data]
    exposed: dict[str, Data]
    withheld: set[str]
    plant: Data | None

    @property
    def visible(self) -> dict[str, Data]:
        return {k: p for k, p in self.exposed.items() if k not in self.withheld}

    @property
    def key(self) -> Data:
        return self.by_id[self.doc["primaryKey"]]

    @property
    def title(self) -> Data:
        return self.by_id[self.doc["title"]]

    @property
    def name(self) -> str:
        return str(self.doc["apiName"])

    def check(self, names: set[str]) -> None:
        """先判全部开放范围，未开放的属性不能通过混合请求探测敏感状态。"""
        if names - self.exposed.keys():
            raise DomainError("invalid_input", "请核对所选属性。")
        if names & self.withheld:
            raise DomainError("property_not_released")

    def rows(self) -> Data:
        result: Data = {"objectType": self.name, "rows": self.scope.rows}
        if self.scope.rows == "plants":
            result["plants"] = sorted(self.scope.plants)
        return result

    def fingerprint(self) -> str:
        return canonical.digest([self.rows(), self.plant, sorted(self.visible)])


def view(ctx: RequestContext, read: Read, name: str, *, aggregate: bool = False) -> View:
    """只有当前仍可读的类型才能沿用旧清单。按厂策略无法回映到旧列时拒绝全部行。"""
    stable = next(
        (
            k
            for k, d in read.graph.documents.items()
            if d["kind"] == "objectType" and d.get("apiName") == name
        ),
        None,
    )
    if not stable or stable not in read.current.documents:
        raise DomainError("not_found")
    current = read.current.effective(stable)
    ref = access.ResourceRef(UUID(current["domainId"]), UUID(stable), aggregate=aggregate)
    access.require(ctx, access.Operation.READ_MANUAL, ref)
    if not access.can(ctx, access.Operation.READ, ref):
        raise DomainError("forbidden")
    doc = current if read.graph is read.current else read.graph.effective(stable)
    by_id = {p["stableId"]: p for p in doc["properties"]}
    policy = ontology.object_policy(current, ctx.release)
    prior = {
        UUID(k) for k in by_id.keys() & read.removed.keys() if read.removed[k].get("sensitive")
    }
    scope = access.scope(
        ctx, replace(policy, sensitive=policy.sensitive | prior), aggregate=aggregate
    )
    plant = by_id.get(str(policy.plant_property))
    if scope.rows == "plants":
        source = plant.get("source", {}).get("kind") if plant else None
        created = (
            source == "action"
            and doc.get("source", {}).get("kind") == "action"
            and doc.get("dataScope") == "plant"
            and doc.get("plantPropertyId") == str(policy.plant_property)
        )
        if source != "column" and not created:
            scope = replace(scope, rows="none", plants=frozenset())
    exposed = {
        p["apiName"]: p
        for k, p in by_id.items()
        if (k in read.current.owners or k in read.removed)
        and (scope.properties is None or UUID(k) in scope.properties)
    }
    hidden = {str(h.property_id) for h in scope.withheld}
    withheld = {name for name, p in exposed.items() if p["stableId"] in hidden}
    if not {doc["primaryKey"], doc["title"]} <= {p["stableId"] for p in exposed.values()} - hidden:
        raise DomainError("not_found")
    return View(doc, scope, by_id, exposed, withheld, plant)


def prominent_properties(visible: View) -> list[Data]:
    """候选只附建模顺序中的前五个可见重点属性。"""
    return [p for p in visible.visible.values() if p.get("visibility") == "prominent"][:5]


def prerequisites(ctx: RequestContext, read: Read, item: View) -> dict[str, Data] | None:
    """与目录使用同一外键方向及默认角色名。不可见的前提不回显角色和目标。"""
    required: dict[str, Data] = {}
    for req in item.doc.get("lookupRequires", []):
        prop = item.by_id[req["property"]]
        if prop["apiName"] not in item.visible:
            return None
        link = next(
            (
                d
                for d in read.graph.documents.values()
                if d["kind"] == "linkType"
                and d["source"]["kind"] == "fk"
                and d["source"]["property"] == req["property"]
            ),
            None,
        )
        if not link:
            return None
        for key in (link["stableId"], link["from"]):
            current = read.current.documents.get(key)
            if not current or not access.can(
                ctx, access.Operation.READ, access.ResourceRef(UUID(current["domainId"]), UUID(key))
            ):
                return None
        target = read.graph.names[link["from"]]
        required[req.get("role") or target[:1].lower() + target[1:]] = prop
    return required
