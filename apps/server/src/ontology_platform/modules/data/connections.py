"""连接登记和条件修改。耗时检测在取得授权共享锁之前执行，写入前再核对身份与版本。"""

import asyncio
import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra import audit, idempotency, jobs
from ...infra.config import CursorKeys
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.pagination import Cursor, page_size
from ...infra.tracing import Trace
from ..access import api as access
from .events import COUNT_JOB, GATE_JOB, request_poll
from .probe import UNAVAILABLE, Probe, validate
from .uses import EmptyUses, TableUses

SYNC_JOB = "data.sync_catalog"
PROBE_JOB = "data.probe_connection"
type ConnectionInUse = Callable[[AsyncConnection, UUID], Awaitable[bool]]


async def no_published_tables(conn: AsyncConnection, connection: UUID) -> bool:
    """发布目录未接入时没有已发布的表引用。"""
    return False


def manage(ctx: RequestContext) -> None:
    access.web_only(ctx)
    access.require(ctx, access.Operation.CONNECTIONS)


def view(ctx: RequestContext, domain: UUID | None) -> None:
    """按工作台当前域核权，管理员可从全部业务域直接进入。"""
    access.web_only(ctx)
    if ctx.is_admin:
        access.require(ctx, access.Operation.CONNECTIONS)
        return
    if domain is None:
        raise DomainError("forbidden")
    access.require(ctx, access.Operation.ASSETS, access.ResourceRef(domain))


def public(row: Data, ctx: RequestContext) -> Data:
    """普通查看者只需要来源和检测结论，不返回管理参数。"""
    if ctx.is_admin:
        return row
    result = {
        k: row[k] for k in ("id", "name", "catalog", "revision", "status", "report", "syncedAt")
    }
    for check in result["report"]["checks"]:
        if check["key"] == "metadata" and check["status"] == "failed":
            check["reason"] = "请联系管理员检查元数据服务。"
    return result


_PROJECTION = """
    SELECT id, name, catalog, revision, status, report, namespaces,
           source_timezone AS "sourceTimezone", metadata_service AS "metadataService",
           synced_at AS "syncedAt",sync_error AS "syncError",
           (SELECT j.id FROM platform.job j WHERE j.kind='data.sync_catalog' AND j.dedup_key=data_connection.id::text
               AND j.state IN ('queued','running') LIMIT 1) AS "syncJobId"
    FROM platform.data_connection WHERE status <> 'deleted'
"""


async def one(conn: AsyncConnection, item: str) -> Data:
    row: Data | None = await conn.scalar(
        text("SELECT to_jsonb(c) FROM (" + _PROJECTION + " AND id=:id) c"), {"id": item}
    )
    if row is None:
        raise DomainError("not_found")
    return row


async def enqueue_probe(conn: AsyncConnection, item: str, revision: int, trace: Trace) -> str:
    """手工和首次发现快照时的补测共用同一修订的在途任务。"""
    key = f"{item}:{revision}"
    return await enqueue_task(conn, PROBE_JOB, key, {"id": item, "revision": revision}, trace)


async def enqueue_sync(conn: AsyncConnection, item: str, trace: Trace) -> str:
    """首次、手动和定时同步共用同一连接的在途任务。"""
    return await enqueue_task(conn, SYNC_JOB, item, {"id": item}, trace)


async def enqueue_task(
    conn: AsyncConnection, kind: str, key: str, payload: Data, trace: Trace
) -> str:
    job_id = await jobs.enqueue(conn, kind, key, payload, trace)
    if job_id is None:
        job_id = await conn.scalar(
            text("""
            SELECT id FROM platform.job WHERE kind=:kind AND dedup_key=:key
            ORDER BY id DESC LIMIT 1
        """),
            {"kind": kind, "key": key},
        )
    return str(job_id)


async def snapshot_available(conn: AsyncConnection, connection: UUID, trace: Trace) -> None:
    """目录同步首次观察到 main 后调用。停用、已验证或已入队的连接不重复排队。"""
    row = await one(conn, str(connection))
    if row["status"] == "enabled" and any(
        c["key"] == "snapshotRead" and c["status"] == "unverified" for c in row["report"]["checks"]
    ):
        await enqueue_probe(conn, row["id"], row["revision"], trace)


async def authorize(
    conn: AsyncConnection, caller: RequestContext, *, writing: bool = False
) -> None:
    """授权变更与会话过期均以本次事务重新读到的结果为准。"""
    if writing:
        await access.lock_generation_shared(conn)
    current = RequestContext(caller.trace, session_digest=caller.session_digest, clock=caller.clock)
    caller.authz_generation = await access.read_access(conn, current)
    if current.actor != caller.actor:
        raise DomainError("unauthenticated")
    manage(current)


