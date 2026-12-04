"""准备有界对象索引，并在单一事务中发布它。"""

import json
import sqlite3
from dataclasses import dataclass, field, replace
from datetime import timedelta
from pathlib import Path
from time import monotonic
from typing import Any
from uuid import uuid4

from server.kernel.access.identity import AuthContext, Principal
from server.kernel.base import ServiceBase
from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json, fingerprint
from server.kernel.storage.profile_store import current_documents, head_version

from .binding_checks import BindingInspector, asset_version, is_materialized, target_binding
from .column_sources import binding_assets
from .index_retention import prune
from .materialized_delta import MemberDelta, compare_member, write_records
from .materialized_storage import (
    ReadModelAttempt,
    ReadModelState,
    UnavailablePublication,
    contracts_current,
    current_head,
    definition_versions,
    encode_value,
    ensure_storage,
    interrupted,
    invalidate_member,
    invalidation,
    publication_matches,
    read_model_state,
    record_failure,
    release_attempt,
    reservation,
    reserve_attempt,
)
from .search_index import build_index
from .source_reader import RegisteredSourceReader, SourceSnapshot
from .warehouse import registry

MAX_MEMBERS = 128
MAX_ROWS = 512_000
MAX_BYTES = 128 * 1024 * 1024
PREPARE_SECONDS = 90
ATTEMPT_SECONDS = 180


class _SourceFenceChanged(DomainError):
    def __init__(self) -> None:
        super().__init__("READ_MODEL_SOURCE_CHANGED", "发布期间来源状态已变化，请重新核对", 409)


@dataclass
class _Budget:
    deadline: float
    rows: int = 0
    size: int = 0

    def account(self, *values: str) -> None:
        self.rows += 1
        self.size += sum(len(value.encode("utf-8")) for value in values)
        self.check()

    def check(self) -> None:
        if self.rows > MAX_ROWS or self.size > MAX_BYTES or monotonic() > self.deadline:
            raise DomainError(
                "READ_MODEL_BUDGET",
                "构建超出本机预算，请缩小挂接范围或来源规模",
                409,
            )

    def table(self, table: dict[str, Any]) -> None:
        self.size += len(encode_value(table["columns"]).encode("utf-8"))
        self.check()
        for row in table["rows"]:
            # The adapter already validated and normalized the JSON value.
            self.account(json.dumps(row, ensure_ascii=False, separators=(",", ":")))


@dataclass(frozen=True)
class BuildPlan:
    target: str
    root: str
    ontology_version: int
    inspector: BindingInspector
    bindings: dict[str, dict[str, Any]]
    definitions: dict[str, dict[str, int]]
    heads: dict[str, str | None]
    assets: set[str]
    attempt: ReadModelAttempt | None = None
    invalidations: dict[str, int] | None = None
    registered_source: bool = False
    started: float = field(default_factory=monotonic)


@dataclass(frozen=True)
class CandidateMember:
    objects: list[tuple[str, str]]
    origins: list[tuple[str, str]]
    pairs: list[tuple[str, str]]
    assets: list[dict[str, Any]]
    as_of: str | None


@dataclass(frozen=True)
class ReadModelCandidate:
    members: dict[str, CandidateMember]
    source_version: str
    source_fence: str
    source_observed_at: str
    deltas: dict[str, MemberDelta]
    incremental: bool


def _target(inspector: BindingInspector, target: str) -> dict[str, Any]:
    doc = inspector.by_name.get(target)
    if doc is None or doc["kind"] not in {"objectType", "linkType"}:
        raise DomainError("RESOURCE_NOT_FOUND", "对象或链接类型不存在", 404)
    binding = target_binding(
        inspector.documents, target, "object" if doc["kind"] == "objectType" else "link"
    )
    if not is_materialized(binding):
        raise DomainError("READ_MODEL_NOT_CONFIGURED", "请先合并并启用物化挂接", 409)
    assert binding is not None
    return binding


