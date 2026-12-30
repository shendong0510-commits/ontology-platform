"""只从已验证快照和可见属性编译 Doris 读取。外部输入只能占据参数位置。"""

from dataclasses import dataclass, field
from typing import Any

from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..data import api as data
from ..ontology import api as ontology
from . import action_columns
from .manifest import Read
from .values import parameter, source_zone
from .visibility import View

CMP = {"eq": "=", "gt": ">", "gte": ">=", "lt": "<", "lte": "<="}
type Order = list[tuple[Data, bool]]
type Statement = tuple[str, list[Any]]


def references(tree: Data, depth: int = 1, budget: list[int] | None = None) -> set[str]:
    """先遍历整棵条件树，再按统一顺序检查属性权限，最后才取列。"""
    if budget is None:
        budget = [100]
    budget[0] -= 1
    if depth > 8 or budget[0] < 0:
        raise DomainError("invalid_input", "筛选条件最多 8 层、100 项。")
    if tree["op"] in ("and", "or"):
        return set().union(*(references(child, depth + 1, budget) for child in tree["conditions"]))
    if tree["op"] == "not":
        return references(tree["condition"], depth + 1, budget)
    if tree["op"] == "compare":
        return {tree["left"], tree["right"]}
    return {tree["property"]}


def quote(name: str) -> str:
    """每条语句均有占位符，目录标识符中的百分号也须穿过驱动的参数替换。"""
    return data.identifier(name).replace("%", "%%")


