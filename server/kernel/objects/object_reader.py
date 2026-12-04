"""从索引或来源统一读取授权对象，叠加运行时编辑。"""

import re
import secrets
import sqlite3
from collections.abc import Callable
from dataclasses import dataclass
from datetime import timedelta
from functools import cached_property
from typing import Any
from urllib.parse import quote, urlencode

from server.kernel.access.identity import Principal
from server.kernel.binding.backed_links import expand_backings, legs, middle_is_source
from server.kernel.binding.binding_checks import (
    BindingInspector,
    foreign_key_end,
    foreign_key_pairs,
    is_materialized,
    object_binding,
    target_binding,
)
from server.kernel.binding.binding_runtime import current_health, save_check
from server.kernel.binding.column_sources import mapped_fields
from server.kernel.binding.materialized_runtime import (
    PublishedReads,
    mixed_link_health,
    observe_sources,
    source_read_error,
    virtual_assets,
)
from server.kernel.binding.materialized_storage import PublishedMember
from server.kernel.binding.source_reader import SourceReader, SourceSnapshot
from server.kernel.functions.derived_reader import DerivedRead
from server.kernel.objects.query_metadata import RootedPath
from server.kernel.storage.api_storage import ensure_api_schema
from server.kernel.storage.clock import Clock, timestamp
from server.kernel.storage.edit_storage import (
    RELATION_EDIT_FORMAT,
    StoredPatch,
    StoredRelationEdit,
    current_patches,
    current_relation_edits,
    edit_storage_format,
    primary_key_property,
    relation_edit_head,
    relation_touch_heads,
)
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import (
    canonical_json,
    fingerprint,
    legacy_fingerprint,
    normalize_identifier,
)
from server.kernel.storage.profile_store import head_version
from server.kernel.storage.read_journal import find_cursor
from server.kernel.storage.read_limits import (
    CURSOR_TTL_SECONDS,
    DEFAULT_PAGE_SIZE,
    MAX_EXPORT_ROWS,
    MAX_FUNCTION_READ_TYPES,
    MAX_PAGE_SIZE,
)
from server.kernel.storage.token_records import token_hash

from .interface_query import InterfaceReadPlan
from .knowledge import KnowledgeTime
from .query_dsl import literal, sort_objects
from .query_metadata import selected_output_fields, visible_link_sides, visible_object_type
from .relation_edits import relation_contract
from .relation_filters import filter_dependencies, object_predicate, selected_side
from .result_export import ExportSelection

STATE_CODES = {
    "unbound": "OBJECT_TYPE_UNBOUND",
    "disabled": "BINDING_DISABLED",
    "invalid": "BINDING_INVALID",
    "stale": "BINDING_STALE",
}


@dataclass(frozen=True)
class ObjectView:
    definition: dict[str, Any]
    binding: dict[str, Any] | None
    state: dict[str, Any]
    load_rows: Callable[[], list[dict[str, Any]]]
    edited_fields: dict[str | int, set[str]]
    publication: PublishedMember | None = None

    @cached_property
    def rows(self) -> list[dict[str, Any]]:
        return self.load_rows()


@dataclass(frozen=True)
class _ReadScope:
    objects: dict[str, dict[str, Any]]
    links: dict[str, dict[str, Any]]
    bindings: dict[str, dict[str, Any]]
    side: str | None
    depth: int | None
    filtered_links: bool


