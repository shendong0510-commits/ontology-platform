"""读取档案资产目录，校验挂接并报告绑定状态。"""

import json
import sqlite3
from typing import Any

from server.kernel.access.identity import AuthContext
from server.kernel.ontology.models import LayoutInput, body_fields
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json, fingerprint
from server.kernel.storage.profile_store import current_documents, head_version

from .binding_checks import BindingInspector, is_materialized, object_binding
from .binding_runtime import current_health, latest_check, save_check
from .column_sources import binding_assets
from .materialized_runtime import (
    PublishedReads,
    mixed_link_health,
    observe_sources,
    source_read_error,
    virtual_assets,
)
from .source_reader import RegisteredSourceReader
from .uploaded_assets import UploadedAssetService


class AssetService(UploadedAssetService):
    def _catalog(
        self, documents: dict[str, dict[str, Any]], binding: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        inspector = BindingInspector(documents, {"tables": {}})
        selected = [binding] if binding is not None else list(inspector.bindings.values())
        asset_ids = {asset for item in selected for asset in inspector.asset_ids(item)}
        catalog = (
            RegisteredSourceReader(self.store)
            .snapshot(asset_ids, allow_uninitialized=True, tolerate_unavailable=True)
            .catalog
        )
        return {**catalog, "requestedAssets": asset_ids}

    def _runtime_checks(
        self,
        db: sqlite3.Connection,
        documents: dict[str, dict[str, Any]],
        bindings: list[dict[str, Any]],
        *,
        show_reason: bool,
    ) -> list[dict[str, Any]]:
        inspector = BindingInspector(documents, {})
        needed = {
            rid: doc
            for binding in bindings
            if binding["enabled"] and not is_materialized(binding)
            for rid, doc in inspector.dependency_documents(binding).items()
            if doc["kind"] == "binding"
        }
        assets = virtual_assets(needed.values())
        if assets:
            catalog = (
                RegisteredSourceReader(self.store)
                .snapshot(assets, allow_uninitialized=True, tolerate_unavailable=True)
                .catalog
            )
            inspector = BindingInspector(documents, catalog)
            observe_sources(db, inspector, catalog, self.clock, assets)
        published = PublishedReads(db, inspector, self.clock)
        return [
            self._runtime_check(db, inspector, published, binding, show_reason=show_reason)
            for binding in bindings
        ]

    def _runtime_check(
        self,
        db: sqlite3.Connection,
        inspector: BindingInspector,
        published: PublishedReads,
        binding: dict[str, Any],
        *,
        show_reason: bool,
    ) -> dict[str, Any]:
        if is_materialized(binding):
            return {
                **self._stored_check(db, binding),
                "readModel": published.state(binding).public(show_reason=show_reason),
            }
        endpoints = published.endpoints(binding)
        if not endpoints:
            return current_health(db, inspector, binding, self.clock)
        projected = {}
        for endpoint in endpoints:
            state = published.state(endpoint)
            if state.member is None:
                return {
                    **self._stored_check(db, binding),
                    "valid": False,
                    "state": "invalid",
                    "code": state.code,
                }
            projected[endpoint["rid"]] = state.member.rows(db)
        for dep in inspector.dependency_documents(binding).values():
            if (
                dep["kind"] == "binding"
                and dep["bindingKind"] == "object"
                and not is_materialized(dep)
            ):
                health = current_health(db, inspector, dep, self.clock)
                if health["state"] not in {"healthy", "empty"}:
                    return {**self._stored_check(db, binding), "state": "invalid", "valid": False}
        return mixed_link_health(db, inspector, binding, projected, self.clock)

    @staticmethod
    def _stored_check(db: sqlite3.Connection, binding: dict[str, Any]) -> dict[str, Any]:
        return latest_check(db, binding) or {
            "bindingRid": binding["rid"],
            "bindingVersion": binding["version"],
            "state": "unknown",
            "valid": False,
            "bound": binding["enabled"],
            "rowCount": None,
            "findings": [],
            "coverage": {},
            "dependencies": {"assets": {}},
            "dependencyFingerprint": fingerprint({}),
        }

    def assets(
        self, ctx: AuthContext, identity: str | None = None, *, preview: bool = False
    ) -> Any:
        with self.store.transaction() as db:
            self._auth(db, ctx, "assets:read")
            source = RegisteredSourceReader(self.store)
            asset_ids = {identity} if identity is not None else None
            catalog = (
                source.snapshot(
                    asset_ids, allow_uninitialized=True, tolerate_unavailable=True
                ).catalog
                if preview
                else source.catalog(asset_ids)
            )
            documents = current_documents(db)
            observe_sources(
                db, BindingInspector(documents, catalog), catalog, self.clock, asset_ids
            )
            error = source_read_error(catalog) if preview else None
            if error is None:
                try:
                    return self._asset_output(documents, catalog, identity, preview=preview)
                except DomainError as exc:
                    error = exc
        raise error

    @staticmethod
    def _asset_output(
        documents: dict[str, dict[str, Any]],
        catalog: dict[str, Any],
        identity: str | None,
        *,
        preview: bool,
    ) -> Any:
        if identity is None:
            if not catalog["tables"]:
                raise DomainError(
                    "ASSET_CATALOG_UNINITIALIZED", "资产目录为空，请先上传文件或登记数据源", 409
                )
            return [
                {k: v for k, v in table.items() if k not in {"columns", "rows", "sourceHeaders"}}
                for table in catalog["tables"].values()
            ]
        table = catalog["tables"].get(identity)
        if table is None:
            raise DomainError("ASSET_NOT_FOUND", "资产不存在", 404)
        used_by = [
            d["rid"]
            for d in documents.values()
            if d["kind"] == "binding" and identity in binding_assets(d)
        ]
        return {
            **{k: v for k, v in table.items() if k != "rows"},
            "tableComment": table.get("tableComment"),
            "columns": [{"comment": None, **col} for col in table["columns"]],
            "usedBy": used_by,
            "notice": table.get("notice", catalog.get("notice")),
            "asOf": table.get("asOf", catalog.get("asOf")),
            **(
                {
                    "items": table["rows"][:200],
                    "total": len(table["rows"]),
                    "truncated": len(table["rows"]) > 200,
                }
                if preview
                else {}
            ),
        }

    def bindings(self, ctx: AuthContext, identity: str | None = None) -> Any:
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "models:read")
            docs = current_documents(db)
            bindings = [
                binding
                for binding in docs.values()
                if binding["kind"] == "binding"
                and (identity is None or identity in {binding["rid"], binding["apiName"]})
            ]
            checks = self._runtime_checks(
                db, docs, bindings, show_reason="assets:read" in principal.operations
            )
            result = [
                {**binding, "health": check}
                for binding, check in zip(bindings, checks, strict=True)
            ]
            if identity is not None:
                if not result:
                    raise DomainError("RESOURCE_NOT_FOUND", "挂接不存在", 404)
                return result[0]
            return sorted(result, key=lambda b: b["rid"])

    def check_binding(self, ctx: AuthContext, identity: str) -> dict[str, Any]:
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "models:validate")
            docs = current_documents(db)
            binding = next(
                (
                    d
                    for d in docs.values()
                    if d["kind"] == "binding" and identity in {d["rid"], d["apiName"]}
                ),
                None,
            )
            if binding is None:
                raise DomainError("RESOURCE_NOT_FOUND", "挂接不存在；草稿挂接用改动单校验", 404)
            inspector = BindingInspector(docs, self._catalog(docs, binding))
            observe_sources(
                db, inspector, inspector.catalog, self.clock, inspector.catalog["requestedAssets"]
            )
            inspector.inspect(binding)
            # A link recheck also certifies the two object mappings in the same snapshot.
            results = {
                rid: save_check(db, report, self.clock) for rid, report in inspector.reports.items()
            }
            self._audit(
                db,
                ctx,
                principal,
                "bindingChecked",
                binding["rid"],
                outcome=results[binding["rid"]]["state"],
            )
            return results[binding["rid"]]

    def diagnostics(self, ctx: AuthContext, *, run: bool = False) -> dict[str, Any]:
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "rules:run" if run else "rules:read")
            docs = current_documents(db)
            bindings = [doc for doc in docs.values() if doc["kind"] == "binding"]
            show_reason = "assets:read" in principal.operations
            if run:
                inspector = BindingInspector(docs, self._catalog(docs))
                observe_sources(
                    db,
                    inspector,
                    inspector.catalog,
                    self.clock,
                    inspector.catalog["requestedAssets"],
                )
                published = PublishedReads(db, inspector, self.clock)
                reports = []
                for item in bindings:
                    report = save_check(db, inspector.inspect(item), self.clock)
                    if is_materialized(item):
                        report["readModel"] = published.state(item).public(show_reason=show_reason)
                    reports.append(report)
            else:
                reports = self._runtime_checks(db, docs, bindings, show_reason=show_reason)
            states = {r["bindingRid"]: r for r in reports}
            types = []
            for doc in docs.values():
                if doc["kind"] not in {"objectType", "linkType"}:
                    continue
                binding = (
                    object_binding(docs, doc["apiName"])
                    if doc["kind"] == "objectType"
                    else next(
                        (b for b in bindings if b["target"] == doc["apiName"] and b["enabled"]),
                        None,
                    )
                )
                if binding is None and doc["kind"] == "linkType":
                    binding = next(
                        (b for b in bindings if b["target"] == doc["apiName"]),
                        None,
                    )
                report = states[binding["rid"]] if binding else {}
                state = report.get("state", "unbound")
                code = report.get("code") if binding else "BINDING_UNBOUND"
                model = report.get("readModel")
                if model:
                    # A failed refresh may still serve the previously published version.
                    if model["state"] == "failed":
                        state = (
                            "readModelRefreshFailed"
                            if model.get("lastSuccess")
                            else "readModelFailed"
                        )
                    elif model["readable"]:
                        state = "healthy" if model["rowCount"] else "empty"
                    else:
                        state = {
                            "unbuilt": "readModelUnbuilt",
                            "refreshing": "readModelRefreshing",
                            "stale": "readModelStale",
                            "unavailable": "readModelSource",
                            "interrupted": "readModelInterrupted",
                        }[model["state"]]
                    code = None if model["readable"] else model.get("code")
                types.append(
                    {
                        "rid": doc["rid"],
                        "apiName": doc["apiName"],
                        "kind": doc["kind"],
                        "state": state,
                        "bindingRid": binding["rid"] if binding else None,
                        "code": code,
                    }
                )
            # 中间对象链接沿承载链接读取，沿用底层挂接或物化读模型的状态。
            from .backed_links import concrete_legs

            status_by_name = {item["apiName"]: item for item in types}
            by_name = {doc["apiName"]: doc for doc in docs.values()}
            for link in docs.values():
                if not link.get("objectBacking"):
                    continue
                legs = [status_by_name[name] for name in concrete_legs(link, by_name)]
                problems = [leg for leg in legs if leg["state"] not in {"healthy", "empty"}]
                derived = status_by_name[link["apiName"]]
                if problems:
                    # Surface a blocked leg before a failed refresh that can still serve reads.
                    cause = next(
                        (
                            leg
                            for leg in problems
                            if leg["state"] != "readModelRefreshFailed" or leg["code"]
                        ),
                        problems[0],
                    )
                    derived.update(state=cause["state"], code=cause["code"])
                else:
                    derived.update(
                        state="empty" if any(s["state"] == "empty" for s in legs) else "healthy",
                        code=None,
                    )
            alerts = [
                json.loads(row[0])
                for row in db.execute("SELECT document_json FROM drift_alerts ORDER BY rowid")
            ]
            if run:
                self._audit(db, ctx, principal, "bindingsChecked", self.store.profile_id)
            return {
                "types": types,
                "bindings": reports,
                "alerts": alerts,
                "ontologyVersion": head_version(db),
            }

    def acknowledge_drift(self, ctx: AuthContext, identity: str) -> dict[str, Any]:
        from server.kernel.storage.clock import timestamp

        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "models:validate")
            row = db.execute(
                "SELECT document_json FROM drift_alerts WHERE id=?", (identity,)
            ).fetchone()
            if row is None:
                raise DomainError("RESOURCE_NOT_FOUND", "告警不存在", 404)
            alert = json.loads(row[0])
            alert["acknowledgedAt"] = timestamp(self.clock)
            db.execute(
                "UPDATE drift_alerts SET document_json=? WHERE id=?",
                (canonical_json(alert), identity),
            )
            self._audit(db, ctx, principal, "driftAcknowledged", identity)
            return dict(alert)

    def scopes(self, ctx: AuthContext) -> list[dict[str, Any]]:
        with self.store.read() as db:
            self._auth(db, ctx, "models:read")
            return sorted(
                [d for d in current_documents(db).values() if d["kind"] == "scope"],
                key=lambda d: d["rid"],
            )

    def layout(
        self, ctx: AuthContext, identity: str, body: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        import re

        if not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_-]{0,99}", identity):
            raise DomainError("SCHEMA_INVALID", "布局标识无效")
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "layouts:write" if body is not None else None)
            if body is None and not principal.operations.intersection(
                {"layouts:read", "models:read"}
            ):
                raise DomainError("OPERATION_FORBIDDEN", "此 token 未获授布局读取能力", 403)
            # 布局属于档案。操作者与审阅者共用同一张画布，调整位置无需送审。
            key = "profile:" + identity
            row = db.execute("SELECT * FROM layouts WHERE id=?", (key,)).fetchone()
            has_shared_layout = row is not None
            if row is None:
                # Existing actor layouts remain readable until the next explicit shared write.
                row = db.execute(
                    "SELECT * FROM layouts WHERE substr(id, -?)=? "
                    "ORDER BY layout_version DESC, rowid DESC LIMIT 1",
                    (len(identity) + 1, ":" + identity),
                ).fetchone()
            current: dict[str, Any] = (
                json.loads(row["document_json"])
                if row
                else {
                    "identity": identity,
                    "viewKind": "typeGraph",
                    "positions": {},
                    "layoutVersion": 0,
                }
            )
            if body is None:
                return dict(current)
            from pydantic import ValidationError

            data = body_fields(
                body, {"layoutVersion", "viewKind", "positions", "edgePorts", "changeSetId"}
            )
            try:
                data = LayoutInput.model_validate(data).model_dump(exclude_none=True)
            except ValidationError as exc:
                raise DomainError("SCHEMA_INVALID", "布局只能保存有限坐标和已支持视图") from exc
            if data["layoutVersion"] != current["layoutVersion"]:
                raise DomainError(
                    "LAYOUT_CONFLICT",
                    "布局已被更新，请保留本地坐标并重新读取后重试",
                    409,
                    [{"currentLayoutVersion": current["layoutVersion"]}],
                )
            change_set_id = data.pop("changeSetId", None)
            port_edits = data.pop("edgePorts")
            if data["viewKind"] == "typeGraph":
                documents = current_documents(db)
                published_links = {
                    rid for rid, doc in documents.items() if doc.get("kind") == "linkType"
                }
                if change_set_id:
                    from server.kernel.storage.records import _load

                    self._auth(db, ctx, "models:read")
                    changes = _load(db, "changesets", change_set_id)
                    # Only membership in the displayed candidate is needed;
                    # invalid definitions remain reviewable without becoming current.
                    for operation in changes["operations"]:
                        value = operation.get("value")
                        if operation["op"] in {"createResource", "replaceResource"}:
                            if isinstance(value, dict) and isinstance(value.get("rid"), str):
                                documents[value["rid"]] = value
                        elif operation["op"] == "deleteResource":
                            documents.pop(operation["targetRid"], None)
                valid_rids = {
                    rid
                    for rid, document in documents.items()
                    if document.get("kind") == "objectType"
                }
                data["positions"] = {
                    rid: point for rid, point in data["positions"].items() if rid in valid_rids
                }
                ports = dict(current.get("edgePorts", {}))
                for rid, pair in port_edits.items():
                    if documents.get(rid, {}).get("kind") == "linkType":
                        if pair:
                            ports[rid] = pair
                        else:
                            ports.pop(rid, None)
                # The layout is shared across drafts. A link absent from this view
                # may still belong to another open change set.
                if ports.keys() - published_links:
                    retained = set(published_links)
                    for row in db.execute(
                        "SELECT DISTINCT json_extract(op.value, '$.value.rid') "
                        "FROM changesets cs, json_each(cs.document_json, '$.operations') op "
                        "WHERE json_extract(cs.document_json, '$.state') "
                        "NOT IN ('closed','merged') "
                        "AND json_extract(op.value, '$.value.kind') = 'linkType'"
                    ):
                        retained.add(row[0])
                    ports = {rid: pair for rid, pair in ports.items() if rid in retained}
                if ports:
                    data["edgePorts"] = ports
            elif port_edits:
                raise DomainError("SCHEMA_INVALID", "手动端口只适用于类型图")
            result = {"identity": identity, **data}
            # A repeated save must not invalidate another editor's pending move.
            # The first shared write still promotes a legacy actor layout.
            if has_shared_layout and result == current:
                return current
            result["layoutVersion"] = current["layoutVersion"] + 1
            db.execute(
                "INSERT INTO layouts VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET "
                "document_json=excluded.document_json,layout_version=excluded.layout_version,"
                "view_kind=excluded.view_kind",
                (
                    key,
                    "profile",
                    data["viewKind"],
                    canonical_json(result),
                    result["layoutVersion"],
                ),
            )
            self._audit(db, ctx, principal, "layoutSaved", identity)
            return result
