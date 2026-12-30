"""表清单和当前结构仅从平台目录读取，抽样与已发布的使用关系独立读取。"""

from collections.abc import Awaitable, Callable, Collection, Mapping
from dataclasses import dataclass, field
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra import audit, idempotency
from ...infra.config import CursorKeys
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.pagination import Cursor, page_size
from .connections import authorize, manage, one, view
from .discovery import Location, discover
from .events import changed, request_poll
from .identity import lock_table
from .probe import UNAVAILABLE, Probe
from .uses import EmptyUses, TableUses

type TableSpecs = Callable[[AsyncConnection, int], Awaitable[Mapping[UUID, Data]]]


@dataclass
class Catalog:
    engine: AsyncEngine
    probe: Probe
    uses: TableUses = field(default_factory=EmptyUses)
    specs: TableSpecs | None = None

    async def published(self, conn: AsyncConnection, release: int) -> Mapping[UUID, Data]:
        """只按指定发布取完整约束，不能从按查看人裁剪的映射推断。"""
        if self.specs is None:
            raise DomainError("dependency_unavailable", "暂时无法读取发布目录。")
        return await self.specs(conn, release)

    async def namespaces(self, ctx: RequestContext, domain: UUID | None, connection: UUID) -> Data:
        view(ctx, domain)
        async with self.engine.connect() as conn:
            names = await conn.scalar(
                text("""
                SELECT CASE WHEN synced_at IS NULL THEN '{}'::text[] ELSE discovered_namespaces END
                FROM platform.data_connection WHERE id=:id AND status='enabled'
            """),
                {"id": connection},
            )
            if names is None:
                raise DomainError("not_found")
            return {"items": names}

    async def mappings(self, ctx: RequestContext, domain: UUID | None, table: UUID) -> Data:
        view(ctx, domain)
        async with self.engine.connect() as conn:
            await require_visible(conn, table)
            result = await self.uses.visible(conn, ctx, table)
            return {
                "available": result["available"],
                "hidden": result["hidden"],
                "items": [
                    {key: item[key] for key in ("definitionId", "name", "columns")}
                    for item in result["items"]
                ],
            }


_SUMMARY = """
    t.id, t.connection_id AS "connectionId",c.name AS "connectionName",c.catalog,
    t.namespace,t.name,t.status,t.identity_state AS identity,t.table_uuid AS "tableUuid",
    t.revision,t.schema_id AS "schemaId",t.main_snapshot::text AS "snapshotId",
    t.estimated_rows AS "estimatedRows",t.warning,t.synced_at AS "syncedAt",
    (t.id=ANY(CAST(:used AS uuid[]))) AS "inUse"
"""
_FROM = """
 FROM platform.data_table t JOIN platform.data_connection c ON c.id=t.connection_id
"""
_ENABLED = """
 c.status='enabled' AND c.synced_at IS NOT NULL
   AND (cardinality(c.namespaces)=0 OR t.namespace=ANY(c.namespaces))
"""
_VISIBLE = " WHERE " + _ENABLED
_SCHEMA_AVAILABLE = """
 (s.schema_id=t.schema_id OR c.report->'checks' @>
    '[{"key":"schemaHistory","status":"passed"}]'::jsonb)
"""
_SOURCE = _FROM + _VISIBLE
_DETAIL = (
    "SELECT "
    + _SUMMARY
    + """,
    t.partitions AS partition,t.format_version AS "formatVersion",t.schema_source AS "schemaSource",
    t.source_timezone AS "sourceTimezone",c.source_timezone AS "connectionTimezone",t.changes,
    t.previous_id AS "previousTableId",s.columns,t.watermark,t.stale_after_minutes AS "staleAfterMinutes",
    t.settings_revision AS "settingsRevision",c.revision AS "connectionRevision"
    """
    + _FROM
    + " LEFT JOIN platform.data_schema s ON s.table_id=t.id AND s.schema_id=t.schema_id"
    + _VISIBLE
)


def _detail(row: Data) -> Data:
    """游标签发后再把概要和完整结构分开，与单表详情保持同一形状。"""
    result = {
        k: row.pop(k)
        for k in (
            "partition",
            "formatVersion",
            "schemaSource",
            "sourceTimezone",
            "connectionTimezone",
            "changes",
            "previousTableId",
            "columns",
            "watermark",
            "staleAfterMinutes",
            "settingsRevision",
            "connectionRevision",
        )
    }
    return {"table": row, **result}


async def require_visible(conn: AsyncConnection, table: UUID) -> None:
    if not await conn.scalar(text("SELECT 1 " + _SOURCE + " AND t.id=:id"), {"id": table}):
        raise DomainError("not_found")