def _component(
    inspector: BindingInspector, root: dict[str, Any], source_of: dict[str, str]
) -> dict[str, dict[str, Any]]:
    # 外键两端须一起发布。同一登记文件里的独立表（如截面时钟）也须一起发布。
    by_source: dict[str, list[dict[str, Any]]] = {}
    visited_sources: set[str] = set()
    links_by_end: dict[str, list[dict[str, Any]]] = {}
    for binding in inspector.bindings.values():
        if not is_materialized(binding):
            continue
        for source in {source_of[a] for a in binding_assets(binding) if a in source_of}:
            by_source.setdefault(source, []).append(binding)
        if binding["bindingKind"] == "link":
            link = inspector.by_name[binding["target"]]
            for name in {link["source"], link["target"]}:
                links_by_end.setdefault(name, []).append(binding)
    selected: dict[str, dict[str, Any]] = {}
    pending = [root]
    while pending:
        binding = pending.pop()
        rid = binding["rid"]
        if rid in selected:
            continue
        selected[rid] = binding
        if len(selected) > MAX_MEMBERS:
            raise DomainError(
                "READ_MODEL_BUDGET",
                f"同一来源及关联端点一次最多发布 {MAX_MEMBERS} 份物化挂接，请调整来源或挂接",
                409,
            )
        for asset in binding_assets(binding):
            registered = source_of.get(asset)
            if registered is not None and registered not in visited_sources:
                visited_sources.add(registered)
                pending.extend(by_source[registered])
        findings = inspector.structure_findings(binding)
        if findings:
            raise DomainError("READ_MODEL_NOT_CONFIGURED", findings[0]["message"], 409, findings)
        if binding["bindingKind"] == "object":
            pending.extend(links_by_end.get(binding["target"], ()))
        else:
            pending.extend(
                doc
                for doc in inspector.dependency_documents(binding).values()
                if doc["kind"] == "binding" and doc["bindingKind"] == "object"
            )
    return selected


def _plan(db: sqlite3.Connection, target: str) -> BuildPlan:
    inspector = BindingInspector(current_documents(db), {})
    root = _target(inspector, target)
    source_of = {a: s for s, item in registry(db).items() for a in item["tables"]}
    bindings = _component(inspector, root, source_of)
    assets = {a for b in bindings.values() for a in inspector.asset_ids(b)}
    return BuildPlan(
        target,
        root["rid"],
        head_version(db),
        inspector,
        bindings,
        {rid: definition_versions(inspector, binding) for rid, binding in bindings.items()},
        {rid: current_head(db, rid) for rid in bindings},
        assets,
        registered_source=bool(assets.intersection(source_of)),
    )


def _unchanged_version(
    db: sqlite3.Connection, plan: BuildPlan, candidate: ReadModelCandidate
) -> str | None:
    # COMMENT 等目录变化也会更新文件时间。仅在完整复核了同批所有内容和定义后，
    # 才能更新观察标记并沿用索引，避免打断仍引用该版对象的批准。
    if (
        not plan.registered_source
        or not candidate.incremental
        or len(set(plan.heads.values())) != 1
    ):
        return None
    if any((plan.invalidations or {}).values()) or any(
        d.added or d.modified or d.deleted for d in candidate.deltas.values()
    ):
        return None
    prior = plan.heads[plan.root]
    same = db.execute(
        "SELECT 1 FROM read_model_versions v JOIN read_model_sync s USING(version) "
        "WHERE v.version=? AND s.binding_rid=? AND v.source_version=? AND s.source_fence!=?",
        (prior, plan.root, candidate.source_version, candidate.source_fence),
    ).fetchone()
    return prior if same else None


