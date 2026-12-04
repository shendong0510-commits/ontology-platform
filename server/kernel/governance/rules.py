"""声明并运行发布规则，记录定义、引用和挂接校验结论。"""

import re
from dataclasses import dataclass, field
from typing import Any
from uuid import UUID

from server.kernel.access.scopes import SCOPE_RULES, scope_findings
from server.kernel.binding.binding_checks import (
    BINDING_RULES,
    BINDING_STRUCTURE_RULES,
    BindingInspector,
    binding_rule_applies,
)
from server.kernel.ontology.candidate import Candidate, entities, finding, raw_entities, references
from server.kernel.ontology.interface_types import InterfaceIndex, stable_interface_findings
from server.kernel.ontology.models import RID_NAMESPACE, interface_properties, object_properties
from server.kernel.ontology.status_consistency import STATUS_RULE_IDS, status_findings
from server.kernel.storage.normalization import (
    MAX_SAFE_INTEGER,
    fingerprint,
    legacy_fingerprint,
    pointer,
)
from server.kernel.storage.values import BASES

STAGES = (
    "Transport",
    "Parse",
    "Schema",
    "Identity",
    "Reference",
    "Dependency",
    "Binding",
    "Governance",
    "Quality",
    "Concurrency",
    "Review",
)
RESERVED = {
    name.lower()
    for name in (
        "ontology",
        "object",
        "property",
        "link",
        "relation",
        "rid",
        "primaryKey",
        "typeId",
        "ontologyObject",
    )
}


@dataclass(frozen=True)
class Limits:
    object_types: int = 200
    properties_per_type: int = 200
    groups: int = 50
    operations: int = 500
    observations: int = 200


@dataclass(frozen=True)
class Rule:
    id: str
    severity: str
    stage: str
    applies_to: tuple[str, ...]
    description: str
    sources: tuple[str, ...]
    implementation: str = "deterministic"
    enabled: bool = True

    def describe(self, version: str) -> dict[str, Any]:
        return {
            "id": self.id,
            "severity": self.severity,
            "stage": self.stage,
            "appliesTo": list(self.applies_to),
            "description": self.description,
            "sources": list(self.sources),
            "implementation": self.implementation,
            "enabled": self.enabled,
            "ruleSetVersion": version,
        }


@dataclass
class CheckContext:
    candidate: Candidate
    changeset_id: str
    base_version: int
    head: int
    identities: dict[str, dict[str, Any]] = field(default_factory=dict)
    observations: list[dict[str, Any]] = field(default_factory=list)
    evidence_registry: dict[str, frozenset[str]] = field(
        default_factory=lambda: {"manual": frozenset({"UI"})}
    )
    review_satisfied: bool | None = None
    binding_reports: dict[str, dict[str, Any]] = field(default_factory=dict)
    bindings: dict[str, dict[str, Any]] = field(default_factory=dict)
    binding_skips: dict[str, str] = field(default_factory=dict)
    binding_default_skip: str = "未提供挂接检查上下文"
    rule_skips: dict[str, str] = field(default_factory=dict)
    impact: dict[str, Any] = field(default_factory=dict)
    asset_catalog_version: int | None = None
    binding_structure_findings: list[dict[str, Any]] = field(default_factory=list)
    status_conflicts: dict[str, list[dict[str, Any]]] = field(default_factory=dict)
    value_edit_findings: list[dict[str, Any]] = field(default_factory=list)


def _rule(rule_id: str, stage: str, description: str, severity: str = "Error") -> Rule:
    return Rule(
        rule_id,
        severity,
        stage,
        ("objectType", "property", "linkType", "typeGroup"),
        description,
        ("平台规则",),
    )


