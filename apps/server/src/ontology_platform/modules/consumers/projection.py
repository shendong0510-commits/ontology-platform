"""把一次发布的有效文档投影到业务目录。缓存不含权限，依赖与反向引用逐次裁剪。"""

from collections import defaultdict
from collections.abc import Iterable
from functools import cache
from unicodedata import normalize
from uuid import UUID

from ...infra.context import RequestContext
from ...infra.errors import DomainError, validate_input
from ...infra.idempotency import Data
from ..access import api as access
from ..ontology import api as ontology
from .grants import link_dependencies, registered_function

KINDS = (
    "objectType",
    "property",
    "sharedProperty",
    "valueType",
    "linkType",
    "interface",
    "function",
    "query",
    "actionType",
)
STATUS = ("recommended", "active", "trial", "deprecated")
CARDINALITY = {"oneToOne": "one-to-one", "oneToMany": "one-to-many", "manyToMany": "many-to-many"}


def select(doc: Data, *fields: str) -> Data:
    return {key: doc[key] for key in fields if key in doc}


def normalized(term: str) -> str:
    return normalize("NFKC", term).strip().casefold()


def order(doc: Data) -> tuple[int, str]:
    return KINDS.index(doc["kind"]), doc["id"]


def search_fields(doc: Data) -> dict[str, str]:
    """两个方向都按用户站在该端看到的名字匹配，保留最明确的命中理由。"""
    ends = list(doc.get("ends", {}).values())
    fields = {
        "name": [doc["name"], *(e.get("name", "") for e in ends)],
        "alias": doc.get("aliases", []),
        "apiName": [doc["id"], *(e.get("apiName", "") for e in ends)],
    }
    result: dict[str, str] = {}
    for via, names in fields.items():
        for name in names:
            if name:
                result.setdefault(normalized(name), via)
    return result


def base(doc: Data, kind: str, api_name: str, version: int) -> Data:
    """仅选契约声明的语义字段，来源、敏感标记和所有内部标识留在服务端。"""
    status = doc.get("status", "trial")
    if status == "active" and doc.get("visibility") == "prominent":
        status = "recommended"
    item = {
        "id": api_name,
        "kind": kind,
        "version": str(version),
        "name": doc["name"],
        "status": status,
        "group": doc.get("labels", {}).get("primary", "未分组"),
        **select(doc, "description", "aliases"),
    }
    if kind == "objectType":
        item.update(select(doc, "grain"))
    elif kind == "linkType":
        item.update(
            ends=doc["ends"],
            cardinality=CARDINALITY[doc["cardinality"]],
            queryable=["forward", "reverse"],
        )
    elif kind in {"property", "valueType", "sharedProperty"}:
        item.update(
            select(doc, "role", "baseType", "filterable", "searchable", "aggregatable", "namespace")
        )
        if fixed := doc.get("unit", {}).get("fixed"):
            item["unit"] = fixed
        rules = doc.get("constraints", {})
        if kind == "valueType":
            rules = ontology.effective_constraints(doc["baseType"], doc)
        item.update(select(rules, "oneOf", "range"))
        if "pattern" in rules:
            item["pattern"] = ontology.whole_value_pattern(rules["pattern"], "ecmascript")
    return item


