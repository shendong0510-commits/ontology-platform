"""对本体候选执行只读查询，隔离预览索引和游标状态。"""

import sqlite3
from collections import OrderedDict
from copy import deepcopy
from threading import Lock
from typing import Any, Literal
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from server.kernel.access.identity import AuthContext, Principal
from server.kernel.binding.source_reader import RegisteredSourceReader
from server.kernel.objects.aggregation import aggregated_view
from server.kernel.objects.aggregation_groups import grouping_paths
from server.kernel.objects.object_reader import ObjectReader
from server.kernel.objects.query import QueryService
from server.kernel.objects.result_export import ExportSelection
from server.kernel.ontology.candidate import references
from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import fingerprint, snapshot
from server.kernel.storage.profile_store import head_version
from server.kernel.storage.records import _load
from server.kernel.storage.token_records import token_hash

from .exchange import ExchangeService
from .validation import ValidationService

OPERATIONS = ("models:read", "models:validate", "assets:read", "instances:read")
Cursor = tuple[str, str, str, str, str, int, str]
_cursors: OrderedDict[tuple[str, str], Cursor] = OrderedDict()
_cursor_lock = Lock()
MAX_PREVIEW_CURSORS = 2048


class CandidateReader(ObjectReader):
    def __init__(self, *args: Any, preview: dict[str, Any], namespace: str, **kwargs: Any) -> None:
        self.preview = preview
        self.namespace = namespace
        super().__init__(*args, **kwargs)
        self.context["candidatePreview"] = preview
        self.context["dependencyFingerprint"] = fingerprint(
            {"dependencies": self.context["dependencyFingerprint"], "candidate": preview}
        )

    def binding_health(self, binding: dict[str, Any] | None) -> dict[str, Any]:
        if binding is None:
            raise DomainError("OBJECT_TYPE_UNBOUND", "候选对象类型尚未挂接数据", 409)
        report = self.inspector.inspect(binding)
        if report["state"] == "disabled":
            raise DomainError("BINDING_DISABLED", "候选挂接已停用", 409)
        if not report["valid"]:
            raise DomainError(
                "BINDING_INVALID",
                "候选挂接检查失败，请返回改动单修复",
                409,
                [{"bindingRid": binding["rid"], "findings": report["findings"]}],
            )
        return {
            "state": "empty" if report.get("rowCount") == 0 else "healthy",
            "bound": True,
            "checkedAt": self.context["observedAt"],
            "bindingRid": binding["rid"],
            "bindingVersion": binding["version"],
        }

    def output(
        self, name: str, row: dict[str, Any], fields: set[str] | None = None
    ) -> dict[str, Any]:
        result = super().output(name, row, fields)
        url = urlsplit(result["objectRef"]["href"])
        params = dict(parse_qsl(url.query))
        params.update(candidate=self.preview["changeSetId"], revision=str(self.preview["revision"]))
        result["objectRef"]["href"] = urlunsplit(url._replace(query=urlencode(params)))
        return result

    def _cursor_offset(
        self, cursor: str | None, query: dict[str, Any], scope: str
    ) -> tuple[int, str]:
        digest = fingerprint(query)
        if cursor is None:
            return 0, digest
        with _cursor_lock:
            row = _cursors.get((self.namespace, token_hash(cursor)))
        if (
            row is None
            or row[1] != self.principal.token_id
            or row[2] != scope
            or row[3] != digest
            or row[6] <= timestamp(self.clock)
        ):
            raise DomainError("CURSOR_INVALID", "候选游标无效或过期，请从第一页重新读取")
        if row[4] != self.context["dependencyFingerprint"]:
            raise DomainError("CURSOR_STALE", "候选、来源、编辑或授权已变化，请重新读取", 409)
        return row[5], digest

    def save_cursor(self, db: sqlite3.Connection | None = None) -> None:
        if self._pending_cursor is None:
            return
        now = timestamp(self.clock)
        with _cursor_lock:
            for key in [key for key, row in _cursors.items() if row[6] <= now]:
                del _cursors[key]
            _cursors[(self.namespace, self._pending_cursor[0])] = self._pending_cursor
            while len(_cursors) > MAX_PREVIEW_CURSORS:
                _cursors.popitem(last=False)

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
        # Candidate health and results must use the same source observation.
        return super()._page(
            name, rows, query, offset, digest, scope, allow_pushdown=False, export=export
        )


