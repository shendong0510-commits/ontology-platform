"""按发布时的端名定位一步关系，每个对象都先应用当前权限再连接。"""

from dataclasses import dataclass, field
from typing import Any
from uuid import UUID

from ...infra import canonical
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from ..ontology import api as ontology
from .compiler import Scan, Statement, references
from .manifest import Read
from .values import parameter
from .visibility import View, view


@dataclass
class Scope:
    ctx: RequestContext
    read: Read
    views: dict[str, View] = field(default_factory=dict)
    sources: dict[str, set[str]] = field(default_factory=dict)
    resources: set[str] = field(default_factory=set)
    used: set[str] = field(default_factory=set)

    def require(self, key: str, *, aggregate: bool = False) -> None:
        doc = self.read.current.documents.get(key)
        if not doc:
            raise DomainError("not_found")
        ref = access.ResourceRef(UUID(doc["domainId"]), UUID(key), aggregate=aggregate)
        access.require(self.ctx, access.Operation.READ_MANUAL, ref)
        access.require(self.ctx, access.Operation.READ, ref)
        self.resources.add(key)
        self.used.add(key)

    def add(self, name: str, *, aggregate: bool = False) -> View:
        obj = view(self.ctx, self.read, name, aggregate=aggregate)
        self.views[name] = obj
        self.sources.setdefault(name, set())
        key = obj.doc["stableId"]
        self.used.add(key)
        self.resources.add(key)
        return obj

    @property
    def policy(self) -> str:
        return canonical.digest([v.fingerprint() for v in self.views.values()])

    def scan(self, obj: View, props: list[Data]) -> Scan:
        scan = Scan(self.read, obj, props)
        self.sources[obj.name].update(scan.tables)
        for p in [obj.key, *props, obj.plant if obj.scope.rows == "plants" else None]:
            if p:
                self.used.add(p["stableId"])
                self.used.update(k for k in (p.get("sharedProperty"), p.get("valueType")) if k)
        return scan


def verify_evidence(
    ctx: RequestContext,
    read: Read,
    tool: str,
    request: Data,
    scopes: list[Data],
    definitions: dict[str, int],
) -> None:
    """回执按原操作复核。链接和中间对象需可读，只有统计终点需要统计权限。"""
    access_scope = Scope(ctx, read)
    aggregate = tool == "aggregate_objects"
    for key in definitions:
        doc = read.graph.documents.get(key, {})
        if "basis" in doc:
            check_attribution(access_scope, key)
        if doc.get("kind") in {"linkType", "interface"}:
            access_scope.require(key, aggregate=aggregate and doc["kind"] == "interface")
    obj = request.get("objectSet", {})
    target = None
    if aggregate and "searchAround" in obj:
        start = access_scope.add(obj["objectType"])
        link, _, other = link_end(access_scope, start, obj["searchAround"]["link"])
        target = read.graph.names[link[other]]
    for item in scopes:
        name = item["objectType"]
        access_scope.add(name, aggregate=aggregate and target in {None, name})


def link_end(scope: Scope, start: View, name: str) -> tuple[Data, str, str]:
    for doc in scope.read.graph.documents.values():
        if doc["kind"] != "linkType":
            continue
        for side, other in (("from", "to"), ("to", "from")):
            if doc[side] == start.doc["stableId"] and doc["ends"][side]["apiName"] == name:
                scope.require(doc["stableId"])
                return doc, side, other
    raise DomainError("not_found")


def key_field(obj: View, key: str) -> Data:
    prop = obj.by_id[key]
    obj.check({prop["apiName"]})
    return prop


def restrict(scan: Scan, obj: Data) -> tuple[dict[Any, Any], Statement | None]:
    """用实现类型的键查库，保留接口请求的原键供合并缺键结果。"""
    pk = scan.view.key
    keys = {}
    for raw in obj.get("keys", []):
        try:
            value = parameter(scan.read, pk, raw)
        except DomainError as exc:
            if "interface" not in obj or exc.code != "invalid_input":
                raise
            continue
        keys[raw if "interface" in obj else value] = value
    if "keys" in obj:
        scan.restrict_keys(list(dict.fromkeys(keys.values())))
    check = scan.select(scan.field(pk)) if keys else None
    if where := obj.get("where"):
        scan.clauses.append(scan.condition(where))
    return keys, check


def check_attribution(scope: Scope, key: str) -> None:
    """分摊依据随链接读取。历史统计和回执不能绕过当前权重属性的授权。"""
    read = scope.read
    current = read.current.documents.get(key)
    if not current or UUID(current["domainId"]) not in scope.ctx.domains:
        raise DomainError("not_found")
    if issue := ontology.function_input_issue(
        scope.ctx, read.graph.documents[key], read.graph, current=read.current
    ):
        raise DomainError(issue)
    scope.used.add(key)


