"""在同一份定义集合中展开共享设置，核对值类型、接口对应和本地引用。"""

from collections.abc import Mapping, Sequence
from copy import deepcopy
from typing import Never
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data
from .value_constraints import check_value_type_update, effective_constraints
from .view import VIEW, query_args

type Documents = Mapping[str, Data]
REUSABLE = ("valueType", "sharedProperty", "interface")
_COMMON = ("name", "baseType", "valueType", "role")
_SHARED = (*_COMMON, "description", "unit", "displayFormat")


def _invalid(path: Sequence[object], reason: str) -> Never:
    raise DomainError("invalid_input", fields=[field_error(path, reason)])


def check_labels(body: Data) -> None:
    """规范两端空白，避免一个标签同时出现在主分组和辅助列表。"""
    labels = body.get("labels", {})
    seen: set[str] = set()
    if "primary" in labels:
        labels["primary"] = labels["primary"].strip()
        if not labels["primary"]:
            _invalid(["labels", "primary"], "请填写主标签或清除分组。")
        seen.add(labels["primary"])
    for i, name in enumerate(labels.get("others", [])):
        name = name.strip()
        if not name or name in seen:
            _invalid(["labels", "others", i], "请选择非空且不重复的标签。")
        labels["others"][i] = name
        seen.add(name)


def reusable_ids(doc: Data) -> set[str]:
    """仅返回直接引用的顶层定义，不包含本地列或属性。"""
    ids = {entry["interface"] for entry in doc.get("implements", [])}
    for p in [doc, *doc.get("properties", [])]:
        ids.update(p[k] for k in ("valueType", "sharedProperty") if k in p)
    return ids


async def sources(
    conn: AsyncConnection,
    ctx: RequestContext,
    change: UUID | None,
    *documents: Data,
    strict: bool = True,
    manual: bool = False,
) -> dict[str, Data]:
    """一次读出候选中的复用项，按接口、共享属性、值类型最多展开三层。"""
    missing = set().union(*(reusable_ids(doc) for doc in documents))
    refs: dict[str, Data] = {}
    while missing:
        rows = await conn.scalars(
            text(
                VIEW
                + """
                SELECT body FROM visible WHERE (model OR :manual) AND kind=ANY(CAST(:kinds AS text[]))
                  AND stable_id=ANY(CAST(:ids AS uuid[]))
            """
            ),
            {
                **query_args(ctx, None, change),
                "manual": manual,
                "kinds": list(REUSABLE),
                "ids": [UUID(key) for key in missing],
            },
        )
        batch = {r["stableId"]: r for r in rows}
        if strict and missing - batch.keys():
            raise DomainError("not_found")
        refs.update(batch)
        missing = set().union(*(reusable_ids(doc) for doc in batch.values())) - refs.keys()
    return refs


def _inherit(prop: Data, shared: Data, *, interface: bool) -> None:
    """继承区由共享设置决定。本地 API 名、列、稳定标识与约束不参与覆盖。"""
    for field in _COMMON if interface else _SHARED:
        if field in shared:
            prop[field] = deepcopy(shared[field])
        else:
            prop.pop(field, None)


def inherit(
    document: Data, refs: Documents, previous: Data | None = None, *, project: bool = False
) -> None:
    """用于可编辑文档，保留本地约束。解除时从当前视图复制，不取首次绑定的旧值。"""
    interface = document["kind"] == "interface"
    old = {p["stableId"]: p for p in (previous or {}).get("properties", [])}
    for i, p in enumerate(document.get("properties", [])):
        prior = old.get(p.get("stableId", ""), {})
        key = p.get("sharedProperty") or prior.get("sharedProperty")
        if not key:
            continue
        shared = refs.get(key)
        if not shared or shared["kind"] != "sharedProperty":
            if not project:
                raise DomainError("not_found")
            p.pop("sharedProperty", None)
            continue
        if previous is not None and (
            p.get("sharedProperty") and p.get("baseType", shared["baseType"]) != shared["baseType"]
        ):
            _invalid(["properties", i, "sharedProperty"], "请选择基础类型相同的共享属性。")
        _inherit(p, shared, interface=interface)


def editable(document: Data, refs: Documents) -> Data:
    """工作台的引用只出现在获准范围内，不能把有效约束回填成下一次编辑的本地限制。"""
    doc = deepcopy(document)
    inherit(doc, refs, project=True)
    for prop in [doc, *doc.get("properties", [])]:
        if prop.get("valueType") not in refs:
            prop.pop("valueType", None)
    if "implements" in doc:
        doc["implements"] = [m for m in doc["implements"] if m["interface"] in refs]
    return doc


def rules(prop: Data, refs: Documents, path: tuple[object, ...] = ()) -> Data:
    """只合并属性直接声明或经共享继承的值类型。"""
    value_type = refs.get(prop.get("valueType", ""))
    if "valueType" in prop and (not value_type or value_type["kind"] != "valueType"):
        raise DomainError("not_found")
    if not prop.get("baseType"):
        if prop.get("constraints") or value_type:
            _invalid([*path, "baseType"], "请先选择属性的基础类型。")
        return {}
    if value_type and prop["baseType"] != value_type["baseType"]:
        _invalid([*path, "valueType"], "值类型与属性的基础类型不一致。")
    return effective_constraints(
        prop["baseType"], value_type, prop.get("constraints"), path=(*path, "constraints")
    )


