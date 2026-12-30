"""数据状态与指针历史仅访问平台库。时效随读取时刻计算，不把未知覆盖换算成零。"""

from datetime import datetime
from uuid import UUID

from sqlalchemy import text

from ...infra.config import CursorKeys
from ...infra.context import RequestContext
from ...infra.idempotency import Data
from ...infra.pagination import Cursor, page_size
from .catalog import Catalog, require_visible
from .connections import manage, view
from .events import COUNT_JOB
from .points import ReadPoint, read_points


def _status(item: Data, point: ReadPoint, now: datetime) -> Data:
    state = str(point.state)
    reason = point.reason
    if item.pop("identity") == "pending" and point.state == "ok":
        state = "pending"
    elif point.behind:
        state = "checking" if point.behind.state == "queued" else "behind"
    if point.behind:
        reason = point.behind.reason
    water = point.coverage
    lag = now - water.covered_until if water.covered_until else None
    return item | {
        "state": state,
        "reason": reason,
        "snapshotId": str(point.snapshot) if point.snapshot is not None else None,
        "snapshotAt": point.committed_at,
        "empty": point.empty,
        "coveredUntil": water.covered_until,
        "declaredAt": water.declared_at,
        "coverageReason": water.reason if point.snapshot is not None else None,
        "lagSeconds": int(lag.total_seconds()) if lag is not None else None,
        "staleAfterMinutes": int(point.stale_after.total_seconds() // 60),
        "stale": lag > point.stale_after if lag is not None else None,
    }


async def status(
    catalog: Catalog,
    ctx: RequestContext,
    keys: CursorKeys,
    domain: UUID | None,
    cursor: str | None,
    size: int | None,
    *,
    tables: list[UUID] | None = None,
    q: str | None = None,
) -> Data:
    """目录状态与读取点用同一份数据库快照，只展示当前发布实际使用的表。"""
    view(ctx, domain)
    search = (q or "").strip()
    selected = sorted(set(tables or []))
    binding = Cursor(
        ctx,
        keys,
        {
            "list": "data.status",
            "domain": str(domain),
            "q": search,
            "tables": list(map(str, selected)),
        },
    )
    last = UUID((await binding.read(cursor))[0]) if cursor else None
    async with catalog.engine.begin() as conn:
        await conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
        specs = await catalog.published(conn, ctx.release)
        if selected:
            specs = {t: specs[t] for t in selected if t in specs}
        rows = await conn.execute(
            text("""
            SELECT t.id::text AS "tableId", t.connection_id AS "connectionId",c.catalog,
                   t.namespace,t.name,t.revision,t.identity_state AS identity,
                   t.main_snapshot::text AS "latestSnapshotId",coalesce(v.state,'unchecked') AS "latestResult",
                   s.committed_at AS "latestAt",v.checked_at AS "checkedAt",
                   (t.status='listed' AND t.identity_state='confirmed' AND t.main_snapshot IS NOT NULL
                    AND c.status='enabled' AND c.synced_at IS NOT NULL
                    AND (cardinality(c.namespaces)=0 OR t.namespace=ANY(c.namespaces))) AS "canRecheck"
            FROM platform.data_table t JOIN platform.data_connection c ON c.id=t.connection_id
            JOIN unnest(CAST(:ids AS uuid[]),CAST(:digests AS text[])) w(id,digest) ON t.id=w.id
            LEFT JOIN platform.data_snapshot s ON s.table_id=t.id AND s.snapshot_id=t.main_snapshot
            LEFT JOIN platform.data_verification v ON v.table_id=t.id AND v.snapshot_id=t.main_snapshot
                AND v.digest=w.digest
            WHERE (CAST(:after AS uuid) IS NULL OR t.id>:after)
              AND strpos(lower(concat_ws('.',c.catalog,t.namespace,t.name)),lower(:q))>0
              AND (:admin OR (c.status='enabled' AND c.synced_at IS NOT NULL
                AND (cardinality(c.namespaces)=0 OR t.namespace=ANY(c.namespaces))))
            ORDER BY t.id LIMIT :limit
        """),
            {
                "ids": list(specs),
                "digests": [spec["digest"] for spec in specs.values()],
                "admin": ctx.is_admin,
                "after": last,
                "q": search,
                "limit": page_size(size) + 1,
            },
        )
        page = binding.page([dict(row) for row in rows.mappings()], size, ["tableId"])
        page["release"] = ctx.release
        ids = [UUID(item["tableId"]) for item in page["items"]]
        points = await read_points(conn, {t: specs[t]["digest"] for t in ids})
        now = ctx.clock()
        page["items"] = [
            _status(item, points[t], now) for t, item in zip(ids, page["items"], strict=True)
        ]
        return page


async def snapshots(
    catalog: Catalog,
    ctx: RequestContext,
    keys: CursorKeys,
    table: UUID,
    domain: UUID | None,
    cursor: str | None,
    size: int | None,
) -> Data:
    """回滚也是一次新的指针观察。核验状态只匹配本次发布的检查摘要。"""
    view(ctx, domain)
    async with catalog.engine.connect() as conn:
        await require_visible(conn, table)
        spec = (await catalog.published(conn, ctx.release)).get(table)
        key = spec["digest"] if spec else None
        binding = Cursor(
            ctx,
            keys,
            {"list": "data.snapshots", "table": str(table), "digest": key, "domain": str(domain)},
        )
        before = (await binding.read(cursor))[0] if cursor else None
        rows = await conn.execute(
            text("""
            SELECT m.seq AS sequence,m.observed_at AS "observedAt",m.snapshot_id::text AS "snapshotId",
                s.committed_at AS "committedAt", s.expired,coalesce(v.state,'unchecked') AS result,
                v.checked_at AS "checkedAt",v.reason
            FROM platform.data_main_change m JOIN platform.data_snapshot s USING(table_id,snapshot_id)
            LEFT JOIN platform.data_verification v ON v.table_id=m.table_id
                AND v.snapshot_id=m.snapshot_id AND v.digest=:digest
            WHERE m.table_id=:id AND (CAST(:before AS bigint) IS NULL OR m.seq<:before)
            ORDER BY m.seq DESC LIMIT :limit
        """),
            {"id": table, "digest": key, "before": before, "limit": page_size(size) + 1},
        )
        return binding.page([dict(r) for r in rows.mappings()], size, ["sequence"])


async def exact_count(catalog: Catalog, ctx: RequestContext, table: UUID) -> Data:
    """只向管理员返回本次发布实际读取的快照行数。"""
    manage(ctx)
    async with catalog.engine.begin() as conn:
        await conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
        await require_visible(conn, table)
        spec = (await catalog.published(conn, ctx.release)).get(table)
        if not spec:
            return {"state": "none"}
        row = (
            await conn.execute(
                text("""
            SELECT id,payload->>'snapshotId' AS snapshot,state,result FROM platform.job
            WHERE kind=:kind AND payload->>'tableId'=:id AND payload->>'digest'=:digest
            ORDER BY created_at DESC,id DESC LIMIT 1
        """),
                {"kind": COUNT_JOB, "id": str(table), "digest": spec["digest"]},
            )
        ).first()
        if not row:
            return {"state": "none"}
        point = (await read_points(conn, {table: spec["digest"]}))[table]
        if str(point.snapshot) != row.snapshot:
            return {"state": "superseded", "snapshotId": row.snapshot}
    result = row.result or {}
    state = "superseded" if row.state == "cancelled" or result.get("superseded") else row.state
    return {
        "jobId": str(row.id),
        "state": state,
        "snapshotId": row.snapshot,
        **{k: result[k] for k in ("rows", "countedAt") if k in result},
    }