class CandidatePreviewService(ValidationService, ExchangeService):
    def _preview_access(self, db: sqlite3.Connection, ctx: AuthContext) -> Principal:
        principal = self._auth(db, ctx, OPERATIONS[0])
        for operation in OPERATIONS[1:]:
            self._auth(db, ctx, operation)
        return principal

    def _preview_changeset(
        self, db: sqlite3.Connection, identity: str, revision: int
    ) -> dict[str, Any]:
        cs = _load(db, "changesets", identity)
        self._revision(cs, revision)
        if cs["state"] in {"closed", "merged"}:
            raise DomainError("CANDIDATE_CLOSED", "改动单已关闭或合并，请返回当前生效版", 409)
        if cs["base_version"] != head_version(db):
            raise DomainError("CANDIDATE_BASE_STALE", "主线已更新，请先在改动单中对齐版本", 409)
        return cs

    @staticmethod
    def _preview_context(cs: dict[str, Any], candidate_hash: str) -> dict[str, Any]:
        return {
            "changeSetId": cs["id"],
            "revision": cs["revision"],
            "candidateHash": candidate_hash,
            "runtimeMode": "transient",
        }

    def _preview_recheck(
        self, ctx: AuthContext, principal: Principal, identity: str, revision: int
    ) -> None:
        # A separate connection observes revocation and draft/head changes after the read.
        with self.store.read() as fresh:
            if self._preview_access(fresh, ctx) != principal:
                raise DomainError("READ_CONTEXT_STALE", "读取期间授权变化，请重试", 409)
            self._preview_changeset(fresh, identity, revision)

    def candidate_dependents(
        self, ctx: AuthContext, identity: str, revision: int, rid: str
    ) -> dict[str, Any]:
        """列出在这份未保存定义中直接使用目标资源的资源。"""
        with self.store.read() as db:
            self._auth(db, ctx, "models:read")
            cs = self._preview_changeset(db, identity, revision)
            candidate = self._candidate(db, cs)
            if candidate.schema_errors or candidate.conflicts:
                raise DomainError(
                    "VALIDATION_FAILED", "改动单中的定义无效，请先修复后再检查依赖", 422
                )
            docs = candidate.documents
            if rid not in docs:
                raise DomainError("RESOURCE_NOT_FOUND", "候选中没有该资源", 404)
            users = {
                ref["sourceRid"]
                for ref in references(docs)
                if ref["targetRid"] == rid and ref["sourceRid"] != rid
            }
            return {
                "resources": [
                    {k: docs[user][k] for k in ("rid", "kind", "apiName", "displayName")}
                    for user in sorted(users)
                ],
                "readContext": {
                    "profileId": self.store.profile_id,
                    "ontologyVersion": cs["base_version"],
                    "candidatePreview": {"changeSetId": identity, "revision": revision},
                },
            }

    def candidate_preview(self, ctx: AuthContext, identity: str, revision: int) -> dict[str, Any]:
        with self.store.read() as db:
            db.execute("PRAGMA query_only=ON")
            principal = self._preview_access(db, ctx)
            cs = self._preview_changeset(db, identity, revision)
            check = self._check_context(db, cs)
            report = self._report_data(cs, check)
            result = {
                "changeSetId": identity,
                "revision": revision,
                "summary": cs["summary"],
                "resources": snapshot(check.candidate.documents),
                "validation": report,
                "readContext": {
                    "profileId": self.store.profile_id,
                    "ontologyVersion": cs["base_version"],
                    "observedAt": report["createdAt"],
                    "candidatePreview": self._preview_context(cs, check.candidate.candidate_hash),
                },
            }
            self._preview_recheck(ctx, principal, identity, revision)
            return result

    def candidate_instances(
        self,
        ctx: AuthContext,
        identity: str,
        revision: int,
        name: str,
        query: dict[str, Any],
        *,
        kind: Literal["search", "one", "links", "neighbors", "aggregate"],
        key: str | None = None,
        side: str | None = None,
        depth: int = 1,
    ) -> dict[str, Any]:
        with self.store.read() as db:
            db.execute("PRAGMA query_only=ON")
            principal = self._preview_access(db, ctx)
            cs = self._preview_changeset(db, identity, revision)
            check = self._check_context(db, cs, load_data=False)
            report = self._report_data(cs, check)
            if not report["valid"]:
                raise DomainError(
                    "CANDIDATE_INVALID",
                    "候选定义存在阻断项，请返回改动单修复",
                    409,
                    [row for row in report["ledger"] if row["status"] == "failed"],
                )
            runtime = deepcopy(check.candidate.documents)
            for doc in runtime.values():
                if doc["kind"] == "binding":
                    doc["readMode"] = "virtual"
            read = CandidateReader(
                db,
                principal,
                runtime,
                RegisteredSourceReader(self.store),
                clock=self.clock,
                profile_id=self.store.profile_id,
                name=name,
                relation_paths=grouping_paths(name, query) if kind == "aggregate" else (),
                relation_side=side,
                neighbor_depth=depth if kind == "neighbors" else None,
                query_filter=query.get("filter"),
                preview=self._preview_context(cs, check.candidate.candidate_hash),
                namespace=str(self.store.ontology_path.resolve()),
            )
            if kind == "aggregate":
                result = aggregated_view(read, name, query)
            elif kind == "neighbors":
                assert key is not None
                result = QueryService._neighbors(read, name, key, depth, 30)
            elif kind == "one":
                assert key is not None
                result = read.get(key, query.get("select"))
            else:
                data = dict(query)
                result = read.search(data, data.pop("cursor", None), key=key, side=side)
            read.verify_snapshot()
            self._preview_recheck(ctx, principal, identity, revision)
            read.save_cursor()
            return result
