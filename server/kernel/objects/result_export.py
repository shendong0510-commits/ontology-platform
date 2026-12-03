"""从已验证的对象读取快照选列，形成有界下载结果。"""

import time
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any, Literal

from server.kernel.functions.derived_properties import property_inputs
from server.kernel.functions.function_definitions import function_references
from server.kernel.functions.function_runtime import FunctionPlan
from server.kernel.storage.errors import DomainError
from server.kernel.storage.read_limits import MAX_EXPORT_DERIVED_PAGES, MAX_EXPORT_ROWS

if TYPE_CHECKING:
    from .object_reader import ObjectReader


@dataclass(frozen=True)
class ExportSelection:
    mode: Literal["currentPage", "full"]
    fields: list[str]
    expected_fingerprint: str | None

    def validate(self, read: "ObjectReader", name: str, visible: set[str]) -> None:
        if len(set(self.fields)) != len(self.fields) or not set(self.fields) <= visible:
            raise DomainError("QUERY_SELECT_FIELDS", "导出字段必须属于当前视图的可读列且不重复")
        # Check the selected calculation and its input calculations even for zero matches.
        derived = read.derived
        seen: set[tuple[str, str]] = set()
        pending = [(name, field) for field in self.fields]
        while pending:
            owner, field = pending.pop()
            if (owner, field) in seen or field not in derived.fields[owner]:
                continue
            seen.add((owner, field))
            plan = derived.plans.get((owner, field))
            if plan is None or isinstance(plan, DomainError) and plan.status == 403:
                raise DomainError("OPERATION_FORBIDDEN", "当前身份无权导出所选派生属性", 403)
            if isinstance(plan, FunctionPlan):
                config = derived.fields[owner][field]["derived"]
                pending.extend((owner, dep) for _, dep in property_inputs(config))
                pending.extend(
                    (target, dep)
                    for _, kind, dep, target in function_references(plan.release)
                    if kind == "property" and target is not None
                )
        if (
            self.expected_fingerprint
            and self.expected_fingerprint != read.context["dependencyFingerprint"]
        ):
            raise DomainError("READ_CONTEXT_STALE", "视图的读取依赖已变化，请刷新后再导出", 409)

    def project(
        self,
        read: "ObjectReader",
        name: str,
        rows: list[dict[str, Any]],
        visible: set[str],
        page_size: int,
        total: int,
    ) -> list[dict[str, Any]]:
        if self.mode == "full" and total > MAX_EXPORT_ROWS:
            raise DomainError(
                "EXPORT_LIMIT_EXCEEDED",
                "完整结果超过行数限额，请筛选或选择当前页",
                413,
                [{"unit": "rows", "actual": total, "limit": MAX_EXPORT_ROWS}],
            )
        derived = read.derived
        selected_fields = set(self.fields)
        computed = bool(selected_fields & derived.fields[name].keys())
        pages = (len(rows) + page_size - 1) // page_size
        if computed and pages > MAX_EXPORT_DERIVED_PAGES:
            raise DomainError(
                "EXPORT_LIMIT_EXCEEDED",
                "含派生列的结果页数过多，请增大页大小或缩小查询",
                413,
                [{"unit": "derivedPages", "actual": pages, "limit": MAX_EXPORT_DERIVED_PAGES}],
            )
        # Preserve the browse page's aggregate calculation budget after filter and sort.
        # Every page starts with the same selection evidence from this one source snapshot.
        budget = replace(derived.budget)
        selection_results = derived.results.copy()
        remaining_seconds = derived.deadline - time.monotonic()
        items = []
        for start in range(0, len(rows), page_size):
            batch = rows[start : start + page_size]
            if computed:
                if start:
                    derived.budget = replace(budget)
                    derived.results = selection_results.copy()
                    derived.deadline = time.monotonic() + remaining_seconds
                derived.evaluate_page((name, row, visible) for row in batch)
            for row in batch:
                item = read.output(name, row, selected_fields)
                values = item["properties"]
                for field, outcome in item.get("derived", {}).items():
                    if error := outcome.get("error"):
                        if error["code"] == "OPERATION_FORBIDDEN":
                            raise DomainError(
                                "OPERATION_FORBIDDEN", "当前身份无权导出所选派生属性", 403
                            )
                        values[field] = {"error": error}
                items.append({field: values.get(field) for field in self.fields})
        return items
