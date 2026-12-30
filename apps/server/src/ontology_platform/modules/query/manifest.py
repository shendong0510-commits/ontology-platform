"""在同一平台库快照内核对授权、发布和全量读取点。离开事务后才读湖。"""

import base64
import hashlib
import json
from collections.abc import Awaitable, Callable
from dataclasses import asdict, dataclass, replace
from datetime import datetime, timedelta
from uuid import UUID, uuid7

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra import canonical
from ...infra.config import CursorKeys
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.pagination import Cursor
from ..access import api as access
from ..data import api as data
from ..ontology import api as ontology

type CommitSeqSource = Callable[[AsyncConnection], Awaitable[int]]
type ReadCheck = Callable[[ontology.DefinitionGraph, ontology.DefinitionGraph, datetime], None]
LIFETIME = timedelta(hours=24)


async def no_commits(tx: AsyncConnection) -> int:
    """行动写入接通前尚无可见提交。"""
    return 0


def freeze(point: data.ReadPoint) -> Data:
    """保留读取时的列身份和水位，不能用随后同步的结构解释旧行。"""
    if point.state != "ok" or not point.location:
        return {"state": point.state, "reason": point.reason}
    coverage = point.coverage
    return {
        "state": "ok",
        "location": asdict(point.location),
        "snapshot": point.snapshot,
        "schema": point.schema_id,
        "columns": [asdict(c) for c in point.columns.values()],
        "zone": point.zone.key if point.zone else None,
        "stale": point.stale_after.total_seconds(),
        "covered": coverage.covered_until.isoformat() if coverage.covered_until else None,
        "declared": coverage.declared_at.isoformat() if coverage.declared_at else None,
        "unknown": coverage.reason,
        "behind": bool(point.behind),
    }


@dataclass(frozen=True)
class SavedManifest:
    """由已核对读取人、应用的回执取回，普通查询参数不能构造。"""

    id: UUID
    release: int
    opened_at: datetime
    commit_seq: int
    points: dict[str, Data]


@dataclass(frozen=True)
class Read:
    id: UUID
    release: int
    commit_seq: int
    opened_at: datetime
    points: dict[str, Data]
    graph: ontology.DefinitionGraph
    current: ontology.DefinitionGraph
    removed: dict[str, Data]
    versions: dict[str, int]
    zone: str | None

    def point(self, table: str) -> Data:
        """只拒绝本次实际要读的表，其他表先前的失败不影响本次读取。"""
        point = self.points.get(table)
        if not point or point["state"] == "not_ready":
            raise DomainError("data_not_ready")
        if point["state"] != "ok":
            raise DomainError("data_unavailable", point.get("reason"))
        return point

    def version(self, snapshots: dict[str, int]) -> str:
        raw = canonical.encode([sorted(snapshots.items()), self.commit_seq])
        return base64.b32encode(hashlib.sha256(raw).digest()[:16]).decode().rstrip("=")


@dataclass(frozen=True)
class Continuation:
    receipt: UUID
    page: int
    key: object
    values: list[object] | None
    similar: bool
    policy: str
    total: int | None


def binding(
    ctx: RequestContext,
    keys: CursorKeys,
    tool: str,
    args: Data,
    source: str,
    release: int,
    manifest: UUID,
) -> Cursor:
    """清单与发布号在游标头中可定位，同时作为验签绑定项，不能自行更换。"""
    request = {k: v for k, v in args.items() if k != "cursor"}
    return Cursor(
        replace(ctx, release=release), keys, [tool, source, ctx.client_id, request], str(manifest)
    )


async def resume(
    ctx: RequestContext, keys: CursorKeys, tool: str, args: Data, source: str
) -> tuple[int, UUID, Continuation]:
    async def short(last: Data) -> list[object]:
        # 排序值溢出时，编译器按原清单和主键取回，不在验签前访问存储。
        return [None, last]

    try:
        version, identifier, signed = args["cursor"].split(":", 2)
        release, manifest = int(version), UUID(identifier)
        if str(release) != version or str(manifest) != identifier:
            raise DomainError("invalid_cursor")
    except ValueError as exc:
        raise DomainError("invalid_cursor") from exc
    values, last = await binding(ctx, keys, tool, args, source, release, manifest).read(
        signed, short
    )
    return (
        release,
        manifest,
        Continuation(
            UUID(last["receipt"]),
            last["page"],
            last["key"],
            values,
            last["similar"],
            last["policy"],
            last.get("total"),
        ),
    )