ENABLED_RULES = (
    _rule("CAPACITY_LIMIT", "Transport", "改动单及完整候选不超过容量上限"),
    _rule("SAFE_INTEGER", "Parse", "整数严格位于 JavaScript 安全范围"),
    _rule("OBJECT_FIELDS", "Schema", "完整资源闭集 schema，拒绝未知字段及假类型"),
    _rule("REQUIRED_BOOLEAN", "Schema", "required 必须为布尔，不能强制转换"),
    _rule("OPERATION_CONFLICT", "Schema", "操作标识唯一，父子路径不重叠"),
    _rule("PROPERTY_VERSION_PARENT", "Schema", "输入属性修订号必须跟随父对象"),
    _rule("EVIDENCE_RESOLVE", "Schema", "操作证据必须在服务端注册表中可解析"),
    _rule("NAME_FORMAT", "Identity", "顶层、属性及链接侧名称符合 ASCII 语法"),
    _rule("NAME_RESERVED", "Identity", "机器名不得使用大小写无关的保留词"),
    _rule("NAME_UNIQUE", "Identity", "顶层跨种类唯一，属性在父对象内唯一"),
    _rule("RID_IMMUTABLE", "Identity", "rid 全库唯一、格式正确且不可变更、转移或重用"),
    _rule("KEY_REQUIRED", "Identity", "主键引用 required 的 string/integer 标量属性"),
    _rule("TITLE_REQUIRED", "Identity", "标题引用已有的可显示标量属性"),
    _rule("TYPE_SUPPORTED", "Reference", "属性仅支持七种标量基础类型及一维数组"),
    _rule("REFERENCE_RESOLVE", "Reference", "完整候选中的引用均存在且种类匹配"),
    Rule(
        "FUNCTION_VERSION_VALID",
        "Error",
        "Reference",
        ("functionSignature", "objectType"),
        "签名、表达式类型与精确实现版本须兼容，发布记录不可覆盖",
        ("本项目后续规格 25",),
    ),
    *(
        Rule(key, "Error", "Reference", ("actionType",), description, ("本项目后续规格 29",))
        for key, description in (
            ("ACTION_PARAMETER_CONTRACT", "参数名称、类型及约束必须有效"),
            ("ACTION_DEFAULT_REFERENCE", "默认值须符合参数契约"),
            ("ACTION_RULE_CONTRACT", "仅可通过受支持的规则修改指定对象属性"),
            ("SUBMISSION_CRITERIA_VALID", "提交条件须可解析、可比较并给出失败原因"),
        )
    ),
    Rule(
        "INTERFACE_COMPATIBLE",
        "Error",
        "Reference",
        ("interfaceType", "objectType", "linkType"),
        "接口继承、必需属性映射与具体链接方向均兼容",
        ("Palantir Interfaces",),
    ),
    Rule(
        "SPT_COMPATIBLE",
        "Error",
        "Reference",
        ("sharedPropertyType", "objectType", "property"),
        "共享属性继承字段一致，同一对象内只可引用一次",
        ("Palantir Shared properties",),
    ),
    Rule(
        "VALUE_VERSION_VALID",
        "Error",
        "Reference",
        ("valueType", "sharedPropertyType", "objectType", "property"),
        "精确值类型版本不可覆盖，属性固定必须兼容",
        ("Palantir Value type versions",),
    ),
    _rule("VALUE_EDIT_CONTRACT", "Binding", "现有对象编辑必须满足更新后的精确值契约"),
    _rule("LINK_SIDE_UNIQUE", "Reference", "双向链接访问名在各起点对象内唯一"),
    _rule("GROUP_MEMBERS_UNIQUE", "Reference", "分组的显式成员不重复"),
    _rule("ACTIVE_BREAKING", "Dependency", "稳定资源的名称、身份和消费契约不破坏"),
    _rule("APPROVAL_REQUIRED", "Governance", "合并必须持有对应 revision/digest 的人审批准"),
    _rule("DOC_MISSING", "Quality", "资源缺少说明", "Warning"),
    _rule("PROPERTY_DOC_MISSING", "Quality", "属性缺少说明", "Advisory"),
    _rule("ISOLATED_TYPE", "Quality", "对象尚无链接", "Advisory"),
    _rule("DEPRECATED_DEPENDENT", "Quality", "引用弃用资源时提示人工确认", "Warning"),
    _rule("CONCURRENCY_BASE", "Concurrency", "本体基线必须等于事务内 head"),
    _rule("RESOURCE_VERSION", "Concurrency", "修改和删除须提供正确的父资源版本"),
)