def _write_version(
    db: sqlite3.Connection, plan: BuildPlan, candidate: ReadModelCandidate, built_at: str
) -> str:
    version = uuid4().hex
    db.execute(
        "INSERT INTO read_model_versions VALUES (?,?,?,?,?)",
        (
            version,
            plan.ontology_version,
            built_at,
            candidate.source_observed_at,
            candidate.source_version,
        ),
    )
    for rid, member in candidate.members.items():
        db.execute(
            "INSERT INTO read_model_members VALUES (?,?,?,?,?,?)",
            (
                version,
                rid,
                len(member.objects) + len(member.pairs),
                canonical_json(plan.definitions[rid]),
                canonical_json(member.assets),
                member.as_of,
            ),
        )
        delta = candidate.deltas[rid]
        inc = candidate.incremental
        write_records(db, version, rid, member, delta, inc)
        binding = plan.bindings[rid]
        if binding["bindingKind"] == "object":
            build_index(
                db,
                plan.inspector.by_name[binding["target"]],
                version,
                (json.loads(values) for _, values in member.objects),
            )
        db.execute(
            "INSERT INTO read_model_sync VALUES (?,?,?,?,?,?,?,?,?,?)",
            (
                version,
                rid,
                delta.lineage if inc else version,
                delta.generation if inc else 0,
                "incremental" if inc else "full",
                delta.added,
                delta.modified,
                delta.deleted,
                0,
                candidate.source_fence,
            ),
        )
        db.execute(
            "INSERT INTO read_model_heads VALUES (?,?) ON CONFLICT(binding_rid) "
            "DO UPDATE SET version=excluded.version",
            (rid, version),
        )
    return version