def shares(bridge: Statement, starts: Scan, weighted: bool) -> Statement:
    """先合并可见的重复路径，再按终点计算份额。选中的起点和分页条件只应用于外层。"""
    valid, args = starts.select(f"{starts.field(starts.view.key)} AS visible_id")
    weight = "SUM(basis_value)" if weighted else "1"
    bad = (
        "MAX(CASE WHEN basis_value IS NULL OR basis_value <= 0 THEN 1 ELSE 0 END)"
        if weighted
        else "0"
    )
    sql = f"""
        SELECT sid, tid, CASE WHEN MAX(invalid_pair) OVER (PARTITION BY tid) = 0
              THEN CAST(CAST(pair_weight AS DECIMAL(38,18))
                   / NULLIF(SUM(pair_weight) OVER (PARTITION BY tid), 0) AS DECIMAL(38,18))
              END AS portion
        FROM (
            SELECT sid, tid, {weight} AS pair_weight, {bad} AS invalid_pair
            FROM ({bridge[0]}) paths JOIN ({valid}) visible ON sid = visible_id
            GROUP BY sid, tid
        ) pairs
    """
    return sql, [*bridge[1], *args]


class Relation:
    def __init__(self, scope: Scope, obj: Data, aggregate: bool, *, allocate: bool) -> None:
        graph = scope.read.graph
        self.name = obj["searchAround"]["link"]
        self.start = start = scope.add(obj["objectType"])
        link, side, other = link_end(scope, start, self.name)
        self.target = target = scope.add(graph.names[link[other]], aggregate=aggregate)
        self.many = link["cardinality"] == "manyToMany"
        self.allocated = allocate and self.many
        weight = None
        if self.allocated:
            if not (rule := link.get("attribution")):
                raise DomainError("invalid_input", "attribution_required")
            check_attribution(scope, rule)
            weight = graph.attribution_weight(link)
        self.single = link["cardinality"] == "oneToOne" or (
            link["cardinality"] == "oneToMany" and side == "to"
        )
        self.foreign = side == "to" and not self.many
        self.complete = target.scope.rows == "all"
        self.empty = target.scope.rows == "none"
        self.bridge: Statement | None = None
        source = link["source"]
        self.match = target.key
        field = start.key
        if source["kind"] == "fk":
            if self.foreign:
                field = key_field(start, source["property"])
            else:
                self.match = key_field(target, source["property"])
        elif source["kind"] == "via":
            mid = scope.add(graph.names[source["objectType"]])
            self.complete &= mid.scope.rows == "all"
            self.empty |= mid.scope.rows == "none"
            props = []
            for end in (side, other):
                leg = source[end + "Link"]
                scope.require(leg)
                props.append(key_field(mid, graph.documents[leg]["source"]["property"]))
            if weight:
                props.append(key_field(mid, weight))
            via = scope.scan(mid, props)
            columns = f"{via.field(props[0])} AS sid, {via.field(props[1])} AS tid"
            if weight:
                columns += f", {via.field(props[2])} AS basis_value"
            self.bridge = via.select(columns)
        filters = references(obj["where"]) if "where" in obj else set()
        start.check(filters)
        scan = scope.scan(start, [field, *(start.visible[k] for k in sorted(filters))])
        if source["kind"] == "joinTable":
            table = source["table"]["tableId"]
            path = scan.table(table)
            scope.sources[start.name].add(table)
            src = scan.column(source[side + "Column"])
            dst = scan.column(source[other + "Column"])
            self.bridge = (f"SELECT {src} AS sid, {dst} AS tid FROM {path}", [])
        if self.allocated:
            assert self.bridge
            self.bridge = shares(self.bridge, scope.scan(start, []), weight is not None)
        self.keys, self.check = restrict(scan, obj)
        self.left = scan.select(f"{scan.field(start.key)} AS srcid, {scan.field(field)} AS jid")

    def join(self, right: Statement | None, *, unmatched: bool = False) -> Statement:
        """核对是否有终点时忽略终点筛选，避免把筛掉的明细误报为没有关联。"""
        left, params = self.left
        sql = f"({left}) s"
        if right:
            join = " LEFT JOIN " if unmatched else " JOIN "
            match = "s.jid"
            if self.bridge:
                bridge, values = self.bridge
                sql += f"{join}({bridge}) b ON s.jid = b.sid"
                params = params + values
                match = "b.tid"
            sql += f"{join}({right[0]}) t ON {match} = t.jid"
            params = params + right[1]
        if unmatched:
            tail = " HAVING COUNT(t.jid) = 0" if right else ""
            return f"SELECT s.srcid, s.jid IS NULL FROM {sql} GROUP BY s.srcid, s.jid{tail}", params
        # 直连外键两端的主键已核验，同一对起点和终点只会出现一次。
        # 经中间对象或关联表时，仍可能有多条路径指向同一对对象。
        if self.allocated:
            return f"SELECT s.srcid, b.portion, t.* FROM {sql}", params
        distinct = "DISTINCT " if self.bridge else ""
        return f"SELECT {distinct}s.srcid, t.* FROM {sql}", params

    def reason(self, missing: bool) -> str:
        if self.foreign and missing:
            return "missing_key"
        if not self.complete:
            return "unresolved"
        return "unmatched" if self.foreign else "empty"