# 已登记但未启用的规则单独列出，不计入通过项。
UNENABLED_RULES = {
    "SCOPE_LINK": "Governance",
    "SCOPE_OPERATION": "Governance",
    "SCOPE_PROPERTIES": "Governance",
    "SCOPE_RETURN_FIELDS": "Governance",
    "BINDING_READ_MODE": "Binding",
    "ASSOCIATION_SCHEMA_VERSION": "Binding",
    "VALUE_CONSTRAINT_MIN_LENGTH": "Schema",
    "QUERY_OPERATOR_TYPE": "Schema",
    "QUERY_VALUE_TYPE": "Schema",
    "YAML_NUMERIC_SYNTAX": "Parse",
    "BIND_TARGET_EXISTS": "Binding",
    "ASSET_REFERENCE_VALID": "Binding",
    "MAPPING_TYPE_COMPATIBLE": "Binding",
    "PRIMARY_KEY_NON_NULL": "Binding",
    "PRIMARY_KEY_UNIQUE": "Binding",
    "REQUIRED_MAPPING_COMPLETE": "Binding",
    "REQUIRED_VALUE_COMPLETE": "Binding",
    "LINK_REFERENCE_COVERAGE": "Binding",
    "PAIR_UNIQUE": "Binding",
    "TITLE_VALUE_COVERAGE": "Binding",
    "OPTIONAL_MAPPING_COVERAGE": "Binding",
    "ASSET_FRESHNESS": "Binding",
    "BINDING_UNBOUND": "Binding",
    "SPT_CANDIDATE": "Quality",
    "INTERFACE_CANDIDATE": "Quality",
}
BINDING_AND_SCOPE_RULES = (
    tuple(
        _rule(key, "Binding", "挂接与资产契约检查", severity)
        for key, severity in BINDING_RULES.items()
    )
    + tuple(_rule(key, "Governance", "显式消费范围与返回字段检查") for key in sorted(SCOPE_RULES))
    + (
        _rule("BINDING_UNBOUND", "Binding", "类型尚未挂接，不能当作零实例", "Warning"),
        _rule("QUERY_OPERATOR_TYPE", "Schema", "查询时核验类型操作符矩阵"),
        _rule("QUERY_VALUE_TYPE", "Schema", "查询时核验字面量逻辑类型"),
    )
)
BINDING_AND_SCOPE_RULE_IDS = {r.id for r in BINDING_AND_SCOPE_RULES}
STATUS_RULES = tuple(
    Rule(
        key,
        "Error",
        "Dependency",
        ("objectType", "property", "linkType", "binding"),
        description,
        ("Palantir metadata statuses",),
    )
    for key, description in (
        ("LINK_OBJECT_STATUS", "链接状态须符合两端对象状态允许表"),
        (
            "LINK_FOREIGN_KEY_STATUS",
            "外键 experimental 禁止 active 链接；外键 deprecated 要求 deprecated 链接",
        ),
        (
            "OBJECT_PROPERTY_STATUS",
            "experimental 对象的属性不得为 active；deprecated 对象属性待核实",
        ),
    )
)
MODEL_RULES = ("OBJECT_GRAIN", "DOMAIN_TERMS", "BUSINESS_QUESTIONS")


def semantic_role_findings(doc: dict[str, Any]) -> list[dict[str, Any]]:
    allowed = {
        "sourceSystem": ("string",),
        "sourceRecordId": ("string",),
        "occurredAt": ("timestamp",),
        "knowledgeTime": ("timestamp",),
        "plannedAt": ("timestamp", "date"),
    }
    seen = set()
    result = []
    for i, prop in enumerate(object_properties(doc)):
        if prop.get("searchable") and prop["dataType"]["base"] != "string":
            result.append(
                finding(doc["rid"], f"/properties/{i}/searchable", "只有文本属性可以设为可检索")
            )
        role = prop.get("semanticRole")
        if role in ("name", "identifier"):
            # A type can expose several names (including arrays of aliases) or business codes.
            if prop["dataType"]["base"] != "string":
                result.append(
                    finding(
                        doc["rid"], f"/properties/{i}/semanticRole", f"语义角色 {role} 需要文本属性"
                    )
                )
            continue
        if role not in allowed:
            continue
        path = f"/properties/{i}/semanticRole"
        dtype = prop["dataType"]
        if dtype["array"] or dtype["base"] not in allowed[role]:
            result.append(
                finding(doc["rid"], path, f"语义角色 {role} 需要 {' 或 '.join(allowed[role])} 属性")
            )
        if role in seen:
            result.append(
                finding(doc["rid"], path, f"语义角色 {role} 在同一类型中只能指定一个属性")
            )
        if role == "knowledgeTime" and prop.get("derived") is not None:
            result.append(finding(doc["rid"], path, "入库时间不能由派生属性提供"))
        seen.add(role)
    return result


def valid_rid(rid: str, kind: str) -> bool:
    prefix = f"{RID_NAMESPACE}.{kind}."
    if not rid.startswith(prefix):
        return False
    suffix = rid[len(prefix) :]
    try:
        return str(UUID(suffix)) == suffix
    except ValueError:
        return False


def _names(candidate: Candidate) -> list[tuple[str, str, str, bool]]:
    result = []
    for doc in candidate.documents.values():
        for entity, path in entities(doc):
            result.append((doc["rid"], path + "/apiName", entity["apiName"], path == ""))
        if doc["kind"] == "linkType":
            for side in ("sourceToTarget", "targetToSource"):
                result.append((doc["rid"], "/" + side + "/apiName", doc[side]["apiName"], False))
        elif doc["kind"] == "interfaceType":
            for field, slots in (
                ("properties", interface_properties(doc)),
                ("linkConstraints", doc["linkConstraints"]),
            ):
                for slot in slots:
                    name = slot["apiName"]
                    result.append((doc["rid"], f"/{field}/{pointer(name)}/apiName", name, False))
    return result