async def check_sources(tx: AsyncConnection, tables: Collection[UUID]) -> dict[UUID, Data]:
    """在检查清单事务内批量读目录。新映射不依赖发布用途，失效的来源保留状态供诊断。"""
    if not tables:
        return {}
    rows = await tx.execute(
        text(f"""
            SELECT t.id::text AS "tableId",t.table_uuid::text AS "tableUuid",t.namespace,t.name,
                t.connection_id::text AS "connectionId",t.status,t.identity_state AS identity,
                ({_ENABLED}) AS enabled,t.schema_id AS "schemaId",coalesce(d.columns,'[]'::jsonb) AS columns,
                t.source_timezone AS "sourceTimezone",c.source_timezone AS "connectionTimezone",
                t.settings_revision AS "settingsRevision",c.revision AS "connectionRevision",
                t.main_snapshot AS "snapshotId",s.schema_id AS "snapshotSchemaId",
                coalesce(h.columns,'[]'::jsonb) AS "snapshotColumns"
            {_FROM}
            LEFT JOIN platform.data_schema d ON d.table_id=t.id AND d.schema_id=t.schema_id
            LEFT JOIN platform.data_snapshot s ON s.table_id=t.id AND s.snapshot_id=t.main_snapshot
            LEFT JOIN platform.data_schema h ON h.table_id=t.id AND h.schema_id=s.schema_id
                AND NOT s.expired AND {_SCHEMA_AVAILABLE}
            WHERE t.id=ANY(CAST(:tables AS uuid[]))
        """),
        {"tables": list(tables)},
    )
    return {UUID(row["tableId"]): dict(row) for row in rows.mappings()}


async def list_tables(
    catalog: Catalog,
    ctx: RequestContext,
    keys: CursorKeys,
    *,
    domain: UUID | None = None,
    connection: UUID | None = None,
    namespace: str | None = None,
    q: str | None = None,
    in_use: bool | None = None,
    cursor: str | None = None,
    page_size_hint: int | None = None,
) -> Data:
    """游标随授权代次、发布、域、来源和筛选条件绑定。只读取请求页。"""
    view(ctx, domain)
    term = (q or "").strip()
    if "\x00" in (namespace or ""):
        raise DomainError("invalid_input")
    binding = Cursor(
        ctx,
        keys,
        {
            "list": "data.tables",
            "domain": str(domain),
            "connection": str(connection),
            "namespace": namespace,
            "q": term,
            "used": in_use,
        },
    )
    args: Data = {}
    sql = "SELECT " + _SUMMARY + _SOURCE + " AND t.status<>'replaced'"
    if connection:
        sql += " AND t.connection_id=:connection"
        args["connection"] = connection
    if namespace:
        sql += " AND t.namespace=:ns"
        args["ns"] = namespace
    if in_use is not None:
        sql += " AND (t.id=ANY(CAST(:used AS uuid[])))=:flag"
        args["flag"] = in_use
    return await _table_page(catalog, binding, sql, args, term, cursor, page_size_hint)


async def list_compatible_tables(
    catalog: Catalog,
    ctx: RequestContext,
    keys: CursorKeys,
    *,
    domain: UUID | None = None,
    connection: UUID,
    exclude_table: UUID,
    native_types: tuple[str, ...],
    q: str | None = None,
    cursor: str | None = None,
    page_size_hint: int | None = None,
) -> Data:
    """先按当前结构筛选同连接的可用表，再分页返回完整列清单。"""
    view(ctx, domain)
    term = (q or "").strip()
    binding = Cursor(
        ctx,
        keys,
        {
            "list": "data.compatible_tables",
            "domain": str(domain),
            "connection": str(connection),
            "exclude": str(exclude_table),
            "types": native_types,
            "q": term,
        },
    )
    sql = (
        _DETAIL
        + """
        AND t.connection_id=:connection AND t.id<>:exclude
        AND t.status='listed' AND t.identity_state='confirmed'
        AND t.id<>ALL(CAST(:used AS uuid[]))
        AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(s.columns) col
            WHERE col->'supported'='true'::jsonb
              AND col->>'nativeType'=ANY(CAST(:types AS text[]))
        )
    """
    )
    args = {"connection": connection, "exclude": exclude_table, "types": list(native_types)}
    page = await _table_page(catalog, binding, sql, args, term, cursor, page_size_hint)
    page["items"] = [_detail(row) for row in page["items"]]
    return page


