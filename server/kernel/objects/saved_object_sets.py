"""管理私有保存集合，校验其所有者和当前本体依赖。"""

import json
import sqlite3
from typing import Any
from uuid import uuid4

from server.kernel.access.identity import AuthContext, Principal
from server.kernel.base import ServiceBase
from server.kernel.binding.backed_links import expand_backings
from server.kernel.binding.binding_checks import object_binding, target_binding
from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json
from server.kernel.storage.profile_store import current_documents, head_version

from .aggregation import aggregation_shape
from .query_dsl import sort_objects
from .query_metadata import QueryMetadata, selected_output_fields
from .relation_filters import filter_dependencies

SAVED_SET_FORMAT = "saved-sets.1"
DEPENDENCY_KINDS = ("objects", "links", "bindings", "scope")


def ensure_saved_set_schema(db: sqlite3.Connection) -> None:
    row = db.execute("SELECT value FROM profile_meta WHERE key='savedSetFormatVersion'").fetchone()
    if row is not None:
        if row[0] != SAVED_SET_FORMAT:
            raise DomainError("PROFILE_FORMAT_UNSUPPORTED", "已保存集合格式不兼容", 409)
        return
    db.execute(
        "CREATE TABLE saved_object_sets ("
        "id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, name TEXT NOT NULL, "
        "object_type TEXT NOT NULL, created_at TEXT NOT NULL, ontology_version INTEGER NOT NULL, "
        "query_json TEXT NOT NULL, display_json TEXT NOT NULL, dependencies_json TEXT NOT NULL)"
    )
    db.execute("CREATE INDEX saved_sets_owner ON saved_object_sets (actor_id, created_at DESC, id)")
    db.execute("INSERT INTO profile_meta VALUES ('savedSetFormatVersion', ?)", (SAVED_SET_FORMAT,))


def dependencies(
    metadata: QueryMetadata,
    principal: Principal,
    name: str,
    query: dict[str, Any],
    display: dict[str, Any],
    *,
    reopening: bool = False,
) -> dict[str, Any]:
    obj = metadata.object_type(name)
    try:
        objects, links = filter_dependencies(metadata, name, query.get("filter"))
    except DomainError as exc:
        raise DomainError(exc.code, f"保存的筛选条件不可用。{exc.message}", exc.status) from exc
    sort_objects([], query.get("sort", []), obj)
    fields = selected_output_fields(obj, principal.scope, query.get("select"))
    if not fields <= {prop["apiName"] for prop in obj["properties"]}:
        raise DomainError("QUERY_SELECT_FIELDS", "保存的返回字段不可用")
    if display.get("aggregate") is not None:
        aggregation_shape(obj, display["aggregate"], principal.scope)
    expand_backings(metadata.by_name, objects, links)
    object_bindings = [
        object_binding(metadata.documents, api)
        for api, doc in objects.items()
        if not doc.get("editOnly", False)
    ]
    link_bindings = [
        target_binding(metadata.documents, link["apiName"], "link")
        for link in links.values()
        if not link.get("objectBacking")
    ]
    bindings = [*object_bindings, *link_bindings]
    if reopening:
        if None in object_bindings:
            raise DomainError("OBJECT_TYPE_UNBOUND", "保存的查询依赖尚未挂接的对象类型", 409)
        if None in link_bindings:
            raise DomainError("LINK_TYPE_UNBOUND", "保存的筛选条件依赖尚未挂接的链接", 409)
        if any(binding and not binding["enabled"] for binding in bindings):
            raise DomainError("BINDING_DISABLED", "保存的查询依赖的挂接已停用", 409)
    return {
        "objects": {
            api: {"rid": doc["rid"], "version": doc["version"]} for api, doc in objects.items()
        },
        "links": {rid: link["version"] for rid, link in links.items()},
        "bindings": {
            binding["rid"]: binding["version"] for binding in bindings if binding is not None
        },
        "scope": principal.scope_fingerprint,
    }


def summary(row: sqlite3.Row, metadata: QueryMetadata) -> dict[str, Any]:
    result = {
        "id": row["id"],
        "name": row["name"],
        "createdAt": row["created_at"],
        "savedOntologyVersion": row["ontology_version"],
    }
    try:
        metadata.object_type(row["object_type"])
    except DomainError:
        return result
    return {**result, "objectType": row["object_type"]}


