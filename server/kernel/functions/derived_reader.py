"""在单次读取内计算派生字段，保留源行和索引行。"""

import time
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from graphlib import CycleError, TopologicalSorter
from typing import TYPE_CHECKING, Any

from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.read_limits import MAX_RELATION_FILTER_TYPES

from .derived_properties import Doc, Field, property_inputs
from .function_definitions import function_references, implementation_summary
from .function_expression import MAX_DEPTH, TIMEOUT_SECONDS, FunctionBudget, Node, check_deadline
from .function_runtime import (
    FunctionPlan,
    evaluate_batch_on_reader,
    evaluate_on_reader,
    plan_function,
)

if TYPE_CHECKING:
    from server.kernel.objects.object_reader import ObjectReader

type ProjectedRow = tuple[str, Doc, set[str]]
type Cell = tuple[str, Any, str]


class _NeededField(Exception):
    def __init__(self, name: str, row: Doc, field: str) -> None:
        self.request = (name, row, {field})


def _unconditional_fields(node: Node) -> set[str]:
    # Visiting both branches of "if" would run code that the expression never reads.
    fields = {node.value} if node.op == "property" else set()
    for child in node.args[:1] if node.op == "if" else node.args:
        fields.update(_unconditional_fields(child))
    return fields


class _LogicalRow(dict[str, Any]):
    def __init__(
        self, runtime: "DerivedRead", name: str, row: Doc, cell: Cell | None = None
    ) -> None:
        super().__init__(row)
        self.runtime, self.name = runtime, name
        self.cell = cell

    def __getitem__(self, key: str) -> Any:
        if key in self.runtime.fields[self.name]:
            return self.runtime.compute(self.name, self, key)["value"]
        return super().__getitem__(key)

    def get(self, key: str, default: Any = None) -> Any:
        if key in self.runtime.fields[self.name]:
            return self[key]
        return super().get(key, default)


