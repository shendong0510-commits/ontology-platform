"""首登、手动和周期同步都经过同一个连接任务，列举失败不得清空上次成功的目录。"""

import asyncio
from dataclasses import dataclass, field
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra import jobs
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from .connections import enqueue_sync, one, snapshot_available
from .discovery import Location, Observation, discover
from .events import changed, request_poll
from .identity import observe
from .probe import UNAVAILABLE, Probe
from .uses import EmptyUses, TableUses

SCHEDULE_JOB = "data.schedule_catalog"


async def schedule_catalogs(job: jobs.Job) -> jobs.Write:
    """按启用连接拆任务，单个来源不可用不会拦住其他来源。"""

    async def schedule(conn: AsyncConnection) -> Data:
        active = (
            await conn.scalars(
                text("SELECT id FROM platform.data_connection WHERE status='enabled'")
            )
        ).all()
        for item in active:
            await enqueue_sync(conn, str(item), job.trace)
        await conn.execute(
            text(
                "DELETE FROM platform.data_scan_result WHERE created_at < clock_timestamp()-interval '30 days'"
            )
        )
        return {"scheduled": len(active)}

    return schedule


@dataclass
class Synchronizer:
    engine: AsyncEngine
    probe: Probe
    uses: TableUses = field(default_factory=EmptyUses)

    async def inspect(self, config: Data, job: jobs.Job) -> tuple[list[str], list[Observation]]:
        """最多四张表并行读元数据。任一表失败，保留整份旧目录。"""
        catalog = config["catalog"]
        names = await self.probe.namespaces(job.trace, catalog, config["namespaces"])
        tables = await self.probe.list_tables(job.trace, catalog, names)
        results = []
        for i in range(0, len(tables), 4):
            batch = await asyncio.gather(
                *(
                    discover(self.probe, job.trace, config, Location(catalog, ns, name))
                    for ns, name in tables[i : i + 4]
                ),
                return_exceptions=True,
            )
            for value in batch:
                if isinstance(value, BaseException):
                    raise value
                results.append(value)
        return names, results

    async def prepare(self, job: jobs.Job) -> jobs.Write:
        item = job.payload["id"]
        async with self.engine.connect() as conn:
            try:
                cfg = await one(conn, item)
            except DomainError as error:
                if error.code != "not_found":
                    raise
                cfg = {}
        failure = None
        names: list[str] = []
        entries: list[Observation] = []
        if cfg.get("status") == "enabled":
            try:
                names, entries = await self.inspect(cfg, job)
            except (*UNAVAILABLE, ValueError, KeyError, TypeError, IndexError):
                failure = "目录同步失败。请核对连接、命名空间和元数据读取权限后重试。"

        async def write(conn: AsyncConnection) -> Data:
            row = (
                await conn.execute(
                    text("""
                SELECT namespaces,metadata_service FROM platform.data_connection
                 WHERE id=:id AND status='enabled' FOR UPDATE"""),
                    {"id": item},
                )
            ).first()
            if not row:
                return {"superseded": True}
            if row.namespaces != cfg.get("namespaces") or row.metadata_service != cfg.get(
                "metadataService"
            ):
                raise jobs.TemporaryFailure("连接范围已变化")
            reason = failure
            if not reason:
                try:
                    async with conn.begin_nested():
                        await self.save(conn, job, names, entries)
                except IntegrityError:
                    reason = "表标识与已登记的来源冲突。请核对目录和表 UUID。"
                except UNAVAILABLE:
                    reason = "无法核对主分支快照，请检查连接后重新同步。"
            if reason:
                await conn.execute(
                    text("UPDATE platform.data_connection SET sync_error=:error WHERE id=:id"),
                    {"id": item, "error": reason},
                )
                return {"failed": True}
            return {"tables": len(entries)}

        return write

    async def save(
        self, conn: AsyncConnection, job: jobs.Job, names: list[str], entries: list[Observation]
    ) -> None:
        """同一次清单写入、消失判断和首次快照补测随任务原子提交。"""
        item = UUID(job.payload["id"])
        used = await self.uses.referenced(conn)
        indexed = {(e.location.namespace, e.location.name) for e in entries}
        previous = await conn.execute(
            text("""
            SELECT t.id,t.namespace,t.name,t.status,t.revision FROM platform.data_table t
              JOIN platform.data_connection c ON c.id=t.connection_id
            WHERE c.id=:id AND t.status<>'replaced'
              AND (cardinality(c.namespaces)=0 OR t.namespace=ANY(c.namespaces))
        """),
            {"id": item},
        )
        tracked = {}
        missing = []
        for row in previous:
            if row.id in used:
                tracked[row.id] = row.revision
            if row.status == "listed" and (row.namespace, row.name) not in indexed:
                missing.append(row.id)
        for entry in entries:
            await observe(conn, item, entry, used, self.probe, job.trace)
        if missing:
            await conn.execute(
                text("""
                UPDATE platform.data_table SET status='missing',revision=revision+1,
                warning='目录中已找不到这张表，请核对来源或调整映射。' WHERE id=ANY(:ids)
            """),
                {"ids": missing},
            )
        await conn.execute(
            text("""
            UPDATE platform.data_connection SET synced_at=clock_timestamp(),sync_error=NULL,
             discovered_namespaces=:names WHERE id=:id"""),
            {"id": item, "names": names},
        )
        if any(obs.main is not None for obs in entries):
            await snapshot_available(conn, item, job.trace)
        if tracked:
            updates = await conn.execute(
                text("SELECT id,revision,status FROM platform.data_table WHERE id=ANY(:ids)"),
                {"ids": list(tracked)},
            )
            poll = False
            for row in updates:
                if row.revision != tracked[row.id]:
                    await changed(conn, job.trace, row.id, state="changed", revision=row.revision)
                    poll |= row.status == "listed"
            if poll:
                await request_poll(conn, job.trace)