async def _table_page(
    catalog: Catalog,
    binding: Cursor,
    sql: str,
    args: Data,
    term: str,
    cursor: str | None,
    size: int | None,
) -> Data:
    """每页只取一次当前发布的引用，筛选和返回的占用标记共用这份结果。"""
    if "\x00" in term:
        raise DomainError("invalid_input")
    args["limit"] = page_size(size) + 1
    if term:
        sql += " AND strpos(lower(t.namespace||'.'||t.name),lower(:term))>0"
        args["term"] = term
    if cursor:
        ns, name, last = await binding.read(cursor)
        sql += " AND (t.namespace,t.name,t.id)>(:last_ns,:last_name,:last_id)"
        args.update(last_ns=ns, last_name=name, last_id=UUID(last))
    async with catalog.engine.connect() as conn:
        args["used"] = list(await catalog.uses.referenced(conn))
        sql = (
            "SELECT to_jsonb(result) FROM ("
            + sql
            + " ORDER BY t.namespace,t.name,t.id LIMIT :limit) result"
        )
        rows = await conn.scalars(text(sql), args)
        return binding.page(list(rows), size, ["namespace", "name", "id"])


async def table_info(
    catalog: Catalog, ctx: RequestContext, table: UUID, domain: UUID | None = None
) -> Data:
    """读取当前结构，不因缺快照而屏蔽空表，也不将最近指针当作已发布读取点。"""
    view(ctx, domain)
    async with catalog.engine.connect() as conn:
        row: Data | None = await conn.scalar(
            text("SELECT to_jsonb(r) FROM (" + _DETAIL + " AND t.id=:id) r"),
            {"id": table, "used": list(await catalog.uses.referenced(conn))},
        )
        if not row:
            raise DomainError("not_found")
        return _detail(row)


async def confirm_identity(
    catalog: Catalog, ctx: RequestContext, table: UUID, revision: int, basis: str, key: str
) -> idempotency.Result:
    """管理员只能确认已观察到的当前表，不能把新表接回旧表的引用。"""
    manage(ctx)
    if not basis.strip() or "\x00" in basis:
        raise DomainError("invalid_input", "请填写核对表来源和键的依据。")

    async def apply(
        conn: AsyncConnection, caller: RequestContext, params: Data
    ) -> idempotency.Reference:
        row = (
            (
                await conn.execute(
                    text(
                        """
            SELECT t.*,c.catalog,c.sync_error """
                        + _SOURCE
                        + " AND t.id=:id FOR SHARE OF c"
                    ),
                    {"id": table},
                )
            )
            .mappings()
            .first()
        )
        if not row:
            raise DomainError("not_found")
        if row["sync_error"]:
            raise DomainError("state_conflict", "请先重新同步目录，再确认表身份。")
        await lock_table(conn, table)
        if revision != row["revision"]:
            raise DomainError("precondition_failed", revision=row["revision"])
        if row["identity_state"] != "pending" or row["status"] != "listed":
            raise DomainError("state_conflict", "请刷新表的身份状态。")
        cfg = await one(conn, str(row["connection_id"]))
        location = Location(row["catalog"], row["namespace"], row["name"])
        try:
            live = await discover(catalog.probe, caller.trace, cfg, location)
        except (*UNAVAILABLE, ValueError, KeyError, TypeError, IndexError):
            raise DomainError("dependency_unavailable", "无法核对当前来源，请重新同步。") from None
        if (
            live.uuid != row["table_uuid"]
            or live.main != row["main_snapshot"]
            or live.version != row["metadata_version"]
        ):
            raise DomainError("state_conflict", "来源已变化或身份不可核实，请重新同步后再确认。")
        await authorize(conn, caller, writing=True)
        saved = await conn.scalar(
            text("""
            UPDATE platform.data_table SET identity_state='confirmed',warning=NULL,revision=revision+1,
            confirmed_seq=(SELECT coalesce(max(seq),0) FROM platform.data_main_change WHERE table_id=:id),
            confirmation=jsonb_build_object('actor',CAST(:actor AS text),'basis',CAST(:basis AS text),'at',clock_timestamp())
            WHERE id=:id AND revision=:expected RETURNING revision
        """),
            params | {"actor": str(caller.actor)},
        )
        if saved is None:
            latest = await conn.scalar(
                text("SELECT revision FROM platform.data_table WHERE id=:id"), {"id": table}
            )
            raise DomainError("precondition_failed", revision=latest)
        if table in await catalog.uses.referenced(conn):
            await changed(conn, caller.trace, table, state="confirmed", revision=saved)
            await request_poll(conn, caller.trace)
        await audit.append(
            conn,
            caller,
            operation="data.confirm_identity",
            object_ref=str(table),
            decision="allow",
            reason="authorized",
        )
        return idempotency.Reference({"id": str(table), "revision": saved}, 200, caller.release)

    async def render(conn: AsyncConnection, caller: RequestContext, ref: Data) -> Data:
        return ref

    return await idempotency.Operation("data.confirm_identity", authorize, apply, render).run(
        catalog.engine, ctx, key, {"id": str(table), "expected": revision, "basis": basis.strip()}
    )
