"""快照轮询、用途变更和单表后台任务。扫描不持有队列事务或表锁。"""

from dataclasses import dataclass
from datetime import UTC, datetime
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import jobs
from ...infra.context import ReadVersion, RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from .catalog import _SOURCE, Catalog
from .connections import one
from .discovery import Location, discover
from .events import (
    COUNT_JOB,
    COVERAGE_JOB,
    GATE_JOB,
    OBSERVE_JOB,
    POLL_JOB,
    USES_JOB,
    changed,
)
from .identity import lock_table, observe
from .points import read_points
from .probe import UNAVAILABLE
from .verification import (
    Outcome,
    aggregate,
    queue_latest,
    record,
    source_at,
    verify,
)
from .watermarks import save_coverage


async def _superseded(conn: AsyncConnection) -> Data:
    return {"superseded": True}


async def _refresh(conn: AsyncConnection, table: UUID, spec_digest: str, job: jobs.Job) -> None:
    """水位设置改变后重算实际读取点。控制表允许对同一快照多次声明。"""
    point = (await read_points(conn, {table: spec_digest}))[table]
    if point.snapshot is None:
        return
    src = await source_at(conn, table, point.snapshot)
    if not src:
        return
    kind = src["watermark"]["kind"]
    if kind == "control" or (
        kind == "column"
        and not await conn.scalar(
            text("""
        SELECT coverage_revision=:revision FROM platform.data_snapshot
        WHERE table_id=:id AND snapshot_id=:snapshot
    """),
            {"revision": src["settings_revision"], "id": table, "snapshot": point.snapshot},
        )
    ):
        await jobs.enqueue(
            conn,
            COVERAGE_JOB,
            f"{table}:{point.snapshot}:{src['settings_revision']}",
            {"tableId": str(table), "snapshotId": str(point.snapshot), "digest": spec_digest},
            job.trace,
        )


