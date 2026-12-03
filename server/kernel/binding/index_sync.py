"""管理档案的自动索引设置，观察来源文件，并汇总对象与关系的同步状态。"""

import json
import logging
import sqlite3
from contextvars import copy_context
from datetime import UTC, datetime, timedelta
from threading import Event, Thread
from typing import Any

from server.kernel.access.identity import AuthContext, Principal
from server.kernel.storage.clock import Clock, timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json
from server.kernel.storage.profile_store import ProfileManager, current_documents

from .binding_checks import BindingInspector, is_materialized, target_binding
from .materialization import BuildPlan, MaterializationService, _plan
from .materialized_storage import FORMAT, _storage_format, read_model_state

SETTINGS_KEY = "indexSyncSettings.1"
DEFAULTS = {"enabled": False, "intervalSeconds": 60, "paused": False}
STATES = {
    "ready",
    "behind",
    "unbuilt",
    "failed",
    "stale",
    "refreshing",
    "unavailable",
    "interrupted",
    "unconfigured",
    "virtual",
    "editOnly",
    "objectBacked",
}
type Doc = dict[str, Any]


def settings(db: sqlite3.Connection) -> Doc:
    row = db.execute("SELECT value FROM profile_meta WHERE key=?", (SETTINGS_KEY,)).fetchone()
    return json.loads(row[0]) if row else dict(DEFAULTS)


def _schedule(db: sqlite3.Connection) -> dict[str, sqlite3.Row]:
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='index_schedule'").fetchone():
        return {}
    return {r["component"]: r for r in db.execute("SELECT * FROM index_schedule")}


def _backoff(interval: int, failures: int) -> int:
    return min(interval * (1 << min(failures, 6)), max(interval, 3600))


def _next_at(clock: Clock, delay: int) -> str:
    start = clock().astimezone(UTC)
    latest = datetime.max.replace(tzinfo=UTC)
    if delay > (latest - start) // timedelta(seconds=1):
        return timestamp(lambda: latest)
    return timestamp(lambda: start + timedelta(seconds=delay))


def _active(config: Doc) -> bool:
    return bool(config["enabled"] and not config["paused"])


