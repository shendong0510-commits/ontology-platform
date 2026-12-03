"""从同一本体快照编译接口继承、实现和映射。"""

from dataclasses import dataclass
from graphlib import CycleError, TopologicalSorter
from typing import Any

from server.kernel.storage.normalization import pointer
from server.kernel.storage.values import BASES

from .value_types import ValueContractError, ValueContracts

Document = dict[str, Any]


@dataclass(frozen=True)
class InterfaceShape:
    definition: Document
    properties: dict[str, Document]
    links: dict[str, Document]
    ancestors: frozenset[str]


@dataclass(frozen=True)
class InterfaceLink:
    definition: Document
    side: str
    target: str

    @property
    def cardinality(self) -> str:
        result: str = self.definition[self.side]["cardinality"]
        return result


def link_directions(documents: dict[str, Document]) -> dict[tuple[str, str], InterfaceLink]:
    return {
        (link[start], link[side]["apiName"]): InterfaceLink(link, side, link[end])
        for link in documents.values()
        if link["kind"] == "linkType"
        for start, end, side in (
            ("source", "target", "sourceToTarget"),
            ("target", "source", "targetToSource"),
        )
    }


@dataclass(frozen=True)
class InterfaceMember:
    definition: Document
    property_mapping: dict[str, str]
    link_mapping: dict[str, InterfaceLink]


@dataclass(frozen=True)
class _Implementation:
    shape: InterfaceShape
    definition: Document
    path: str
    properties: dict[str, str]
    links: dict[str, str]

    @property
    def interface_names(self) -> set[str]:
        return {self.shape.definition["apiName"], *self.shape.ancestors}