def _local_references(p: Data, props: Documents, i: int) -> None:
    """逐行单位和计划时间只能选择本对象中类型相符的其他属性。"""
    unit = p.get("unit", {}).get("fromProperty")
    if unit and (unit == p["stableId"] or props.get(unit, {}).get("baseType") != "string"):
        _invalid(["properties", i, "unit", "fromProperty"], "请用本对象的另一项文本属性提供单位。")
    planned = p.get("plannedTimeOf")
    if planned and (
        p.get("role") != "actualTime" or props.get(planned, {}).get("role") != "plannedTime"
    ):
        _invalid(["properties", i, "plannedTimeOf"], "实际时间应指向本对象的计划时间属性。")


def _scoped_identifier(doc: Data, props: Documents) -> None:
    """只按本版对象的有效属性核对声明。缺少取值来源仍由送审时的映射检查阻断。"""
    scope = doc["scopedIdentifier"]
    if doc.get("dataScope") != "plant":
        _invalid(["dataScope"], "使用编号末段时请选择按厂授权，或移除编号末段设置。")
    plant = doc.get("plantPropertyId")
    if not plant:
        _invalid(["plantPropertyId"], "请选择授权范围使用的厂属性。")
    if scope["code"] == plant:
        _invalid(["scopedIdentifier", "code"], "编号与厂属性不能相同。")
    if scope["businessDate"] in (scope["code"], plant):
        _invalid(["scopedIdentifier", "businessDate"], "业务日与编号、厂属性不能相同。")

    source = doc.get("source", {})
    main = source.get("main", {}).get("tableId")
    tables = {main, *(ext["table"]["tableId"] for ext in source.get("extensions", []))}
    for key, path, label in (
        (plant, ("plantPropertyId",), "厂"),
        (scope["code"], ("scopedIdentifier", "code"), "编号"),
        (scope["businessDate"], ("scopedIdentifier", "businessDate"), "业务日"),
    ):
        prop = props.get(key)
        if not prop or prop.get("status") == "deprecated":
            _invalid(path, f"请为{label}选择本对象未停用的属性。")
        if prop.get("sensitive"):
            _invalid(path, f"{label}不能使用敏感属性。")
        binding = prop.get("source", {})
        if binding.get("kind") == "column" and binding["tableId"] not in tables:
            _invalid(path, f"{label}的来源表已变更，请重新映射。")
        if key == scope["code"]:
            if prop.get("baseType") != "string" or prop.get("role") != "code":
                _invalid(path, "请选择语义角色为编号的文本属性。")
        elif key == plant:
            if prop.get("baseType") != "string" or not prop.get("filterable"):
                _invalid(path, "使用编号末段时，厂属性须为可筛选的文本。")
            if main and binding.get("tableId") != main:
                _invalid(path, "范围属性只能使用主表的列。")
        elif prop.get("baseType") != "date" or not prop.get("filterable"):
            _invalid(path, "请选择可筛选的日期属性作为业务日。")


def _implementations(doc: Data, refs: Documents, props: Documents) -> None:
    """接口按稳定标识对应，语义兼容即可，业务名称和本地 API 名可以不同。"""
    seen: set[str] = set()
    for i, entry in enumerate(doc.get("implements", [])):
        path: list[object] = ["implements", i]
        key = entry["interface"]
        if key in seen:
            _invalid([*path, "interface"], "同一接口只需声明一次。")
        seen.add(key)
        if key not in refs or refs[key]["kind"] != "interface":
            raise DomainError("not_found")
        interface = deepcopy(refs[key])
        inherit(interface, refs)
        fields = {p["stableId"]: p for p in interface["properties"]}
        matched: set[str] = set()
        for j, pair in enumerate(entry["properties"]):
            place = [*path, "properties", j]
            required = pair["interfaceProperty"]
            if required in matched or required not in fields:
                _invalid([*place, "interfaceProperty"], "接口属性重复或已移除，请重新选择。")
            matched.add(required)
            local = props.get(pair["property"])
            if not local:
                _invalid([*place, "property"], "请选择当前对象中已保存的属性。")
            field = fields[required]
            if not field.get("baseType") or any(
                k in field and local.get(k) != field[k]
                for k in ("baseType", "valueType", "role", "sharedProperty")
            ):
                _invalid([*place, "property"], "属性与接口的类型、语义角色或共享设置不一致。")
        if any(p["required"] and k not in matched for k, p in fields.items()):
            _invalid([*path, "properties"], "请为每项必填接口属性选择对应属性。")


def validate_references(
    doc: Data,
    refs: Documents,
    published: Data | None = None,
    *,
    merge_rules: bool = False,
) -> None:
    """检查已展开继承的单项。复用定义改变后，依赖项可按同一规则重查。"""
    kind = doc["kind"]
    if kind == "valueType":
        if published:
            check_value_type_update(published, doc)
        else:
            effective_constraints(doc["baseType"], doc)
    if kind == "sharedProperty":
        if published and doc["baseType"] != published["baseType"]:
            _invalid(["baseType"], "已发布的共享属性不能更换基础类型，请新建。")
        rules(doc, refs)
    props = {p["stableId"]: p for p in doc.get("properties", [])}
    for i, prop in enumerate(props.values()):
        if prop.get("valueType") or "constraints" in prop:
            resolved = rules(prop, refs, ("properties", i))
            if merge_rules:
                prop["constraints"] = resolved
        _local_references(prop, props, i)
    if "scopedIdentifier" in doc:
        _scoped_identifier(doc, props)
    _implementations(doc, refs, props)