class Published:
    """不跨应用进程复用。索引以稳定编号定位，外部字段在指定发布内换成 API 名。"""

    def __init__(self, graph: ontology.DefinitionGraph, versions: dict[str, int]) -> None:
        self.graph = graph
        self.docs: dict[str, Data] = {}
        self.items: dict[str, Data] = {}
        self.names: dict[str, dict[str, str]] = {}
        self.foreign: dict[str, str] = {}
        for key, raw in graph.documents.items():
            if raw["kind"] not in KINDS:
                continue
            if (
                raw["kind"] in {"function", "query"}
                and "basis" not in raw
                and not registered_function(raw)
            ):
                continue
            doc = graph.effective(key)
            self.docs[key] = doc
            if doc["kind"] == "objectType":
                for prop in doc["properties"]:
                    self.docs[prop["stableId"]] = prop
            if doc["kind"] == "linkType" and doc["source"]["kind"] == "fk":
                self.foreign[doc["source"]["property"]] = key
        for key, doc in self.docs.items():
            kind = doc.get("kind", "property")
            if kind == "actionType" and any("preflight" in p for p in doc["parameters"].values()):
                # MCP 的参数袋不限制内部形状。每版目录只在装入时复核原稿和本版绑定，
                # 遇到不支持的声明隐藏整项，不能删掉限制后继续当作普通行动开放。
                raw = graph.documents[key]
                try:
                    validate_input(ontology.ACTION_INPUT, raw)
                except DomainError as exc:
                    if exc.code != "invalid_input":
                        raise
                    continue
                if any(
                    issue.rule != "ACT-009"
                    for issue in ontology.action_issues(raw, self.docs, graph.foreign)
                ):
                    continue
            item = base(doc, kind, graph.names[key], versions[key])
            self.items[key] = item
            self.names[key] = search_fields(item)

    def visible(self, ctx: RequestContext, current: Published | None = None) -> set[str]:
        """先按域和显式授权选类型，再补可访问的复用项，必需的键和路径缺失则整项剔除。"""
        keys: set[str] = set()
        links = []
        functions = []
        actions = []
        app = ctx.authorization
        for key, raw in self.graph.documents.items():
            if key not in self.items:
                continue
            doc = self.docs[key]
            if "basis" in raw:
                # 只跟随可见链接进入业务目录，不能直接授权或调用。
                continue
            ref = access.ResourceRef(UUID(raw["domainId"]), UUID(key))
            if not access.can(ctx, access.Operation.READ_MANUAL, ref):
                continue
            kind = raw["kind"]
            if kind == "actionType":
                if access.can(ctx, access.Operation.VALIDATE, ref):
                    actions.append(key)
                continue
            if kind in {"function", "query"}:
                if access.can(ctx, access.Operation.CALL, ref):
                    functions.append(key)
                continue
            if kind == "linkType":
                links.append(key)
                continue
            if kind == "objectType":
                props = {p["stableId"] for p in doc["properties"]}
                if app:
                    props.intersection_update(map(str, app.resources[UUID(key)].properties))
                if not {doc["primaryKey"], doc["title"]} <= props:
                    continue
                keys.update(props)
            keys.add(key)
        # 两条外键先于依赖它们的中间对象链接。统计授权不能替代端点读取授权。
        for key in sorted(links, key=lambda k: self.docs[k]["source"]["kind"] == "via"):
            doc = self.docs[key]
            if not link_dependencies(doc, self.graph) <= keys:
                continue
            if app and any(
                "read" not in app.resources[UUID(doc[side])].operations for side in ("from", "to")
            ):
                continue
            if rule := doc.get("attribution"):
                basis = self.docs[rule]
                if UUID(
                    basis["domainId"]
                ) not in ctx.domains or not ontology.function_inputs_released(
                    ctx, basis, self.graph, current=current.graph if current else None
                ):
                    continue
                keys.add(rule)
            keys.add(key)
        # 旧版的输入和当前定义都要可见。换版后不能借同一稳定编号取回已收窄的读法。
        latest = current.visible(ctx) if current and (functions or actions) else None
        available = keys & latest if latest is not None else keys
        for key in functions:
            if latest is not None and key not in latest:
                continue
            doc = self.docs[key]
            models, fields = ontology.function_dependencies(doc, self.graph.documents)
            if not (models | fields) <= available:
                continue
            if ontology.function_inputs_released(
                ctx, doc, self.graph, current=current.graph if current else None
            ):
                keys.add(key)
        for key in actions:
            if latest is not None and key not in latest:
                continue
            doc = self.docs[key]
            models, properties = ontology.action_dependencies(doc, self.graph)
            required = models | properties
            if not required <= keys or latest is not None and not required <= latest:
                continue
            if ontology.action_permitted(ctx, doc, self.graph, current.graph if current else None):
                keys.add(key)
        if app:
            pending = list(keys)
            while pending:
                doc = self.docs[pending.pop()]
                sources = doc["properties"] if doc.get("kind") == "interface" else [doc]
                for source in sources:
                    for field in ("sharedProperty", "valueType"):
                        target = source.get(field)
                        if (
                            target
                            and target not in keys
                            and UUID(self.docs[target]["domainId"]) in ctx.domains
                        ):
                            keys.add(target)
                            pending.append(target)
        return keys

    def measures(
        self,
        ctx: RequestContext,
        current: Published,
        names: set[str],
        version: str,
        *,
        protocol: int,
    ) -> Iterable[Data]:
        """旧版要能通过当前授权，也不能绕过声明当时的敏感列限制。"""
        historical = self is not current
        keys = self.visible(ctx, current if historical else None)
        for key in keys:
            item = self.items[key]
            if item["kind"] != "query" or item["id"] not in names or item["version"] != version:
                continue
            doc = self.docs[key]
            measure = doc["implementation"].get("measure")
            if not measure:
                continue
            # 旧入口只能返回完整声明，不能截取上级资格的首个值或省去扣减项。
            parent = measure.get("parent")
            if protocol < 3 and parent and parent["where"]["op"] != "eq":
                continue
            if protocol < 2 and (
                "balance" in measure
                or any(node["op"] == "in" for node, _ in ontology.query_fields(doc["request"]))
            ):
                continue
            if historical and not ontology.function_inputs_released(ctx, doc, self.graph):
                continue
            models, fields = ontology.function_dependencies(doc, self.graph.documents)
            dependencies = sorted((self.items[k] for k in models | fields), key=order)
            yield {
                "query": item["id"],
                **select(item, "version", "name"),
                **ontology.measure_definition(doc, self.graph),
                "requires": [select(d, "kind", "id", "name", "version") for d in dependencies],
            }

    def project(self, ctx: RequestContext, current: Published | None = None) -> Directory:
        return Directory(self, ctx, current)