class ObjectReader:
    """Resolve one authorized object read against a versioned source snapshot."""

    def __init__(
        self,
        db: sqlite3.Connection,
        principal: Principal,
        documents: dict[str, dict[str, Any]],
        source: SourceReader,
        *,
        clock: Clock,
        profile_id: str,
        name: str,
        known_at: str | None = None,
        relation_side: str | None = None,
        neighbor_depth: int | None = None,
        query_filter: Any = None,
        interface: InterfaceReadPlan | None = None,
        relation_paths: tuple[RootedPath, ...] = (),
        projection: list[str] | None = None,
        function_fields: dict[str, set[str]] | None = None,
    ) -> None:
        self.db, self.principal, self.documents = db, principal, documents
        self.source, self.clock, self.name = source, clock, name
        self._partial_sources = neighbor_depth is not None
        self.interface = interface
        self.knowledge = KnowledgeTime(known_at) if known_at is not None else None
        self.by_name = {d["apiName"]: d for d in documents.values()}
        self.derived = DerivedRead(self)
        self.loaded: dict[str, ObjectView] = {}
        self._edit_format = edit_storage_format(db)
        self._patches: dict[str, dict[str | int, StoredPatch]] = {}
        self._relation_touch_heads: dict[str, dict[str | int, int]] = {}
        self._visible_links: dict[str, list[dict[str, Any]]] = {}
        self._junctions: dict[str, dict[tuple[str | int, str | int], set[str | int]]] = {}
        self._effective_pairs: dict[str, set[tuple[str | int, str | int]]] = {}
        self._association_edits: dict[
            str, dict[tuple[str | int, str | int], StoredRelationEdit]
        ] = {}
        self._pending_cursor: tuple[str, str, str, str, str, int, str] | None = None

        scope = self._read_scope(
            relation_side, neighbor_depth, query_filter, relation_paths, projection, function_fields
        )
        self._filter_links = scope.filtered_links
        self._materialized = {rid: b for rid, b in scope.bindings.items() if is_materialized(b)}
        self.asset_ids = virtual_assets(scope.bindings.values())
        self.snapshot = (
            source.snapshot(self.asset_ids, allow_uninitialized=True, tolerate_unavailable=True)
            if self.asset_ids
            else SourceSnapshot({"tables": {}}, [], fingerprint("no-source"))
        )
        self.inspector = BindingInspector(documents, self.snapshot.catalog)
        if self.asset_ids:
            self._observe_snapshot(self.snapshot)
        self.published = PublishedReads(db, self.inspector, clock)
        self.context = self._context(profile_id, scope)
        if self.knowledge:
            self.context.update(self.knowledge.context())

    def _read_scope(
        self,
        side: str | None,
        depth: int | None,
        query_filter: Any,
        relation_paths: tuple[RootedPath, ...],
        projection: list[str] | None,
        function_fields: dict[str, set[str]] | None,
    ) -> _ReadScope:
        names = self.interface.object_types if self.interface is not None else (self.name,)
        objects = {name: self.object_type(name) for name in names}
        links: dict[str, dict[str, Any]] = {}
        for current, path in relation_paths:
            objects[current] = self.object_type(current)
            for side_name in path:
                link, _, current = selected_side(self, current, side_name)
                links[link["rid"]] = link
                objects[current] = self.object_type(current)
        query_type = self.name
        if side is not None:
            selected = self._side(self.name, side)
            if selected is not None:
                link, _, target = selected
                links[link["rid"]] = link
                objects[target] = self.object_type(target)
                query_type = target
        elif depth is not None:
            # The snapshot covers the authorized type paths within the requested depth.
            frontier = {self.name}
            for _ in range(depth):
                next_frontier = set()
                for name in sorted(frontier):
                    for link, _, target in self.sides(name):
                        links[link["rid"]] = link
                        if target not in objects:
                            objects[target] = self.object_type(target)
                            next_frontier.add(target)
                frontier = next_frontier
        filter_links: dict[str, dict[str, Any]] = {}
        if self.interface is None:
            filter_objects, filter_links = filter_dependencies(self, query_type, query_filter)
            objects.update(filter_objects)
            if self.knowledge:
                self.knowledge.bind(objects if relation_paths else filter_objects)
            links.update(filter_links)
        for target in function_fields or {}:
            objects[target] = self.object_type(target)
        selections = function_fields
        if projection is not None:
            selections = {query_type: self.selected_fields(objects[query_type], projection)}
        self.derived.prepare(objects, links, selections)
        expand_backings(self.by_name, objects, links)
        function_read = bool(relation_paths) or function_fields is not None
        if function_read and len(objects) > MAX_FUNCTION_READ_TYPES:
            raise DomainError(
                "FUNCTION_BUDGET_EXCEEDED", f"函数最多读取 {MAX_FUNCTION_READ_TYPES} 类对象"
            )
        selected_bindings = [
            *(
                object_binding(self.documents, name)
                for name, obj in objects.items()
                if not obj.get("editOnly", False)
            ),
            *(target_binding(self.documents, link["apiName"], "link") for link in links.values()),
        ]
        return _ReadScope(
            objects,
            links,
            {doc["rid"]: doc for doc in selected_bindings if doc is not None},
            side,
            depth,
            bool(filter_links or relation_paths or self.derived.plans),
        )

    def _context(self, profile_id: str, scope: _ReadScope) -> dict[str, Any]:
        ontology_version = head_version(self.db)
        bindings = scope.bindings
        dependencies: dict[str, Any] = {
            "profile": profile_id,
            "identity": {
                "token": self.principal.token_id,
                "actor": self.principal.actor_id,
                "role": self.principal.role,
                "operations": sorted(self.principal.operations),
                "scope": self.principal.scope_fingerprint,
            },
            "bindings": {rid: fingerprint(doc) for rid, doc in bindings.items()},
            "sourceVersion": self.snapshot.version,
        }
        materialized = {
            rid: self.published.state(binding) for rid, binding in self._materialized.items()
        }
        if computed := self.derived.fingerprints():
            dependencies["derived"] = computed
        if materialized:
            dependencies["readModels"] = {
                rid: state.member.version if state.member else None
                for rid, state in materialized.items()
            }
        edit_heads = {
            obj["rid"]: head
            for obj in scope.objects.values()
            if (head := max((p.batch_id for p in self.object_patches(obj).values()), default=0))
        }
        if self.interface is not None:
            dependencies["interface"] = {
                "contracts": self.interface.contract_fingerprints,
                "objects": {obj["rid"]: fingerprint(obj) for obj in scope.objects.values()},
                "editHeads": edit_heads,
            }
        if (
            not self.interface
            and scope.side is None
            and scope.depth is None
            and not scope.filtered_links
            and len(scope.objects) == 1
        ):
            obj = scope.objects[self.name]
            dependencies.update(objectType=fingerprint(obj), visibleLinks=self.links(self.name))
            if edit_heads:
                dependencies["editHead"] = edit_heads[obj["rid"]]
        elif self.interface is None or scope.links:
            dependencies["relation"] = {
                "side": scope.side,
                "depth": scope.depth,
                "objects": {
                    obj["rid"]: {"definition": fingerprint(obj), "visibleLinks": self.links(name)}
                    for name, obj in scope.objects.items()
                },
                "links": {rid: fingerprint(link) for rid, link in scope.links.items()},
                "editHeads": edit_heads,
            }
            association_heads = {}
            for rid, link in scope.links.items():
                binding = target_binding(self.documents, link["apiName"], "link")
                if (
                    self._edit_format == RELATION_EDIT_FORMAT
                    and binding is not None
                    and binding.get("enabled")
                    and binding.get("mode") == "associationTable"
                ):
                    contract = self._association_contract(link, binding)
                    head = relation_edit_head(self.db, rid, contract)
                    if head:
                        association_heads[rid] = head
            if association_heads:
                dependencies["relation"]["linkEditHeads"] = association_heads
        dependency_fingerprint = fingerprint(dependencies)
        can_see_assets = "assets:read" in self.principal.operations
        assets = self.snapshot.assets.copy()
        asset_versions = {fingerprint(asset) for asset in assets}
        publications: dict[str, dict[str, Any]] = {}
        for state in materialized.values():
            member, evidence = state.member, state.context()
            if member is None or evidence is None:
                continue
            previous = publications.setdefault(member.version, evidence)
            if previous["asOf"] != member.as_of:
                previous["asOf"] = None
            if state.refresh_started_at:
                previous.update(refreshing=True, refreshStartedAt=state.refresh_started_at)
            for asset in member.assets:
                version = {k: v for k, v in asset.items() if k != "observation"}
                identity = fingerprint(version)
                if identity not in asset_versions:
                    asset_versions.add(identity)
                    assets.append(version)
        visible_assets = (
            assets
            if can_see_assets
            else [
                {"dependency": fingerprint([dependency_fingerprint, index])}
                for index in range(len(assets))
            ]
        )
        as_of = self.snapshot.catalog.get("asOf")
        as_of_basis = "catalog" if as_of is not None else "unknown"
        observed_at = timestamp(self.clock)
        observations = []
        self._source_refs: dict[tuple[str, str], str] = {}
        if publications and not self.asset_ids:
            times = {read["asOf"] for read in publications.values()}
            as_of = times.pop() if len(times) == 1 else None
            as_of_basis = "source_declared" if as_of else "unknown"
        elif publications:
            # External virtual observations and published snapshots may have different data times.
            as_of = None
            as_of_basis = "unknown"
        elif not self.asset_ids:
            as_of_basis = "not_applicable"
        catalog = self.snapshot.catalog
        has_column_sources = any(binding.get("columnSources") for binding in bindings.values())
        if has_column_sources or any("asOf" in table for table in catalog["tables"].values()):
            local_as_of = catalog.get("localAsOf", catalog.get("asOf"))
            source_times = {}
            for asset in self.snapshot.assets:
                asset_id = asset["assetId"]
                table = catalog["tables"][asset_id]
                source_times[("", asset_id)] = (
                    table.get("asOf", local_as_of),
                    table.get("updatedAt"),
                    table.get("observedAt") or observed_at,
                )
            for state in materialized.values():
                if member := state.member:
                    for asset in member.assets:
                        capture = asset.get("observation", {})
                        source_times[(member.version, asset["assetId"])] = (
                            capture.get("asOf", member.as_of),
                            asset.get("updatedAt"),
                            capture.get("observedAt", member.source_observed_at),
                        )
            # A virtual read and a published read of one asset can describe different times.
            for index, identity_key in enumerate(sorted(source_times), 1):
                as_of_source, updated, observed = source_times[identity_key]
                ref = f"source-{index}"
                self._source_refs[identity_key] = ref
                observations.append(
                    {
                        "sourceRef": ref,
                        "asOf": as_of_source,
                        "sourceUpdatedAt": updated,
                        "observedAt": observed,
                        **({"assetId": identity_key[1]} if can_see_assets else {}),
                    }
                )
            if len(observations) == 1 and not (has_column_sources or publications):
                as_of = observations[0]["asOf"]
                as_of_basis = "source_declared" if as_of is not None else "unknown"
            else:
                as_of = None
                as_of_basis = "per_source" if any(s["asOf"] for s in observations) else "unknown"
        notice = catalog.get("notice")
        if publications:
            kinds = {table.get("sourceKind") for table in catalog["tables"].values()} | {
                asset.get("observation", {}).get("sourceKind")
                for state in materialized.values()
                if state.member
                for asset in state.member.assets
            }
            if "uploadedFile" in kinds:
                notice = "本档案上传的文件" if len(kinds) == 1 else "包含档案上传的文件及其他来源"
        return {
            "profileId": profile_id,
            "ontologyVersion": ontology_version,
            **(
                {"bindingVersions": {rid: doc["version"] for rid, doc in bindings.items()}}
                if can_see_assets
                else {}
            ),
            "scopeFingerprint": self.principal.scope_fingerprint or fingerprint("modeling"),
            "dependencyFingerprint": dependency_fingerprint,
            "assets": visible_assets,
            **({"readModels": list(publications.values())} if publications else {}),
            "asOf": as_of,
            "asOfBasis": as_of_basis,
            "observedAt": observed_at,
            **({"sourceObservations": observations} if observations else {}),
            "notice": notice,
            "consistency": {
                "scope": "request",
                "dependencyCheck": "verified",
                "upstream": "unknown",
                "replayable": False,
            },
        }

    def verify_snapshot(self) -> None:
        if self.asset_ids:
            fresh = self.source.snapshot(self.asset_ids, tolerate_unavailable=True)
            self._observe_snapshot(fresh)
            if fresh.version != self.snapshot.version:
                raise DomainError("READ_CONTEXT_STALE", "读取期间资产变化，请重试", 409)
        self.published.verify(self.clock, show_reason="assets:read" in self.principal.operations)

    def _observe_snapshot(self, snapshot: SourceSnapshot) -> None:
        observe_sources(self.db, self.inspector, snapshot.catalog, self.clock, self.asset_ids)
        if not self._partial_sources and (error := source_read_error(snapshot.catalog)):
            raise error

    def save_cursor(self, db: sqlite3.Connection | None = None) -> None:
        if self._pending_cursor is not None:
            (db if db is not None else self.db).execute(
                "INSERT INTO api_cursors VALUES (?,?,?,?,?,?,?)", self._pending_cursor
            )

    def object_type(self, name: str) -> dict[str, Any]:
        return visible_object_type(self.by_name, self.principal.scope, name)

    def binding_health(self, binding: dict[str, Any] | None) -> dict[str, Any]:
        if binding is None:
            raise DomainError("OBJECT_TYPE_UNBOUND", "对象类型尚未挂接数据，不能当作零实例", 409)
        if is_materialized(binding):
            return self._publication_health(binding, self._publication(binding))
        endpoints = self.published.endpoints(binding)
        if endpoints:
            link = self.by_name[binding["target"]]
            for name in {link["source"], link["target"]}:
                self.view(name)  # Both endpoints keep their normal runtime health gate.
            health = mixed_link_health(
                self.db,
                self.inspector,
                binding,
                # Validate the source mapping against its published source rows. A
                # legitimate endpoint tombstone is applied later to the effective pairs.
                {item["rid"]: self._publication(item).rows(self.db) for item in endpoints},
                self.clock,
            )
        else:
            health = current_health(self.db, self.inspector, binding, self.clock)
        state = health["state"]
        if state in STATE_CODES:
            raise DomainError(
                STATE_CODES[state],
                "挂接"
                + {
                    "disabled": "已停用",
                    "invalid": "检查失败，请修复映射或资产后复检",
                    "stale": "或资产依赖已变化，须重新检查",
                    "unbound": "尚未建立",
                }[state],
                409,
                [
                    self._binding_error_details(
                        state,
                        {
                            "state": state,
                            "bindingRid": binding["rid"],
                            "findings": health.get("findings", []),
                            "checkedAt": health.get("checkedAt"),
                        },
                    )
                ],
            )
        verified = self.inspector.inspect(binding)
        if not verified["valid"]:
            save_check(self.db, verified, self.clock)
            raise DomainError(
                "BINDING_INVALID",
                "读取遇到坏行，整次读取已阻断",
                409,
                [self._binding_error_details("invalid", {"findings": verified["findings"]})],
            )
        return {
            "state": state,
            "bound": True,
            "checkedAt": health["checkedAt"],
            "bindingRid": binding["rid"],
            "bindingVersion": binding["version"],
        }

    def _publication(self, binding: dict[str, Any]) -> PublishedMember:
        return self.published.member(
            binding, show_reason="assets:read" in self.principal.operations
        )

    @staticmethod
    def _publication_health(binding: dict[str, Any], member: PublishedMember) -> dict[str, Any]:
        return {
            "state": "healthy" if member.row_count else "empty",
            "bound": True,
            "mode": "materialized",
            "bindingRid": binding["rid"],
            "bindingVersion": binding["version"],
        }

    def _binding_error_details(self, state: str, details: dict[str, Any]) -> dict[str, Any]:
        # Repair findings contain source columns, row locations and business key samples.
        # Instance visibility must not grant access to the underlying asset diagnostics.
        if "assets:read" in self.principal.operations:
            return details
        findings = details.get("findings", [])
        return {
            "state": state,
            "ruleIds": sorted({finding["ruleId"] for finding in findings}),
            "count": len(findings),
        }

    def object_patches(self, obj: dict[str, Any]) -> dict[str | int, StoredPatch]:
        if self._edit_format is None:
            return {}
        rid = obj["rid"]
        if rid not in self._patches:
            self._patches[rid] = current_patches(self.db, obj, self._edit_format)
        return self._patches[rid]

    def generation(self, definition: dict[str, Any], key: str | int) -> int:
        patch = self.object_patches(definition).get(key)
        return patch.generation if patch else 0

    def object_version(self, view: ObjectView, key: str | int) -> str:
        patch = self.object_patches(view.definition).get(key)
        relation_update = None
        if self._edit_format == RELATION_EDIT_FORMAT:
            rid = view.definition["rid"]
            if rid not in self._relation_touch_heads:
                self._relation_touch_heads[rid] = relation_touch_heads(self.db, rid)
            relation_update = self._relation_touch_heads[rid].get(key)
        return fingerprint(
            {
                "profile": self.context["profileId"],
                "type": fingerprint(view.definition),
                "binding": fingerprint(view.binding),
                "source": view.publication.version if view.publication else self.snapshot.version,
                "key": key,
                "edit": patch.batch_id if patch else 0,
                **({"relationEdit": relation_update} if relation_update is not None else {}),
            },
            metadata_aliases=False,
        )

    def foreign_key_fields(self, name: str) -> set[str]:
        return self.inspector.foreign_key_fields(name)

    def _merge_rows(
        self,
        obj: dict[str, Any],
        rows: list[dict[str, Any]],
        patches: dict[str | int, StoredPatch],
    ) -> tuple[list[dict[str, Any]], dict[str | int, set[str]]]:
        if not patches:
            return rows, {}
        fields = {p["rid"]: p for p in obj["properties"]}
        foreign_keys = self.foreign_key_fields(obj["apiName"])
        primary_key = obj["primaryKey"]
        merged = {row[primary_key]: row for row in rows}
        edited_fields: dict[str | int, set[str]] = {}
        for key, patch in patches.items():
            if patch.state == "deleted":
                merged.pop(key, None)
                continue
            if patch.state == "created":
                row = dict.fromkeys(
                    prop["apiName"] for prop in fields.values() if not prop.get("derived")
                )
                row[primary_key] = key
                try:
                    self.inspector.value_contracts.check(key, primary_key_property(obj))
                except (ValueError, TypeError, OverflowError) as exc:
                    raise DomainError(
                        "OBJECT_EDIT_INCOMPATIBLE", "已创建对象主键与当前定义不兼容", 409
                    ) from exc
            elif key in merged:
                row = merged[key]
            else:
                continue  # An edit to a source row does not create an object.
            updates: dict[str, Any] = {}
            for rid, value in patch.values.items():
                prop = fields.get(rid)
                if prop is None or prop.get("derived"):
                    continue
                name = prop["apiName"]
                if name in foreign_keys and rid not in patch.foreign_keys:
                    raise DomainError(
                        "OBJECT_EDIT_LINK_FIELD_UNSUPPORTED",
                        "已有属性编辑与当前外键映射冲突，需使用链接编辑处理",
                        409,
                    )
                try:
                    self.inspector.value_contracts.check(value, prop)
                except (ValueError, TypeError, OverflowError) as exc:
                    raise DomainError(
                        "OBJECT_EDIT_INCOMPATIBLE", "已有属性编辑与当前定义不兼容", 409
                    ) from exc
                updates[name] = value
            effective = {**row, **updates}
            if patch.state == "created" and any(
                prop["required"] and not prop.get("derived") and effective[prop["apiName"]] is None
                for prop in fields.values()
            ):
                raise DomainError(
                    "OBJECT_EDIT_INCOMPATIBLE", "已创建对象缺少当前定义的必需属性", 409
                )
            merged[key] = effective
            edited_fields[key] = set(updates)
        return list(merged.values()), edited_fields

    def view(self, name: str) -> ObjectView:
        if name not in self.loaded:
            obj = self.object_type(name)
            if obj.get("editOnly", False):
                rows, edited_fields = self._merge_rows(obj, [], self.object_patches(obj))
                state = {
                    "state": "healthy" if rows else "empty",
                    "bound": False,
                    "mode": "editOnly",
                }
                self.loaded[name] = ObjectView(obj, None, state, lambda: rows, edited_fields)
            else:
                binding = object_binding(self.documents, name)
                if is_materialized(binding):
                    assert binding is not None
                    member = self._publication(binding)
                    edited_fields = {}

                    def published_rows() -> list[dict[str, Any]]:
                        rows, fields = self._merge_rows(
                            obj, member.rows(self.db), self.object_patches(obj)
                        )
                        edited_fields.update(fields)
                        return rows

                    self.loaded[name] = ObjectView(
                        obj,
                        binding,
                        self._publication_health(binding, member),
                        published_rows,
                        edited_fields,
                        member,
                    )
                else:
                    state = self.binding_health(binding)
                    assert binding is not None
                    rows, edited_fields = self._merge_rows(
                        obj, self.inspector.projected[binding["rid"]], self.object_patches(obj)
                    )
                    self.loaded[name] = ObjectView(obj, binding, state, lambda: rows, edited_fields)
        return self.loaded[name]

    def key(self, obj: dict[str, Any], value: str) -> Any:
        prop = primary_key_property(obj)
        if prop["dataType"]["base"] == "integer":
            if not re.fullmatch(r"0|-?[1-9][0-9]*", value):
                raise DomainError("QUERY_VALUE_TYPE", "整数主键需无前导零的十进制表示")
            return literal(int(value), prop["dataType"])
        return normalize_identifier(value)

    def row_for_key(self, view: ObjectView, key: str | int) -> dict[str, Any] | None:
        obj = view.definition
        if view.publication is None:
            return next((row for row in view.rows if row[obj["primaryKey"]] == key), None)
        row = view.publication.one(self.db, key)
        patch = self.object_patches(obj).get(key)
        if patch is None:
            return row
        rows, fields = self._merge_rows(obj, [row] if row is not None else [], {key: patch})
        view.edited_fields.update(fields)
        return rows[0] if rows else None

    def one(self, name: str, key: str) -> tuple[dict[str, Any], dict[str, Any]]:
        view = self.view(name)
        obj = view.definition
        found = self.row_for_key(view, self.key(obj, key))
        if found is None:
            raise DomainError("OBJECT_NOT_FOUND", "对象不存在", 404)
        return obj, found

    def sides(self, name: str) -> list[tuple[dict[str, Any], str, str]]:
        return visible_link_sides(self.documents.values(), self.principal.scope, name)

    def _side(self, name: str, side_name: str) -> tuple[dict[str, Any], str, str] | None:
        return next((s for s in self.sides(name) if s[0][s[1]]["apiName"] == side_name), None)

    def _association_contract(self, link: dict[str, Any], binding: dict[str, Any]) -> str:
        return relation_contract(
            link, binding, self.object_type(link["source"]), self.object_type(link["target"])
        )

    def association_edits(
        self, link: dict[str, Any], binding: dict[str, Any]
    ) -> dict[tuple[str | int, str | int], StoredRelationEdit]:
        if self._edit_format != RELATION_EDIT_FORMAT:
            return {}
        rid = link["rid"]
        if rid not in self._association_edits:
            contract = self._association_contract(link, binding)
            self._association_edits[rid] = current_relation_edits(self.db, rid, contract)
        return self._association_edits[rid]

    def link_pairs(self, link: dict[str, Any]) -> set[tuple[str | int, str | int]]:
        if link.get("objectBacking"):
            return set(self.junctions(link))
        binding = target_binding(self.documents, link["apiName"], "link")
        if binding is None:
            raise DomainError("LINK_TYPE_UNBOUND", "链接类型尚未挂接数据", 409)
        return self.pairs(link, binding)

    def junctions(self, link: dict[str, Any]) -> dict[tuple[str | int, str | int], set[str | int]]:
        rid = link["rid"]
        if rid not in self._junctions:
            middle = link["objectBacking"]["objectType"]
            sides = []
            for name in legs(link):
                leg = self.by_name[name]
                index = 0 if middle_is_source(leg, middle) else 1
                by_middle: dict[str | int, set[str | int]] = {}
                for pair in self.link_pairs(leg):
                    by_middle.setdefault(pair[index], set()).add(pair[1 - index])
                sides.append(by_middle)
            left, right = sides
            joined: dict[tuple[str | int, str | int], set[str | int]] = {}
            for key in left.keys() & right.keys():
                for start in left[key]:
                    for end in right[key]:
                        joined.setdefault((start, end), set()).add(key)
            self._junctions[rid] = joined
        return self._junctions[rid]

    def pairs(
        self, link: dict[str, Any], binding: dict[str, Any]
    ) -> set[tuple[str | int, str | int]]:
        rid = binding["rid"]
        if rid in self._effective_pairs:
            return self._effective_pairs[rid]
        if is_materialized(binding):
            self._effective_pairs[rid] = self._published_pairs(link, binding)
        else:
            self.binding_health(binding)
            source, target = self.view(link["source"]), self.view(link["target"])
            source_keys = {row[source.definition["primaryKey"]] for row in source.rows}
            target_keys = {row[target.definition["primaryKey"]] for row in target.rows}
            if binding["mode"] == "foreignKey":
                candidates = self._foreign_key_pairs(link, binding, source, target)
            else:
                candidates = set(self.inspector.pairs[rid])
                self._overlay_associations(link, binding, candidates)
            self._effective_pairs[rid] = {
                (left, right)
                for left, right in candidates
                if left in source_keys and right in target_keys
            }
        return self._effective_pairs[rid]

    def _overlay_associations(
        self,
        link: dict[str, Any],
        binding: dict[str, Any],
        pairs: set[tuple[str | int, str | int]],
        key: str | int | None = None,
        own_index: int = 0,
    ) -> None:
        source, target = self.object_type(link["source"]), self.object_type(link["target"])
        for pair, edit in self.association_edits(link, binding).items():
            if key is not None and pair[own_index] != key:
                continue
            if edit.source_generation == self.generation(
                source, pair[0]
            ) and edit.target_generation == self.generation(target, pair[1]):
                if edit.present:
                    pairs.add(pair)
                else:
                    pairs.discard(pair)

    def _foreign_key_pairs(
        self,
        link: dict[str, Any],
        binding: dict[str, Any],
        source: ObjectView,
        target: ObjectView,
        owner_rows: list[dict[str, Any]] | None = None,
    ) -> set[tuple[str | int, str | int]]:
        fk = binding["foreignKey"]
        end = foreign_key_end(link, fk)
        assert end is not None  # Binding health checks the cardinality and mapping.
        owner, referenced = (source, target) if end == "source" else (target, source)
        contract = relation_contract(link, binding, source.definition, target.definition)
        field = next(
            p["rid"] for p in owner.definition["properties"] if p["apiName"] == fk["property"]
        )
        patches = self.object_patches(owner.definition)
        candidates = foreign_key_pairs(
            owner.rows if owner_rows is None else owner_rows,
            owner.definition["primaryKey"],
            fk["property"],
            end,
        )
        pairs = set()
        for pair in candidates:
            owner_key, referenced_key = pair if end == "source" else pair[::-1]
            patch = patches.get(owner_key)
            guard = patch.foreign_keys.get(field) if patch else None
            if guard is None or (
                guard["contract"] == contract
                and guard["targetGeneration"]
                == self.generation(referenced.definition, referenced_key)
            ):
                pairs.add(pair)
        return pairs

    def _published_pairs(
        self,
        link: dict[str, Any],
        binding: dict[str, Any],
        key: str | int | None = None,
        own_index: int = 0,
    ) -> set[tuple[str | int, str | int]]:
        original = self._publication(binding).pairs(self.db, key, own_index)
        source, target = self.view(link["source"]), self.view(link["target"])
        patches = (self.object_patches(source.definition), self.object_patches(target.definition))
        if not any(patches) and (
            binding["mode"] == "foreignKey" or not self.association_edits(link, binding)
        ):
            return original
        if binding["mode"] == "associationTable":
            candidates = original.copy()
            self._overlay_associations(link, binding, candidates, key, own_index)
        else:
            fk = binding["foreignKey"]
            owner_index = 0 if foreign_key_end(link, fk) == "source" else 1
            owner = (source, target)[owner_index]
            field = next(
                p["rid"] for p in owner.definition["properties"] if p["apiName"] == fk["property"]
            )
            # Only changed FK owners can replace a published edge. In the reverse
            # direction, their edited FK may now point here from outside the index range.
            changed = {
                pk: patch
                for pk, patch in patches[owner_index].items()
                if patch.state != "source" or field in patch.values
            }
            candidates = {pair for pair in original if pair[owner_index] not in changed}
            owner_rows = []
            # A primary-key FK lives in the object's identity, including after recreation.
            match_owner_key = (
                own_index == owner_index or fk["property"] == owner.definition["primaryKey"]
            )
            for pk, patch in changed.items():
                lookup = pk if match_owner_key else patch.values.get(field)
                if key is None or lookup == key:
                    row = self.row_for_key(owner, pk)
                    if row is not None:
                        owner_rows.append(row)
            if owner_rows:
                candidates.update(
                    self._foreign_key_pairs(link, binding, source, target, owner_rows)
                )

        # Published pairs already have valid source endpoints. New edges must still
        # point to effective objects after a later refresh removes a source-only key.
        deleted = [{pk for pk, p in heads.items() if p.state == "deleted"} for heads in patches]
        visible = {
            (left, right)
            for left, right in candidates & original
            if left not in deleted[0] and right not in deleted[1]
        }
        for left, right in candidates - original:
            if self.row_for_key(source, left) is not None and self.row_for_key(target, right):
                visible.add((left, right))
        return visible

    def related(self, name: str, key: str, side_name: str) -> tuple[str, list[dict[str, Any]]]:
        # Check the requested side before resolving the key, including for unknown objects.
        selected_side(self, name, side_name)
        source_obj, source_row = self.one(name, key)
        target, rows, _ = self.related_many(name, {source_row[source_obj["primaryKey"]]}, side_name)
        return target, rows

    def related_many(
        self,
        name: str,
        keys: set[Any],
        side_name: str,
        *,
        pair_budget: int | None = None,
        reject_self_cycle: bool = False,
    ) -> tuple[str, list[dict[str, Any]], int]:
        link, direction, target_name = selected_side(self, name, side_name)
        target_view = self.view(target_name)
        target_pk = target_view.definition["primaryKey"]
        binding = target_binding(self.documents, link["apiName"], "link")
        own_index, other_index = (0, 1) if direction == "sourceToTarget" else (1, 0)
        if binding and len(keys) == 1 and is_materialized(binding):
            pairs = self._published_pairs(link, binding, next(iter(keys)), own_index)
        else:
            pairs = self.link_pairs(link)
        if pair_budget is not None and len(pairs) > pair_budget:
            raise DomainError("FUNCTION_BUDGET_EXCEEDED", "累计读取关系对超过预算")
        if (
            reject_self_cycle
            and target_name == name
            and any(left == right and left in keys for left, right in pairs)
        ):
            raise DomainError("FUNCTION_RELATION_CYCLE", "函数关系路径经过对象自环")
        other_keys = {pair[other_index] for pair in pairs if pair[own_index] in keys}
        return (
            target_name,
            [row for row in target_view.rows if row[target_pk] in other_keys],
            len(pairs),
        )

    def links(self, name: str) -> list[dict[str, Any]]:
        if name not in self._visible_links:
            self._visible_links[name] = [
                {
                    "linkTypeRid": link["rid"],
                    "linkType": link["apiName"],
                    "apiName": link[side]["apiName"],
                    "target": target,
                }
                for link, side, target in self.sides(name)
            ]
        return self._visible_links[name]

    def selected_fields(
        self,
        obj: dict[str, Any],
        select: Any,
        *,
        error_message: str = "select 必须属于可见返回字段白名单",
    ) -> set[str]:
        return selected_output_fields(
            obj, self.principal.scope, select, error_message=error_message
        )

    def _object_ref(self, name: str, key: str | int) -> dict[str, Any]:
        profile = quote(self.context["profileId"], safe="")
        query = urlencode({"type": name, "pk": key, "view": "full"})
        return {"objectType": name, "primaryKey": key, "href": f"/p/{profile}/objects?{query}"}

    def output(
        self, name: str, row: dict[str, Any], fields: set[str] | None = None
    ) -> dict[str, Any]:
        view = self.view(name)
        obj = view.definition
        if fields is None:
            fields = self.selected_fields(obj, None)
        key = row[obj["primaryKey"]]
        patch = self.object_patches(obj).get(key)
        created = patch is not None and patch.state == "created"
        title = row.get(obj["titleProperty"]) if obj["titleProperty"] in fields else None
        result = {
            "objectTypeRid": obj["rid"],
            "objectType": name,
            "primaryKey": key,
            "objectRef": self._object_ref(name, key),
            "title": title if title not in (None, "") else key,
            "properties": {
                k: row[k] for k in row if k in fields and k not in self.derived.fields[name]
            },
            "links": [dict(link) for link in self.links(name)],
            "sourceState": self.output_state(view),
        }
        self.derived.project(name, row, fields, result)
        if created:
            assert patch is not None
            result["generation"] = patch.generation
        if view.binding is not None and view.binding.get("columnSources"):
            result["provenance"] = self._column_provenance(view, key, fields, created)
        elif "assets:read" in self.principal.operations:
            edited = fields.intersection(view.edited_fields.get(key, set()))
            provenance: dict[str, Any] = {"editedProperties": sorted(edited)} if edited else {}
            if view.binding is not None and not created:
                provenance.update(
                    assetId=view.binding["assetId"],
                    propertyMappings={
                        k: v
                        for k, v in view.binding["propertyMappings"].items()
                        if k in fields and k not in edited
                    },
                )
            if provenance:
                result["provenance"] = provenance
        return result

    def _column_provenance(
        self, view: ObjectView, key: str | int, fields: set[str], created: bool
    ) -> dict[str, Any]:
        binding = view.binding
        assert binding is not None
        edited = fields.intersection(view.edited_fields.get(key, set()))
        mapped = mapped_fields(binding)
        origins = (
            view.publication.origins(self.db, key)
            if view.publication
            else self.inspector.origins[binding["rid"]].get(key, {})
        )
        sources: dict[str, Any] = {}
        can_see_assets = "assets:read" in self.principal.operations
        for name in sorted(fields):
            if name in self.derived.fields[view.definition["apiName"]]:
                sources[name] = {"kind": "derived"}
            elif created or name in edited:
                sources[name] = {"kind": "edit"}
            elif name in origins or (
                binding.get("sourceMode") != "sharedPrimaryKey"
                and name in binding["propertyMappings"]
            ):
                asset, column = (
                    origins[name]
                    if name in origins
                    else (binding["assetId"], binding["propertyMappings"][name])
                )
                sources[name] = {
                    "kind": "source",
                    "sourceRef": self._source_refs[
                        (view.publication.version if view.publication else "", asset)
                    ],
                    **({"assetId": asset, "column": column} if can_see_assets else {}),
                }
            else:
                sources[name] = {"kind": "noSourceValue" if name in mapped else "unmapped"}
        return {
            "propertySources": sources,
            **({"editedProperties": sorted(edited)} if can_see_assets and edited else {}),
        }

    def output_state(self, view: ObjectView) -> dict[str, Any]:
        # Asset permissions govern the presentation, independent of the internal certificate.
        if "assets:read" in self.principal.operations:
            return dict(view.state)
        return {k: v for k, v in view.state.items() if k not in {"bindingRid", "bindingVersion"}}

    def known(self, name: str, row: dict[str, Any]) -> bool:
        return self.knowledge is None or self.knowledge.includes(name, row)

    def get(self, key: str, select: Any) -> dict[str, Any]:
        obj, row = self.one(self.name, key)
        fields = self.selected_fields(
            obj, select, error_message="select 包含未授权、不存在或重复的字段"
        )
        if not self.known(self.name, row):
            raise DomainError("OBJECT_NOT_KNOWN_AT", "该对象在指定时点尚未同步", 404)
        self.derived.evaluate_page([(self.name, row, fields)])
        return {**self.output(self.name, row, fields), "readContext": self.context}

    def search(
        self,
        query: dict[str, Any],
        cursor: str | None,
        *,
        key: str | None,
        side: str | None,
        export: ExportSelection | None = None,
    ) -> dict[str, Any]:
        scope = "instances:" + canonical_json([self.name, key, side])
        offset, digest = self._cursor_offset(cursor, query, scope)
        if side is not None:
            assert key is not None
            name, rows = self.related(self.name, key, side)
        else:
            name, rows = self.name, self.view(self.name).rows
        result = self._page(
            name, rows, query, offset, digest, scope, allow_pushdown=side is None, export=export
        )
        if key is not None and side is not None and export is None:
            link, direction, _ = selected_side(self, self.name, side)
            if backing := link.get("objectBacking"):
                own = self.key(self.object_type(self.name), key)
                middle = backing["objectType"]
                for item in result["items"]:
                    pair = (own, item["primaryKey"])
                    if direction == "targetToSource":
                        pair = pair[::-1]
                    item["backingObjectRefs"] = [
                        self._object_ref(middle, pk) for pk in sorted(self.junctions(link)[pair])
                    ]
        return result

    def _cursor_offset(
        self, cursor: str | None, query: dict[str, Any], scope: str
    ) -> tuple[int, str]:
        ensure_api_schema(self.db)
        # 游标沿用兼容等价的筛选内容，半角与全角查询可以继续读取同一页序。
        digest = legacy_fingerprint(
            {**query, "knownAt": self.knowledge.utc} if self.knowledge else query
        )
        if cursor is None:
            return 0, digest
        row = find_cursor(self.db, token_hash(cursor))
        if (
            row is None
            or row["token_id"] != self.principal.token_id
            or row["scope"] != scope
            or row["filter_hash"] != digest
            or row["expires_at"] <= timestamp(self.clock)
        ):
            raise DomainError("CURSOR_INVALID", "游标无效、过期或与身份/查询不符")
        for binding in self._materialized.values():
            if self.published.state(binding).failed_at is not None:
                self._publication(binding)
        if row["snapshot_hash"] != self.context["dependencyFingerprint"]:
            raise DomainError(
                "CURSOR_STALE", "本体、范围、挂接、资产或对象编辑已变化，请从第一页重新读取", 409
            )
        return row["offset"], digest

    def _page(
        self,
        name: str,
        rows: list[dict[str, Any]],
        query: dict[str, Any],
        offset: int,
        digest: str,
        scope: str,
        *,
        allow_pushdown: bool = False,
        export: ExportSelection | None = None,
    ) -> dict[str, Any]:
        view = self.view(name)
        obj = view.definition
        predicate = object_predicate(self, name, query.get("filter"))
        size = query.get("pageSize", DEFAULT_PAGE_SIZE)
        if type(size) is not int or not 1 <= size <= MAX_PAGE_SIZE:
            raise DomainError("SCHEMA_INVALID", f"pageSize 必须在 1–{MAX_PAGE_SIZE} 之间")
        # Apply the same projection contract to detail and even to an empty page.
        fields = self.selected_fields(obj, query.get("select"))
        if export is not None:
            export.validate(self, name, fields)
        take = MAX_EXPORT_ROWS if export and export.mode == "full" else size
        pushed = None
        query_page = getattr(self.source, "query_page", None)
        if (
            allow_pushdown
            and not (self.knowledge and self.knowledge.fields.get(name))
            and not self._filter_links
            and view.binding is not None
            and view.publication is None
            and not self.object_patches(obj)
            and query_page
        ):
            pushed = query_page(obj, view.binding, query, offset, take, self.snapshot)
        if pushed is None:
            logical_rows = (self.derived.logical_row(name, r) for r in rows if self.known(name, r))
            matching = self.derived.filter_rows(logical_rows, predicate)

            def prefetch(group: list[dict[str, Any]], field: str) -> None:
                if field in self.derived.fields[name]:
                    self.derived.require_fields([(name, r, {field}) for r in group])

            filtered = sort_objects(
                matching,
                query.get("sort", []),
                obj,
                prefetch=prefetch if self.derived.fields[name] else None,
            )
            selected, total = filtered[offset : offset + take], len(filtered)
        else:
            selected, total = pushed
        self.derived.finish_selection()
        if export is not None:
            return {
                "items": export.project(self, name, selected, fields, size, total),
                "total": total,
                "offset": offset,
                "readContext": self.context,
            }
        self.derived.evaluate_page((name, row, fields) for row in selected)
        return {
            "items": [self.output(name, row, fields) for row in selected],
            "total": total,
            "nextCursor": self.next_cursor(scope, digest, offset + size, total),
            "pageSize": size,
            "bound": view.state["bound"],
            "sourceState": self.output_state(view),
            "readContext": self.context,
        }

    def next_cursor(self, scope: str, digest: str, offset: int, total: int) -> str | None:
        if offset >= total:
            return None
        cursor = secrets.token_urlsafe(32)
        self._pending_cursor = (
            token_hash(cursor),
            self.principal.token_id,
            scope,
            digest,
            self.context["dependencyFingerprint"],
            offset,
            timestamp(lambda: self.clock() + timedelta(seconds=CURSOR_TTL_SECONDS)),
        )
        return cursor
