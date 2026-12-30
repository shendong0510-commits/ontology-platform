"""把核验计划按物理表合批，交数据模块按固定快照执行。"""

from collections.abc import Iterable
from dataclasses import dataclass, field
from uuid import UUID

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..data import api as data
from ..ontology import api as ontology
from ..query import api as query
from .check_mappings import check_mappings
from .evidence import Observation
from .rules import Location
from .source_inputs import bindings, unique_keys

type Check = data.KeyCheck | data.PairCheck | data.ValueCheck | data.MatchCheck | data.BothEndsCheck
type Group = dict[Check, list[Location]]


def _col(ref: Data) -> data.ColumnRef:
    return data.ColumnRef(ref.get("fieldId"), ref["name"], ref["nativeType"])


@dataclass
class LakePlan:
    """issues 保存能在平台库中判断的问题。其余检查在后台读取湖表。"""

    issues: list[Observation]
    groups: dict[str, Group] = field(default_factory=dict)
    unavailable: set[str] = field(default_factory=set)
    other_links: set[str] = field(default_factory=set)
    rebound: dict[str, data.TableAt] = field(default_factory=dict)

    def add(self, table: str, check: Check, loc: Location) -> None:
        self.groups.setdefault(table, {}).setdefault(check, []).append(loc)


def _table_checks(
    plan: LakePlan, doc: Data, inputs: Data, specs: dict[str, Data], unique: dict[str, Data]
) -> None:
    """先按主表键、扩展键或关联表列对定位，再处理一对一链接的唯一键。"""
    for path, ref in bindings(doc):
        key = ref["tableId"]
        if key not in specs:
            continue
        table, point = inputs["tables"][key], inputs["snapshots"][key]
        columns = point.get("columns", table["columns"])
        if point["id"] is None or not columns:
            plan.unavailable.add(key)
            continue
        primary, *additional = data.table_checks(specs[key], columns)
        if isinstance(primary, data.PairCheck):
            pointer = "/source/table"
        else:
            pointer = (
                "/primaryKey" if path == "/source/main" else path.removesuffix("table") + "key"
            )
        plan.add(key, primary, Location.of(doc, pointer))
        if pointer == "/primaryKey" and doc["stableId"] in inputs.get("reboundTypes", ()):
            assert isinstance(primary, data.KeyCheck)
            plan.rebound[doc["stableId"]] = data.TableAt(UUID(key), point["id"], primary.column)
        by_column = {ontology.column_identity(c): c["name"] for c in columns}
        extras = {c.column.name: c for c in additional if isinstance(c, data.KeyCheck)}
        for i, prop in enumerate(doc.get("properties", [])):
            source = prop.get("source", {})
            if source.get("tableId") != key:
                continue
            if prop["stableId"] in unique:
                link = unique[prop["stableId"]]
                name = by_column[ontology.column_identity(source)]
                plan.add(key, extras[name], Location.of(link, "/source/property"))
            rules = prop.get("constraints")
            if rules:
                if "pattern" in rules:
                    pattern = ontology.whole_value_pattern(rules["pattern"], "doris")
                    rules = {**rules, "pattern": pattern}
                zone = (
                    source.get("sourceTimezone")
                    or table["sourceTimezone"]
                    or table["connectionTimezone"]
                )
                check = data.ValueCheck(_col(source), rules, source_timezone=zone)
                plan.add(key, check, Location.of(doc, f"/properties/{i}/source", prop))


def _link_checks(plan: LakePlan, doc: Data, refs: dict[str, Data], inputs: Data) -> None:
    try:
        pairs = ontology.link_matches(doc, refs)
    except (KeyError, DomainError) as error:
        pointer = "/source"
        if isinstance(error, DomainError) and error.fields:
            pointer = error.fields[0].pointer
        plan.issues.append(Location.of(doc, pointer).problem("LINK-001"))
        return

    physical = []
    for pair in pairs:
        # 行动供数的一端没有可扫描的湖列。类型和方向已核对，写入约束由行动规则检查。
        if any(c and c.get("kind") == "action" for c in (pair.column, pair.target)):
            continue
        if not pair.table or not pair.target_table or not pair.column or not pair.target:
            plan.other_links.add(doc["stableId"])
            continue
        source, dest = pair.table["tableId"], pair.target_table["tableId"]
        if source not in plan.groups or dest not in plan.groups:
            continue  # 已定位到无效映射，或在等待可核验的快照。
        if inputs["tables"][source]["connectionId"] != inputs["tables"][dest]["connectionId"]:
            plan.other_links.add(doc["stableId"])
            continue
        target = data.TableAt(UUID(dest), inputs["snapshots"][dest]["id"], _col(pair.target))
        check = data.MatchCheck(_col(pair.column), target, rows=None)
        plan.add(source, check, Location.of(doc, "/source/" + pair.path))
        physical.append((source, check))
    if len(physical) == 2 and physical[0][0] == physical[1][0]:
        (table, left), (_, right) = physical
        both = data.BothEndsCheck((left.column, right.column), (left.target, right.target))
        plan.add(table, both, Location.of(doc, "/source"))


