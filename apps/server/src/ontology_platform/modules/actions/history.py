"""行动记录和收件箱仅供工作台。详情及导出沿用提交查证的逐参数授权。"""

import json
from collections.abc import Awaitable, Callable
from datetime import datetime
from urllib.parse import quote
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import audit, canonical, idempotency, outbox
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ...infra.pagination import Cursor, page_size
from ..access import api as access
from ..ontology import api as ontology
from . import notifications, operations
from .submission import Submissions
from .visibility import VISIBLE, receipt, visible_scope

type ReadApps = Callable[[AsyncConnection, set[UUID]], Awaitable[dict[UUID, Data]]]
type InboxScope = Callable[[AsyncConnection, RequestContext], Awaitable[Data]]


async def attach_titles(
    tx: AsyncConnection, ctx: RequestContext, graph: ontology.DefinitionGraph, rows: list[Data]
) -> None:
    """只用本次行动实际写入、当前仍可见的标题。整页一次读取，不取其他参数。"""
    titles = {}
    for stable in {str(row["main_type"]) for row in rows}:
        doc = graph.effective(stable)
        title = UUID(doc["title"])
        scope = access.scope(ctx, ontology.object_policy(doc, ctx.release))
        if scope.properties is not None and title not in scope.properties:
            continue
        if any(item.property_id == title for item in scope.withheld):
            continue
        titles[stable] = str(title)
    if not titles:
        return
    selected = {row["id"]: row for row in rows if str(row["main_type"]) in titles}
    result = await tx.execute(
        text("""
        SELECT o.id, e.value_text
        FROM platform.action_operation o
        JOIN action_data.property_edit e
          ON (e.object_type,e.object_key,e.commit_seq,e.operation_id)
           = (o.main_type,o.main_key,o.commit_seq,o.id)
        WHERE o.id=ANY(CAST(:operations AS uuid[]))
          AND e.property_id=CAST(CAST(:titles AS jsonb)->>CAST(o.main_type AS text) AS uuid)
        """),
        {"operations": list(selected), "titles": json.dumps(titles)},
    )
    for operation, value in result:
        if value and value.strip():
            selected[operation]["object_title"] = value


def summary(
    row: Data, graph: ontology.DefinitionGraph, progress: Data, apps: dict[UUID, Data]
) -> Data:
    operation: Data = {
        "operationId": str(row["id"]),
        "createdAt": row["created_at"].isoformat(),
        "action": row["original"]["action"],
        "actionName": graph.documents[str(row["action_id"])]["name"],
        "objectType": graph.names[str(row["main_type"])],
        "object": row["original"]["object"],
        "actor": row["actor_name"],
        "source": row["source"],
        "status": row["status"],
        "progress": progress,
    }
    if title := row.get("object_title"):
        operation["objectTitle"] = title
    app = apps.get(row["application"])
    if app:
        operation["application"] = app["apiName"]
    if row["purpose"]:
        operation["purpose"] = row["purpose"]
    if row["run"]:
        operation["run"] = row["run"]
        if app and app["template"]:
            operation["runUrl"] = app["template"].replace("{run}", quote(row["run"], safe=""))
    return operation