class IndexSync(MaterializationService):
    def configuration(self, ctx: AuthContext) -> Doc:
        with self.store.read() as db:
            self._human_operator(db, ctx, "profiles:configure")
            return settings(db)

    def configure(self, ctx: AuthContext, config: Doc) -> Doc:
        with self.store.transaction() as db:
            actor = self._human_operator(db, ctx, "profiles:configure")
            if (
                set(config) != DEFAULTS.keys()
                or type(config["enabled"]) is not bool
                or type(config["paused"]) is not bool
                or type(config["intervalSeconds"]) is not int
                or config["intervalSeconds"] < 30
            ):
                raise DomainError("SCHEMA_INVALID", "索引间隔须为至少 30 秒的整数，开关须为布尔值")
            db.execute(
                "CREATE TABLE IF NOT EXISTS index_schedule (component TEXT PRIMARY KEY,"
                "observed_at TEXT NOT NULL, source_version TEXT, changed_at TEXT, next_at TEXT,"
                "failures INTEGER NOT NULL, error_code TEXT, error_message TEXT)"
            )
            if config != settings(db):
                db.execute("UPDATE index_schedule SET next_at=NULL")
                db.execute(
                    "INSERT OR REPLACE INTO profile_meta VALUES (?,?)",
                    (SETTINGS_KEY, canonical_json(config)),
                )
                self._audit(
                    db,
                    ctx,
                    actor,
                    "indexSettingsChanged",
                    self.store.profile_id,
                    outcome=canonical_json(config),
                )
            return config

    def statuses(self, ctx: AuthContext, size: int, cursor: str | None, state: str | None) -> Doc:
        if state and state not in STATES:
            raise DomainError("SCHEMA_INVALID", "未知索引状态")
        with self.store.read() as db:
            self._auth(db, ctx, "assets:read")
            docs = current_documents(db)
            inspector = BindingInspector(docs, {})
            config, scheduled = settings(db), _schedule(db)
            now = timestamp(self.clock)
            items = []
            component: dict[str, tuple[str | None, sqlite3.Row | None, str | None]] = {}
            for doc in sorted(docs.values(), key=lambda d: d["apiName"]):
                kind = doc["kind"]
                if kind not in {"objectType", "linkType"}:
                    continue
                name = doc["apiName"]
                binding = target_binding(docs, name, "object" if kind == "objectType" else "link")
                status = (
                    "objectBacked"
                    if doc.get("objectBacking")
                    else "editOnly"
                    if doc.get("editOnly")
                    else "virtual"
                    if binding and binding["enabled"]
                    else "unconfigured"
                )
                item: Doc = dict(target=name, kind=kind, state=status)
                if binding is not None and is_materialized(binding):
                    rid = binding["rid"]
                    if rid not in component:
                        try:
                            plan = _plan(db, name)
                            job = scheduled.get(min(plan.bindings))
                            try:
                                version = self._source_fence(db, plan.assets)
                                problem = None
                            except DomainError as exc:
                                version, problem = None, exc.message
                            for binding_id in plan.bindings:
                                component[binding_id] = version, job, problem
                        except DomainError as exc:
                            component[rid] = None, scheduled.get(rid), exc.message
                    version, job, problem = component[rid]
                    current = read_model_state(db, inspector, binding, now)
                    member = current.last_success
                    stats = None
                    if member and _storage_format(db) == FORMAT:
                        stats = db.execute(
                            "SELECT * FROM read_model_sync WHERE version=? AND binding_rid=?",
                            (member.version, rid),
                        ).fetchone()
                    behind = stats and version and version != stats["source_fence"]
                    error: Doc | None = None
                    indexed = member.built_at if member else None
                    if problem is not None:
                        error = {"code": "INDEX_SOURCE_UNAVAILABLE", "message": problem}
                    elif (
                        job and job["error_code"] and (not indexed or job["observed_at"] > indexed)
                    ):
                        error = {"code": job["error_code"], "message": job["error_message"]}
                    elif current.failed_at:
                        error = {
                            "code": current.failure_code or current.code,
                            "message": current.message,
                        }
                    if error is None and _storage_format(db) == FORMAT:
                        failure = db.execute(
                            "SELECT code,message FROM read_model_failures WHERE binding_rid=?",
                            (rid,),
                        ).fetchone()
                        if failure:
                            error = {"code": failure["code"], "message": failure["message"]}
                    lag = None
                    if indexed:
                        lag = 0
                        if behind or problem:
                            since = (
                                job["changed_at"]
                                if job and job["source_version"] == version
                                else None
                            )
                            lag = max(
                                0,
                                int(
                                    (
                                        datetime.fromisoformat(now)
                                        - datetime.fromisoformat(max(indexed, since or indexed))
                                    ).total_seconds()
                                ),
                            )
                    item.update(
                        state="unavailable"
                        if problem
                        else "failed"
                        if error and current.state == "ready"
                        else "behind"
                        if behind and current.state == "ready"
                        else current.state,
                        sourceObservedAt=now,
                        sourceVersion=version,
                        indexedSourceVersion=stats["source_fence"] if stats else None,
                        indexVersion=member.version if member else None,
                        indexedAt=indexed,
                        rowCount=member.row_count if member else None,
                        durationMs=stats["duration_ms"] if stats else None,
                        method=stats["method"] if stats else None,
                        changes={k: stats[k] for k in ("added", "modified", "deleted")}
                        if stats
                        else None,
                        lagSeconds=lag,
                        nextScheduledAt=(job["next_at"] if job and job["next_at"] else now)
                        if _active(config)
                        else None,
                        lastError=error,
                    )
                elif binding and status == "virtual":
                    item["sourceObservedAt"] = now
                    try:
                        item["sourceVersion"] = self._source_fence(db, inspector.asset_ids(binding))
                    except DomainError as exc:
                        item.update(
                            state="unavailable",
                            lastError={"code": exc.code, "message": exc.message},
                        )
                items.append(item)
            selected = [item for item in items if not state or item["state"] == state]
            start = 0
            if cursor is not None:
                keys = [item["target"] for item in selected]
                if cursor not in keys:
                    raise DomainError("CURSOR_INVALID", "索引状态游标无效")
                start = keys.index(cursor) + 1
            page = selected[start : start + size]
            return {
                "items": page,
                "total": len(selected),
                "pageSize": size,
                "nextCursor": page[-1]["target"] if start + size < len(selected) else None,
            }


