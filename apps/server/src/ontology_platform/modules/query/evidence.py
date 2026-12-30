"""读取回执只保存依据。打开历史清单后，使用当前行列权限重算原页。"""

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data
from ..access import api as access
from ..data import api as data
from ..ontology import api as ontology
from .calculations import replay_page
from .manifest import Read, SavedManifest, open_read
from .reader import ObjectReader, origin
from .receipts import page_digest
from .relations import verify_evidence

REPLAYABLE = {
    "query_objects",
    "lookup_objects",
    "aggregate_objects",
    "call_function",
    "get_metrics",
}


@dataclass(frozen=True)
class Evidence:
    id: UUID
    actor: UUID
    read_at: datetime
    source: str
    tool: str
    request: Data
    size: int
    complete: bool
    pages: int
    rows: int
    digest: str
    manifest: SavedManifest
    snapshots: dict[str, int]
    definitions: dict[str, int]
    scopes: list[Data]
    original_page: str | None

    @property
    def replayable(self) -> bool:
        return self.source not in {"trial", "precheck"} and self.tool in REPLAYABLE

    def require_replay(self) -> None:
        if not self.replayable:
            raise DomainError(
                "invalid_input",
                "该回执仅供查证。",
                fields=[field_error(["receipt"], "not_replayable")],
            )

    async def retained(self, tx: AsyncConnection) -> bool:
        if not self.snapshots:
            return True
        specs = await ontology.table_specs(tx, self.manifest.release)
        for key, snapshot in self.snapshots.items():
            table = UUID(key)
            if table not in specs or not await data.verified_snapshot(
                tx, table, snapshot, specs[table]["digest"]
            ):
                return False
        return True

    async def open(self, reader: ObjectReader, ctx: RequestContext) -> Read:
        """历史定义只用于解释当时的请求，权限随当前定义核对。"""
        read = await open_read(reader.engine, ctx, {}, reader.commits, history=self.manifest)
        try:
            if self.tool in {"call_function", "get_metrics"} and self.replayable:
                if reader.replayer is None:
                    raise DomainError("dependency_unavailable")
                reader.replayer.verify(ctx, self.request, read)
            verify_evidence(ctx, read, self.tool, self.request, self.scopes, self.definitions)
        except DomainError as error:
            if error.code in {"forbidden", "not_found", "property_not_released"}:
                raise DomainError("not_found") from error
            raise
        return read


async def load(
    reader: ObjectReader, ctx: RequestContext, receipt: UUID, page: int | None = None
) -> Evidence:
    """应用只处理自己的回执。工作台读取本人记录，管理员可核对其他成员的记录。"""
    if not ctx.actor:
        raise DomainError("unauthenticated")
    origin(ctx)
    async with reader.engine.connect() as tx:
        row = (
            await tx.execute(
                text("""
            SELECT r.*, m.opened_at, m.commit_seq, m.points, pages.rows, pages.original
              FROM platform.receipt r JOIN platform.read_manifest m ON m.id=r.manifest
              JOIN LATERAL (
                SELECT sum(row_count) AS rows, max(digest) FILTER(WHERE page=:page) AS original
                  FROM platform.receipt_page WHERE receipt=r.id AND first_read=r.read_at
              ) pages ON true
             WHERE r.id=:id AND (r.actor=:actor OR :admin)
               AND (CAST(:app AS uuid) IS NULL OR r.application=:app)
        """),
                {
                    "id": receipt,
                    "page": page,
                    "actor": ctx.actor,
                    "app": ctx.application,
                    "admin": ctx.is_admin,
                },
            )
        ).one_or_none()
    if not row or (page is not None and row.original is None):
        raise DomainError("not_found")
    return Evidence(
        id=receipt,
        actor=row.actor,
        read_at=row.read_at,
        source=row.source,
        tool=row.tool,
        request=row.request,
        size=row.page_size,
        complete=row.complete,
        pages=row.pages,
        rows=int(row.rows),
        digest=row.result_digest,
        snapshots=row.snapshots,
        definitions=row.definitions,
        scopes=row.row_scope,
        original_page=row.original,
        manifest=SavedManifest(
            row.manifest, row.release, row.opened_at, row.commit_seq, row.points
        ),
    )


async def describe(reader: ObjectReader, ctx: RequestContext, receipt: UUID) -> Data:
    evidence = await load(reader, ctx, receipt)
    read = await evidence.open(reader, ctx)
    actor = ctx.member_name
    if evidence.actor != ctx.actor:
        async with reader.engine.connect() as tx:
            actor = await access.member_name(tx, evidence.actor)
    sources = []
    for key, snapshot in sorted(evidence.snapshots.items()):
        location = read.point(key)["location"]
        sources.append(
            {
                "table": ".".join(location[k] for k in ("catalog", "namespace", "name")),
                "snapshot": str(snapshot),
            }
        )
    return {
        "receipt": str(receipt),
        "release": read.release,
        "actor": actor,
        "readAt": evidence.read_at.isoformat(),
        "source": evidence.source,
        "tool": evidence.tool,
        "pages": evidence.pages,
        "complete": evidence.complete,
        "replayable": evidence.replayable,
        "sources": sources,
    }


async def reread(reader: ObjectReader, ctx: RequestContext, receipt: UUID, page: int) -> Data:
    evidence = await load(reader, ctx, receipt, page)
    evidence.require_replay()
    read = await evidence.open(reader, ctx)
    async with reader.engine.connect() as tx:
        if not await evidence.retained(tx):
            raise DomainError("data_unavailable", "原快照已过期或无法核验。")
    args = dict(evidence.request)
    if evidence.tool != "get_metrics" and (evidence.tool != "call_function" or "keys" not in args):
        args["pageSize"] = evidence.size
    for n in range(1, page + 1):
        current = await replay_page(reader, ctx, args, evidence.tool, read, replay=receipt)
        if n == page:
            same = page_digest(current) == evidence.original_page
            result = {
                k: v
                for k, v in current.items()
                if k not in {"request", "next", "receipt", "dataSnapshot", "page", "release"}
            }
            break
        if "next" not in current:
            # 权限收窄后目标页可能不再存在，不能把之前一页当成这一页。
            result = {"rowScope": current["rowScope"], "items": []}
            same = False
            break
        args = {**args, "cursor": current["next"]}
    return {
        "receipt": str(receipt),
        "release": read.release,
        "page": page,
        "same": same,
        "result": result,
    }