@dataclass
class Scan:
    read: Read
    view: View
    props: list[Data]
    tables: dict[str, str] = field(init=False, default_factory=dict)
    columns: dict[str, dict[int | str, str]] = field(init=False, default_factory=dict)
    clauses: list[str] = field(init=False, default_factory=list)
    params: list[Any] = field(init=False, default_factory=list)
    source_args: list[Any] = field(init=False, default_factory=list)
    action_fields: dict[str, str] = field(init=False, default_factory=dict)
    sql: str = field(init=False, default="")

    @property
    def empty(self) -> bool:
        """提交序号从 1 开始，初始清单上还没有任何行动新建的对象。"""
        return self.view.scope.rows == "none" or (
            self.read.commit_seq == 0 and self.view.doc["source"]["kind"] == "action"
        )

    def __post_init__(self) -> None:
        """只有本次投影、条件、排序和行范围用到的扩展表才参与读取。"""
        source = self.view.doc.get("source", {})
        needed = [self.view.key, *self.props]
        if self.view.scope.rows == "plants" and self.view.plant:
            needed.append(self.view.plant)
        needed = [p for p in needed if not p.get("unmapped")]
        kinds = {p.get("source", {}).get("kind") for p in needed}
        if source.get("kind") == "table" and kinds <= {"column", "action"}:
            self.sql = self.table(source["main"]["tableId"])
            required = {p["source"].get("tableId") for p in needed}
            for ext in source["extensions"]:
                table = ext["table"]["tableId"]
                if table in required:
                    path = self.table(table)
                    self.sql += f" LEFT JOIN {path} ON {self.column(ext['key'])} = {self.field(self.view.key)}"
        elif source.get("kind") == "action" and kinds == {"action"}:
            self.sql, self.source_args = action_columns.created(
                self.view.doc, self.read.commit_seq, self.action_fields
            )
        else:
            raise DomainError("data_not_ready", "所需属性尚未配置来源。")
        if "action" in kinds:
            join, args = action_columns.edits(
                self.view.doc["stableId"],
                self.read.commit_seq,
                self.field(self.view.key),
                needed,
                self.action_fields,
            )
            self.sql += join
            self.source_args.extend(args)
        if self.view.scope.rows == "plants" and self.view.plant:
            col = self.field(self.view.plant)
            plants = sorted(self.view.scope.plants)
            self.clauses.append(f"{col} IS NOT NULL AND {col} IN ({slots(plants)})")
            self.params.extend(parameter(self.read, self.view.plant, v) for v in plants)
        if self.view.scope.rows == "none":
            self.clauses.append("FALSE")

    def table(self, key: str) -> str:
        point = self.read.point(key)
        path = ".".join(quote(point["location"][k]) for k in ("catalog", "namespace", "name"))
        alias = f"t{len(self.tables)}"
        self.tables[key] = alias
        self.columns[key] = {
            c["field_id"] if c["field_id"] is not None else c["name"]: c["name"]
            for c in point["columns"]
        }
        return f"{path} FOR VERSION AS OF {int(point['snapshot'])} AS {alias}"

    def column(self, ref: Data) -> str:
        table = ref["tableId"]
        name = self.columns.get(table, {}).get(ontology.column_identity(ref))
        if not name:
            raise DomainError("data_unavailable", "读取点缺少已映射的列。")
        return self.tables[table] + "." + quote(name)

    def field(self, prop: Data) -> str:
        if prop.get("unmapped"):
            return "NULL"
        if prop["source"]["kind"] == "action":
            return self.action_fields[prop["stableId"]]
        ref = self.column(prop["source"])
        # Doris 以文本返回带偏移的时间。读取池统一使用 UTC，先转成微秒时间再序列化。
        return (
            f"CAST({ref} AS DATETIME(6))" if prop["source"]["nativeType"] == "timestamptz" else ref
        )

    def restrict_keys(self, keys: list[Any]) -> None:
        self.clauses.append(f"{self.field(self.view.key)} IN ({slots(keys)})" if keys else "FALSE")
        self.params.extend(keys)

    def condition(self, node: Data) -> str:
        op = node["op"]
        if op in ("and", "or"):
            joiner = " AND " if op == "and" else " OR "
            return "(" + joiner.join(self.condition(child) for child in node["conditions"]) + ")"
        if op == "not":
            return "NOT (" + self.condition(node["condition"]) + ")"
        prop = self.view.exposed[node["left"] if op == "compare" else node["property"]]
        if not prop.get("filterable"):
            raise DomainError("invalid_input", "请选择可筛选的属性。")
        col = self.field(prop)
        if op == "isNull":
            return col + " IS NULL"
        if op == "compare":
            other = self.view.exposed[node["right"]]
            if not other.get("filterable") or prop["baseType"] != other["baseType"]:
                raise DomainError("invalid_input", "请选择同类型的可筛选属性。")
            right = self.field(other)
            if prop["baseType"] == "timestamp":
                col, right = self.utc(prop), self.utc(other)
            return f"{col} {CMP[node['cmp']]} {right}"
        if op == "in":
            values = node["values"]
            self.params.extend(parameter(self.read, prop, v) for v in values)
            return f"{col} IN ({slots(values)})" if values else "FALSE"
        self.params.append(parameter(self.read, prop, node["value"]))
        if op in ("startsWith", "contains"):
            if prop["baseType"] != "string" or not prop.get("searchable"):
                raise DomainError("invalid_input", "请选择可搜索的文本属性。")
            return f"LOCATE(%s, {col}) " + ("= 1" if op == "startsWith" else "> 0")
        return f"{col} {CMP[op]} %s"

    def utc(self, prop: Data) -> str:
        self.params.append(source_zone(self.read, prop).key)
        return f"CONVERT_TZ({self.field(prop)}, %s, 'UTC')"

    def select(
        self, projection: str, *, extra: str = "", args: list[Any] | None = None, tail: str = ""
    ) -> Statement:
        clauses = self.clauses + ([extra] if extra else [])
        # 常量参数保证无筛选的查询仍按驱动规则还原含百分号的标识符。
        where = " AND ".join(f"({v})" for v in clauses) or "1 = %s"
        params = self.source_args + (self.params if clauses else [1]) + (args or [])
        return f"SELECT {projection} FROM {self.sql} WHERE {where} {tail}", params

    def page(
        self, fields: list[Data], order: Order, limit: int, after: list[Any] | None
    ) -> Statement:
        cols = ", ".join(self.field(p) for p in fields)
        sort = ", ".join(
            self.field(p) + (" DESC" if desc else " ASC") + " NULLS LAST" for p, desc in order
        )
        extra, args = self.after(order, after) if after else ("", [])
        return self.select(cols, extra=extra, args=args, tail=f"ORDER BY {sort} LIMIT {limit}")

    def after(self, order: Order, values: list[Any]) -> Statement:
        return seek_after(
            [(self.field(p), desc) for p, desc in order],
            [
                parameter(self.read, p, v) if v is not None else None
                for (p, _), v in zip(order, values, strict=True)
            ],
        )


def seek_after(order: list[tuple[str, bool]], values: list[Any]) -> Statement:
    """逐列展开字典序，空值只能与下一列共同决定先后。"""
    prefix: list[str] = []
    equal: list[Any] = []
    branches = []
    args = []
    for (col, desc), value in zip(order, values, strict=True):
        if value is None:
            prefix.append(f"{col} IS NULL")
            continue
        cmp = "<" if desc else ">"
        later = f"({col} {cmp} %s OR {col} IS NULL)"
        branches.append("(" + " AND ".join([*prefix, later]) + ")")
        args.extend([*equal, value])
        prefix.append(f"{col} = %s")
        equal.append(value)
    return " OR ".join(branches) or "FALSE", args


def slots(values: list[Any]) -> str:
    return ", ".join(["%s"] * len(values))