def _file_mark(path: Path, *, wal: bool = False) -> list[str] | None:
    try:
        stat = path.stat()
    except OSError:
        return None
    if wal and stat.st_size == 0:
        return None
    # Timestamps have nanosecond precision and exceed JSON's safe integer range.
    return [
        str(value)
        for value in (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
    ]


def _published_asset(catalog: dict[str, Any], asset: str, observed_at: str) -> dict[str, Any]:
    table = catalog["tables"][asset]
    as_of = table.get("asOf", catalog.get("localAsOf", catalog.get("asOf")))
    return {
        **asset_version(table),
        "observation": {
            "asOf": as_of,
            "observedAt": table.get("observedAt") or observed_at,
            **({"sourceKind": table["sourceKind"]} if "sourceKind" in table else {}),
        },
    }


def _content_version(snapshot: SourceSnapshot) -> str:
    return fingerprint(
        {
            "assets": snapshot.assets,
            "localAsOf": snapshot.catalog.get("localAsOf", snapshot.catalog.get("asOf")),
        }
    )


class MaterializationService(ServiceBase):
    def _build_principal(self, db: sqlite3.Connection, ctx: AuthContext) -> Principal:
        principal = self._auth(db, ctx, "models:validate")
        if principal.source != "human" or "assets:read" not in principal.operations:
            raise DomainError("OPERATION_FORBIDDEN", "构建需要本机人工校验和资产读取权限", 403)
        return principal

    def status(self, ctx: AuthContext, target: str) -> tuple[dict[str, Any], int]:
        with self.store.read() as db:
            principal = self._auth(db, ctx, "models:read")
            inspector = BindingInspector(current_documents(db), {})
            binding = _target(inspector, target)
            state = read_model_state(db, inspector, binding, timestamp(self.clock))
            return self._result(
                target, state, head_version(db), show_reason="assets:read" in principal.operations
            )

    @staticmethod
    def _result(
        target: str, state: ReadModelState, ontology_version: int, *, show_reason: bool = True
    ) -> tuple[dict[str, Any], int]:
        return {"target": target, **state.public(show_reason=show_reason)}, ontology_version

    def build(self, ctx: AuthContext, target: str) -> tuple[dict[str, Any], int]:
        return self._run(ctx, target, refresh=False)

    def refresh(self, ctx: AuthContext, target: str) -> tuple[dict[str, Any], int]:
        return self._run(ctx, target, refresh=True)

    def _run(self, ctx: AuthContext, target: str, *, refresh: bool) -> tuple[dict[str, Any], int]:
        with self.store.transaction() as db:
            principal = self._build_principal(db, ctx)
            plan = _plan(db, target)
            now = timestamp(self.clock)
            existing = {
                rid: read_model_state(db, plan.inspector, binding, now)
                for rid, binding in plan.bindings.items()
            }
            if refresh and not plan.heads[plan.root]:
                raise DomainError("READ_MODEL_UNBUILT", "请先完成此挂接的首次构建", 409)
            versions = {
                state.member.version if state.member else None for state in existing.values()
            }
            if not refresh and len(versions) == 1 and None not in versions:
                return self._result(target, existing[plan.root], plan.ontology_version)
            ensure_storage(db)
            self._collect_expired(db, plan, now)
            attempt = ReadModelAttempt(
                uuid4().hex,
                "refresh" if refresh else "build",
                now,
                timestamp(lambda: self.clock() + timedelta(seconds=ATTEMPT_SECONDS)),
            )
            reserve_attempt(db, attempt, plan.definitions, plan.heads)
            plan = replace(plan, attempt=attempt, invalidations=self._invalidation_marks(db, plan))
            self._audit(
                db,
                ctx,
                principal,
                "readModelAttemptStarted",
                plan.root,
                digest=attempt.id,
                version=plan.ontology_version,
            )
        try:
            candidate = self.prepare_candidate(plan)
            if self._fault_injector:
                self._fault_injector("read_model_candidate_prepared")
            return self.publish_candidate(ctx, principal, plan, candidate)
        except DomainError as exc:
            refusal = self._record_failure(ctx, principal, plan, exc)
            if refusal is exc:
                raise
            raise refusal from exc
        except (sqlite3.Error, OSError, RuntimeError) as exc:
            error = DomainError("READ_MODEL_WRITE_FAILED", "索引未完成，请重新索引", 409)
            raise self._record_failure(ctx, principal, plan, error) from exc

    def _collect_expired(self, db: sqlite3.Connection, plan: BuildPlan, now: str) -> None:
        for rid in plan.bindings:
            lease = reservation(db, rid)
            if lease is None:
                continue
            if lease["deadline"] > now:
                raise DomainError("READ_MODEL_BUSY", "相关挂接已有构建或刷新进行中", 409)
            # Reclaim the entire expired reservation. Earlier failures cannot affect new heads.
            for item in db.execute(
                "SELECT * FROM read_model_attempts WHERE attempt_id=?", (lease["attempt_id"],)
            ).fetchall():
                member_rid = item["binding_rid"]
                binding = plan.inspector.bindings.get(member_rid)
                definitions = json.loads(item["definitions_json"])
                expected = item["expected_version"]
                if (
                    not is_materialized(binding)
                    or binding is None
                    or (
                        current_head(db, member_rid) != expected
                        or not contracts_current(db, plan.inspector, binding, definitions)
                    )
                ):
                    continue
                failure = interrupted(item)
                record_failure(db, member_rid, definitions, failure)
                if (
                    expected is not None
                    and not plan.registered_source
                    and not invalidation(db, member_rid, expected)
                    and publication_matches(db, plan.inspector, binding, expected)
                ):
                    invalidate_member(db, member_rid, expected, failure)
            release_attempt(db, lease["attempt_id"])

    @staticmethod
    def _invalidation_marks(db: sqlite3.Connection, plan: BuildPlan) -> dict[str, int]:
        return {
            rid: mark.generation if (mark := invalidation(db, rid, version)) else 0
            for rid, version in plan.heads.items()
        }

    def _source_fence(self, db: sqlite3.Connection, asset_ids: set[str]) -> str:
        from .uploaded_assets import uploaded_tables

        uploaded = uploaded_tables(db, asset_ids)
        selected: dict[str, Any] = {}
        if uploaded:
            selected["uploadedFiles"] = {key: asset_version(t) for key, t in uploaded.items()}
        external_ids: set[str] = set(uploaded)
        for identity, source in registry(db).items():
            tables = {
                identity: {
                    "locator": item["locator"],
                    "present": item.get("present", True),
                    "sourceUpdatedAt": item.get("semantics", {}).get("sourceUpdatedAt"),
                }
                for identity, item in source["tables"].items()
                if identity in asset_ids
            }
            if tables:
                path = Path(source["path"])
                file_mark = _file_mark(path)
                if file_mark is None:
                    raise DomainError(
                        "SOURCE_UNAVAILABLE", "登记的本机来源不可用，请检查文件位置", 409
                    )
                selected[identity] = {
                    "path": str(path),
                    "file": file_mark,
                    "wal": _file_mark(path.with_suffix(path.suffix + ".wal"), wal=True),
                    "tables": tables,
                }
                external_ids.update(tables)
        if asset_ids - external_ids:
            path = self.store.assets_path
            selected["local"] = {
                "file": _file_mark(path),
                "wal": _file_mark(path.with_suffix(path.suffix + "-wal"), wal=True),
            }
        return fingerprint(selected, metadata_aliases=False)

    def prepare_candidate(self, plan: BuildPlan) -> ReadModelCandidate:
        deadline = monotonic() + PREPARE_SECONDS
        with self.store.read() as db:
            fence = self._source_fence(db, plan.assets)
        snapshot = RegisteredSourceReader(self.store).snapshot(
            plan.assets, allow_uninitialized=True, account_table=_Budget(deadline).table
        )
        source_observed_at = timestamp(self.clock)
        inspector = BindingInspector(plan.inspector.documents, snapshot.catalog)
        budget = _Budget(deadline)
        members = {}
        for rid, binding in plan.bindings.items():
            report = inspector.inspect(binding)
            if not report["valid"]:
                finding = next(item for item in report["findings"] if item["severity"] == "Error")
                raise DomainError(finding["ruleId"], finding["message"], 409)
            objects = []
            origins = []
            pairs = []
            if binding["bindingKind"] == "object":
                key = inspector.by_name[binding["target"]]["primaryKey"]
                for row in inspector.projected[rid]:
                    encoded = (encode_value(row[key]), encode_value(row, preserve_text=True))
                    winners = inspector.origins[rid].get(row[key])
                    origin = (
                        encode_value({k: list(v) for k, v in winners.items()}) if winners else ""
                    )
                    budget.account(*encoded, origin)
                    objects.append(encoded)
                    if origin:
                        origins.append((encoded[0], origin))
            else:
                for left, right in inspector.pairs[rid]:
                    encoded = (encode_value(left), encode_value(right))
                    budget.account(*encoded)
                    pairs.append(encoded)
            assets = [
                _published_asset(snapshot.catalog, asset, source_observed_at)
                for asset in sorted(inspector.asset_ids(binding))
            ]
            times = {asset["observation"]["asOf"] for asset in assets}
            composed = any(
                doc.get("columnSources") for doc in inspector.dependency_documents(binding).values()
            )
            as_of = times.pop() if len(times) == 1 and not composed else None
            members[rid] = CandidateMember(objects, origins, pairs, assets, as_of)
        # The second content observation runs outside the write transaction.
        source_version = _content_version(snapshot)
        del inspector, snapshot
        fresh = RegisteredSourceReader(self.store).snapshot(
            plan.assets, allow_uninitialized=True, account_table=_Budget(deadline).table
        )
        if _content_version(fresh) != source_version:
            raise DomainError(
                "READ_MODEL_SOURCE_CHANGED", "构建期间来源内容已变化，请重新读取", 409
            )
        with self.store.read() as db:
            deltas = {
                rid: compare_member(db, plan, rid, member, source_observed_at)
                for rid, member in members.items()
            }
        changes = sum(d.added + d.modified + d.deleted for d in deltas.values())
        incremental = all(d.compatible for d in deltas.values()) and (
            changes * 5 <= sum(d.identities for d in deltas.values()) * 4
        )
        budget.check()
        return ReadModelCandidate(
            members, source_version, fence, source_observed_at, deltas, incremental
        )

    def _current_plan(self, db: sqlite3.Connection, plan: BuildPlan) -> BuildPlan:
        try:
            current = _plan(db, plan.target)
        except DomainError as exc:
            if exc.code == "PROFILE_FORMAT_UNSUPPORTED":
                raise
            raise DomainError("READ_MODEL_BUILD_STALE", "挂接配置已变化，请重新构建", 409) from exc
        if current.heads != plan.heads or any(
            not contracts_current(db, current.inspector, binding, plan.definitions[rid])
            for rid, binding in current.bindings.items()
        ):
            raise DomainError(
                "READ_MODEL_BUILD_STALE", "挂接或已发布版本已变化，请重新读取状态", 409
            )
        return current

    def publish_candidate(
        self, ctx: AuthContext, principal: Principal, plan: BuildPlan, candidate: ReadModelCandidate
    ) -> tuple[dict[str, Any], int]:
        with self.store.transaction() as db:
            if self._build_principal(db, ctx) != principal:
                raise DomainError("OPERATION_FORBIDDEN", "构建期间授权已变化", 403)
            current = self._current_plan(db, plan)
            assert plan.attempt is not None
            if (
                not self._owns_attempt(db, plan)
                or self._invalidation_marks(db, plan) != plan.invalidations
            ):
                raise DomainError("READ_MODEL_BUILD_STALE", "构建期间读模型状态已变化", 409)
            if timestamp(self.clock) >= plan.attempt.deadline:
                raise DomainError("READ_MODEL_REFRESH_INTERRUPTED", "构建未在本机期限内完成", 409)
            # Only the source projection is replaced. Readers overlay edit history from the
            # same ontology transaction, including edits committed after candidate preparation.
            if self._source_fence(db, plan.assets) != candidate.source_fence:
                raise _SourceFenceChanged()
            retained = _unchanged_version(db, plan, candidate)
            if retained is None:
                version = _write_version(db, plan, candidate, timestamp(self.clock))
            else:
                version = retained
                db.executemany(
                    "UPDATE read_model_sync SET source_fence=? WHERE version=? AND binding_rid=?",
                    ((candidate.source_fence, version, rid) for rid in plan.bindings),
                )
            db.executemany(
                "DELETE FROM read_model_failures WHERE binding_rid=?",
                ((rid,) for rid in plan.bindings),
            )
            if self._source_fence(db, plan.assets) != candidate.source_fence:
                raise _SourceFenceChanged()
            reclaimed = prune(db, self.clock)
            if reclaimed["versions"]:
                self._audit(
                    db,
                    ctx,
                    principal,
                    "readModelHistoryPruned",
                    plan.root,
                    outcome=canonical_json(reclaimed),
                    version=current.ontology_version,
                )
            elapsed = round((monotonic() - plan.started) * 1000)
            finished_at = timestamp(self.clock)
            if finished_at >= plan.attempt.deadline:
                raise DomainError("READ_MODEL_REFRESH_INTERRUPTED", "发布未在本机期限内完成", 409)
            if retained is None:
                db.execute(
                    "UPDATE read_model_versions SET built_at=? WHERE version=?",
                    (finished_at, version),
                )
                db.execute(
                    "UPDATE read_model_sync SET duration_ms=? WHERE version=?", (elapsed, version)
                )
            release_attempt(db, plan.attempt.id)
            self._audit(
                db,
                ctx,
                principal,
                "readModelSourceChecked"
                if retained is not None
                else (
                    "readModelRefreshed" if plan.attempt.kind == "refresh" else "readModelPublished"
                ),
                plan.root,
                digest=candidate.source_version,
                version=current.ontology_version,
            )
            self._build_principal(db, ctx)
            state = read_model_state(
                db, current.inspector, current.bindings[plan.root], timestamp(self.clock)
            )
            result, ontology = self._result(plan.target, state, current.ontology_version)
            result.update(
                method="incremental" if candidate.incremental else "full",
                durationMs=elapsed,
                changes={
                    "added": sum(d.added for d in candidate.deltas.values()),
                    "modified": sum(d.modified for d in candidate.deltas.values()),
                    "deleted": sum(d.deleted for d in candidate.deltas.values()),
                },
            )
            return result, ontology

    @staticmethod
    def _owns_attempt(db: sqlite3.Connection, plan: BuildPlan) -> bool:
        assert plan.attempt is not None
        return all(
            (row := reservation(db, rid)) is not None and row["attempt_id"] == plan.attempt.id
            for rid in plan.bindings
        )

    def _record_failure(
        self, ctx: AuthContext, principal: Principal, plan: BuildPlan, error: DomainError
    ) -> DomainError:
        assert plan.attempt is not None
        refresh = plan.attempt.kind == "refresh"
        stale = DomainError(
            "READ_MODEL_REFRESH_STALE" if refresh else "READ_MODEL_BUILD_STALE",
            "挂接、来源或已发布版本已变化，请重新读取状态",
            409,
        )
        with self.store.transaction() as db:
            owns_attempt = self._owns_attempt(db, plan)
            if owns_attempt:
                release_attempt(db, plan.attempt.id)
            try:
                if self._build_principal(db, ctx) != principal:
                    raise DomainError("OPERATION_FORBIDDEN", "构建期间授权已变化", 403)
            except DomainError as auth_error:
                return auth_error
            if error.code in {"OPERATION_FORBIDDEN", "TOKEN_INVALID"}:
                return error
            if not owns_attempt or error.code == "READ_MODEL_BUILD_STALE":
                return stale
            if not refresh and isinstance(error, _SourceFenceChanged):
                return stale
            try:
                current = self._current_plan(db, plan)
            except DomainError as exc:
                if exc.code == "READ_MODEL_BUILD_STALE":
                    return stale
                raise
            # A fresh observation made during preparation wins over that preparation's outcome.
            if self._invalidation_marks(db, plan) != plan.invalidations:
                return stale
            code = "READ_MODEL_REFRESH_FAILED" if refresh else "READ_MODEL_BUILD_FAILED"
            if error.code == "READ_MODEL_REFRESH_INTERRUPTED":
                code = error.code
            elif refresh and error.code in {"SOURCE_UNAVAILABLE", "SOURCE_TABLE_MISSING"}:
                code = "READ_MODEL_SOURCE_UNAVAILABLE"
            elif refresh and error.code == "READ_MODEL_SOURCE_CHANGED":
                code = error.code
            failure = UnavailablePublication(
                code, error.code, error.message, timestamp(self.clock), plan.attempt.id
            )
            for rid, definitions in plan.definitions.items():
                record_failure(db, rid, definitions, failure)
                expected = plan.heads[rid]
                if (
                    expected is not None
                    and not plan.registered_source
                    and error.code != "READ_MODEL_WRITE_FAILED"
                    and (refresh or rid == plan.root)
                    and publication_matches(db, current.inspector, current.bindings[rid], expected)
                ):
                    invalidate_member(db, rid, expected, failure)
            self._audit(
                db,
                ctx,
                principal,
                "readModelRefreshRejected" if refresh else "readModelBuildRejected",
                plan.root,
                outcome="rejected",
                version=current.ontology_version,
            )
            binding = current.bindings[plan.root]
            status = read_model_state(db, current.inspector, binding, timestamp(self.clock))
            receipt = {
                "cause": error.code,
                "bindingVersion": binding["version"],
                "readModel": status.public(show_reason=True),
            }
        # The caller lost its candidate. Current readers must also see the source invalidation.
        request_code = stale.code if isinstance(error, _SourceFenceChanged) else failure.code
        return DomainError(request_code, error.message, 409, [receipt, *error.details])