class Directory:
    """一个调用者的可见定义和双向引用。搜索与按 ID 补取不再遍历未获准的文档。"""

    def __init__(
        self, published: Published, ctx: RequestContext, current: Published | None
    ) -> None:
        self.published = published
        self.keys = published.visible(ctx, current)
        self.items: dict[str, Data] = {}
        self.requires: dict[str, set[str]] = defaultdict(set)
        self.related: dict[str, set[str]] = defaultdict(set)
        self.index: dict[tuple[str, str], str] = {}

        @cache
        def readable(owner: str) -> set[str]:
            """同一对象的跨列声明共用本次投影的核权结果。"""
            return self._readable_properties(owner, ctx, current or published)

        for key in sorted(self.keys, key=lambda k: order(published.items[k])):
            item = published.items[key].copy()
            self.items[key] = item
            self.index[item["kind"], item["id"]] = key
            self._references(key, item)
            doc = published.docs[key]
            if item["kind"] == "objectType" and "scopedIdentifier" in doc:
                self._scoped_identifier(key, readable(key))
            elif item["kind"] == "property" and "unit" not in item:
                unit = doc.get("unit", {}).get("fromProperty")
                if unit and unit != key and {key, unit} <= readable(doc["owner"]):
                    item["unitProperty"] = published.graph.names[unit]

    def _readable_properties(self, key: str, ctx: RequestContext, current: Published) -> set[str]:
        """按稳定标识核对本版可见列的现行归属和读取权限。厂行范围不改变列权限。"""
        latest = current.docs.get(key)
        if not latest or latest.get("kind") != "objectType":
            return set()
        policy = ontology.object_policy(latest, ctx.release)
        ref = access.ResourceRef(policy.domain_id, policy.stable_id)
        if not access.can(ctx, access.Operation.READ, ref):
            return set()
        scope = access.scope(ctx, policy)
        if current is not self.published and scope.properties is not None:
            # 旧版标题仍获准，不代表当前对象仍在可见目录内。
            required = {UUID(latest["primaryKey"]), UUID(latest["title"])}
            if not required <= scope.properties:
                return set()
        doc = self.published.docs[key]
        fields = {
            p["stableId"]
            for p in doc["properties"]
            if p["stableId"] in self.keys and current.graph.owners.get(p["stableId"]) == key
        }
        fields.difference_update(str(p.property_id) for p in scope.withheld)
        # 换过标题后，旧版用来识别对象的列也可能已被现行策略扣留。
        if not {doc["primaryKey"], doc["title"]} <= fields:
            return set()
        return fields

    def _scoped_identifier(self, key: str, readable: set[str]) -> None:
        doc = self.published.docs[key]
        declaration = doc["scopedIdentifier"]
        fields = {
            "code": declaration["code"],
            "businessDate": declaration["businessDate"],
            "plant": doc["plantPropertyId"],
        }
        if not readable.issuperset(fields.values()):
            return
        self.items[key]["scopedIdentifier"] = {
            **{role: self.published.graph.names[p] for role, p in fields.items()},
            "separator": declaration["separator"],
        }

    def _references(self, key: str, item: Data) -> None:
        docs = self.published.docs
        names = self.published.graph.names
        doc, deps = docs[key], self.requires[key]
        if (replacement := doc.get("deprecation", {}).get("replacedBy")) in self.keys:
            item["replacedBy"] = names[replacement]
        for field in ("sharedProperty", "valueType", "plannedTimeOf"):
            if (ref := doc.get(field)) in self.keys:
                item[field] = names[ref]
                deps.add(ref)
        if item["kind"] == "property":
            owner = doc["owner"]
            item["objectType"] = names[owner]
            deps.add(owner)
            self.related[owner].add(key)
        elif item["kind"] == "linkType":
            if (rule := doc.get("attribution")) in self.keys:
                item["attribution"] = names[rule]
                deps.add(rule)
            for side in ("from", "to"):
                target = doc[side]
                item[side] = names[target]
                deps.add(target)
                self.related[target].add(key)
        elif item["kind"] == "objectType":
            pk = doc["primaryKey"]
            item["primaryKey"] = {"property": names[pk]}
            if (value := docs[pk].get("valueType")) in self.keys:
                item["primaryKey"]["valueType"] = names[value]
                deps.add(value)
            item["displayProperty"] = names[doc["title"]]
            interfaces = [
                m["interface"] for m in doc.get("implements", []) if m["interface"] in self.keys
            ]
            if interfaces:
                item["implements"] = [names[i] for i in interfaces]
                deps.update(interfaces)
            self._lookup(doc, item, deps)
        elif item["kind"] == "interface":
            self._interface(doc, item, deps)
        elif item["kind"] == "actionType":
            graph = self.published.graph
            item.update(ontology.action_catalog(doc, graph, graph.action_versions[key], self.keys))
            models, props = ontology.action_dependencies(doc, graph)
            deps.update(models | props)
            for model in models:
                if docs[model]["kind"] == "objectType":
                    self.related[model].add(key)
        elif item["kind"] in {"function", "query"}:
            graph = self.published.graph
            item.update(ontology.function_catalog(doc, graph))
            if "metricGroup" in item:
                item["metricGroup"]["members"] = sorted(
                    names[k] for k in doc.get("members", ()) if k in self.keys
                )
            models, fields = ontology.function_dependencies(doc, graph.documents)
            deps.update(models | fields)
            for model in models:
                if docs[model]["kind"] == "objectType":
                    self.related[model].add(key)

    def _lookup(self, doc: Data, item: Data, deps: set[str]) -> None:
        """任一前提不可见时，连同本次准备的引用一起丢弃。"""
        inputs = []
        refs: set[str] = set()
        for req in doc.get("lookupRequires", []):
            key = self.published.foreign.get(req["property"])
            if not key or key not in self.keys:
                return
            link = self.published.docs[key]
            target = self.published.graph.names[link["from"]]
            refs.update((key, link["from"]))
            inputs.append(
                {
                    "role": req.get("role") or target[:1].lower() + target[1:],
                    "objectType": target,
                    "link": link["ends"]["to"]["apiName"],
                }
            )
        if inputs:
            item["lookupRequires"] = inputs
            deps.update(refs)

    def _interface(self, doc: Data, item: Data, deps: set[str]) -> None:
        """完整性只针对可见实现。未开放的映射不交出本地属性名。"""
        names = self.published.graph.names
        fields = []
        for prop in doc["properties"]:
            fields.append({"id": names[prop["stableId"]], **select(prop, "required", "role")})
            deps.update(self.keys.intersection([prop.get("sharedProperty"), prop.get("valueType")]))
        item["properties"] = fields
        item["implementations"] = []
        item["implementationsComplete"] = True
        for impl in doc["implementations"]:
            if impl["objectType"] not in self.keys:
                continue
            pairs = {
                names[p["interfaceProperty"]]: names[p["property"]]
                for p in impl["properties"]
                if p["property"] in self.keys
            }
            if len(pairs) != len(impl["properties"]):
                item["implementationsComplete"] = False
            item["implementations"].append(
                {"objectType": names[impl["objectType"]], "properties": pairs}
            )

    def references(self, keys: Iterable[str]) -> list[Data]:
        """按和目录相同的顺序给出直接依赖或关联项。"""
        return [
            select(x, "kind", "id", "version")
            for x in sorted((self.items[k] for k in keys), key=order)
        ]

    def get(self, refs: list[Data], *, workspace: bool = False) -> Data:
        found, missing = [], []
        for ref in refs:
            key = self.index.get((ref["kind"], ref["id"]))
            # 工作台的类型选择器和行动说明只持有稳定 ID。仅在本次可见的同类定义中解析。
            if key is None and workspace and ref["kind"] in {"objectType", "actionType"}:
                candidate = self.items.get(ref["id"])
                if candidate and candidate["kind"] == ref["kind"]:
                    key = ref["id"]
            if key is None:
                missing.append(ref)
                continue
            item: Data = {
                "definition": self.items[key],
                "requires": self.references(self.requires[key]),
            }
            if ref["kind"] == "objectType":
                item["related"] = self.references(self.related[key])
            found.append(item)
        return {"items": found, "missing": missing}
