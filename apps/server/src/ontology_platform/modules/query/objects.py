"""对象集、候选和标题样例共用一次授权投影、源检查与键集读取。"""

import unicodedata
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from .compiler import Order, Scan, Statement, references
from .manifest import Continuation, Read
from .values import issue, output, parameter
from .visibility import View, prerequisites, prominent_properties

type Execute = Callable[[Statement], Awaitable[list[tuple[Any, ...]]]]


def distinct(props: list[Data]) -> list[Data]:
    return list({p["stableId"]: p for p in props}.values())


@dataclass
class Page:
    read: Read
    view: View
    args: Data
    previous: Continuation | None
    run: Execute
    limit: int = field(init=False)
    scan: Scan | None = None
    issues: list[Data] = field(default_factory=list)
    more: bool = False
    similar: bool = False
    position: list[Any] = field(default_factory=list)
    used: set[str] = field(default_factory=set)

    def __post_init__(self) -> None:
        self.limit = int(self.args.get("pageSize", 50))
        if self.previous and self.previous.policy != self.view.fingerprint():
            raise DomainError("invalid_cursor")
        self.used.add(self.view.doc["stableId"])

    @property
    def views(self) -> dict[str, View]:
        return {self.view.name: self.view}

    @property
    def sources(self) -> dict[str, set[str]]:
        return {self.view.name: set(self.scan.tables) if self.scan else set()}

    @property
    def policy(self) -> str:
        return self.view.fingerprint()

    @property
    def resources(self) -> set[str]:
        return {self.view.doc["stableId"]}

    def prepare(self, props: list[Data]) -> Scan:
        if self.view.scope.rows == "plants" and self.view.plant:
            props = [*props, self.view.plant]
        self.scan = Scan(self.read, self.view, props)
        for p in props:
            self.used.add(p["stableId"])
            self.used.update(k for k in (p.get("sharedProperty"), p.get("valueType")) if k)
        return self.scan

    def item(
        self, fields: list[Data], row: tuple[Any, ...], selected: list[Data]
    ) -> tuple[Data, Data]:
        values = {p["apiName"]: output(self.read, p, v) for p, v in zip(fields, row, strict=True)}
        key = values[self.view.key["apiName"]]
        title = values[self.view.title["apiName"]]
        props = {}
        for p in selected:
            name = p["apiName"]
            props[name] = values[name]
            if reason := issue(p, values[name]):
                self.issues.append(
                    {
                        "objectType": self.view.name,
                        "key": key,
                        "property": name,
                        "kind": "out_of_domain",
                        "constraint": reason,
                    }
                )
        return {
            "objectType": self.view.name,
            "key": key,
            "title": str(title) if title is not None else "",
            "properties": props,
        }, values

    async def seek(self, scan: Scan, order: Order) -> list[Any] | None:
        """超长排序值不进游标，使用同一份清单、范围和筛选回查末行。"""
        if not self.previous or self.previous.values is not None:
            return self.previous.values if self.previous else None
        projection = ", ".join(scan.field(p) for p, _ in order)
        rows = await self.run(
            scan.select(
                projection,
                extra=scan.field(self.view.key) + " = %s",
                args=[parameter(self.read, self.view.key, self.previous.key)],
            )
        )
        if len(rows) != 1:
            raise DomainError("snapshot_expired")
        return [output(self.read, p, v) for (p, _), v in zip(order, rows[0], strict=True)]

    async def objects(self) -> Data:
        obj = self.args["objectSet"]
        where = obj.get("where")
        orders = self.args.get("orderBy", [])
        names = self.args.get("select", list(self.view.visible))
        sorts = [entry["property"] for entry in orders]
        filters = references(where) if where else set()
        self.view.check(set(names) | set(sorts) | filters)
        if len(set(names)) != len(names) or len(set(sorts)) != len(sorts):
            raise DomainError("invalid_input", "属性不能重复选择。")
        visible = self.view.visible
        selected = [visible[name] for name in names]
        pk = self.view.key
        order: Order = [(visible[e["property"]], e["direction"] == "desc") for e in orders]
        if pk["apiName"] not in sorts:
            order.append((pk, False))
        fields = distinct([pk, self.view.title, *selected, *(p for p, _ in order)])
        scan = self.prepare([*fields, *(visible[name] for name in filters)])
        keys = list(dict.fromkeys(parameter(self.read, pk, k) for k in obj.get("keys", [])))
        if "keys" in obj:
            scan.restrict_keys(keys)
        # 已有且可见的对象即使不满足 where，也不能报成缺键。
        key_query = scan.select(scan.field(pk)) if keys else None
        if where:
            scan.clauses.append(scan.condition(where))
        empty = scan.empty
        result: Data = {"items": [], "missingKeys": []}
        if self.args.get("count"):
            if self.previous:
                result["total"] = self.previous.total
            else:
                result["total"] = (
                    0 if empty else int((await self.run(scan.select("COUNT(*)")))[0][0])
                )
        if key_query:
            found = set() if empty else {r[0] for r in await self.run(key_query)}
            reason = "not_found" if self.view.scope.rows == "all" else "unresolved"
            result["missingKeys"] = [
                {"key": output(self.read, pk, key), "reason": reason}
                for key in keys
                if key not in found
            ]
        if empty:
            return result
        after = await self.seek(scan, order)
        rows = await self.run(scan.page(fields, order, self.limit + 1, after))
        self.more = len(rows) > self.limit
        for row in rows[: self.limit]:
            item, values = self.item(fields, row, selected)
            result["items"].append(item)
            self.position = [values[p["apiName"]] for p, _ in order]
        return result

    async def lookup(self, ctx: RequestContext) -> Data:
        term = unicodedata.normalize("NFKC", self.args["text"]).strip().lower()
        if not term:
            raise DomainError("invalid_input", "请填写名称或编号。")
        required = prerequisites(ctx, self.read, self.view)
        if required is not None and required.keys() != self.args["constraints"].keys():
            raise DomainError("invalid_input", "请按查找前提提供全部条件。")
        candidates = self.view.visible.values()
        by = self.args.get("by")
        corrections = set()
        kinds = {}
        for prop in candidates:
            if prop["baseType"] != "string" or not prop.get("searchable"):
                continue
            roles = []
            if prop == self.view.title:
                roles.append("name")
            if prop.get("role") == "code":
                roles.append("code")
            corrections.update(roles)
            if not roles and prop.get("role") == "name":
                roles.append("alias")
            if roles and (not by or by in roles):
                kinds[prop["apiName"]] = by or roles[0]
        search = [p for p in candidates if p["apiName"] in kinds]
        result: Data = {
            "status": "no_index",
            "coverage": "complete",
            "items": [],
            "unique": False,
            "corrections": [],
            "searched": [],
        }
        if required is None or not search:
            return result
        result.update(
            status="ok",
            corrections=sorted(corrections),
            searched=[p["apiName"] for p in search],
        )
        code = next((p for p in candidates if p.get("role") == "code"), None)
        selected = prominent_properties(self.view)
        fields = distinct(
            [
                self.view.key,
                self.view.title,
                *search,
                *selected,
                *required.values(),
                *([code] if code else []),
            ]
        )
        scan = self.prepare(fields)
        for role, prop in required.items():
            scan.clauses.append(scan.field(prop) + " = %s")
            scan.params.append(parameter(self.read, prop, self.args["constraints"][role]))
        if scan.empty:
            return result
        rows = await self.matches(scan, fields, search, term, bool(by))
        for row in rows[: self.limit]:
            item, values = self.item(fields, row, selected)
            if self.similar:
                item["match"] = "similar"
            else:
                hits = [
                    kind
                    for name, kind in kinds.items()
                    if name in result["searched"]
                    and str(values[name]).strip().lower() == term
                    and values[name] is not None
                ]
                item["match"] = next(
                    (k for k in ("name", "code", "alias") if k in hits), kinds[search[0]["apiName"]]
                )
            if code and (value := values[code["apiName"]]) is not None:
                item["code"] = str(value)
            if required:
                item["constraints"] = {k: values[p["apiName"]] for k, p in required.items()}
            result["items"].append(item)
            self.position = [item["key"]]
        self.more = len(rows) > self.limit
        result["coverage"] = "partial" if self.more else "complete"
        result["unique"] = not self.previous and not self.similar and len(rows) == 1
        return result

    async def matches(
        self, scan: Scan, fields: list[Data], search: list[Data], term: str, exact_only: bool
    ) -> list[tuple[Any, ...]]:
        """精确结果优先。建议只在首查无命中时启用，同一清单最多二十项，前缀优先。"""
        expr = [f"LOWER(TRIM({scan.field(p)}))" for p in search]
        terms = [term] * len(expr)
        if not self.previous or not self.previous.similar:
            scan.clauses.append(" OR ".join(f"{e} = %s" for e in expr))
            scan.params.extend(terms)
            after = [self.previous.key] if self.previous else None
            rows = await self.run(
                scan.page(fields, [(self.view.key, False)], self.limit + 1, after)
            )
            if rows or self.previous or exact_only:
                return rows
            scan.clauses.pop()
            del scan.params[-len(expr) :]
        self.similar = True
        projection = ", ".join(scan.field(p) for p in fields)
        prefix = " OR ".join(f"LOCATE(%s, {e}) = 1" for e in expr)
        contains = " OR ".join(f"LOCATE(%s, {e}) > 0" for e in expr)
        rows = await self.run(
            scan.select(
                projection,
                extra=contains,
                args=terms * 2,
                tail=f"ORDER BY CASE WHEN {prefix} THEN 0 ELSE 1 END, {scan.field(self.view.key)} LIMIT 20",
            )
        )
        if self.previous:
            key = parameter(self.read, self.view.key, self.previous.key)
            for i, row in enumerate(rows):
                if row[0] == key:
                    return rows[i + 1 :]
            raise DomainError("snapshot_expired")
        return rows