class DerivedRead:
    def __init__(self, reader: "ObjectReader") -> None:
        self.reader = reader
        self.fields = {
            d["apiName"]: {p["apiName"]: p for p in d["properties"] if p.get("derived")}
            for d in reader.documents.values()
            if d["kind"] == "objectType"
        }
        self.plans: dict[Field, FunctionPlan | DomainError] = {}
        self.results: dict[Cell, Doc | DomainError] = {}
        self._stack: list[Cell] = []
        self._depths: dict[Cell, int] = {}
        self._collecting = False
        self.deadline = time.monotonic() + TIMEOUT_SECONDS
        self.budget = FunctionBudget()

    def prepare(
        self, objects: dict[str, Doc], links: dict[str, Doc], selections: dict[str, set[str]] | None
    ) -> None:
        read = self.reader
        pending = [
            (name, field)
            for name, obj in objects.items()
            for field in self.fields.get(name, {})
            if field in read.selected_fields(obj, None)
            and (selections is None or field in selections.get(name, set()))
        ]
        while pending:
            name, field = pending.pop()
            if (name, field) in self.plans:
                continue
            prop = self.fields[name][field]
            config = prop["derived"]
            try:
                allowed = read.selected_fields(read.object_type(name), None)
                if field not in allowed or any(
                    dep not in allowed for _, dep in property_inputs(config)
                ):
                    raise DomainError("OPERATION_FORBIDDEN", "派生属性的输入超出当前可读范围", 403)
                plan = plan_function(
                    read.documents,
                    read.principal,
                    config["function"],
                    config["implementationVersion"],
                )
                self.plans[name, field] = plan
            except DomainError as exc:
                self.plans[name, field] = exc
                continue
            new_objects: dict[str, Doc] = {}
            new_links: dict[str, Doc] = {}
            dependencies: list[Field] = []
            for _, kind, dep, owner in function_references(plan.release):
                if kind == "objectType":
                    new_objects[dep] = read.object_type(dep)
                elif kind == "linkType":
                    link = read.by_name[dep]
                    new_links[link["rid"]] = link
                elif owner is not None and dep in self.fields.get(owner, {}):
                    dependencies.append((owner, dep))
            if len(objects.keys() | new_objects.keys()) > MAX_RELATION_FILTER_TYPES:
                self.plans[name, field] = DomainError(
                    "FUNCTION_BUDGET_EXCEEDED", "派生读取涉及的对象类型超过预算"
                )
                continue
            objects.update(new_objects)
            links.update(new_links)
            pending.extend(dependencies)
            for _, dep in property_inputs(config):
                if dep in self.fields[name]:
                    pending.append((name, dep))

    def fingerprints(self) -> dict[str, Any]:
        return {
            self.fields[name][field]["rid"]: implementation_summary(plan.name, plan.release)
            for (name, field), plan in self.plans.items()
            if isinstance(plan, FunctionPlan)
        }

    def logical_row(self, name: str, row: Doc) -> Doc:
        return (
            _LogicalRow(self, name, row)
            if self.fields.get(name) and not isinstance(row, _LogicalRow)
            else row
        )

    @contextmanager
    def evaluating(self, row: Doc) -> Iterator[None]:
        """Track this cell only while its host-side inputs or expression are actually read."""
        if not isinstance(row, _LogicalRow) or row.cell is None:
            yield
            return
        if row.cell in self._stack:
            raise DomainError("DERIVED_CYCLE", "派生属性依赖回到正在计算的属性", 409)
        if len(self._stack) >= MAX_DEPTH:
            raise DomainError("FUNCTION_BUDGET_EXCEEDED", "派生属性依赖链超过计算深度预算")
        self._stack.append(row.cell)
        try:
            yield
        finally:
            self._stack.pop()

    def _record_dependency(self, identity: Cell) -> None:
        if self._stack:
            parent = self._stack[-1]
            depth = max(self._depths.get(parent, 1), 1 + self._depths.get(identity, 1))
            if depth > MAX_DEPTH:
                raise DomainError("FUNCTION_BUDGET_EXCEEDED", "派生属性依赖链超过计算深度预算")
            self._depths[parent] = depth

    def _bindings(self, identity: Cell, row: Doc) -> Doc:
        name, pk, field = identity
        values: Doc = {}
        for param, binding in self.fields[name][field]["derived"]["inputs"].items():
            if "object" in binding:
                values[param] = {"objectType": name, "primaryKey": pk}
            elif "property" in binding:
                values[param] = row[binding["property"]]
            else:
                values[param] = binding["literal"]
        return values

    def _evidence(self, identity: Cell, run: Doc) -> Doc:
        name, _, field = identity
        prop = self.fields[name][field]
        try:
            self.reader.inspector.value_contracts.check(run["result"], prop)
        except (ValueError, OverflowError, TypeError) as exc:
            raise DomainError("DERIVED_VALUE_INVALID", "计算结果不符合属性值契约") from exc
        return {
            "status": "computed",
            "value": run["result"],
            "implementation": run["implementation"],
            "computedAt": timestamp(self.reader.clock),
            "bindings": prop["derived"]["inputs"],
            "inputs": run["inputs"],
            "relationReads": run["relationReads"],
        }

    def evaluate_page(self, page: Iterable[ProjectedRow]) -> None:
        # Only materialize the requested rows. Fields already read by selection are cached.
        demanded: dict[Field, dict[Any, Doc]] = {}
        for name, row, fields in page:
            attrs = fields.intersection(self.fields[name])
            if attrs:
                pk = row[self.reader.object_type(name)["primaryKey"]]
                for field in sorted(attrs):
                    demanded.setdefault((name, field), {})[pk] = row

        dependencies: dict[Field, set[Field]] = {}
        pending = list(demanded)
        while pending:
            key = pending.pop()
            name, field = key
            plan = self.plans.get(key)
            if not isinstance(plan, FunctionPlan):
                continue
            config = self.fields[name][field]["derived"]
            needed = _unconditional_fields(plan.node) | {dep for _, dep in property_inputs(config)}
            for dep in sorted(needed & self.fields[name].keys()):
                dep_key = (name, dep)
                rows = demanded.setdefault(dep_key, {})
                # Revisit a dependency when another projected field adds further rows.
                if missing := demanded[key].keys() - rows.keys():
                    rows.update((pk, demanded[key][pk]) for pk in demanded[key] if pk in missing)
                    pending.append(dep_key)
            dependencies[key] = {
                (owner, dep)
                for _, kind, dep, owner in function_references(plan.release)
                if owner is not None and kind == "property"
            } | {(name, dep) for _, dep in property_inputs(config)}

        graph: TopologicalSorter[Field] = TopologicalSorter(
            {key: dependencies.get(key, set()).intersection(demanded) for key in demanded}
        )
        try:
            graph.prepare()
        except CycleError:
            # graphlib still lets us process all acyclic prefixes.
            pass
        remaining = set(demanded)
        while graph.is_active():
            ready = graph.get_ready()
            groups: dict[tuple[str, str], list[tuple[Cell, Doc]]] = {}
            for key in ready:
                name, field = key
                plan = self.plans.get(key)
                if isinstance(plan, FunctionPlan):
                    group = groups.setdefault(
                        (plan.name, plan.release["implementationVersion"]), []
                    )
                    group.extend(
                        ((name, pk, field), row)
                        for pk, row in demanded[key].items()
                        if (name, pk, field) not in self.results
                    )
            for cells in groups.values():
                if cells:
                    self._evaluate_cells(cells)
            graph.done(*ready)
            remaining.difference_update(ready)
        for name, field in remaining:
            for pk in demanded[name, field]:
                self.results[name, pk, field] = DomainError(
                    "DERIVED_CYCLE", "派生属性依赖循环", 409
                )

    def _evaluate_cells(self, cells: list[tuple[Cell, Doc]]) -> None:
        identities: list[Cell] = []
        inputs: list[tuple[Doc, Doc]] = []
        name, _, field = cells[0][0]
        plan = self.plans[name, field]
        assert isinstance(plan, FunctionPlan)
        for identity, row in cells:
            try:
                logical = _LogicalRow(self, name, row, identity)
                with self.evaluating(logical):
                    values = self._bindings(identity, logical)
                inputs.append((values, logical))
                identities.append(identity)
            except DomainError as exc:
                self.results[identity] = exc
        if inputs:
            runs = evaluate_batch_on_reader(self.reader, plan, inputs, self.deadline)
            for identity, run in zip(identities, runs, strict=True):
                try:
                    self.results[identity] = (
                        run if isinstance(run, DomainError) else self._evidence(identity, run)
                    )
                except DomainError as exc:
                    self.results[identity] = exc

    def finish_selection(self) -> None:
        if self.budget.steps:
            check_deadline(self.deadline)

    def require_fields(self, page: list[ProjectedRow]) -> None:
        self.evaluate_page(page)
        for name, row, fields in page:
            for field in fields.intersection(self.fields[name]):
                self.compute(name, row, field)

    def filter_rows[T](self, rows: Iterable[T], predicate: Callable[[T], bool]) -> list[T]:
        if not self.plans:
            return [row for row in rows if predicate(row)]
        ordered = list(rows)
        pending = list(range(len(ordered)))
        matched: set[int] = set()
        while pending:
            retry: list[int] = []
            needed: list[ProjectedRow] = []
            self._collecting = True
            try:
                for i in pending:
                    try:
                        if predicate(ordered[i]):
                            matched.add(i)
                    except _NeededField as need:
                        needed.append(need.request)
                        retry.append(i)
            finally:
                self._collecting = False
            self.evaluate_page(needed)
            pending = retry
        return [row for i, row in enumerate(ordered) if i in matched]

    def compute(self, name: str, row: Doc, field: str) -> Doc:
        plan = self.plans.get((name, field))
        if plan is None:
            raise DomainError("OPERATION_FORBIDDEN", "此派生属性不在当前可读范围内", 403)
        if isinstance(plan, DomainError):
            raise plan
        obj = self.reader.object_type(name)
        pk = row[obj["primaryKey"]]
        identity = name, pk, field
        cached = self.results.get(identity)
        if isinstance(cached, DomainError):
            raise cached
        if cached is not None:
            self._record_dependency(identity)
            return cached
        if self._collecting:
            raise _NeededField(name, row, field)
        try:
            logical = _LogicalRow(self, name, row, identity)
            with self.evaluating(logical):
                values = self._bindings(identity, logical)
            run = evaluate_on_reader(self.reader, plan, values, logical, self.deadline)
            result = self._evidence(identity, run)
            self.results[identity] = result
        except DomainError as exc:
            self.results[identity] = exc
            raise
        self._record_dependency(identity)
        return result

    def project(self, name: str, row: Doc, fields: set[str], result: Doc) -> None:
        for field in sorted(fields.intersection(self.fields[name])):
            details = result.setdefault("derived", {})
            try:
                evidence = self.compute(name, row, field)
                details[field] = evidence
                result["properties"][field] = evidence["value"]
            except DomainError as exc:
                error: Doc = {
                    "status": "error",
                    "error": {"code": exc.code, "message": exc.message},
                }
                plan = self.plans.get((name, field))
                if isinstance(plan, FunctionPlan) and exc.code != "OPERATION_FORBIDDEN":
                    error["implementation"] = implementation_summary(plan.name, plan.release)
                details[field] = error