async def open_read(
    engine: AsyncEngine,
    ctx: RequestContext,
    args: Data,
    commits: CommitSeqSource,
    *,
    pinned: tuple[int, UUID] | None = None,
    check: ReadCheck | None = None,
    history: SavedManifest | None = None,
    persist: bool = True,
) -> Read:
    """只在没有清单时插入。跨协议传来的身份必须仍对应事务内的授权代次。"""
    if not ctx.actor:
        raise DomainError("unauthenticated")
    if ctx.system_operation is not None:
        raise DomainError("forbidden")
    if ctx.application is not None and (
        not ctx.authorization or not ctx.authorization.active or "platform:read" not in ctx.scopes
    ):
        raise DomainError("forbidden")
    now = ctx.clock()
    ref = pinned[1] if pinned else UUID(args["dataSnapshot"]) if "dataSnapshot" in args else None
    if history:
        ref = history.id
    async with engine.begin() as tx:
        await tx.execute(
            text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ" + (", READ ONLY" if ref else ""))
        )
        generation = await access.current_generation(tx)
        current = await ontology.current_release(tx, ctx)
        if generation != ctx.authz_generation or current != ctx.release:
            raise DomainError(
                "invalid_cursor" if pinned else "state_conflict",
                "读取权限或发布已变化，请重新查询。",
            )
        if history:
            release, opened = history.release, history.opened_at
            seq, points = history.commit_seq, history.points
        elif ref:
            row = (
                await tx.execute(
                    text("""
                SELECT release,opened_at,commit_seq,points FROM platform.read_manifest
                WHERE id=:id AND actor=:actor AND application IS NOT DISTINCT FROM :app
            """),
                    {"id": ref, "actor": ctx.actor, "app": ctx.application},
                )
            ).one_or_none()
            if not row or now >= row.opened_at + LIFETIME:
                raise DomainError("snapshot_expired")
            release, opened, seq, points = row
            if args.get("release", release) != release or (pinned and pinned[0] != release):
                raise DomainError("invalid_input", "发布号与读取清单不一致。")
        else:
            release = int(args.get("release", current))
            opened = now
        if release < 0 or release > current:
            raise DomainError("invalid_input", "发布号不存在。")
        if (
            not history
            and release < current
            and now >= await ontology.release_time(tx, release + 1) + LIFETIME
        ):
            raise DomainError("snapshot_expired")
        graph = await ontology.definition_graph(tx, release)
        policy = graph if current == release else await ontology.definition_graph(tx, current)
        if check is not None:
            # 定义和权限与清单保持同一快照。拒绝的请求不读取各表水位，也不留下清单。
            check(graph, policy, opened)
        missing = list(graph.owners.keys() - policy.owners.keys())
        removed = await ontology.last_properties(tx, current, missing)
        versions = await ontology.definition_versions(tx, release)
        zone = await access.business_timezone(tx)
        if ref is None:
            specs = await ontology.table_specs(tx, release)
            selected = await data.read_points(tx, {k: v["digest"] for k, v in specs.items()})
            ref, seq = uuid7(), await commits(tx)
            points = {str(k): freeze(p) for k, p in selected.items()}
            if not persist:
                # 工作台的数量概览不会续页，也不产生可复用的读取清单。
                return Read(
                    ref, release, seq, opened, points, graph, policy, removed, versions, zone
                )
            await tx.execute(
                text("""
                INSERT INTO platform.read_manifest(id,actor,application,release,generation,
                    commit_seq,opened_at,points)
                VALUES(:id,:actor,:app,:release,:generation,:seq,:opened,CAST(:points AS jsonb))
            """),
                {
                    "id": ref,
                    "actor": ctx.actor,
                    "app": ctx.application,
                    "release": release,
                    "generation": generation,
                    "seq": seq,
                    "opened": opened,
                    "points": json.dumps(points),
                },
            )
    return Read(ref, release, seq, opened, points, graph, policy, removed, versions, zone)
