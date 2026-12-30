"""按布局自己的修订号合并坐标，不覆盖调用人没有看到或没有移动的卡片。"""

import json
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data, Operation, Reference, Result
from ..access import api as access
from .definitions import Definitions
from .graph import card_ids, project

_CREATE = text("""
    INSERT INTO platform.graph_layout(domain_id,label_key,positions,updated_by)
    VALUES (:domain,:label,CAST(:positions AS jsonb),:actor)
    ON CONFLICT (domain_id,label_key) DO NOTHING RETURNING revision
""")
_UPDATE = text("""
    UPDATE platform.graph_layout
    SET positions=positions || CAST(:positions AS jsonb),
        revision=revision+1,updated_by=:actor,updated_at=clock_timestamp()
    WHERE domain_id=:domain AND label_key=:label AND revision=:expected
    RETURNING revision
""")


async def save_layout(
    definitions: Definitions,
    ctx: RequestContext,
    key: str,
    domain: UUID,
    label: str,
    change: UUID | None,
    expected: int | None,
    positions: list[Data],
) -> Result:
    """首次创建和更新都在写入语句中检查条件。幂等重试只返回当次修订号。"""
    access.web_only(ctx)
    coords = {p["id"]: {"x": p["x"], "y": p["y"]} for p in positions}
    if len(coords) != len(positions):
        raise DomainError("invalid_input", "同一张卡片只能保存一个位置。")

    async def authorize(conn: AsyncConnection, caller: RequestContext) -> None:
        actor = caller.actor
        await access.lock_generation_shared(conn)
        caller.authz_generation = await access.read_access(conn, caller)
        if not actor or actor != caller.actor:
            raise DomainError("unauthenticated")
        access.web_only(caller)
        access.require(caller, access.Operation.EDIT, access.ResourceRef(domain))
        if change:
            item = await definitions.read_change(conn, caller, change)
            if item is None or item.status != "draft":
                raise DomainError("not_found")

    async def apply(conn: AsyncConnection, caller: RequestContext, params: Data) -> Reference:
        graph = await project(conn, caller, change, domain, label)
        if not coords.keys() <= card_ids(graph):
            raise DomainError("not_found")
        target = {"domain": domain, "label": label}
        revision = await conn.scalar(
            _CREATE if expected is None else _UPDATE,
            {
                **target,
                "positions": json.dumps(coords),
                "actor": caller.actor,
                "expected": expected,
            },
        )
        if revision is None:
            current = await conn.scalar(
                text(
                    "SELECT revision FROM platform.graph_layout WHERE domain_id=:domain AND label_key=:label"
                ),
                target,
            )
            raise DomainError("precondition_failed", revision=current or 0)
        return Reference({"revision": revision}, 200, caller.release)

    async def receipt(conn: AsyncConnection, caller: RequestContext, ref: Data) -> Data:
        return ref

    return await Operation("graph.layout", authorize, apply, receipt).run(
        definitions.engine,
        ctx,
        key,
        {
            "domain": str(domain),
            "label": label,
            "change": str(change) if change else None,
            "expected": expected,
            "positions": coords,
        },
    )