@dataclass
class Connections:
    engine: AsyncEngine
    probe: Probe
    in_use: ConnectionInUse = no_published_tables
    uses: TableUses = field(default_factory=EmptyUses)

    async def catalogs(self, ctx: RequestContext) -> Data:
        """停用的连接仍占用目录。候选与登记时的唯一约束保持一致。"""
        manage(ctx)
        try:
            async with asyncio.timeout(10):
                catalogs = await self.probe.catalogs(ctx.trace)
        except UNAVAILABLE:
            raise DomainError(
                "dependency_unavailable", "无法读取目录，请检查 Doris 连接并重试。"
            ) from None
        async with self.engine.connect() as conn:
            query = text("SELECT catalog FROM platform.data_connection WHERE status <> 'deleted'")
            registered = set(await conn.scalars(query))
        return {"items": [name for name in catalogs if name not in registered]}

    def services(self, ctx: RequestContext) -> Data:
        manage(ctx)
        return {
            "items": [
                {"name": name, "url": s.config.url} for name, s in self.probe.services.items()
            ]
        }

    async def preview(self, ctx: RequestContext, config: Data) -> Data:
        """预检没有业务写入，浏览器不能在正式登记时提交自己的检测结果。"""
        manage(ctx)
        validate(config, self.probe.services)
        return await self.probe.run(ctx.trace, config, registering=True)

    async def page(
        self,
        ctx: RequestContext,
        keys: CursorKeys,
        domain: UUID | None,
        status: str | None,
        size: int | None,
        cursor: str | None,
    ) -> Data:
        view(ctx, domain)
        binding = Cursor(
            ctx, keys, {"list": "data.connections", "domain": str(domain), "status": status}
        )
        after = UUID((await binding.read(cursor))[0]) if cursor is not None else None
        async with self.engine.connect() as conn:
            rows = await conn.scalars(
                text(
                    "SELECT to_jsonb(c) FROM ("
                    + _PROJECTION
                    + """
                AND (CAST(:status AS text) IS NULL OR status=:status)
                AND (CAST(:after AS uuid) IS NULL OR id>:after)
                ORDER BY id LIMIT :limit) c"""
                ),
                {"status": status, "after": after, "limit": page_size(size) + 1},
            )
            return binding.page([public(row, ctx) for row in rows], size, ["id"])

    async def detail(self, ctx: RequestContext, item: UUID, domain: UUID | None) -> Data:
        view(ctx, domain)
        async with self.engine.connect() as conn:
            return public(await one(conn, str(item)), ctx)

    async def job(self, ctx: RequestContext, item: UUID) -> Data:
        access.web_only(ctx)
        async with self.engine.connect() as conn:
            row = (
                await conn.execute(
                    text("""
                SELECT CASE WHEN result->>'failed'='true' THEN 'failed' WHEN state='cancelled' OR result->>'superseded'='true'
                    THEN 'superseded' ELSE state END AS state,r.domain_id
                FROM platform.job j LEFT JOIN platform.data_job_request r ON r.job_id=j.id AND r.actor=:actor
                WHERE j.id=:id AND (
                    (:admin AND kind IN (:kind,:sync,:gate,:count))
                    OR (r.actor IS NOT NULL AND j.kind=:gate))
            """),
                    {
                        "id": item,
                        "kind": PROBE_JOB,
                        "sync": SYNC_JOB,
                        "gate": GATE_JOB,
                        "count": COUNT_JOB,
                        "actor": ctx.actor,
                        "admin": ctx.is_admin,
                    },
                )
            ).first()
        if not row:
            raise DomainError("not_found")
        view(ctx, row.domain_id)
        return {"id": str(item), "state": row.state}

    async def write(
        self, ctx: RequestContext, action: str, key: str, params: Data
    ) -> idempotency.Result:
        """写入、审计和幂等引用共同提交，重放不会再次访问数据湖。"""
        manage(ctx)
        operation = "connection." + action

        async def apply(
            conn: AsyncConnection, caller: RequestContext, data: Data
        ) -> idempotency.Reference:
            if action == "create":
                ref = await self.create(conn, caller, data)
            else:
                ref = await self.change(conn, caller, action, data)
            await audit.append(
                conn,
                caller,
                operation=operation,
                object_ref=ref.get("id") or data["id"],
                decision="allow",
                reason="authorized",
            )
            return idempotency.Reference(
                ref, 202 if action in ("probe", "sync") else 200, caller.release
            )

        async def render(conn: AsyncConnection, caller: RequestContext, ref: Data) -> Data:
            return ref

        return await idempotency.Operation(operation, authorize, apply, render).run(
            self.engine, ctx, key, params
        )

    async def create(self, conn: AsyncConnection, ctx: RequestContext, config: Data) -> Data:
        report = await self.preview(ctx, config)
        # 不可确认目录身份时不占用名称。已确认的目录允许保留失败记录供管理员修复。
        if any(c["key"] == "listing" and c["status"] != "passed" for c in report["checks"]):
            reason = next(c["reason"] for c in report["checks"] if c["status"] == "failed")
            raise DomainError("dependency_unavailable", reason)
        await authorize(conn, ctx, writing=True)
        item = await conn.scalar(
            text("""
            INSERT INTO platform.data_connection
                (name,catalog,source_timezone,namespaces,metadata_service,status,report)
            VALUES (:name,:catalog,:sourceTimezone,:namespaces,:metadataService,:status,
                    CAST(:report AS jsonb))
            ON CONFLICT DO NOTHING RETURNING id
        """),
            values(config, report, True),
        )
        if not item:
            raise DomainError("state_conflict", "此目录已登记，请打开已有连接。")
        if report["canEnable"]:
            await enqueue_sync(conn, str(item), ctx.trace)
        return {"id": str(item), "revision": 1}

    async def change(
        self, conn: AsyncConnection, ctx: RequestContext, action: str, data: Data
    ) -> Data:
        item, expected = data["id"], data["expected"]
        row = await one(conn, item)
        if row["revision"] != expected:
            raise DomainError("precondition_failed", revision=row["revision"])
        config = row | data
        report = row["report"]
        if action == "update" and (data.get("enabled") is True or "enabled" not in data):
            validate(config, self.probe.services)
            report = await self.probe.run(ctx.trace, config)
        await authorize(conn, ctx, writing=True)
        if action == "sync":
            if row["status"] != "enabled":
                raise DomainError("state_conflict", "请先启用连接。")
            return {"jobId": await enqueue_sync(conn, item, ctx.trace)}
        if action == "probe":
            return {"jobId": await enqueue_probe(conn, item, expected, ctx.trace)}
        args = values(config, report, data.get("enabled", row["status"] == "enabled"))
        if action == "delete":
            used = await self.uses.referenced(conn)
            if await self.in_use(conn, UUID(item)) or (
                used
                and await conn.scalar(
                    text(
                        "SELECT 1 FROM platform.data_table WHERE connection_id=:id AND id=ANY(:used) LIMIT 1"
                    ),
                    {"id": item, "used": list(used)},
                )
            ):
                raise DomainError("state_conflict", "当前发布仍在使用该连接，请先调整映射。")
            args["status"] = "deleted"
        revision = await conn.scalar(
            text("""
            UPDATE platform.data_connection SET name=:name,source_timezone=:sourceTimezone,
                namespaces=:namespaces,metadata_service=:metadataService,
                status=:status,report=CAST(:report AS jsonb),revision=revision+1,
                synced_at=CASE WHEN namespaces<>:namespaces OR metadata_service IS DISTINCT FROM :metadataService THEN NULL ELSE synced_at END
            WHERE id=:id AND revision=:expected AND status<>'deleted' RETURNING revision
        """),
            args | {"id": item, "expected": expected},
        )
        if revision is None:
            raise DomainError("precondition_failed", revision=(await one(conn, item))["revision"])
        if row["sourceTimezone"] != args["sourceTimezone"]:
            await conn.execute(
                text("""
                UPDATE platform.data_table SET settings_revision=settings_revision+1,
                    highest_coverage=NULL,highest_declared=NULL,highest_snapshot=NULL,
                    revision=revision+1
                WHERE connection_id=:id AND source_timezone IS NULL
                  AND watermark#>>'{column,nativeType}'='timestamp'
            """),
                {"id": item},
            )
            await request_poll(conn, ctx.trace)
        if args["status"] == "enabled" and (
            row["status"] != "enabled"
            or row["namespaces"] != args["namespaces"]
            or row["metadataService"] != args["metadataService"]
        ):
            await enqueue_sync(conn, item, ctx.trace)
        return {"id": item, "revision": revision}

    async def prepare_probe(self, job: jobs.Job) -> jobs.Write:
        """在队列事务之外读湖。只允许同一配置的回执更新连接。"""
        async with self.engine.connect() as conn:
            try:
                row = await one(conn, job.payload["id"])
            except DomainError as error:
                if error.code != "not_found":
                    raise
                row = {}
        report = None
        if row.get("revision") == job.payload["revision"]:
            report = await self.probe.run(job.trace, row)

        async def write(conn: AsyncConnection) -> Data:
            if report is None:
                return {"superseded": True}
            revision = await conn.scalar(
                text("""
                UPDATE platform.data_connection
                SET report=CAST(:report AS jsonb),revision=revision+1,
                    status=CASE WHEN :can_enable THEN status ELSE 'disabled' END
                WHERE id=:id AND revision=:revision AND status<>'deleted' RETURNING revision
            """),
                {**job.payload, "report": json.dumps(report), "can_enable": report["canEnable"]},
            )
            return {"revision": revision} if revision else {"superseded": True}

        return write


def values(config: Data, report: Data, enable: bool) -> Data:
    """只从校验过的配置提取登记字段，不保留请求或元数据服务响应。"""
    return {
        "name": config["name"].strip(),
        "catalog": config["catalog"],
        "sourceTimezone": config.get("sourceTimezone"),
        "namespaces": list(dict.fromkeys(config.get("namespaces", []))),
        "metadataService": config.get("metadataService"),
        "status": "enabled" if enable and report["canEnable"] else "disabled",
        "report": json.dumps(report),
    }
