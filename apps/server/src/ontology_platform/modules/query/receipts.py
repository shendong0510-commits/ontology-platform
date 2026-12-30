"""回执、页摘要和首次命中在同一个事务里提交。游标重试不重复追加。"""

import hashlib
import json
from contextlib import nullcontext
from datetime import datetime
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra import canonical
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from .manifest import Read


async def maintain_partitions(tx: AsyncConnection) -> None:
    await tx.execute(text("SELECT platform.ensure_receipt_partitions()"))


def page_digest(result: Data) -> str:
    """保留行顺序和缺失原因，排除页令牌、时钟等重新读取就会变化的字段。"""
    fields = (
        "items",
        "groups",
        "draft",
        "published",
        "rowScope",
        "withheld",
        "missingKeys",
        "unlinked",
        "issues",
        "status",
        "coverage",
        "unique",
        "conditions",
        "parameters",
        "parameterErrors",
        "objects",
        "changes",
    )
    return canonical.digest({k: result[k] for k in fields if k in result})


def chain(previous: str, page: str) -> str:
    return hashlib.sha256(bytes.fromhex(previous + page)).hexdigest()


async def record_usage(
    tx: AsyncConnection,
    ctx: RequestContext,
    resources: set[str],
    kind: str,
    source: str,
    dedup: str,
    now: datetime,
) -> None:
    if resources:
        await tx.execute(
            text("""
            INSERT INTO platform.usage_hit(resource,use_kind,actor,application,source,dedup,occurred_at)
            SELECT unnest(CAST(:resources AS uuid[])),:kind,:actor,:app,:source,:dedup,:now
            ON CONFLICT (dedup,resource) DO UPDATE SET retries=platform.usage_hit.retries+1
        """),
            {
                "resources": sorted(resources),
                "kind": kind,
                "actor": ctx.actor,
                "app": ctx.application,
                "source": source,
                "dedup": dedup,
                "now": now,
            },
        )


async def require_evidence(tx: AsyncConnection, ctx: RequestContext, receipts: set[UUID]) -> None:
    """提交连接可引用同一应用、同一成员通过读取连接取得的回执。"""
    if not receipts:
        return
    found = await tx.scalars(
        text("""
        SELECT id FROM platform.receipt WHERE actor=:actor
        AND application IS NOT DISTINCT FROM :app AND id=ANY(CAST(:ids AS uuid[]))
    """),
        {"actor": ctx.actor, "app": ctx.application, "ids": sorted(receipts)},
    )
    if set(found) != receipts:
        raise DomainError("not_found")


def _row_count(result: Data) -> int:
    """登记查询试算只交回两版首页。一组结果各记实际显示的行或组。"""
    if "draft" in result:
        return sum(
            len(item.get("items", item.get("groups", [])))
            for item in (result["draft"], result.get("published", {}))
        )
    return len(result["items"] if "items" in result else result.get("groups", []))


async def write_receipt(
    engine: AsyncEngine | AsyncConnection,
    ctx: RequestContext,
    read: Read,
    *,
    source: str,
    tool: str,
    request: Data,
    result: Data,
    resources: set[str],
    definitions: set[str],
    snapshots: dict[str, int],
    cutoff: datetime | None = None,
    precheck_source: str | None = None,
) -> None:
    """首页写入清单引用，续页串行追加。重复读取同一页必须得到同一份证据。"""
    now = ctx.clock()
    args = {k: v for k, v in request.items() if k != "cursor"}
    query_digest = canonical.digest(args)
    digest = page_digest(result)
    page = result["page"]
    receipt = UUID(result["receipt"])
    common = {"id": receipt, "page": page, "now": now, "done": "next" not in result}
    async with engine.begin() if isinstance(engine, AsyncEngine) else nullcontext(engine) as tx:
        if page == 1:
            first = now
            versions = {k: read.versions[k] for k in definitions}
            await tx.execute(
                text("""
                INSERT INTO platform.receipt (id,read_at,actor,application,purpose,source,tool,
                    request,request_digest,manifest,release,snapshots,definitions,row_scope,
                    page_size,total,complete,pages,result_digest,cutoff)
                VALUES (:id,:now,:actor,:app,:purpose,:source,:tool,CAST(:request AS jsonb),
                    :hash,:manifest,:release,CAST(:snapshots AS jsonb),CAST(:definitions AS jsonb),
                    CAST(:scope AS jsonb),:size,:total,:done,1,:chain,:cutoff)
            """),
                {
                    **common,
                    "actor": ctx.actor,
                    "app": ctx.application,
                    "purpose": ctx.authorization.purpose if ctx.authorization else None,
                    "source": source,
                    "tool": tool,
                    "request": canonical.encode(args).decode(),
                    "hash": query_digest,
                    "manifest": read.id,
                    "release": read.release,
                    "snapshots": json.dumps(snapshots),
                    "definitions": json.dumps(versions),
                    "scope": json.dumps(result["rowScope"]),
                    "size": int(args.get("pageSize", 50)),
                    "total": result.get("total"),
                    "chain": chain("", digest),
                    "cutoff": cutoff,
                },
            )
            dedup = canonical.digest(
                [
                    str(ctx.actor),
                    str(ctx.application),
                    tool,
                    precheck_source or source,
                    query_digest,
                    read.release,
                    int(now.timestamp()) // 300,
                ]
            )
            if source != "precheck":
                await record_usage(tx, ctx, resources, "read", source, dedup, now)
            elif precheck_source is not None:
                await record_usage(tx, ctx, resources, "precheck", precheck_source, dedup, now)
        else:
            row = (
                await tx.execute(
                    text("""
                SELECT read_at,pages,complete,result_digest FROM platform.receipt
                WHERE id=:id AND manifest=:manifest AND request_digest=:hash FOR UPDATE
            """),
                    {**common, "manifest": read.id, "hash": query_digest},
                )
            ).one_or_none()
            if not row or page > row.pages + 1:
                raise DomainError("invalid_cursor")
            first = row.read_at
            if page <= row.pages:
                stored = await tx.scalar(
                    text("""
                    SELECT digest FROM platform.receipt_page
                    WHERE receipt=:id AND first_read=:first AND page=:page
                """),
                    {**common, "first": first},
                )
                if stored != digest:
                    raise DomainError("invalid_cursor")
                return
            if row.complete:
                raise DomainError("invalid_cursor")
            await tx.execute(
                text("""
                UPDATE platform.receipt SET pages=:page,complete=:done,result_digest=:chain
                WHERE id=:id AND read_at=:first
            """),
                {**common, "first": first, "chain": chain(row.result_digest, digest)},
            )
        await tx.execute(
            text("""
            INSERT INTO platform.receipt_page(receipt,first_read,page,cursor_digest,row_count,digest,read_at)
            VALUES(:id,:first,:page,:cursor,:count,:digest,:now)
        """),
            {
                **common,
                "first": first,
                "digest": digest,
                "cursor": canonical.digest(request["cursor"]) if page > 1 else None,
                "count": _row_count(result),
            },
        )
