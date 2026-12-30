"""把已授权的实现、关联对或统计对象集编译为固定列序的子查询。"""

from dataclasses import replace
from typing import Any

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from .compiler import Scan, Statement, references, seek_after
from .manifest import Continuation, Read
from .objects import Execute
from .relations import Relation, Scope, restrict
from .values import issue, output, parameter, source_zone
from .visibility import View

TEXT = {"baseType": "string"}
NUMBER = {"baseType": "integer"}


def equivalent(prop: Data) -> Data:
    """不同来源时间统一到 UTC 后再参与全局排序、分组与时间差计算。"""
    if prop["baseType"] == "timestamp":
        return {**prop, "source": {"nativeType": "timestamptz"}}
    return prop


def add_column(scan: Scan, prop: Data, params: list[Any]) -> str:
    col = scan.field(prop)
    if prop["baseType"] == "timestamp":
        params.append(source_zone(scan.read, prop).key)
        return f"CONVERT_TZ({col}, %s, 'UTC')"
    return col


class ObjectSet(Scope):
    def __init__(
        self,
        ctx: RequestContext,
        read: Read,
        args: Data,
        previous: Continuation | None,
        run: Execute,
        aggregate: bool,
        *,
        target_keys: list[str | int] | None = None,
    ) -> None:
        super().__init__(ctx, read)
        self.args = args
        self.target_keys = target_keys
        self.previous = previous
        self.limit = int(args.get("pageSize", 50))
        self.run = run
        self.aggregate = aggregate
        self.issues: list[Data] = []
        self.more = self.similar = False
        self.position: list[Any] = []
        self.anchor: Any = None
        self.obj = obj = args["objectSet"]
        self.relation: Relation | None = None
        self.fields: dict[str, Data] = {}
        self.bindings: dict[str, dict[str, Data]] = {}
        self.aliases: dict[str, str] = {}
        self.checks: list[tuple[View, dict[Any, Any], Statement | None]] = []
        self.unmatched: Statement | None = None
        self.units: dict[str, dict[str, Data]] = {}
        if "interface" in obj:
            self.interface(obj["interface"])
        else:
            if "searchAround" in obj:
                allocate = (
                    aggregate
                    and {"from": True} in args.get("groupBy", [])
                    and any(m["op"] in {"sum", "avg"} for m in args["metrics"])
                )
                self.relation = Relation(self, obj, aggregate, allocate=allocate)
                target = self.relation.target
            else:
                target = self.add(obj["objectType"], aggregate=aggregate)
            self.fields = target.exposed
            self.bindings[target.name] = target.exposed
        if previous and previous.policy != self.policy:
            raise DomainError("invalid_cursor")

    def interface(self, name: str) -> None:
        """接口授权不替代实现授权。只检查已开放给当前身份的实现映射。"""
        graph = self.read.graph
        key = next(
            (
                k
                for k, d in graph.documents.items()
                if d["kind"] == "interface" and d["apiName"] == name
            ),
            None,
        )
        if not key:
            raise DomainError("not_found")
        self.require(key, aggregate=self.aggregate)
        doc = graph.effective(key)
        ids = {p["stableId"]: p["apiName"] for p in doc["properties"]}
        self.fields = {p["apiName"]: p for p in doc["properties"]}
        for impl in sorted(doc["implementations"], key=lambda i: graph.names[i["objectType"]]):
            try:
                obj = self.add(graph.names[impl["objectType"]], aggregate=self.aggregate)
            except DomainError as exc:
                if exc.code not in ("not_found", "forbidden"):
                    raise
                continue
            self.bindings[obj.name] = {
                ids[p["interfaceProperty"]]: obj.by_id[p["property"]] for p in impl["properties"]
            }

    def check(self, names: set[str]) -> None:
        if names - self.fields.keys():
            raise DomainError("invalid_input", "请核对所选属性。")
        for name, mapping in self.bindings.items():
            self.views[name].check({mapping[k]["apiName"] for k in names & mapping.keys()})

    def resolve_units(self, names: set[str]) -> dict[str, str]:
        """同一接口可对应不同的单位来源，转换到每行自己的单位后分开计算。"""
        fixed: dict[str, str] = {}
        for field in names:
            units: dict[str, Data] = {}
            for name, mapping in self.bindings.items():
                if field not in mapping:
                    continue
                obj = self.views[name]
                unit = mapping[field].get("unit", {})
                if ref := unit.get("fromProperty"):
                    prop = obj.by_id[ref]
                    obj.check({prop["apiName"]})
                    units[name] = prop
                elif "fixed" in unit:
                    units[name] = unit
            if not units:
                if value := self.fields[field].get("unit", {}).get("fixed"):
                    fixed[field] = value
                continue
            common = {v.get("fixed") for v in units.values()}
            if (
                len(common) == 1
                and None not in common
                and all(k in units or field not in mapping for k, mapping in self.bindings.items())
            ):
                fixed[field] = str(next(iter(common)))
            else:
                self.units[field] = units
        return fixed

    def unit_column(self, field: str) -> str:
        return "u" + self.aliases[field]

    def compile(self, names: set[str], *, per_start: bool = False) -> Statement | None:
        around = self.obj.get("searchAround", self.obj)
        where = around.get("where")
        filters = references(where) if where else set()
        self.check(filters)
        self.aliases = {key: f"v{i}" for i, key in enumerate(sorted(names))}
        parts = []
        params: list[Any] = []
        if rel := self.relation:
            self.checks.append((rel.start, rel.keys, rel.check))
        for name, mapping in self.bindings.items():
            obj = self.views[name]
            props = [obj.key]
            if not self.aggregate:
                props.append(obj.title)
            if rel:
                props.append(rel.match)
            if "interface" in self.obj:
                self.used.update(self.fields[n]["stableId"] for n in names | filters)
                for k in sorted((names | filters) - mapping.keys()):
                    self.issues.append({"objectType": name, "property": k, "kind": "unmapped"})
            for key in sorted((names | filters) & mapping.keys()):
                prop = mapping[key]
                if prop["apiName"] in obj.visible:
                    props.append(prop)
            for units in self.units.values():
                if name in units and "fixed" not in units[name]:
                    props.append(units[name])
            scan = self.scan(obj, props)
            prefix: list[Any] = [name]
            pk = scan.field(obj.key)
            cols = ["%s AS otype"]
            if obj.key["baseType"] == "integer":
                cols.extend([f"{pk} AS kn", "CAST(NULL AS STRING) AS ks"])
            else:
                cols.extend(["CAST(NULL AS BIGINT) AS kn", f"{pk} AS ks"])
            if not self.aggregate:
                cols.append(f"CAST({scan.field(obj.title)} AS STRING) AS otitle")
            if rel:
                join_key = scan.field(rel.match)
                cols.append(f"{join_key} AS jid")
                if self.target_keys:
                    scan.restrict_keys([parameter(self.read, obj.key, k) for k in self.target_keys])
                elif rel.keys and not self.aggregate:
                    right = None if rel.empty else scan.select(f"{join_key} AS jid")
                    self.unmatched = rel.join(right, unmatched=True)
            else:
                keys, check = restrict(scan, {k: v for k, v in self.obj.items() if k != "where"})
                self.checks.append((obj, keys, check))
            if where:
                if "interface" in self.obj:
                    scan.view = replace(
                        obj,
                        exposed={
                            k: mapping[k]
                            if k in mapping
                            else {
                                **equivalent(self.fields[k]),
                                "unmapped": True,
                                "filterable": True,
                                "searchable": True,
                            }
                            for k in filters
                        },
                    )
                scan.clauses.append(scan.condition(where))
            for key, alias in self.aliases.items():
                mapped = mapping.get(key)
                expr = "NULL"
                if mapped and mapped["apiName"] in obj.visible:
                    expr = add_column(scan, mapped, prefix)
                cols.append(f"{expr} AS {alias}")
                if key in self.units:
                    unit = self.units[key].get(name)
                    expr = "NULL"
                    if unit and "fixed" in unit:
                        prefix.append(unit["fixed"])
                        expr = "%s"
                    elif unit:
                        expr = scan.field(unit)
                    cols.append(f"{expr} AS {self.unit_column(key)}")
            if obj.scope.rows == "none" or (rel and (rel.start.scope.rows == "none" or rel.empty)):
                continue
            sql, values = scan.select(", ".join(cols))
            statement = sql, prefix + values
            if rel:
                statement = rel.join(statement)
                if self.aggregate and not per_start:
                    # 外键反向可能让多条起点指向同一终点。统计去掉起点后再去重。
                    fields = ["otype", "kn", "ks", *self.aliases.values()]
                    fields.extend(self.unit_column(k) for k in self.units)
                    statement = (
                        f"SELECT DISTINCT {', '.join(fields)} FROM ({statement[0]}) pairs",
                        statement[1],
                    )
            parts.append(statement[0])
            params.extend(statement[1])
        if "interface" in self.obj and self.bindings:
            accepted = {k for _, keys, _ in self.checks for k in keys}
            if set(self.obj.get("keys", [])) - accepted:
                raise DomainError("invalid_input", "请核对接口各实现类型的主键。")
        return (" UNION ALL ".join(parts), params) if parts else None

    async def missing(self) -> list[Data]:
        """先于条件筛选核对键。任一可见实现命中，即不缺该键。"""
        requested: dict[Any, None] = {}
        if "interface" in self.obj and self.bindings:
            requested = dict.fromkeys(self.obj.get("keys", []))
        limited: set[Any] = set()
        found: set[Any] = set()
        for view, keys, check in self.checks:
            if not check:
                continue
            requested.update(dict.fromkeys(keys))
            if view.scope.rows != "all":
                limited.update(keys)
            if view.scope.rows != "none":
                actual = {r[0] for r in await self.run(check)}
                found.update(k for k, value in keys.items() if value in actual)
        return [
            {
                "key": output(self.read, NUMBER, k) if isinstance(k, int) else k,
                "reason": "unresolved" if k in limited else "not_found",
            }
            for k in requested
            if k not in found
        ]

    async def seek(
        self,
        source: Statement,
        order: list[tuple[str, bool]],
        props: list[Data],
    ) -> Statement:
        if not self.previous:
            return "", []
        values = self.previous.values
        if values is None:
            # 过长排序值不进入游标，按最后一行的对象身份从同一清单找回。
            projection = ", ".join(name for name, _ in order)
            rows = await self.run(
                (
                    f"{self.select(projection)} FROM ({source[0]}) s WHERE {self.identity()} = %s LIMIT 1",
                    [*source[1], self.previous.key],
                )
            )
            if not rows:
                raise DomainError("snapshot_expired")
            args = list(rows[0])
        else:
            args = [
                parameter(self.read, p, v) if v is not None else None
                for p, v in zip(props, values, strict=True)
            ]
        condition, params = seek_after(order, args)
        return f" WHERE {condition}", params

    def select(self, projection: str) -> str:
        """仅分摊要在同一表达式内对两个高精度小数做乘除，放宽本条语句的中间精度。"""
        hint = (
            "/*+ SET_VAR(enable_decimal256=true) */ "
            if self.relation and self.relation.allocated
            else ""
        )
        return f"SELECT {hint}{projection}"

    def identity(self) -> str:
        include_start = self.relation and (
            not self.aggregate or {"from": True} in self.args.get("groupBy", [])
        )
        parts = "otype, COALESCE(CAST(kn AS STRING), ks)"
        if include_start:
            parts += ", CAST(srcid AS STRING)"
        return f"CAST(JSON_ARRAY({parts}) AS STRING)"

    async def objects(self) -> Data:
        order_by = self.args.get("orderBy", [])
        sorts = [o["property"] for o in order_by]
        selected = self.args.get("select", list(self.fields))
        if len(set(sorts)) != len(sorts) or len(set(selected)) != len(selected):
            raise DomainError("invalid_input", "属性不能重复选择。")
        self.check(set(sorts) | set(self.args.get("select", [])))
        source = self.compile(set(selected) | set(sorts))
        result: Data = {"items": [], "missingKeys": await self.missing()}
        rel = self.relation
        if rel and self.unmatched:
            rows = [] if rel.start.scope.rows == "none" else await self.run(self.unmatched)
            result["unlinked"] = [
                {"key": output(self.read, rel.start.key, k), "reason": rel.reason(bool(empty))}
                for k, empty in sorted(rows)
            ]
        if self.args.get("count"):
            if self.previous:
                result["total"] = self.previous.total
            elif source:
                result["total"] = int(
                    (await self.run((f"SELECT COUNT(*) FROM ({source[0]}) entries", source[1])))[0][
                        0
                    ]
                )
            else:
                result["total"] = 0
        if not source:
            return result
        order = [(self.aliases[e["property"]], e["direction"] == "desc") for e in order_by]
        props = [equivalent(self.fields[k]) for k in sorts]
        if rel:
            order.append(("srcid", False))
            props.append(rel.start.key)
        order += [("otype", False), ("kn", False), ("ks", False)]
        props += [TEXT, NUMBER, TEXT]
        cols = ["otype", "kn", "ks", "otitle", "srcid" if rel else "NULL", self.identity()]
        cols += [self.aliases[k] for k in selected]
        cols += [c for c, _ in order]
        if rel and rel.single:
            source = (
                (
                    "SELECT pairs.*, COUNT(*) OVER (PARTITION BY srcid) AS matches "
                    f"FROM ({source[0]}) pairs"
                ),
                source[1],
            )
            cols.append("matches")
        where, after = await self.seek(source, order, props)
        sort = ", ".join(c + (" DESC" if d else " ASC") + " NULLS LAST" for c, d in order)
        rows = await self.run(
            (
                (
                    f"SELECT {', '.join(cols)} FROM ({source[0]}) entries{where} "
                    f"ORDER BY {sort} LIMIT {self.limit + 1}"
                ),
                source[1] + after,
            )
        )
        self.more = len(rows) > self.limit
        reported = set()
        for row in rows[: self.limit]:
            name, number, text, label, start, self.anchor = row[:6]
            obj = self.views[name]
            key = output(self.read, obj.key, number if number is not None else text)
            values: Data = {}
            result_item: Data = {
                "objectType": name,
                "key": key,
                "title": label or "",
                "properties": values,
            }
            if rel:
                origin = output(self.read, rel.start.key, start)
                result_item["from"] = origin
                if rel.single and row[-1] > 1 and origin not in reported:
                    self.issues.append(
                        {
                            "objectType": rel.start.name,
                            "kind": "cardinality",
                            "key": origin,
                            "link": rel.name,
                        }
                    )
                    reported.add(origin)
            for i, k in enumerate(selected):
                prop = self.bindings[name].get(k)
                if prop and prop["apiName"] in obj.visible:
                    values[k] = output(self.read, equivalent(prop), row[6 + i])
                    if reason := issue(prop, values[k]):
                        self.issues.append(
                            {
                                "objectType": name,
                                "kind": "out_of_domain",
                                "key": key,
                                "property": k,
                                "constraint": reason,
                            }
                        )
            result["items"].append(result_item)
            self.position = [
                output(self.read, p, row[6 + len(selected) + i]) for i, p in enumerate(props)
            ]
        return result