class _AutomaticIndex(IndexSync):
    def _build_principal(self, db: sqlite3.Connection, ctx: AuthContext) -> Principal:
        if not _active(settings(db)):
            raise DomainError("INDEX_PAUSED", "自动索引已关闭或暂停", 409)
        return Principal("index-service", "index-service", "indexer", frozenset(), "automatic")

    def check_component(self, plan: BuildPlan, interval: int, previous: sqlite3.Row | None) -> None:
        now = timestamp(self.clock)
        component = min(plan.bindings)
        if previous and previous["next_at"] and previous["next_at"] > now:
            return
        failures, code, message, version = 0, None, None, None
        try:
            with self.store.read() as db:
                version = self._source_fence(db, plan.assets)
                stats = None
                if _storage_format(db) == FORMAT:
                    stats = db.execute(
                        "SELECT s.source_fence,v.built_at FROM read_model_sync s "
                        "JOIN read_model_versions v USING(version) "
                        "WHERE version=? AND binding_rid=?",
                        (plan.heads[plan.root], plan.root),
                    ).fetchone()
                ready = len(set(plan.heads.values())) == 1 and all(
                    read_model_state(db, plan.inspector, b, now).state == "ready"
                    for b in plan.bindings.values()
                )
            if not stats or stats["source_fence"] != version or not ready:
                last = stats["built_at"] if stats else None
                if last:
                    due = _next_at(lambda: datetime.fromisoformat(last), interval)
                    if due > now:
                        self._record(component, version, previous, now, due, 0, None, None)
                        return
                self._run(AuthContext(None), plan.target, refresh=plan.heads[plan.root] is not None)
        except DomainError as exc:
            failures = (previous["failures"] if previous else 0) + 1
            code, message = exc.code, exc.message
        delay = _backoff(interval, failures)
        next_at = _next_at(self.clock, delay)
        self._record(component, version, previous, now, next_at, failures, code, message)

    def _record(
        self,
        key: str,
        version: str | None,
        previous: sqlite3.Row | None,
        now: str,
        due: str,
        failures: int,
        code: str | None,
        message: str | None,
    ) -> None:
        changed = (
            previous["changed_at"] if previous and previous["source_version"] == version else now
        )
        with self.store.transaction() as db:
            db.execute(
                "INSERT OR REPLACE INTO index_schedule VALUES (?,?,?,?,?,?,?,?)",
                (key, now, version, changed, due, failures, code, message),
            )

    def tick(self, stopping: Event) -> None:
        with self.store.read() as db:
            config = settings(db)
            if not _active(config):
                return
            jobs = _schedule(db)
            remaining = {
                d["rid"]: d["target"]
                for d in current_documents(db).values()
                if d["kind"] == "binding" and is_materialized(d)
            }
        while remaining and not stopping.is_set():
            rid = min(remaining)
            now = timestamp(self.clock)
            try:
                with self.store.read() as db:
                    plan = _plan(db, remaining[rid])
            except DomainError as exc:
                remaining.pop(rid)
                previous = jobs.get(rid)
                if previous and previous["next_at"] and previous["next_at"] > now:
                    continue
                failures = (previous["failures"] if previous else 0) + 1
                delay = _backoff(config["intervalSeconds"], failures)
                due = _next_at(self.clock, delay)
                self._record(rid, None, previous, now, due, failures, exc.code, exc.message)
                continue
            for selected in plan.bindings:
                remaining.pop(selected, None)
            self.check_component(plan, config["intervalSeconds"], jobs.get(min(plan.bindings)))


class IndexScheduler:
    def __init__(self, manager: ProfileManager) -> None:
        self.manager = manager
        self.stopping = Event()
        self.thread = Thread(
            target=copy_context().run, args=(self._loop,), name="ontology-index", daemon=True
        )

    def tick(self) -> None:
        for profile in sorted(self.manager.allowed_profiles):
            if self.stopping.is_set():
                return
            try:
                store = self.manager.open(profile)
                with store.read() as db:
                    enabled = _active(settings(db))
                if enabled:
                    _AutomaticIndex(store).tick(self.stopping)
            except DomainError as exc:
                if exc.code != "PROFILE_NOT_FOUND":
                    logging.getLogger(__name__).warning("自动索引暂缓 %s", exc.code)
            except Exception:
                logging.getLogger(__name__).exception("自动索引检查失败")

    def _loop(self) -> None:
        from server.kernel.objects.object_export import ObjectExports

        for name in self.manager.allowed_profiles:
            try:
                store = self.manager.open(name)
                ObjectExports(store, initialize_schema=False).recover()
            except DomainError as exc:
                if exc.code != "PROFILE_NOT_FOUND":
                    logging.getLogger(__name__).warning("导出恢复暂缓 %s", exc.code)
            except OSError:
                logging.getLogger(__name__).warning("导出文件暂时不可用")
        while not self.stopping.is_set():
            self.tick()
            self.stopping.wait(2)

    def stop(self) -> None:
        self.stopping.set()
        self.thread.join()