class SavedObjectSetService(ServiceBase):
    def save_object_set(self, ctx: AuthContext, spec: dict[str, Any]) -> dict[str, Any]:
        with self.store.transaction() as db:
            principal = self._saved_set_writer(db, ctx)
            ensure_saved_set_schema(db)
            name = spec["name"].strip()
            if not name:
                raise DomainError("SCHEMA_INVALID", "请输入集合名称")
            obj, query, display = spec["objectType"], spec["query"], spec.get("display", {})
            metadata = QueryMetadata(current_documents(db), principal.scope)
            observed = dependencies(metadata, principal, obj, query, display)
            set_id = uuid4().hex
            created_at, version = timestamp(self.clock), head_version(db)
            db.execute(
                "INSERT INTO saved_object_sets VALUES (?,?,?,?,?,?,?,?,?)",
                (
                    set_id,
                    principal.actor_id,
                    name,
                    obj,
                    created_at,
                    version,
                    canonical_json(query),
                    canonical_json(display),
                    canonical_json(observed),
                ),
            )
            self._audit(db, ctx, principal, "savedObjectSetCreated", set_id, version=version)
            # The idempotency response is intentionally free of query fields.
            return {
                "id": set_id,
                "name": name,
                "createdAt": created_at,
                "savedOntologyVersion": version,
            }

    def saved_object_sets(self, ctx: AuthContext) -> list[dict[str, Any]]:
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "instances:read")
            ensure_saved_set_schema(db)
            metadata = QueryMetadata(current_documents(db), principal.scope)
            rows = db.execute(
                "SELECT id,name,object_type,created_at,ontology_version FROM saved_object_sets "
                "WHERE actor_id=? ORDER BY created_at DESC,id",
                (principal.actor_id,),
            )
            return [summary(row, metadata) for row in rows]

    def saved_object_set(self, ctx: AuthContext, set_id: str) -> dict[str, Any]:
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "instances:read")
            ensure_saved_set_schema(db)
            row = db.execute(
                "SELECT * FROM saved_object_sets WHERE id=? AND actor_id=?",
                (set_id, principal.actor_id),
            ).fetchone()
            if row is None:
                raise DomainError("RESOURCE_NOT_FOUND", "已保存集合不存在", 404)
            metadata = QueryMetadata(current_documents(db), principal.scope)
            result = summary(row, metadata)
            result["currentOntologyVersion"] = head_version(db)
            query, display = json.loads(row["query_json"]), json.loads(row["display_json"])
            previous = json.loads(row["dependencies_json"])
            try:
                current = dependencies(
                    metadata, principal, row["object_type"], query, display, reopening=True
                )
                original = previous["objects"][row["object_type"]]["rid"]
                if current["objects"][row["object_type"]]["rid"] != original:
                    raise DomainError("RESOURCE_NOT_FOUND", "已保存的对象类型已替换", 404)
            except DomainError as exc:
                return {
                    **result,
                    "status": "unavailable",
                    "changes": [],
                    "reason": {"code": exc.code, "message": exc.message},
                }
            changes = [kind for kind in DEPENDENCY_KINDS if current[kind] != previous[kind]]
            return {
                **result,
                "status": "changed" if changes else "ready",
                "changes": changes,
                "query": query,
                "display": display,
            }

    def delete_object_set(self, ctx: AuthContext, set_id: str) -> dict[str, Any]:
        with self.store.transaction() as db:
            principal = self._saved_set_writer(db, ctx)
            ensure_saved_set_schema(db)
            deleted = db.execute(
                "DELETE FROM saved_object_sets WHERE id=? AND actor_id=?",
                (set_id, principal.actor_id),
            )
            if not deleted.rowcount:
                raise DomainError("RESOURCE_NOT_FOUND", "已保存集合不存在", 404)
            self._audit(db, ctx, principal, "savedObjectSetDeleted", set_id)
            return {"id": set_id, "deleted": True}

    def _saved_set_writer(self, db: sqlite3.Connection, ctx: AuthContext) -> Principal:
        principal = self._auth(db, ctx, "instances:read")
        if principal.source in {"mcp", "llm"}:
            raise DomainError("OPERATION_FORBIDDEN", "仅个人工作界面可变更已保存集合", 403)
        return principal