def lake_plan(documents: dict[str, Data], inputs: Data) -> LakePlan:
    """先确认所有表的可用性再计算关联检查，不依赖定义的遍历顺序。"""
    validated = check_mappings(documents, inputs)
    plan = LakePlan(validated.issues)
    unique = unique_keys(documents.values())
    for doc in documents.values():
        _table_checks(plan, doc, inputs, validated.specs, unique)
    for doc in documents.values():
        if doc["kind"] == "linkType":
            _link_checks(plan, doc, documents, inputs)
    return plan


def _problem_counts(check: Check, result: data.Counted) -> Iterable[tuple[str, int, int]]:
    counts, rows = result.problems, result.denominator
    if isinstance(check, data.KeyCheck):
        empty = counts["null"] + counts["blank"]
        if not check.nullable and empty:
            yield "KEY-001", empty, rows
        if counts["duplicate"]:
            yield "KEY-003" if check.nullable else "KEY-002", counts["duplicate"], rows
    elif isinstance(check, data.PairCheck):
        total = counts["null"] + counts["duplicate"]
        if total:
            yield "KEY-004", total, rows
    elif isinstance(check, data.ValueCheck):
        if counts["invalid"]:
            yield "VALUE-001", counts["invalid"], rows - counts["null"]
    else:
        empty = counts["null"] + counts["blank"]
        # 单端分母为有效源键，联合命中按全部源行计，与链接向导一致。
        joint = isinstance(check, data.BothEndsCheck)
        denominator = rows if joint else rows - empty
        problems = counts["unmatched"] + (empty if joint else 0)
        if denominator and problems * 100 > 5 * denominator:
            yield "MATCH-001", problems, denominator


async def check_edited_keys(
    catalog: data.Catalog,
    ctx: RequestContext,
    plan: LakePlan,
    inputs: Data,
    issues: list[Observation],
) -> Data:
    """单表批次可以沿用。行动对照单独按本次清单的提交上限执行。"""
    comparisons: Data = {}
    for type_id, target in plan.rebound.items():
        table = inputs["tables"][str(target.table)]
        upper = inputs["actionSequence"]
        if upper == 0:
            comparisons[type_id] = {"keys": 0, "unmatched": 0}
            continue
        result = await query.compare_edited_keys(
            catalog, ctx, type_id, upper, target, table.get("tableUuid")
        )
        missing = result.problems["unmatched"]
        comparisons[type_id] = {"keys": result.denominator, "unmatched": missing}
        if missing:
            stable = UUID(type_id)
            issues.append(
                Location(stable, stable, "/primaryKey").problem(
                    "LIVE-001",
                    scope="full",
                    tableId=str(target.table),
                    tableName=table["name"],
                    namespace=table["namespace"],
                    columns=[target.column.name],
                    snapshotId=str(target.snapshot),
                    actionSequence=upper,
                    denominator=result.denominator,
                    problems=missing,
                    detail="已有行动写入的对象键在候选主表中缺失或重复。请核对主表和主键列。",
                )
            )
    return comparisons


async def scan_lake(
    catalog: data.Catalog,
    ctx: RequestContext,
    plan: LakePlan,
    inputs: Data,
) -> list[Observation]:
    """仅返回扫描所得问题。静态项、行动供数和跨连接的检查由调用方汇总。"""
    if plan.unavailable:
        raise DomainError("data_unavailable", "来源快照或结构尚不可用，无法完成全表检查。")
    issues: list[Observation] = []
    for key, group in plan.groups.items():
        snapshot = inputs["snapshots"][key]["id"]
        results = await data.scan(
            catalog,
            ctx,
            UUID(key),
            snapshot,
            list(group),
            rule_version=inputs["tableRuleVersion"],
        )
        for check, locations in group.items():
            counted = results[check]
            for code, problems, denominator in _problem_counts(check, counted):
                targets: tuple[data.TableAt, ...] = ()
                if isinstance(check, data.MatchCheck):
                    targets = (check.target,)
                elif isinstance(check, data.BothEndsCheck):
                    targets = check.targets
                columns = (
                    check.columns
                    if isinstance(check, data.PairCheck | data.BothEndsCheck)
                    else (check.column,)
                )
                for loc in locations:
                    issues.append(
                        loc.problem(
                            code,
                            scope="full",
                            tableId=key,
                            tableName=inputs["tables"][key]["name"],
                            namespace=inputs["tables"][key]["namespace"],
                            columns=[column.name for column in columns],
                            snapshotId=str(snapshot),
                            targetSnapshots={str(t.table): str(t.snapshot) for t in targets},
                            rows=counted.denominator,
                            denominator=denominator,
                            problems=problems,
                            counts=dict(counted.problems),
                        )
                    )
    return issues
