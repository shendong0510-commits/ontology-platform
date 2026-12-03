"""把来源登记、刷新及删除记录保存在本机档案。"""

import json
from typing import Any, Literal
from uuid import uuid4

from pydantic import Field, model_validator

from server.kernel.access.identity import AuthContext, Principal
from server.kernel.base import ServiceBase
from server.kernel.ontology.models import StrictModel
from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.profile_store import current_documents
from server.kernel.storage.values import typed_value

from .binding_checks import BindingInspector
from .materialized_runtime import observe_sources
from .warehouse import checked_file, discover, public_source, registry, save_registry


class SourceInput(StrictModel):
    displayName: str = Field(min_length=1, max_length=200)
    path: str = Field(min_length=1, max_length=4096)


class ReadyInput(StrictModel):
    confirmed: bool
    evidence: str = Field(max_length=4000)

    @model_validator(mode="after")
    def evidence_required(self) -> "ReadyInput":
        if self.confirmed and not self.evidence.strip():
            raise ValueError("本体就绪确认必须说明依据")
        return self


class SemanticsInput(StrictModel):
    layer: Literal["DWD", "ADS", "DIM", "ODS", "unknown"]
    grain: str = Field(max_length=1000)
    stateModel: Literal["current", "history", "event", "aggregate", "mixed", "unknown"]
    candidateKeys: list[str] = Field(max_length=20)
    businessTime: str = Field(max_length=1000)
    owner: str = Field(max_length=200)
    sourceUpdatedAt: str | None = None
    ontologyReady: ReadyInput

    @model_validator(mode="after")
    def timestamp_contract(self) -> "SemanticsInput":
        if self.sourceUpdatedAt is not None:
            typed_value(self.sourceUpdatedAt, {"base": "timestamp", "array": False})
        if len(self.candidateKeys) != len(set(self.candidateKeys)):
            raise ValueError("候选键不得重复")
        if self.ontologyReady.confirmed and (
            not self.grain.strip() or self.stateModel == "unknown"
        ):
            raise ValueError("确认前须明确粒度和当前／历史口径")
        return self