class InterfaceIndex:
    def __init__(self, documents: dict[str, Document]) -> None:
        self.issues: list[tuple[str, str, str]] = []
        self.shapes: dict[str, InterfaceShape] = {}
        definitions = {
            doc["apiName"]: doc for doc in documents.values() if doc["kind"] == "interfaceType"
        }
        self._members: dict[str, dict[str, InterfaceMember]] = {}
        if not definitions and not any(doc.get("implements") for doc in documents.values()):
            return
        objects = {doc["apiName"]: doc for doc in documents.values() if doc["kind"] == "objectType"}
        shared = {
            doc["apiName"]: doc for doc in documents.values() if doc["kind"] == "sharedPropertyType"
        }
        self._compile_shapes(definitions, objects, shared, ValueContracts(documents))
        self._members = {name: {} for name in self.shapes}
        implementations = self._property_mappings(objects)
        valid_targets = {
            (item.definition["apiName"], name)
            for item in implementations
            for name in item.interface_names
        }
        directions = link_directions(documents)
        for item in implementations:
            links = self._link_mappings(item, directions, valid_targets)
            self._add_member(item, links)
        # The same conflict may be visible through several shared ancestors.
        self.issues = sorted(set(self.issues))

    def members(self, name: str) -> tuple[InterfaceMember, ...]:
        if self.issues:
            raise ValueError("接口定义或实施映射存在错误")
        return tuple(self._members[name].values())

    def _compile_shapes(
        self,
        definitions: dict[str, Document],
        objects: dict[str, Document],
        shared: dict[str, Document],
        contracts: ValueContracts,
    ) -> None:
        graph = TopologicalSorter(
            {
                name: [parent for parent in doc["extends"] if parent in definitions]
                for name, doc in definitions.items()
            }
        )
        try:
            graph.prepare()
        except CycleError:
            # Independent acyclic definitions can still be checked.
            pass
        remaining = set(definitions)
        while graph.is_active():
            ready = graph.get_ready()
            for name in ready:
                remaining.remove(name)
                doc = definitions[name]
                if (shape := self._shape(doc, definitions, objects, shared, contracts)) is not None:
                    self.shapes[name] = shape
            graph.done(*ready)
        for name in sorted(remaining):
            self.issues.append((definitions[name]["rid"], "/extends", "接口继承依赖包含循环"))

    def _shape(
        self,
        doc: Document,
        definitions: dict[str, Document],
        objects: dict[str, Document],
        shared: dict[str, Document],
        contracts: ValueContracts,
    ) -> InterfaceShape | None:
        before = len(self.issues)
        rid = doc["rid"]
        parents = doc["extends"]
        if len(parents) != len(set(parents)):
            self.issues.append((rid, "/extends", "继承列表包含重复接口"))
        ancestors: set[str] = set()
        inherited_properties: dict[str, Document] = {}
        inherited_links: dict[str, Document] = {}
        for parent in parents:
            path = "/extends/" + pointer(parent)
            if parent not in definitions:
                self.issues.append((rid, path, "上级接口不存在"))
                continue
            shape = self.shapes.get(parent)
            if shape is None:
                self.issues.append((rid, path, "上级接口的契约无效"))
                continue
            ancestors.add(parent)
            ancestors.update(shape.ancestors)
            for group, inherited, slots in (
                ("properties", inherited_properties, shape.properties),
                ("linkConstraints", inherited_links, shape.links),
            ):
                for name, slot in slots.items():
                    previous = inherited.setdefault(name, slot)
                    if previous != slot:
                        path = "/" + group + "/" + pointer(name)
                        self.issues.append((rid, path, "继承的同名契约存在冲突"))

        for prop in doc["properties"]:
            name = prop["apiName"]
            path = "/properties/" + pointer(name)
            if name in inherited_properties:
                self.issues.append((rid, path, "接口属性与本地或继承属性重名"))
            inherited_properties.setdefault(name, prop)
            if prop["dataType"]["base"] not in BASES:
                self.issues.append((rid, path + "/dataType", "接口属性使用了不支持的基础类型"))
            if (reference := prop.get("sharedPropertyType")) is not None:
                contract = shared.get(reference)
                if contract is None:
                    self.issues.append((rid, path + "/sharedPropertyType", "共享属性不存在"))
                elif prop["dataType"] != contract["dataType"] or (
                    contract.get("valueType") is not None
                    and prop.get("valueType") != contract["valueType"]
                ):
                    self.issues.append((rid, path, "接口属性与共享属性的契约不一致"))
            try:
                contracts.for_property(prop)
            except ValueContractError as exc:
                self.issues.append((rid, path + "/valueType", str(exc)))

        for constraint in doc["linkConstraints"]:
            name = constraint["apiName"]
            path = "/linkConstraints/" + pointer(name)
            if name in inherited_links:
                self.issues.append((rid, path, "接口链接与本地或继承链接重名"))
            inherited_links.setdefault(name, constraint)
            targets = {"objectType": objects, "interfaceType": definitions}
            if constraint["target"] not in targets.get(constraint["targetKind"], {}):
                self.issues.append((rid, path + "/target", "链接约束的目标不存在或种类不匹配"))
        if doc["actionConstraints"]:
            self.issues.append((rid, "/actionConstraints", "当前不支持接口行动约束"))
        if len(self.issues) != before:
            return None
        return InterfaceShape(doc, inherited_properties, inherited_links, frozenset(ancestors))

    def _property_mappings(self, objects: dict[str, Document]) -> list[_Implementation]:
        result: list[_Implementation] = []
        for doc in objects.values():
            rid = doc["rid"]
            properties = {prop["apiName"]: prop for prop in doc["properties"]}
            seen: set[str] = set()
            for raw in doc["implements"]:
                name = raw["interfaceType"]
                path = "/implements/" + pointer(name)
                if name in seen:
                    self.issues.append((rid, path, "同一对象类型只能声明一次该接口"))
                    continue
                seen.add(name)
                shape = self.shapes.get(name)
                if shape is None:
                    self.issues.append((rid, path, "实施的接口不存在或契约无效"))
                    continue
                before = len(self.issues)
                if raw.get("actionMapping"):
                    self.issues.append((rid, path + "/actionMapping", "当前不支持接口行动映射"))
                mapping = raw["propertyMapping"]
                for alias in sorted(mapping.keys() - shape.properties.keys()):
                    field = path + "/propertyMapping/" + pointer(alias)
                    self.issues.append((rid, field, "接口属性不存在"))
                for alias, slot in shape.properties.items():
                    field = path + "/propertyMapping/" + pointer(alias)
                    if alias not in mapping:
                        if slot["required"]:
                            self.issues.append((rid, field, "缺少必需的接口属性映射"))
                        continue
                    prop = properties.get(mapping[alias])
                    if prop is None:
                        self.issues.append((rid, field, "映射的对象属性不存在"))
                    elif prop["dataType"] != slot["dataType"]:
                        self.issues.append((rid, field, "对象属性的基础类型或数组形态不兼容"))
                    elif (pin := slot.get("valueType")) is not None and prop.get(
                        "valueType"
                    ) != pin:
                        self.issues.append((rid, field, "对象属性必须固定到接口声明的精确值类型"))
                if len(self.issues) == before:
                    result.append(
                        _Implementation(shape, doc, path, mapping, raw.get("linkMapping") or {})
                    )
        return result

    def _link_mappings(
        self,
        item: _Implementation,
        directions: dict[tuple[str, str], InterfaceLink],
        valid_targets: set[tuple[str, str]],
    ) -> dict[str, InterfaceLink]:
        result: dict[str, InterfaceLink] = {}
        rid = item.definition["rid"]
        path = item.path + "/linkMapping/"
        for alias in sorted(item.links.keys() - item.shape.links.keys()):
            self.issues.append((rid, path + pointer(alias), "接口链接约束不存在"))
        for alias, slot in item.shape.links.items():
            field = path + pointer(alias)
            if alias not in item.links:
                if slot["required"]:
                    self.issues.append((rid, field, "缺少必需的接口链接映射"))
                continue
            direction = directions.get((item.definition["apiName"], item.links[alias]))
            if direction is None:
                self.issues.append((rid, field, "映射必须是从当前对象类型出发的具体链接方向"))
            elif direction.cardinality != slot["cardinality"]:
                self.issues.append((rid, field, "具体链接方向的基数与接口约束不一致"))
            elif (
                slot["targetKind"] == "objectType"
                and direction.target != slot["target"]
                or slot["targetKind"] == "interfaceType"
                and (direction.target, slot["target"]) not in valid_targets
            ):
                self.issues.append((rid, field, "具体链接方向的目标与接口约束不兼容"))
            else:
                result[alias] = direction
        return result

    def _add_member(self, item: _Implementation, links: dict[str, InterfaceLink]) -> None:
        name = item.definition["apiName"]
        rid = item.definition["rid"]
        for interface_name in sorted(item.interface_names):
            shape = self.shapes[interface_name]
            member = self._members[interface_name].setdefault(
                name, InterfaceMember(item.definition, {}, {})
            )
            for alias in sorted(item.properties.keys() & shape.properties.keys()):
                target = item.properties[alias]
                if member.property_mapping.setdefault(alias, target) != target:
                    path = item.path + "/propertyMapping/" + pointer(alias)
                    self.issues.append((rid, path, "同一上级接口属性在实施中映射到不同对象属性"))
            for alias in sorted(links.keys() & shape.links.keys()):
                direction = links[alias]
                if member.link_mapping.setdefault(alias, direction) != direction:
                    path = item.path + "/linkMapping/" + pointer(alias)
                    self.issues.append((rid, path, "同一上级接口链接在实施中映射到不同方向"))


