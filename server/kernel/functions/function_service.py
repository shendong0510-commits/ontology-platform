"""解析执行请求，选择函数版本并返回结果和读取证据。"""

import sqlite3
import time
from collections.abc import Callable
from typing import Any

from server.kernel.access.identity import AuthContext, Principal
from server.kernel.objects.object_reader import ObjectReader
from server.kernel.objects.query import QueryService
from server.kernel.storage.profile_store import current_documents

from .function_definitions import function_references
from .function_expression import TIMEOUT_SECONDS, Document, check_deadline
from .function_relations import relation_paths
from .function_runtime import evaluate_on_reader, object_reference, plan_function


class FunctionService(QueryService):
    def trusted_implementations(self, ctx: AuthContext) -> Document:
        from server.kernel.functions.trusted_registry import trusted_catalog

        with self.store.read() as db:
            self._auth(db, ctx, "models:read")
            return trusted_catalog()

    def run_function(
        self,
        ctx: AuthContext,
        name: str,
        data: Document,
        *,
        before_evaluate: Callable[[ObjectReader], None] | None = None,
        project: Callable[[ObjectReader, Document], Document] | None = None,
    ) -> Document:
        deadline = time.monotonic() + TIMEOUT_SECONDS

        def evaluate(
            db: sqlite3.Connection, principal: Principal
        ) -> tuple[ObjectReader, dict[str, Any]]:
            read, result = self.evaluate_function(
                db,
                principal,
                name,
                data,
                current_documents(db),
                deadline,
                before_evaluate=before_evaluate,
            )
            return read, result if project is None else project(read, result)

        return self._run_instance_read(
            ctx, name, "functionRun", evaluate, check_completion=lambda: check_deadline(deadline)
        )

    def evaluate_function(
        self,
        db: sqlite3.Connection,
        principal: Principal,
        name: str,
        data: Document,
        docs: dict[str, Document],
        deadline: float,
        *,
        before_evaluate: Callable[[ObjectReader], None] | None = None,
    ) -> tuple[ObjectReader, Document]:
        """Evaluate in the active transaction. The caller owns audit and snapshot verification."""
        plan = plan_function(docs, principal, name, data["implementationVersion"])
        target = plan.root_type
        obj = next(d for d in docs.values() if d["kind"] == "objectType" and d["apiName"] == target)
        ref = object_reference(plan, data["parameters"], obj) if plan.target else None
        fields: dict[str, set[str]] = {}
        for _, kind, field, owner in function_references(plan.release):
            if kind == "property" and owner is not None:
                fields.setdefault(owner, set()).add(field)
        # 返回对象也纳入同一次读取及版本复核。
        for field_spec in plan.release["returns"].get("fields", []):
            dtype = field_spec["dataType"]
            if dtype["base"] == "objectRef":
                fields.setdefault(dtype["objectType"], set())
        reader = self._reader(
            db,
            principal,
            target,
            relation_paths=relation_paths(plan.node, target),
            function_fields=fields,
        )
        reader.derived.deadline = deadline
        if before_evaluate is not None:
            before_evaluate(reader)
        row: Document = {}
        if ref is not None:
            _, row = reader.one(target, str(ref["primaryKey"]))
        run = evaluate_on_reader(reader, plan, data["parameters"], row, deadline)
        public = reader.output(target, row, {obj["primaryKey"]}) if plan.target else {}
        return reader, {
            **run,
            **({"objectRef": public["objectRef"]} if plan.target else {}),
            "sourceState": reader.output_state(reader.view(target)),
            "readContext": reader.context,
        }