def _walk(value: Any, path: str = "") -> list[dict[str, Any]]:
    if type(value) is int and abs(value) > MAX_SAFE_INTEGER:
        return [finding(None, path, "整数超出 JavaScript 安全范围")]
    if isinstance(value, dict):
        return [item for k, v in value.items() for item in _walk(v, path + "/" + pointer(k))]
    if isinstance(value, list):
        return [item for i, v in enumerate(value) for item in _walk(v, path + "/" + str(i))]
    return []


class RuleRegistry:
    def __init__(
        self,
        *,
        revision: str = "s2-rules-1",
        limits: Limits | None = None,
        legacy_quality: bool = False,
    ) -> None:
        self.revision = revision
        self.legacy_quality = legacy_quality
        self.limits = limits or Limits()
        self.rules = (
            ENABLED_RULES
            + BINDING_AND_SCOPE_RULES
            + STATUS_RULES
            + tuple(
                Rule(
                    key,
                    (
                        "Warning"
                        if key
                        in {
                            "TITLE_VALUE_COVERAGE",
                            "OPTIONAL_MAPPING_COVERAGE",
                            "ASSET_FRESHNESS",
                            "BINDING_UNBOUND",
                        }
                        else "Advisory"
                        if key in {"SPT_CANDIDATE", "INTERFACE_CANDIDATE"}
                        else "Error"
                    ),
                    stage,
                    ("全部",),
                    "规则已登记，检查未启用",
                    ("平台规则",),
                    enabled=False,
                )
                for key, stage in UNENABLED_RULES.items()
                if key not in BINDING_AND_SCOPE_RULE_IDS
            )
            + tuple(
                Rule(
                    key,
                    "Advisory",
                    "Quality",
                    ("全部",),
                    "模型检查未开启",
                    ("平台规则",),
                    implementation="llm",
                    enabled=False,
                )
                for key in MODEL_RULES
            )
        )
        if legacy_quality:
            old = {
                "DOC_MISSING": _rule("DOC_MISSING", "Quality", "资源与属性缺说明时提示", "Warning"),
                "ISOLATED_TYPE": _rule(
                    "ISOLATED_TYPE", "Quality", "没有链接的对象提示人工检查", "Warning"
                ),
            }
            self.rules = tuple(
                old.get(r.id, r) for r in self.rules if r.id != "PROPERTY_DOC_MISSING"
            )
        self.version = (
            revision
            + ":"
            + legacy_fingerprint(
                {
                    "rules": [r.describe(revision) for r in self.rules],
                    "limits": self.limits.__dict__,
                }
            )
        )

    def for_report(self, version: str) -> "RuleRegistry":
        if self.version == version:
            return self
        previous = RuleRegistry(revision=self.revision, limits=self.limits, legacy_quality=True)
        if previous.version == version:
            return previous
        return self

    def catalog(self) -> list[dict[str, Any]]:
        return [rule.describe(self.version) for rule in self.rules]

    def evaluate(self, ctx: CheckContext) -> list[dict[str, Any]]:
        ledger: list[dict[str, Any]] = []
        if not ctx.candidate.schema_errors:
            ctx.status_conflicts = status_findings(ctx.candidate.documents)
            inspector = BindingInspector(ctx.candidate.documents, {"tables": {}})
            ctx.binding_structure_findings = [
                f
                for binding in inspector.bindings.values()
                for f in inspector.structure_findings(binding)
            ]
        blocked = False
        for stage in STAGES:
            stage_failed = False
            for rule in (r for r in self.rules if r.stage == stage):
                findings: list[dict[str, Any]] = []
                if rule.implementation == "llm":
                    status, reason = "skipped", "模型检查关闭，未调用模型"
                elif not rule.enabled:
                    status, reason = "not_implemented", "检查未启用"
                elif rule.id in ctx.rule_skips:
                    status, reason = "skipped", ctx.rule_skips[rule.id]
                elif blocked:
                    status, reason = "skipped", "前置阶段存在阻断错误"
                elif rule.id == "APPROVAL_REQUIRED" and ctx.review_satisfied is None:
                    status, reason = "skipped", "校验不代表批准；合并时核验"
                elif rule.id in {"QUERY_OPERATOR_TYPE", "QUERY_VALUE_TYPE", "BINDING_UNBOUND"}:
                    status, reason = "skipped", "此规则在实例查询或运行诊断时执行"
                elif (
                    rule.id in BINDING_RULES.keys() - BINDING_STRUCTURE_RULES
                    and not any(f["ruleId"] == rule.id for f in ctx.binding_structure_findings)
                    and not any(
                        report["state"] != "disabled"
                        and binding_rule_applies(
                            rule.id, ctx.bindings.get(rid, {"bindingKind": "object"})
                        )
                        for rid, report in ctx.binding_reports.items()
                    )
                ):
                    status, reason = (
                        "skipped",
                        self._binding_skip_reason(rule.id, ctx),
                    )
                else:
                    findings = self._check(rule.id, ctx)
                    status, reason = ("failed", "发现问题") if findings else ("passed", "已运行")
                    stage_failed |= bool(findings) and rule.severity == "Error"
                ledger.append(
                    {
                        **rule.describe(self.version),
                        "status": status,
                        "reason": reason,
                        "observedVersion": ctx.head,
                        "findings": [
                            {**item, "ruleId": rule.id, "severity": rule.severity}
                            for item in findings
                        ],
                        **(
                            {
                                "resourceResults": self._binding_results(
                                    rule.id, ctx, status, reason
                                ),
                                "checkedResourceRids": self._checked_bindings(rule.id, ctx)
                                if status != "skipped"
                                else [],
                            }
                            if rule.id in BINDING_RULES
                            else {}
                        ),
                    }
                )
            blocked |= stage_failed
        return ledger

    def _binding_skip_reason(self, rule: str, ctx: CheckContext) -> str:
        reasons = set(ctx.binding_skips.values())
        applicable = [
            report
            for rid, report in ctx.binding_reports.items()
            if binding_rule_applies(rule, ctx.bindings.get(rid, {"bindingKind": "object"}))
        ]
        if any(report["state"] == "disabled" for report in applicable):
            reasons.add("挂接未启用")
        elif ctx.binding_reports and not applicable:
            reasons.add("没有适用此规则的挂接")
        return "；".join(sorted(reasons)) or ctx.binding_default_skip

    def _checked_bindings(self, rule: str, ctx: CheckContext) -> list[str]:
        if rule in BINDING_STRUCTURE_RULES:
            return sorted(
                rid for rid, d in ctx.candidate.documents.items() if d["kind"] == "binding"
            )
        return sorted(
            rid
            for rid, report in ctx.binding_reports.items()
            if report["state"] != "disabled"
            and binding_rule_applies(rule, ctx.bindings.get(rid, {"bindingKind": "object"}))
        )

    def _binding_results(
        self, rule: str, ctx: CheckContext, status: str, reason: str
    ) -> list[dict[str, Any]]:
        results = []
        if rule in BINDING_STRUCTURE_RULES:
            for rid, doc in sorted(ctx.candidate.documents.items()):
                if doc["kind"] != "binding":
                    continue
                findings = [
                    f
                    for f in ctx.binding_structure_findings
                    if f["ruleId"] == rule and f["resourceRid"] == rid
                ]
                if status != "skipped" and not findings:
                    continue
                results.append(
                    {
                        "resourceRid": rid,
                        "status": "skipped"
                        if status == "skipped"
                        else "failed"
                        if findings
                        else "passed",
                        "findingCount": len(findings) if status != "skipped" else 0,
                        "skipReason": reason if status == "skipped" else None,
                    }
                )
            return results
        for rid, report in sorted(ctx.binding_reports.items()):
            findings = [f for f in report["findings"] if f["ruleId"] == rule]
            applies = binding_rule_applies(rule, ctx.bindings.get(rid, {"bindingKind": "object"}))
            if not applies:
                continue
            skipped = report["state"] == "disabled" or not applies or status == "skipped"
            if not skipped and not findings:
                continue
            results.append(
                {
                    "resourceRid": rid,
                    "status": "skipped" if skipped else "failed" if findings else "passed",
                    "findingCount": len(findings) if not skipped else 0,
                    "skipReason": (
                        "挂接未启用"
                        if report["state"] == "disabled"
                        else reason
                        if status == "skipped"
                        else "此挂接不适用该规则"
                        if not applies
                        else "挂接未启用"
                    )
                    if skipped
                    else None,
                }
            )
        results.extend(
            {"resourceRid": rid, "status": "skipped", "findingCount": 0, "skipReason": reason}
            for rid, reason in sorted(ctx.binding_skips.items())
        )
        return results

    def _check(self, rule: str, ctx: CheckContext) -> list[dict[str, Any]]:
        c = ctx.candidate
        docs = c.documents
        result: list[dict[str, Any]] = []
        if rule in BINDING_STRUCTURE_RULES:
            result = [f for f in ctx.binding_structure_findings if f["ruleId"] == rule]
        elif rule in BINDING_RULES:
            findings = [f for f in ctx.binding_structure_findings if f["ruleId"] == rule] + [
                f
                for report in ctx.binding_reports.values()
                for f in report["findings"]
                if f["ruleId"] == rule
            ]
            result = list({fingerprint(f): f for f in findings}.values())
        elif rule in STATUS_RULE_IDS:
            result = ctx.status_conflicts[rule]
        elif rule in SCOPE_RULES:
            result = scope_findings(rule, docs)
        elif rule == "BINDING_UNBOUND":
            bound = {d["target"] for d in docs.values() if d["kind"] == "binding"}
            result = [
                finding(d["rid"], "/", "类型未挂接，读实例会明确失败")
                for d in docs.values()
                if d["kind"] in {"objectType", "linkType"}
                and d["apiName"] not in bound
                and not d.get("objectBacking")
            ]
        elif rule == "CAPACITY_LIMIT":
            for kind, maximum in (
                ("objectType", self.limits.object_types),
                ("typeGroup", self.limits.groups),
            ):
                if sum(d.get("kind") == kind for d in docs.values()) > maximum:
                    result.append(finding(None, "/", f"{kind} 超过容量 {maximum}"))
            for doc in docs.values():
                props = object_properties(doc)
                if isinstance(props, list) and len(props) > self.limits.properties_per_type:
                    result.append(finding(doc["rid"], "/properties", "每类型属性数超过上限"))
            # Include malformed/new input even if schema preparation could not apply it.
            for raw in raw_entities(c.operations):
                input_props = raw.get("properties")
                if (
                    isinstance(input_props, list)
                    and len(input_props) > self.limits.properties_per_type
                ):
                    result.append(finding(raw.get("rid"), "/properties", "每类型属性数超过上限"))
            if (
                len(c.operations) > self.limits.operations
                or len(ctx.observations) > self.limits.observations
            ):
                result.append(finding(None, "/operations", "操作或观察数超过上限"))
        elif rule == "SAFE_INTEGER":
            result = _walk(c.operations)
        elif rule == "OBJECT_FIELDS":
            result = c.schema_errors
        elif rule == "REQUIRED_BOOLEAN":
            result = [
                finding(raw.get("rid"), "/required", "required 必须为布尔")
                for raw in raw_entities(c.operations)
                if raw.get("kind") == "property" and type(raw.get("required")) is not bool
            ]
        elif rule == "OPERATION_CONFLICT":
            result = c.conflicts
        elif rule == "PROPERTY_VERSION_PARENT":
            for doc in docs.values():
                props = object_properties(doc)
                if isinstance(props, list):
                    for prop in props:
                        if isinstance(prop, dict) and prop.get("version") != doc.get("version"):
                            result.append(
                                finding(doc.get("rid"), "/properties", "候选属性版本必须跟随父对象")
                            )
            for op in c.operations:
                raw = op.get("value", {})
                props = object_properties(raw)
                if isinstance(props, list):
                    for prop in props:
                        if isinstance(prop, dict) and prop.get("version") != raw.get("version"):
                            result.append(
                                finding(raw.get("rid"), "/properties", "属性版本必须跟随父对象")
                            )
                if "Property" in op["op"] and op["op"] != "deleteProperty":
                    parent = c.base.get(op["objectTypeRid"])
                    if parent and raw.get("version") != parent["version"]:
                        result.append(
                            finding(parent["rid"], "/properties", "输入属性版本必须等于父版本")
                        )
        elif rule == "EVIDENCE_RESOLVE":
            for op in c.operations:
                for ref in op["sourceRefs"]:
                    if ref["locator"] not in ctx.evidence_registry.get(
                        ref["sourceId"], frozenset()
                    ):
                        result.append(
                            finding(op.get("targetRid"), "/sourceRefs", "证据位置尚未注册")
                        )
        elif rule == "NAME_FORMAT":
            result = [
                finding(rid, path, "机器名不符合 ASCII 命名语法")
                for rid, path, name, top in _names(c)
                if not re.fullmatch(
                    r"[A-Z][A-Za-z0-9]{0,99}" if top else r"[a-z][A-Za-z0-9]{0,99}", name
                )
            ]
        elif rule == "NAME_RESERVED":
            result = [
                finding(rid, path, "机器名使用了保留词")
                for rid, path, name, _ in _names(c)
                if name.lower() in RESERVED
            ]
        elif rule == "NAME_UNIQUE":
            seen: set[str] = set()
            for doc in docs.values():
                if doc["apiName"] in seen:
                    result.append(finding(doc["rid"], "/apiName", "顶层 apiName 跨种类必须唯一"))
                seen.add(doc["apiName"])
                local: set[str] = set()
                for prop in object_properties(doc):
                    if prop["apiName"] in local:
                        result.append(
                            finding(
                                doc["rid"],
                                "/properties/" + pointer(prop["rid"]),
                                "属性 apiName 在对象内必须唯一",
                            )
                        )
                    local.add(prop["apiName"])
        elif rule == "RID_IMMUTABLE":
            seen = set()
            base_ids = {entity["rid"] for doc in c.base.values() for entity, _ in entities(doc)}
            for key, doc in docs.items():
                if key != doc["rid"]:
                    result.append(finding(key, "/rid", "不接受修改已有资源 rid"))
                for entity, path in entities(doc):
                    rid = entity["rid"]
                    record = ctx.identities.get(rid)
                    if (
                        rid in seen
                        or not valid_rid(rid, entity["kind"])
                        or (
                            record
                            and (
                                record["kind"] != entity["kind"]
                                or record["resource_rid"] != key
                                or (
                                    rid not in base_ids
                                    and record["changeset_id"] != ctx.changeset_id
                                    and rid not in c.restored_ids
                                )
                            )
                        )
                    ):
                        result.append(finding(key, path + "/rid", "rid 无效、重复、转移或已被预留"))
                    seen.add(rid)
            for op in c.operations:
                if op["op"] == "createResource":
                    rid = op["value"]["rid"]
                    if rid in c.base or (
                        rid in ctx.identities
                        and ctx.identities[rid]["changeset_id"] != ctx.changeset_id
                        and rid not in c.restored_ids
                    ):
                        result.append(finding(rid, "/rid", "已有或历史身份不能再次新建"))
                elif op["op"] in {"replaceResource", "deleteResource"}:
                    old = c.base.get(op["targetRid"])
                    if old and old["kind"] != op["resourceKind"]:
                        result.append(finding(old["rid"], "/kind", "不接受修改 kind"))
                elif op["op"] == "replaceProperty" and op["value"]["rid"] != op["targetRid"]:
                    result.append(finding(op["objectTypeRid"], "/properties", "不接受修改属性 rid"))
                elif op["op"] == "createProperty" and op["value"]["rid"] in base_ids:
                    result.append(
                        finding(op["objectTypeRid"], "/properties", "已有属性不能再次新建")
                    )
        elif rule in {"KEY_REQUIRED", "TITLE_REQUIRED"}:
            for doc in docs.values():
                if doc["kind"] != "objectType":
                    continue
                field_name = "primaryKey" if rule == "KEY_REQUIRED" else "titleProperty"
                key_prop = next(
                    (p for p in doc["properties"] if p["apiName"] == doc[field_name]), None
                )
                if (
                    key_prop is None
                    or key_prop["dataType"]["array"]
                    or (
                        rule == "KEY_REQUIRED"
                        and (
                            not key_prop["required"]
                            or key_prop["dataType"]["base"] not in {"string", "integer"}
                        )
                    )
                    or (rule == "TITLE_REQUIRED" and key_prop["dataType"]["base"] == "boolean")
                ):
                    result.append(
                        finding(doc["rid"], "/" + field_name, "主键或标题未引用合适的标量属性")
                    )
        elif rule == "TYPE_SUPPORTED":
            for doc in docs.values():
                result.extend(semantic_role_findings(doc))
                fields = (
                    [(doc, "")]
                    if doc["kind"] == "sharedPropertyType"
                    else [
                        (prop, "/properties/" + pointer(prop["rid"]))
                        for prop in object_properties(doc)
                    ]
                )
                for prop, path in fields:
                    if prop["dataType"]["base"] not in BASES:
                        result.append(
                            finding(doc["rid"], path + "/dataType/base", "属性基础类型尚未支持")
                        )
        elif rule == "INTERFACE_COMPATIBLE":
            result = [finding(rid, path, message) for rid, path, message in c.interfaces.issues]
        elif rule == "SPT_COMPATIBLE":
            result = c.shared_property_errors
        elif rule == "VALUE_VERSION_VALID":
            result = c.value_type_errors
        elif rule == "FUNCTION_VERSION_VALID":
            result = c.function_errors
        elif rule in {
            "ACTION_PARAMETER_CONTRACT",
            "ACTION_DEFAULT_REFERENCE",
            "ACTION_RULE_CONTRACT",
            "SUBMISSION_CRITERIA_VALID",
        }:
            for issue in c.action_errors:
                path = issue["path"]
                if path.startswith("/rules"):
                    category = "ACTION_RULE_CONTRACT"
                elif path.startswith("/submissionCriteria"):
                    category = "SUBMISSION_CRITERIA_VALID"
                elif "/defaultValue" in path:
                    category = "ACTION_DEFAULT_REFERENCE"
                else:
                    category = "ACTION_PARAMETER_CONTRACT"
                if category == rule:
                    result.append(issue)
        elif rule == "VALUE_EDIT_CONTRACT":
            result = ctx.value_edit_findings
        elif rule == "REFERENCE_RESOLVE":
            from server.kernel.binding.backed_links import backing_findings

            result = (
                c.missing_targets
                + backing_findings(docs.values())
                + [
                    finding(r["sourceRid"], r["path"], "引用不存在或种类不匹配")
                    for r in references(docs)
                    if not r["resolved"] and r["kind"] != "valueType"
                ]
            )
        elif rule == "LINK_SIDE_UNIQUE":
            sides: set[tuple[str, str]] = set()
            for doc in docs.values():
                if doc["kind"] == "linkType":
                    for endpoint, side in (
                        ("source", "sourceToTarget"),
                        ("target", "targetToSource"),
                    ):
                        side_key = (doc[endpoint], doc[side]["apiName"])
                        if side_key in sides:
                            result.append(
                                finding(doc["rid"], "/" + side + "/apiName", "起点访问名重复")
                            )
                        sides.add(side_key)
        elif rule == "GROUP_MEMBERS_UNIQUE":
            result = [
                finding(doc["rid"], "/members", "分组成员不能重复")
                for doc in docs.values()
                if doc["kind"] == "typeGroup" and len(set(doc["members"])) != len(doc["members"])
            ]
        elif rule == "ACTIVE_BREAKING":
            for rid, old in c.base.items():
                new = docs.get(rid)
                old_entities = entities(old)
                new_entities = {e["rid"]: e for e, _ in entities(new)} if new else {}
                for entity, path in old_entities:
                    if entity["status"] != "active" and old["status"] != "active":
                        continue
                    replacement = new_entities.get(entity["rid"])
                    locked = ["apiName"]
                    if entity["kind"] == "property":
                        locked += ["dataType", "required", "valueType", "sharedPropertyType"]
                    if entity["kind"] == "sharedPropertyType":
                        locked += ["dataType", "valueType"]
                    if entity["kind"] == "objectType":
                        locked += ["primaryKey"]
                    if entity["kind"] == "linkType":
                        locked += ["source", "target", "sourceToTarget", "targetToSource"]
                    if replacement is None or any(entity[k] != replacement[k] for k in locked):
                        result.append(
                            finding(rid, path or "/", "稳定契约不能改名、删除或破坏类型契约")
                        )
                    elif replacement["status"] == "experimental" and any(
                        r["targetRid"] == entity["rid"] and r["sourceRid"] != rid
                        for r in references(docs)
                    ):
                        result.append(finding(rid, path + "/status", "存在依赖时不能降为试验状态"))
            if any(doc["kind"] == "interfaceType" for doc in c.base.values()):
                result.extend(
                    finding(rid, path, message)
                    for rid, path, message in stable_interface_findings(
                        InterfaceIndex(c.base), c.interfaces
                    )
                )
        elif rule == "APPROVAL_REQUIRED":
            if not ctx.review_satisfied:
                result = [finding(None, "/proposal", "缺少绑定当前候选的人审批准")]
        elif rule in {"DOC_MISSING", "PROPERTY_DOC_MISSING"}:
            result = [
                finding(doc["rid"], path + "/description", "缺少说明")
                for doc in docs.values()
                for entity, path in entities(doc)
                if not entity["description"].strip()
                and (
                    self.legacy_quality
                    or (entity["kind"] == "property") == (rule == "PROPERTY_DOC_MISSING")
                )
            ]
        elif rule == "ISOLATED_TYPE":
            connected = {
                doc[k]
                for doc in docs.values()
                if doc["kind"] == "linkType"
                for k in ("source", "target")
            }
            result = [
                finding(doc["rid"], "/", "对象尚无链接")
                for doc in docs.values()
                if doc["kind"] == "objectType" and doc["apiName"] not in connected
            ]
        elif rule == "DEPRECATED_DEPENDENT":
            result = [
                finding(r["sourceRid"], r["path"], "依赖了弃用资源，请确认")
                for r in references(docs)
                if r["targetRid"] in docs and docs[r["targetRid"]]["status"] == "deprecated"
            ]
        elif rule == "CONCURRENCY_BASE":
            if ctx.head != ctx.base_version:
                result = [finding(None, "/base_version", "改动单基线已经过期")]
        elif rule == "RESOURCE_VERSION":
            result = c.resource_version_errors()
        else:
            raise AssertionError(f"启用规则缺少实现: {rule}")
        return result