def stable_interface_findings(
    previous: InterfaceIndex, candidate: InterfaceIndex
) -> list[tuple[str, str, str]]:
    if previous.issues or candidate.issues:
        return []
    issues = []
    for name, before in previous.shapes.items():
        if before.definition["status"] != "active":
            continue
        after = candidate.shapes.get(name)
        if after is None:
            continue  # The general stable-resource rule handles deletion and rename.
        rid = before.definition["rid"]
        if not before.ancestors <= after.ancestors:
            issues.append((rid, "/extends", "稳定接口不能移除已有上级契约"))
        for collection, old, new, fields in (
            (
                "properties",
                before.properties,
                after.properties,
                ("dataType", "required", "sharedPropertyType", "valueType"),
            ),
            (
                "linkConstraints",
                before.links,
                after.links,
                ("targetKind", "target", "cardinality", "required"),
            ),
        ):
            for alias, slot in old.items():
                replacement = new.get(alias)
                if replacement is None or any(
                    slot.get(key) != replacement.get(key) for key in fields
                ):
                    path = f"/{collection}/{pointer(alias)}"
                    issues.append((rid, path, "稳定接口不能删除或改变已有槽位契约"))
        retained = {m.definition["rid"]: m for m in candidate.members(name)}
        for member in previous.members(name):
            if member.definition["status"] != "active":
                continue
            current = retained.get(member.definition["rid"])
            if (
                current is None
                or any(
                    current.property_mapping.get(alias) != value
                    for alias, value in member.property_mapping.items()
                )
                or any(
                    (direction := current.link_mapping.get(alias)) is None
                    or (direction.definition["rid"], direction.side)
                    != (value.definition["rid"], value.side)
                    for alias, value in member.link_mapping.items()
                )
            ):
                path = "/implements/" + pointer(name)
                issues.append((member.definition["rid"], path, "稳定实施不能移除或改写已有映射"))
    return sorted(issues)
