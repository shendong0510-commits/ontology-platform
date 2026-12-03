"""读取已发布索引，并登记来源文件的当前观察结果。"""

import json
import sqlite3
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any

from server.kernel.storage.clock import Clock, timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import fingerprint
from server.kernel.storage.profile_store import ProfileStore

from .binding_checks import BindingInspector, asset_version, is_materialized, object_binding
from .binding_runtime import latest_check
from .column_sources import binding_assets
from .materialized_storage import (
    PublishedMember,
    ReadModelState,
    UnavailablePublication,
    contracts_current,
    ensure_storage,
    invalidate_member,
    invalidation,
    published_dependencies,
    read_model_state,
)

type Observation = tuple[str, str, UnavailablePublication]
_action_observations: ContextVar[tuple[sqlite3.Connection, list[Observation]] | None] = ContextVar(
    "action_source_observations", default=None
)


@contextmanager
def action_transaction(store: ProfileStore) -> Iterator[sqlite3.Connection]:
    """Roll back a refused action, retaining only observed failures of published source versions."""
    error = None
    with store.transaction() as db:
        observations: list[Observation] = []
        token = _action_observations.set((db, observations))
        try:
            with store.transaction():
                yield db
        except DomainError as exc:
            if not observations:
                raise
            error = exc
            ensure_storage(db)
            for rid, version, failure in observations:
                invalidate_member(db, rid, version, failure)
        finally:
            _action_observations.reset(token)
    if error:
        raise error


def virtual_assets(bindings: Iterable[dict[str, Any]]) -> set[str]:
    return {
        asset
        for binding in bindings
        if binding["readMode"] == "virtual"
        for asset in binding_assets(binding)
    }


class PublishedReads:
    def __init__(self, db: sqlite3.Connection, inspector: BindingInspector, clock: Clock) -> None:
        self.db = db
        self.inspector = inspector
        self.now = timestamp(clock)
        self._initial_changes = db.total_changes
        self._states: dict[str, ReadModelState] = {}
        self._consumed: dict[str, str] = {}

    def state(self, binding: dict[str, Any]) -> ReadModelState:
        rid = binding["rid"]
        if rid not in self._states:
            self._states[rid] = read_model_state(self.db, self.inspector, binding, self.now)
        return self._states[rid]

    def endpoints(self, binding: dict[str, Any]) -> list[dict[str, Any]]:
        if binding["bindingKind"] != "link" or not binding["enabled"]:
            return []
        link = self.inspector.by_name[binding["target"]]
        return [
            mapped
            for name in {link["source"], link["target"]}
            if is_materialized(mapped := object_binding(self.inspector.documents, name))
            and mapped is not None
        ]

    def member(self, binding: dict[str, Any], *, show_reason: bool) -> PublishedMember:
        member = self.state(binding).require(target=binding["target"], show_reason=show_reason)
        for endpoint in self.endpoints(binding):
            end = self.state(endpoint).require(target=endpoint["target"], show_reason=show_reason)
            if end.version != member.version:
                raise DomainError("READ_MODEL_STALE", "关系与端点的发布版本不一致", 409)
            self._consumed[endpoint["rid"]] = end.version
        self._consumed[binding["rid"]] = member.version
        return member

    def verify(self, clock: Clock, *, show_reason: bool) -> None:
        # The SQLite snapshot is stable unless this connection wrote (including another
        # reader's source observation) or an in-flight refresh crossed its deadline.
        for rid, version in self._consumed.items():
            if (
                self.db.total_changes == self._initial_changes
                and not self._states[rid].refresh_started_at
            ):
                continue
            binding = self.inspector.bindings[rid]
            state = read_model_state(self.db, self.inspector, binding, timestamp(clock))
            current = state.require(target=binding["target"], show_reason=show_reason)
            if current.version != version:
                raise DomainError("READ_MODEL_STALE", "读取期间发布版本已变化，请重试", 409)


