"""整单检查的输入准备和历史回读。平台库内的读取使用调用方传入的同一笔事务。"""

from dataclasses import dataclass
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.canonical import digest
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..ontology import api as ontology
from .definition_checks import resolve_documents, static_checks
from .evidence import Observation
from .function_checks import FunctionChecks, function_issues
from .lake_checks import LakePlan, lake_plan
from .rechecks import record_batches
from .rules import RULES
from .source_inputs import source_inputs
from .structure import rebound_types


@dataclass(frozen=True)
class CheckInput:
    """仅供检查与发布核对输入，不能作为已经通过检查的证据。"""

    before: ontology.DefinitionGraph
    graph: ontology.DefinitionGraph
    documents: dict[str, Data]
    manifest: Data


@dataclass(frozen=True)
class Candidate(CheckInput):
    """完整检查还需要静态结论和湖表扫描方案。"""

    issues: list[Observation]
    lake: LakePlan


def _plan(
    before: ontology.DefinitionGraph,
    graph: ontology.DefinitionGraph,
    documents: dict[str, Data],
    errors: list[Observation],
    manifest: Data,
) -> Candidate:
    lake = lake_plan(documents, manifest)
    issues = [*errors, *static_checks(before, graph, documents), *lake.issues]
    return Candidate(before, graph, documents, manifest, issues, lake)


def _versions() -> dict[str, int]:
    return {key: rule["version"] for key, rule in RULES.items()}


def _function_fingerprint(findings: list[Observation]) -> str | None:
    """库外制品变化不会改变正文编号。排队、执行和发布须核对同一份结论。"""
    if not findings:
        return None
    return digest(
        sorted(
            (str(f.definition_id), f.rule, f.pointer, f.severity, digest(f.evidence))
            for f in findings
        )
    )


async def _inputs(
    conn: AsyncConnection, release: int, change_id: UUID | None, functions: FunctionChecks | None
) -> tuple[CheckInput, list[Observation]]:
    """由送审和验收两次独立构造，不能把客户端递交的运行清单当作最新输入。"""
    before = await ontology.definition_graph(conn, release)
    graph = (
        before if change_id is None else await ontology.definition_graph(conn, release, change_id)
    )
    documents, errors = resolve_documents(graph)
    sources = await source_inputs(conn, documents, published=change_id is None)
    manifest = {
        "rules": _versions(),
        "contents": graph.content_ids,
        "definitions": {k: digest(doc) for k, doc in documents.items()},
        **sources,
    }
    if rebound := rebound_types(before, graph):
        manifest["reboundTypes"] = rebound
    views = {k: d["view"]["createSha256"] for k, d in documents.items() if d["kind"] == "query"}
    if views:
        manifest["views"] = views
    findings = await function_issues(functions, before, graph)
    if fingerprint := _function_fingerprint(findings):
        manifest["functionChecks"] = fingerprint
    return CheckInput(before, graph, documents, manifest), errors + findings


async def publication_input(
    conn: AsyncConnection, release: int, change_id: UUID, functions: FunctionChecks | None = None
) -> CheckInput:
    """验收证据只重建指纹。快照内的扫描批次沿用原运行，无须重排或重跑静态规则。"""
    inputs, _ = await _inputs(conn, release, change_id, functions)
    return inputs


async def candidate(
    conn: AsyncConnection,
    release: int,
    change_id: UUID | None,
    functions: FunctionChecks | None = None,
) -> Candidate:
    """构造完整检查所需的静态结论、扫描方案和可沿用的批次摘要。"""
    inputs, errors = await _inputs(conn, release, change_id, functions)
    prepared = _plan(inputs.before, inputs.graph, inputs.documents, errors, inputs.manifest)
    record_batches(prepared.lake, inputs.manifest)
    return prepared


async def resume_candidate(
    conn: AsyncConnection,
    release: int,
    published: bool,
    manifest: Data,
    functions: FunctionChecks | None = None,
) -> Candidate:
    """任务可能跨过下一次保存甚至服务升级。按内容编号恢复，版本不符就要求重查。"""
    if (
        manifest["rules"] != _versions()
        or manifest["tableRuleVersion"] != ontology.TABLE_RULE_VERSION
    ):
        raise DomainError("state_conflict", "检查规则已变更，请重新检查。")
    graph = await ontology.frozen_graph(conn, manifest["contents"])
    before = graph if published else await ontology.definition_graph(conn, release)
    documents, errors = resolve_documents(graph)
    if {k: digest(doc) for k, doc in documents.items()} != manifest["definitions"]:
        raise DomainError("state_conflict", "有效定义已发生变化，请重新检查。")
    findings = await function_issues(functions, before, graph)
    if _function_fingerprint(findings) != manifest.get("functionChecks"):
        raise DomainError("state_conflict", "函数登记内容或核验结果已变化，请重新检查。")
    errors.extend(findings)
    return _plan(before, graph, documents, errors, manifest)
