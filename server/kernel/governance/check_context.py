"""为单次候选校验准备一份资产快照及挂接事实。"""

from typing import Any

from server.kernel.binding.binding_checks import BindingInspector

from .impact import ImpactScope, impact_scope
from .rules import CheckContext

UNAFFECTED = "未受本次改动影响"


def required_assets(check: CheckContext, scope: ImpactScope) -> set[str]:
    result: set[str] = set()
    for documents in (check.candidate.documents, check.candidate.base):
        inspector = BindingInspector(documents, {"tables": {}})
        for rid in scope.bindings:
            binding = inspector.bindings.get(rid)
            # A retained/replaced binding is checked in the candidate only.
            if binding and (
                documents is check.candidate.documents or rid not in check.candidate.documents
            ):
                result.update(inspector.asset_ids(binding))
    return result


def populate_binding_context(
    check: CheckContext,
    catalog: dict[str, Any],
    *,
    selected: set[str] | None = None,
    unavailable: str | None = None,
    scope: ImpactScope | None = None,
    data_scope: ImpactScope | None = None,
) -> None:
    candidate = check.candidate
    if candidate.schema_errors or candidate.conflicts:
        return
    scope = scope or impact_scope(candidate, selected)
    data_scope = data_scope or scope
    check.impact = {
        "directResourceRids": sorted(scope.direct),
        "resourceRids": sorted(scope.resources),
        "bindingRids": sorted(scope.bindings),
    }
    check.asset_catalog_version = catalog.get("catalogVersion")
    check.bindings = {
        rid: doc
        for documents in (candidate.base, candidate.documents)
        for rid, doc in documents.items()
        if doc["kind"] == "binding"
    }
    inspectors = {
        "candidate": BindingInspector(candidate.documents, catalog),
        "baseline": BindingInspector(candidate.base, catalog),
    }
    for rid, binding in sorted(check.bindings.items()):
        if rid not in scope.bindings:
            check.binding_skips[rid] = "不在选定范围" if selected is not None else UNAFFECTED
        elif rid not in data_scope.bindings:
            check.binding_skips[rid] = "相关改动仅涉及展示字段，未运行数据检查"
        elif unavailable:
            check.binding_skips[rid] = unavailable
        else:
            origin = "candidate" if rid in candidate.documents else "baseline"
            inspector = inspectors[origin]
            if (
                selected is not None
                and binding["enabled"]
                and not inspector.asset_ids(binding) <= catalog.get("tables", {}).keys()
            ):
                check.binding_skips[rid] = "资产不可读：依赖资产不存在"
                continue
            # Removed bindings are read against the baseline; newly created ones only
            # exist in the candidate. Link inspection reads both endpoint mappings.
            report = inspector.inspect(binding)
            check.binding_reports[rid] = {**report, "origin": origin}
    for origin, inspector in inspectors.items():
        for rid, report in inspector.reports.items():
            check.binding_reports.setdefault(rid, {**report, "origin": origin})
            check.binding_skips.pop(rid, None)
    check.binding_default_skip = unavailable or (
        "不在选定范围或没有可检查的挂接" if selected is not None else UNAFFECTED
    )
    # Catalog-wide counters and observation times are not binding dependencies.
    # Only the actual asset versions/content used by these checks invalidate approval.
    candidate.external_dependencies = {
        rid: report["dependencies"]["assets"]
        for rid, report in sorted(check.binding_reports.items())
    }