def observe_sources(
    db: sqlite3.Connection,
    inspector: BindingInspector,
    catalog: dict[str, Any],
    clock: Clock,
    requested: set[str] | None = None,
) -> None:
    """Record only evidence collected by the caller's existing read of the source."""
    tables = catalog.get("tables", {})
    errors = catalog.get("sourceErrors", {})
    if not (tables or errors or requested) or db.execute("PRAGMA query_only").fetchone()[0]:
        return
    # 已发布的登记文件是完整快照。浏览来源发现的新内容只改变待同步状态，
    # 不能让某个成员先于同批其他成员失去可读性。
    from .warehouse import registry

    external = {a for source in registry(db).values() for a in source["tables"]}
    for published in published_dependencies(db):
        rid = published["binding_rid"]
        binding = inspector.bindings.get(rid)
        if binding is None or not is_materialized(binding):
            continue
        assets = json.loads(published["assets_json"])
        issues = [
            problem
            for original in assets
            if original["assetId"] not in external
            if (problem := _source_change(original, tables, errors, requested)) is not None
        ]
        if not issues or not contracts_current(
            db, inspector, binding, json.loads(published["definitions_json"])
        ):
            continue
        issue = next(
            (item for item in issues if item["code"] == "READ_MODEL_SOURCE_UNAVAILABLE"), issues[0]
        )
        ensure_storage(db)
        evidence = fingerprint(issues, metadata_aliases=False)
        failure = UnavailablePublication(
            issue["code"], issue["cause"], issue["message"], timestamp(clock), evidence
        )
        if issue["cause"] == "SOURCE_DATA_CHANGED":
            prior = invalidation(db, rid, published["version"])
            if prior and prior.code in {"READ_MODEL_BUILD_FAILED", "READ_MODEL_REFRESH_FAILED"}:
                # A new content hash cannot settle an existing validation failure.
                failure = UnavailablePublication(
                    prior.code, prior.cause, prior.message, prior.observed_at, evidence
                )
        invalidate_member(db, rid, published["version"], failure)
        capture = _action_observations.get()
        if capture is not None and capture[0] is db:
            capture[1].append((rid, published["version"], failure))


def _source_change(
    original: dict[str, Any],
    tables: dict[str, Any],
    errors: dict[str, Any],
    requested: set[str] | None,
) -> dict[str, Any] | None:
    asset = original["assetId"]
    table = tables.get(asset, {})
    availability = table.get("availability", {})
    error = errors.get(asset)
    if availability.get("state") == "unavailable":
        error = availability
    if table.get("present") is False or (requested and asset in requested and not (table or error)):
        error = {"code": "SOURCE_TABLE_MISSING", "message": "登记的来源表已不存在"}
    if error and error["code"] != "SOURCE_QUERY_BUDGET":
        return {
            "asset": asset,
            "code": "READ_MODEL_SOURCE_UNAVAILABLE",
            "cause": error["code"],
            "message": error["message"],
        }
    schema, data = table.get("schemaHash"), table.get("dataHash")
    if schema is not None and schema != original["schemaHash"]:
        return {
            "asset": asset,
            "code": "READ_MODEL_SOURCE_CHANGED",
            "cause": "SOURCE_SCHEMA_CHANGED",
            "message": "来源列结构已变化，请核对挂接并刷新读模型",
            "observed": schema,
        }
    if data is not None and (
        data != original["dataHash"]
        or (
            table.get("sourceKind") == "uploadedFile"
            and table.get("dataVersion") != original["dataVersion"]
        )
    ):
        return {
            "asset": asset,
            "code": "READ_MODEL_SOURCE_CHANGED",
            "cause": "SOURCE_DATA_CHANGED",
            "message": "来源数据已变化，请刷新读模型",
            "observed": data,
        }
    return None


def source_read_error(catalog: dict[str, Any]) -> DomainError | None:
    item = next(iter(catalog.get("sourceErrors", {}).values()), None)
    return DomainError(item["code"], item["message"], 409) if item is not None else None


def mixed_link_health(
    db: sqlite3.Connection,
    inspector: BindingInspector,
    binding: dict[str, Any],
    endpoints: dict[str, list[dict[str, Any]]],
    clock: Clock,
) -> dict[str, Any]:
    report = inspector.inspect(binding, published_endpoints=endpoints)
    prior = latest_check(db, binding)
    asset = binding.get("assetId")
    table = inspector.tables.get(asset)
    if table and prior and prior["dependencies"]["assets"].get(asset) != asset_version(table):
        # A virtual association table still requires an approved/current source check.
        # Published object rows do not stand in for that table's own observation.
        return {
            **prior,
            "state": "stale",
            "valid": False,
            "currentFindings": report["findings"],
            "observedAt": timestamp(clock),
            "message": "关联表依赖已变化，须重新检查",
        }
    return {**report, "checkedAt": timestamp(clock)}