class History:
    def __init__(self, submissions: Submissions, apps: ReadApps, inbox_scope: InboxScope):
        self.submissions = submissions
        self.reader = submissions.reader
        self.apps = apps
        self.inbox_scope = inbox_scope

    async def authorize(self, tx: AsyncConnection, ctx: RequestContext) -> None:
        access.web_only(ctx)
        await self.submissions.authorize(tx, ctx)

    async def records(
        self, ctx: RequestContext, filters: Data, size: int | None, token: str | None
    ) -> Data:
        limit = page_size(size)
        start, end = filters.get("start"), filters.get("end")
        if any(d is not None and d.tzinfo is None for d in (start, end)) or (
            start and end and start >= end
        ):
            raise DomainError("invalid_input", "请填写带时区的起止时刻，结束时间应晚于开始时间。")
        async with self.reader.engine.begin() as tx:
            await self.authorize(tx, ctx)
            graph = await ontology.definition_graph(tx, ctx.release)
            args = visible_scope(ctx, graph, listing=True, action=filters.get("action", ""))
            args.update(filters, size=limit + 1)
            cursor = Cursor(
                ctx, self.reader.keys, {k: str(v) for k, v in filters.items()}, "action.records"
            )
            where = [VISIBLE]
            for param, clause in (
                ("start", "o.created_at>=:start"),
                ("end", "o.created_at<:end"),
                ("object", "o.main_key=:object"),
                ("actor", "strpos(lower(m.name),lower(:actor))>0"),
                ("status", "o.status=:status"),
                ("source", "o.source=:source"),
            ):
                if param in filters:
                    where.append(clause)
            if token:
                when, ref = await cursor.read(token)
                args.update(when=datetime.fromisoformat(when), ref=UUID(ref))
                where.append("(o.created_at,o.id)<(:when,:ref)")
            # 列表不取参数、摘要和条件正文。过滤和翻页在数据库内完成。
            records = await tx.execute(
                text(f"""
                SELECT o.id,o.created_at,o.action_id,o.main_type,o.source,o.status,o.application,
                    o.purpose,o.run,m.name AS actor_name,
                    jsonb_build_object('action',o.original->'action','object',o.original->'object') AS original
                FROM platform.action_operation o JOIN platform.member m ON m.id=o.actor
                WHERE {" AND ".join(where)} ORDER BY o.created_at DESC,o.id DESC LIMIT :size
            """),
                args,
            )
            rows = [dict(r) for r in records.mappings()]
            await attach_titles(tx, ctx, graph, rows)
            delivery = await notifications.deliveries(tx, [str(r["id"]) for r in rows])
            apps = await self.apps(tx, {r["application"] for r in rows if r["application"]})
            items = [
                summary(row, graph, delivery[str(row["id"])]["progress"], apps) for row in rows
            ]
            return cursor.page(items, limit, ["createdAt", "operationId"])

    async def detail(self, ctx: RequestContext, operation: UUID) -> Data:
        async with self.reader.engine.begin() as tx:
            await self.authorize(tx, ctx)
            graph = await ontology.definition_graph(tx, ctx.release)
            row = await receipt(tx, ctx, graph, operation)
            # 必须在拼接任何原值、摘要、通知状态之前核对原参数映射及当前对象。
            result = await operations.replay(tx, ctx, self.reader, row)
            attempts = await tx.execute(
                text("""
                SELECT attempt_id,request_id,received_at,replayed FROM platform.action_attempt
                WHERE operation_id=:id ORDER BY received_at,attempt_id
            """),
                {"id": operation},
            )
            delivery = (await notifications.deliveries(tx, [str(operation)], detail=True))[
                str(operation)
            ]
            apps = await self.apps(tx, {row["application"]} if row["application"] else set())
            await attach_titles(tx, ctx, graph, [row])
            info = summary(row, graph, delivery["progress"], apps)
            original = row["original"]
            return {
                "operation": info,
                "intentId": row["intent_id"],
                "version": original["version"],
                "conditionVersion": row["condition_version"],
                "parameters": original["parameters"],
                "parameterDigest": canonical.digest(original["parameters"]),
                "evidence": [str(item) for item in row["evidence"]],
                "attempts": [
                    {
                        "attemptId": r.attempt_id,
                        "requestId": str(r.request_id),
                        "receivedAt": r.received_at.isoformat(),
                        "replayed": r.replayed,
                    }
                    for r in attempts
                ],
                "result": result,
                "notifications": delivery["notifications"],
                "canRedeliver": bool(
                    delivery["progress"]["failed"] and access.can(ctx, access.Operation.REDELIVER)
                ),
            }

    async def messages(self, ctx: RequestContext, size: int | None, token: str | None) -> Data:
        async with self.reader.engine.begin() as tx:
            await self.authorize(tx, ctx)
            graph = await ontology.definition_graph(tx, ctx.release)
            cursor = Cursor(ctx, self.reader.keys, {}, "action.inbox")
            return await notifications.messages(
                tx,
                ctx,
                {**visible_scope(ctx, graph), **await self.inbox_scope(tx, ctx)},
                cursor,
                size,
                token,
            )

    async def update(
        self,
        ctx: RequestContext,
        key: str,
        *,
        operation: UUID | None = None,
        message: UUID | None = None,
    ) -> idempotency.Result:
        name = (
            "action.redeliver"
            if operation
            else "notifications.read"
            if message
            else "notifications.read_all"
        )

        async def authorize(tx: AsyncConnection, actor: RequestContext) -> None:
            await self.authorize(tx, actor)
            if operation:
                access.require(actor, access.Operation.REDELIVER)

        async def apply(
            tx: AsyncConnection, actor: RequestContext, params: Data
        ) -> idempotency.Reference:
            graph = await ontology.definition_graph(tx, actor.release)
            if operation:
                await receipt(tx, actor, graph, operation)
                count = await outbox.requeue(tx, "action.notify", str(operation), actor.trace)
                await audit.append(
                    tx,
                    actor,
                    operation=name,
                    object_ref=str(operation),
                    decision="allow",
                    reason="manual_retry",
                )
            else:
                scope = {**visible_scope(actor, graph), **await self.inbox_scope(tx, actor)}
                count = await notifications.mark(tx, actor, scope, message)
            return idempotency.Reference({"updated": count}, 200, actor.release)

        async def render(tx: AsyncConnection, actor: RequestContext, ref: Data) -> Data:
            return ref

        command = idempotency.Operation(name, authorize, apply, render)
        return await command.run(self.reader.engine, ctx, key, {"id": str(operation or message)})