class SourceService(ServiceBase):
    def _source_editor(self, db: Any, ctx: AuthContext) -> Principal:
        principal = self._auth(db, ctx, "assets:read")
        self._auth(db, ctx, "models:propose")
        if principal.role != "operator" or principal.source != "human":
            raise DomainError("FORBIDDEN", "来源配置由有资产权限的本机操作者管理", 403)
        return principal

    def sources(self, ctx: AuthContext) -> dict[str, Any]:
        with self.store.read() as db:
            self._auth(db, ctx, "assets:read")
            items = [public_source(s) for s in registry(db).values()]
            return {"items": items, "total": len(items)}

    def delete_source(self, ctx: AuthContext, identity: str) -> dict[str, Any]:
        from .column_sources import binding_assets

        with self.store.transaction() as db:
            actor = self._source_editor(db, ctx)
            self._auth(db, ctx, "work:delete")
            sources = registry(db)
            if identity not in sources:
                raise DomainError("SOURCE_NOT_FOUND", "来源不存在", 404)
            assets = set(sources[identity]["tables"])
            users = [
                {"bindingRid": doc["rid"], "apiName": doc["apiName"], "assetIds": sorted(used)}
                for doc in current_documents(db).values()
                if doc["kind"] == "binding" and (used := binding_assets(doc) & assets)
            ]
            for row in db.execute(
                "SELECT document_json FROM changesets WHERE "
                "json_extract(document_json,'$.state') NOT IN ('closed','merged')"
            ):
                cs = json.loads(row[0])
                for op in cs["operations"]:
                    binding = op.get("value")
                    if not isinstance(binding, dict) or binding.get("kind") != "binding":
                        continue
                    linked = [binding.get("assetId")]
                    columns = binding.get("columnSources")
                    if isinstance(columns, list):
                        linked.extend(
                            col.get("assetId") for col in columns if isinstance(col, dict)
                        )
                    used = assets.intersection(v for v in linked if isinstance(v, str))
                    if used:
                        users.append(
                            {
                                "bindingRid": binding.get("rid"),
                                "apiName": binding.get("apiName"),
                                "assetIds": sorted(used),
                                "changeSetId": cs["id"],
                            }
                        )
            if users:
                raise DomainError("SOURCE_IN_USE", "请先解除引用此来源的挂接", 409, users)
            del sources[identity]
            save_registry(db, sources)
            self._audit(db, ctx, actor, "sourceDeleted", identity)
            return {"sourceId": identity, "deleted": True}

    def register_source(self, ctx: AuthContext, data: dict[str, Any]) -> dict[str, Any]:
        parsed = SourceInput.model_validate(data)
        with self.store.transaction() as db:
            principal = self._source_editor(db, ctx)
            path = checked_file(parsed.path)
            sources = registry(db)
            if len(sources) >= 5:
                raise DomainError("SOURCE_QUERY_BUDGET", "本机档案最多登记 5 个独立来源", 409)
            if any(s["path"] == str(path) for s in sources.values()):
                raise DomainError("SOURCE_ALREADY_REGISTERED", "该文件已登记，可刷新现有连接", 409)
            source_id = str(uuid4())
            now = timestamp(self.clock)
            source = discover(
                {
                    "sourceId": source_id,
                    "displayName": parsed.displayName,
                    "connectionRef": "local-duckdb:" + source_id,
                    "path": str(path),
                    "createdAt": now,
                    "createdBy": principal.actor_id,
                },
                now,
            )
            sources[source_id] = source
            save_registry(db, sources)
            self._audit(db, ctx, principal, "sourceRegistered", source_id)
            return public_source(source)

    def _discover_registered(self, db: Any, source: dict[str, Any]) -> dict[str, Any]:
        inspector = BindingInspector(current_documents(db), {})
        try:
            observed = discover(source, timestamp(self.clock))
        except DomainError as exc:
            if exc.code == "SOURCE_UNAVAILABLE":
                observe_sources(
                    db,
                    inspector,
                    {
                        "sourceErrors": {
                            asset: {"code": exc.code, "message": exc.message}
                            for asset in source["tables"]
                        }
                    },
                    self.clock,
                )
            raise
        observe_sources(db, inspector, {"tables": observed["tables"]}, self.clock)
        return observed

    def refresh_source(self, ctx: AuthContext, source_id: str) -> dict[str, Any]:
        error: DomainError | None = None
        result = {}
        with self.store.transaction() as db:
            principal = self._source_editor(db, ctx)
            sources = registry(db)
            if source_id not in sources:
                raise DomainError("SOURCE_NOT_FOUND", "来源连接不存在", 404)
            source = sources[source_id]
            try:
                source = self._discover_registered(db, source)
            except DomainError as exc:
                error = exc
                self._audit(db, ctx, principal, "sourceRefreshed", source_id, outcome="rejected")
            else:
                sources[source_id] = source
                save_registry(db, sources)
                self._audit(db, ctx, principal, "sourceRefreshed", source_id)
                result = public_source(source)
        if error:
            raise error
        return result

    def source_semantics(
        self, ctx: AuthContext, asset_id: str, data: dict[str, Any]
    ) -> dict[str, Any]:
        parsed = SemanticsInput.model_validate(data)
        with self.store.transaction() as db:
            principal = self._source_editor(db, ctx)
            sources = registry(db)
            source = next((s for s in sources.values() if asset_id in s["tables"]), None)
            if source is None:
                raise DomainError("ASSET_NOT_FOUND", "独立来源资产不存在", 404)
            try:
                source = self._discover_registered(db, source)
                table = source["tables"][asset_id]
                if not table.get("present", True):
                    raise DomainError("SOURCE_TABLE_MISSING", "来源表已不存在，不能确认其语义", 409)
                if not set(parsed.candidateKeys) <= {c["name"] for c in table["columns"]}:
                    raise DomainError("SCHEMA_INVALID", "候选键必须来自当前发现的列")
            except DomainError as exc:
                # Commit the observation even when it prevents the requested metadata update.
                error = exc
            else:
                table["semantics"] = {
                    **parsed.model_dump(),
                    "ontologyReady": {
                        **parsed.ontologyReady.model_dump(),
                        "confirmedBy": principal.actor_id
                        if parsed.ontologyReady.confirmed
                        else None,
                        "confirmedAt": timestamp(self.clock)
                        if parsed.ontologyReady.confirmed
                        else None,
                    },
                }
                sources[source["sourceId"]] = source
                save_registry(db, sources)
                self._audit(db, ctx, principal, "assetSemanticsUpdated", asset_id)
                from .source_reader import RegisteredSourceReader

                catalog = RegisteredSourceReader(self.store).catalog({asset_id})
                inspector = BindingInspector(current_documents(db), catalog)
                observe_sources(db, inspector, catalog, self.clock, {asset_id})
                table = catalog["tables"][asset_id]
                return {k: v for k, v in table.items() if k != "rows"}
        raise error