@dataclass
class SnapshotGate:
    catalog: Catalog
    read_release: ReadVersion

    async def prepare(self, job: jobs.Job) -> jobs.Write:
        """轮询和单表观察为轻任务，其余处理函数登记为重查询。"""
        handlers = {
            POLL_JOB: self.poll,
            OBSERVE_JOB: self.inspect,
            GATE_JOB: self.check,
            USES_JOB: self.published,
            COVERAGE_JOB: self.coverage,
            COUNT_JOB: self.count,
        }
        return await handlers[job.kind](job)

    async def poll(self, job: jobs.Job) -> jobs.Write:
        """一轮只读取一次当前发布。表之间独立观察，一处来源故障不阻塞其他表。"""

        async def write(conn: AsyncConnection) -> Data:
            release = await self.read_release(conn, RequestContext(job.trace))
            specs = await self.catalog.published(conn, release)
            controls = await conn.scalars(
                text("""
                SELECT DISTINCT (watermark->>'table')::uuid FROM platform.data_table
                WHERE id=ANY(:ids) AND watermark->>'kind'='control'
            """),
                {"ids": list(specs)},
            )
            for table in dict.fromkeys([*controls, *specs]):
                await jobs.enqueue(
                    conn,
                    OBSERVE_JOB,
                    str(table),
                    {
                        "tableId": str(table),
                        "release": release,
                        "digest": specs.get(table, {}).get("digest"),
                    },
                    job.trace,
                )
            return {"tables": len(specs)}

        return write

    async def inspect(self, job: jobs.Job) -> jobs.Write:
        """按单表核对元数据，最终落库复用目录同步的持锁指针登记。"""
        table = UUID(job.payload["tableId"])
        key = job.payload["digest"]
        async with self.catalog.engine.connect() as conn:
            row = (
                await conn.execute(
                    text(
                        "SELECT t.connection_id,c.catalog,t.namespace,t.name,t.revision,c.revision AS config_rev "
                        + _SOURCE
                        + " AND t.id=:id AND t.status<>'replaced'"
                    ),
                    {"id": table},
                )
            ).first()
            if not row:
                return _superseded
            cfg = await one(conn, str(row.connection_id))
        probe = self.catalog.probe
        loc = Location(row.catalog, row.namespace, row.name)
        try:
            obs = await discover(probe, job.trace, cfg, loc)
        except (*UNAVAILABLE, ValueError, KeyError, IndexError, TypeError):
            try:
                names = await probe.tables(job.trace, row.catalog, [row.namespace])
            except UNAVAILABLE:
                raise jobs.TemporaryFailure("未能核对表清单") from None
            if (row.namespace, row.name) in names:
                raise jobs.TemporaryFailure("未能取得快照结构") from None
            obs = None

        async def write(conn: AsyncConnection) -> Data:
            if not await conn.scalar(
                text("""
                SELECT 1 FROM platform.data_connection WHERE id=:id AND revision=:rev
                AND status='enabled' FOR SHARE
            """),
                {"id": row.connection_id, "rev": row.config_rev},
            ):
                return {"superseded": True}
            await lock_table(conn, table)
            if not await conn.scalar(
                text("""
                SELECT 1 FROM platform.data_table WHERE id=:table AND revision=:revision
            """),
                {"table": table, "revision": row.revision},
            ):
                return {"superseded": True}
            if obs is None:
                missing = await conn.scalar(
                    text("""
                    UPDATE platform.data_table SET status='missing',revision=revision+1
                    WHERE id=:id AND status='listed' RETURNING revision
                    """),
                    {"id": table},
                )
                if missing:
                    await changed(conn, job.trace, table, state="missing", revision=missing)
                return {"missing": True}
            try:
                await observe(conn, row.connection_id, obs, {table}, probe, job.trace)
            except UNAVAILABLE:
                raise jobs.TemporaryFailure("未能确认主分支") from None
            if not key:
                return {}
            current = (
                await conn.execute(
                    text("""
                SELECT revision,identity_state,status FROM platform.data_table WHERE id=:id
            """),
                    {"id": table},
                )
            ).one()
            if current.revision != row.revision:
                await changed(
                    conn, job.trace, table, digest=key, state="changed", revision=current.revision
                )
            if current.status != "listed" or current.identity_state != "confirmed":
                return {"blocked": True}
            queued = await queue_latest(conn, table, job.payload["release"], key, job.trace)
            await _refresh(conn, table, key, job)
            return {"jobId": queued}

        return write

    async def check(self, job: jobs.Job) -> jobs.Write:
        table = UUID(job.payload["tableId"])
        snapshot = int(job.payload["snapshotId"])
        async with self.catalog.engine.connect() as conn:
            spec = (await self.catalog.published(conn, job.payload["release"])).get(table)
            if not spec or spec["digest"] != job.payload["digest"]:
                return _superseded
            src = await source_at(conn, table, snapshot)
            if not src:
                return _superseded
        outcome = await verify(self.catalog, job, src, spec, pinned=False)

        async def write(conn: AsyncConnection) -> Data:
            await record(conn, job, outcome)
            if outcome.state == "skipped":
                await jobs.enqueue(
                    conn,
                    OBSERVE_JOB,
                    str(table),
                    {
                        "tableId": str(table),
                        "release": job.payload["release"],
                        "digest": spec["digest"],
                    },
                    job.trace,
                )
            return {"state": outcome.state, "superseded": outcome.state == "skipped"}

        return write

    async def published(self, job: jobs.Job) -> jobs.Write:
        """按本次发布的用途核验送审快照。所有结论与任务完成原子提交。"""
        release = job.payload["release"]
        async with self.catalog.engine.connect() as conn:
            specs = await self.catalog.published(conn, release)
        completed: dict[UUID, Outcome] = {}
        targets: dict[UUID, Data] = {}
        for entry in job.payload["tables"]:
            table = UUID(entry["tableId"])
            spec = specs.get(table)
            if not spec or spec["digest"] != entry["digest"]:
                continue
            targets[table] = spec
            snapshot = int(entry["snapshotId"])
            async with self.catalog.engine.connect() as conn:
                src = await source_at(conn, table, snapshot)
                done = await conn.scalar(
                    text("""
                    SELECT 1 FROM platform.data_verification WHERE table_id=:id AND snapshot_id=:snap
                    AND digest=:digest AND state IN ('verified','failed','unknown_schema')
                """),
                    {"id": table, "snap": snapshot, "digest": spec["digest"]},
                )
            if src and not done:
                completed[table] = await verify(self.catalog, job, src, spec, pinned=True)

        async def write(conn: AsyncConnection) -> Data:
            for table in sorted(targets):
                if table in completed:
                    await record(conn, job, completed[table], pinned=True)
                await queue_latest(conn, table, release, targets[table]["digest"], job.trace)
                await jobs.enqueue(
                    conn,
                    OBSERVE_JOB,
                    str(table),
                    {"tableId": str(table), "release": release, "digest": targets[table]["digest"]},
                    job.trace,
                )
            return {"tables": len(targets)}

        return write

    async def coverage(self, job: jobs.Job) -> jobs.Write:
        table = UUID(job.payload["tableId"])
        snap = int(job.payload["snapshotId"])
        wanted = {table: job.payload["digest"]}
        async with self.catalog.engine.connect() as conn:
            src = await source_at(conn, table, snap)
            if not src or (await read_points(conn, wanted))[table].snapshot != snap:
                return _superseded
        try:
            _, value = await aggregate(self.catalog, job.trace, src, None)
        except DomainError:
            raise jobs.TemporaryFailure("水位暂不可用") from None

        async def write(conn: AsyncConnection) -> Data:
            await lock_table(conn, table)
            if not value or (await read_points(conn, wanted))[table].snapshot != snap:
                return {"superseded": True}
            saved = await save_coverage(conn, src, value)
            if saved.reason:
                await changed(
                    conn,
                    job.trace,
                    table,
                    state="unknown_coverage",
                    reason=saved.reason,
                    snapshotId=str(snap),
                    digest=wanted[table],
                )
            return {}

        return write

    async def count(self, job: jobs.Job) -> jobs.Write:
        """精确行数绑定请求时的已验证读取点，不能改数另一版。"""
        table = UUID(job.payload["tableId"])
        snapshot = int(job.payload["snapshotId"])
        wanted = {table: job.payload["digest"]}
        async with self.catalog.engine.connect() as conn:
            point = (await read_points(conn, wanted))[table]
        if not point.location or point.snapshot != snapshot:
            return _superseded
        try:
            rows = await self.catalog.probe.query(
                job.trace,
                f"SELECT COUNT(*) FROM {point.location.sql()} FOR VERSION AS OF {snapshot}",
            )
        except UNAVAILABLE:
            raise jobs.TemporaryFailure("暂时无法计数") from None

        async def write(conn: AsyncConnection) -> Data:
            if (await read_points(conn, wanted))[table].snapshot != snapshot:
                return {"superseded": True}
            return {"rows": str(int(rows[0][0])), "countedAt": datetime.now(UTC).isoformat()}

        return write
