"""协调单次对象、关系及接口查询所需的读取视图。"""

import sqlite3
from collections.abc import Callable
from typing import Any

from server.kernel.access.identity import AuthContext, Principal
from server.kernel.binding.assets_service import AssetService
from server.kernel.binding.source_reader import RegisteredSourceReader
from server.kernel.objects.query_metadata import RootedPath
from server.kernel.ontology.interface_types import InterfaceIndex
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import fingerprint
from server.kernel.storage.profile_store import current_documents

from .aggregation import aggregated_view
from .aggregation_groups import grouping_paths
from .find import find_in_view
from .interface_query import InterfaceSourceReader, plan_interface_read, search_interface
from .object_reader import ObjectReader
from .result_export import ExportSelection

type ReadQuery = Callable[[sqlite3.Connection, Principal], tuple[ObjectReader, dict[str, Any]]]


class QueryService(AssetService):
    def find_objects(
        self,
        ctx: AuthContext,
        name: str,
        text: str,
        properties: list[str] | None = None,
        limit: int = 8,
        *,
        known_at: str | None = None,
        primary_keys: list[str | int] | None = None,
    ) -> dict[str, Any]:
        def evaluate(
            db: sqlite3.Connection, principal: Principal
        ) -> tuple[ObjectReader, dict[str, Any]]:
            read = self._reader(db, principal, name, known_at=known_at)
            return read, find_in_view(read, text, properties, limit, primary_keys)

        return self._run_instance_read(ctx, name, "objectsFind", evaluate)

    def instances(
        self,
        ctx: AuthContext,
        name: str,
        query: dict[str, Any] | None = None,
        *,
        known_at: str | None = None,
        key: str | None = None,
        side: str | None = None,
        neighbors: int | None = None,
        node_limit: int = 100,
        export: ExportSelection | None = None,
    ) -> dict[str, Any]:
        def evaluate(
            db: sqlite3.Connection, principal: Principal
        ) -> tuple[ObjectReader, dict[str, Any]]:
            if neighbors is not None and (
                key is None
                or type(neighbors) is not int
                or not 1 <= neighbors <= 2
                or type(node_limit) is not int
                or not 1 <= node_limit <= 200
            ):
                raise DomainError("SCHEMA_INVALID", "邻居深度为 1–2，节点上限为 1–200")
            data = dict(query or {})
            read = self._reader(
                db,
                principal,
                name,
                known_at=known_at,
                relation_side=side if neighbors is None else None,
                neighbor_depth=neighbors,
                query_filter=data.get("filter"),
                projection=data.get("select")
                if not data.get("filter") and not data.get("sort")
                else None,
            )
            if set(data) - {"filter", "sort", "select", "pageSize", "cursor"}:
                raise DomainError("QUERY_OPERATOR_TYPE", "查询只接受结构化 DSL 字段")
            cursor = data.pop("cursor", None)
            if cursor is not None and not isinstance(cursor, str):
                raise DomainError("CURSOR_INVALID", "游标必须为字符串")
            if neighbors is not None:
                assert key is not None
                return read, self._neighbors(read, name, key, neighbors, node_limit)
            if key is not None and side is None:
                return read, read.get(key, data.get("select"))
            return read, read.search(data, cursor, key=key, side=side, export=export)

        return self._run_instance_read(ctx, name, "instancesRead", evaluate)

    def interface_instances(
        self, ctx: AuthContext, name: str, query: dict[str, Any]
    ) -> dict[str, Any]:
        def evaluate(
            db: sqlite3.Connection, principal: Principal
        ) -> tuple[ObjectReader, dict[str, Any]]:
            documents = current_documents(db)
            plan = plan_interface_read(InterfaceIndex(documents), name, principal.scope)
            if not plan.members:
                raise DomainError(
                    "INTERFACE_NO_VISIBLE_IMPLEMENTATIONS", "接口没有当前可读的实施类型", 409
                )
            read = ObjectReader(
                db,
                principal,
                documents,
                InterfaceSourceReader(self.store),
                clock=self.clock,
                profile_id=self.store.profile_id,
                name=name,
                interface=plan,
            )
            return read, search_interface(read, plan, query)

        return self._run_instance_read(ctx, name, "interfaceInstancesRead", evaluate)

    def aggregate_instances(
        self, ctx: AuthContext, name: str, query: dict[str, Any], *, known_at: str | None = None
    ) -> dict[str, Any]:
        def evaluate(
            db: sqlite3.Connection, principal: Principal
        ) -> tuple[ObjectReader, dict[str, Any]]:
            read = self._reader(
                db,
                principal,
                name,
                query_filter=query.get("filter"),
                known_at=known_at,
                relation_paths=grouping_paths(name, query),
            )
            return read, aggregated_view(read, name, query)

        return self._run_instance_read(ctx, name, "instancesAggregate", evaluate)

    def _reader(
        self,
        db: sqlite3.Connection,
        principal: Principal,
        name: str,
        *,
        known_at: str | None = None,
        query_filter: Any = None,
        relation_side: str | None = None,
        neighbor_depth: int | None = None,
        relation_paths: tuple[RootedPath, ...] = (),
        projection: list[str] | None = None,
        function_fields: dict[str, set[str]] | None = None,
    ) -> ObjectReader:
        return ObjectReader(
            db,
            principal,
            current_documents(db),
            RegisteredSourceReader(self.store),
            clock=self.clock,
            profile_id=self.store.profile_id,
            name=name,
            relation_side=relation_side,
            neighbor_depth=neighbor_depth,
            known_at=known_at,
            query_filter=query_filter,
            relation_paths=relation_paths,
            projection=projection,
            function_fields=function_fields,
        )

    def _run_instance_read(
        self,
        ctx: AuthContext,
        name: str,
        audit_operation: str,
        read_request: ReadQuery,
        *,
        check_completion: Callable[[], None] | None = None,
    ) -> dict[str, Any]:
        error: DomainError | None = None
        result: dict[str, Any] = {}
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "instances:read")
            try:
                read, result = read_request(db, principal)
                if self._fault_injector:
                    self._fault_injector("after_instance_read")
                read.verify_snapshot()
                if self._auth(db, ctx, "instances:read") != principal:
                    raise DomainError("READ_CONTEXT_STALE", "读取期间授权变化，请重试", 409)
                if check_completion is not None:
                    check_completion()

                def finish(authority: sqlite3.Connection, writer: sqlite3.Connection) -> None:
                    if self._auth(authority, ctx, "instances:read") != principal:
                        raise DomainError("READ_CONTEXT_STALE", "读取期间授权变化，请重试", 409)
                    read.save_cursor(writer)
                    self._audit(
                        writer,
                        ctx,
                        principal,
                        audit_operation,
                        name,
                        digest=read.context["dependencyFingerprint"],
                        version=read.context["ontologyVersion"],
                    )

                self.store.finish_read(db, finish)
            except DomainError as exc:
                error = exc
                self.store.finish_read(
                    db,
                    lambda _, writer: self._audit(
                        writer, ctx, principal, audit_operation, name, outcome="rejected"
                    ),
                )
        if error:
            raise error
        return result

    @staticmethod
    def _neighbors(
        read: ObjectReader, name: str, key: str, depth: int, limit: int
    ) -> dict[str, Any]:
        obj, root = read.one(name, key)
        root_id = (obj["rid"], root[obj["primaryKey"]])
        nodes = {root_id: (name, root)}
        frontier = [(name, key)]
        edges: dict[str, dict[str, Any]] = {}
        skipped: dict[tuple[str, str, str], dict[str, Any]] = {}
        truncated = False
        for _ in range(depth):
            next_frontier = []
            for type_name, primary_key in frontier:
                start_obj, start_row = read.one(type_name, primary_key)
                start = {
                    "objectTypeRid": start_obj["rid"],
                    "objectType": type_name,
                    "primaryKey": start_row[start_obj["primaryKey"]],
                }
                for link, direction, target in read.sides(type_name):
                    side_name = link[direction]["apiName"]
                    binding_target = target
                    try:
                        # A partial ontology is readable even when another side
                        # has no usable binding. Keep the root read strict.
                        read.view(target)
                        binding_target = link["apiName"]
                        _, related = read.related(type_name, primary_key, side_name)
                    except DomainError as exc:
                        state = {
                            "OBJECT_TYPE_UNBOUND": "unbound",
                            "LINK_TYPE_UNBOUND": "unbound",
                            "BINDING_INVALID": "invalid",
                            "BINDING_STALE": "stale",
                            "BINDING_DISABLED": "disabled",
                        }.get(exc.code)
                        if state is None:
                            raise
                        skipped[(type_name, link["rid"], direction)] = {
                            "sourceType": type_name,
                            "apiName": side_name,
                            "target": target,
                            "state": state,
                            "code": exc.code,
                            "bindingTarget": binding_target,
                            "reason": exc.message,
                            "details": exc.details,
                        }
                        continue
                    target_obj = read.object_type(target)
                    for row in related:
                        identity = (target_obj["rid"], row[target_obj["primaryKey"]])
                        if identity not in nodes:
                            if len(nodes) >= limit:
                                truncated = True
                                continue
                            nodes[identity] = (target, row)
                            next_frontier.append((target, str(identity[1])))
                        end = {
                            "objectTypeRid": identity[0],
                            "objectType": target,
                            "primaryKey": identity[1],
                        }
                        edge = {
                            "linkTypeRid": link["rid"],
                            "source": start if direction == "sourceToTarget" else end,
                            "target": end if direction == "sourceToTarget" else start,
                        }
                        edges[fingerprint(edge)] = edge
            frontier = next_frontier
        read.derived.evaluate_page(
            (kind, row, read.selected_fields(read.object_type(kind), None))
            for kind, row in nodes.values()
        )
        return {
            "nodes": [read.output(kind, row) for kind, row in nodes.values()],
            "edges": list(edges.values()),
            "truncated": truncated,
            "nodeLimit": limit,
            "depth": depth,
            "readContext": read.context,
            "skippedCount": len(skipped),
            **(
                {"skippedSides": list(skipped.values())}
                if "assets:read" in read.principal.operations
                else {}
            ),
        }
