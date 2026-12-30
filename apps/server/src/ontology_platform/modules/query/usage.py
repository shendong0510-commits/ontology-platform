"""在五分钟去重窗口结束后汇总，不把试算、样例和复核算作业务读取。"""

from datetime import UTC, datetime

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.idempotency import Data

ROLLUP_JOB = "query.usage_rollup"


async def rollup(tx: AsyncConnection) -> Data:
    """任务框架在同一事务提交取数、累加和检查点。未结束的时段继续接受重试。"""
    cutoff = await tx.scalar(
        text("SELECT date_bin('5 minutes',clock_timestamp(),'epoch'::timestamptz)")
    )
    await tx.execute(
        text("""
        WITH pending AS (
            DELETE FROM platform.usage_hit WHERE occurred_at < :cutoff
            RETURNING resource,(occurred_at AT TIME ZONE 'UTC')::date AS day,
                application,use_kind,source,actor,retries
        ), actors AS (
            INSERT INTO platform.usage_daily_actor(resource,day,application,actor)
            SELECT DISTINCT resource,day,application,actor FROM pending
            WHERE use_kind IN ('read','write') AND source NOT IN ('trial','review','sample','precheck')
            ON CONFLICT DO NOTHING
        )
        INSERT INTO platform.usage_daily AS d(resource,day,application,use_kind,source,hits,retries)
        SELECT resource,day,application,use_kind,source,count(*),sum(retries) FROM pending
        GROUP BY resource,day,application,use_kind,source
        ON CONFLICT (resource,day,application,use_kind,source)
        DO UPDATE SET hits=d.hits+excluded.hits, retries=d.retries+excluded.retries
    """),
        {"cutoff": cutoff},
    )
    await tx.execute(
        text("""
        INSERT INTO platform.usage_checkpoint(as_of) VALUES (clock_timestamp())
        ON CONFLICT (singleton) DO UPDATE SET as_of=greatest(usage_checkpoint.as_of,excluded.as_of)
    """)
    )
    return {}


async def summary(
    tx: AsyncConnection, resources: set[str], now: datetime, *, details: bool = False
) -> Data | None:
    """读写按资源计次，成员和应用在整个窗口内只数一次。无检查点表示还没有统计。"""
    at = await tx.scalar(text("SELECT as_of FROM platform.usage_checkpoint"))
    if at is None:
        return None
    params = {"ids": sorted(resources), "today": now.astimezone(UTC).date()}
    counts = await tx.execute(
        text("""
        WITH kinds AS (
            SELECT application, hits, retries,
                CASE WHEN use_kind='precheck' OR source='precheck' THEN 'precheck'
                     WHEN source IN ('trial','review','sample') THEN source ELSE use_kind END AS kind
            FROM platform.usage_daily
            WHERE resource=ANY(CAST(:ids AS uuid[]))
              AND day BETWEEN CAST(:today AS date)-29 AND :today
        )
        SELECT GROUPING(application) AS overall, application,
            coalesce(sum(hits) FILTER (WHERE kind='read'),0) AS reads,
            coalesce(sum(hits) FILTER (WHERE kind='write'),0) AS writes,
            coalesce(sum(hits) FILTER (WHERE kind='precheck'),0) AS prechecks,
            coalesce(sum(hits) FILTER (WHERE kind='trial'),0) AS trials,
            coalesce(sum(hits) FILTER (WHERE kind='sample'),0) AS samples,
            coalesce(sum(hits) FILTER (WHERE kind='review'),0) AS reviews,
            coalesce(sum(retries),0) AS retries
        FROM kinds GROUP BY GROUPING SETS ((),(application))
        ORDER BY overall DESC,application
    """),
        params,
    )
    totals, *apps = counts.mappings().all()
    result: Data = {
        "asOf": at.isoformat(),
        "reads": int(totals["reads"]),
        "writes": int(totals["writes"]),
    }
    if not details:
        return result
    actors = (
        await tx.execute(
            text("""
        SELECT count(DISTINCT actor),count(DISTINCT application) FROM platform.usage_daily_actor
        WHERE resource=ANY(CAST(:ids AS uuid[])) AND day BETWEEN CAST(:today AS date)-29 AND :today
    """),
            params,
        )
    ).one()
    result.update(members=actors[0], applicationCount=actors[1])
    result.update(
        {k: int(totals[k]) for k in ("prechecks", "trials", "samples", "reviews", "retries")}
    )
    result["applications"] = [
        {"id": str(row["application"]), "reads": int(row["reads"]), "writes": int(row["writes"])}
        for row in apps
        if row["application"] and (row["reads"] or row["writes"])
    ]
    return result
