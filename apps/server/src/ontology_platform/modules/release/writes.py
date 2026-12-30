"""改动单写入顺序为锁单、复核权限、核对条件、保存并记审计，重放只返回结果引用。"""

from collections.abc import Awaitable, Callable, Collection
from typing import Literal
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra import audit, idempotency
from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data, Reference, Result
from ..access import api as access
from ..health import api as health
from ..ontology import api as ontology
from .changes import DraftContext, load, require_author


async def refresh(conn: AsyncConnection, ctx: RequestContext) -> None:
    """等锁后重读登录身份，持有授权代次共享锁至本次写入结束。"""
    actor = ctx.actor
    await access.lock_generation_shared(conn)
    ctx.authz_generation = await access.read_access(conn, ctx)
    if not actor or actor != ctx.actor:
        raise DomainError("unauthenticated")
    access.web_only(ctx)


async def receipt(conn: AsyncConnection, ctx: RequestContext, ref: Data) -> Data:
    """整单只回传修订。单项按原始内容重建这次分配的属性标识，幂等表不保留正文。"""
    if "contentId" not in ref:
        return ref
    document = await ontology.saved_document(
        conn, ctx, UUID(ref["changeId"]), UUID(ref["contentId"])
    )
    findings = health.check_definition(document)
    if document["kind"] == "actionType":
        findings.extend(await ontology.action_findings(conn, ctx, UUID(ref["changeId"]), document))
    return {
        **{key: value for key, value in ref.items() if key != "contentId"},
        "document": document,
        "findings": findings,
    }


def fields(data: Data) -> Data:
    """只规范化显式传入的字段，清空说明时保留空串。"""
    result: Data = {}
    for key in ("title", "description"):
        if key not in data:
            continue
        value = data[key]
        if value is None or "\x00" in value or (key == "title" and not value.strip()):
            raise DomainError("invalid_input", fields=[field_error([key], "请填写有效内容。")])
        result[key] = value.strip() if key == "title" else value
    if not result:
        raise DomainError("invalid_input")
    return result


async def create_change(
    engine: AsyncEngine, ctx: RequestContext, key: str, data: Data, *, working: bool = False
) -> Result:
    """手工单始终独立。工作草稿按作者和分组续用，只有空草稿能自动跟进发布基线。"""
    access.web_only(ctx)
    domain = UUID(data["mainDomainId"])
    operation = "change.working_draft" if working else "change.open"

    async def authorize(conn: AsyncConnection, caller: RequestContext) -> None:
        await refresh(conn, caller)
        access.require(caller, access.Operation.OPEN, access.ResourceRef(domain))

    async def apply(conn: AsyncConnection, caller: RequestContext, params: Data) -> Reference:
        values = (
            {"title": f"{caller.domains[domain].name[:190]}建模草稿"} if working else fields(params)
        )
        # 唯一索引只覆盖工作草稿。并发打开多张标签页也只创建一次，不能改写已有内容。
        row = (
            await conn.execute(
                text("""
                INSERT INTO platform.change_set AS c
                    (title,description,main_domain_id,author_id,base_release,is_working)
                VALUES (:title,:description,:domain,:author,:base,:working)
                ON CONFLICT (author_id,main_domain_id) WHERE is_working DO UPDATE
                SET base_release=CASE WHEN cardinality(c.item_domains)=0
                    THEN greatest(c.base_release,excluded.base_release) ELSE c.base_release END,
                    revision=c.revision + CASE WHEN cardinality(c.item_domains)=0
                        AND c.base_release<excluded.base_release THEN 1 ELSE 0 END
                RETURNING id,revision
                """),
                {
                    "title": values["title"],
                    "description": values.get("description", ""),
                    "domain": domain,
                    "author": caller.actor,
                    "base": caller.release,
                    "working": working,
                },
            )
        ).one()
        await audit.append(
            conn,
            caller,
            operation=operation,
            object_ref=str(row.id),
            decision="allow",
            reason="authorized",
        )
        return Reference({"id": str(row.id), "revision": row.revision}, 200, caller.release)

    return await idempotency.Operation(operation, authorize, apply, receipt).run(
        engine, ctx, key, data
    )


type Mutation = Callable[[AsyncConnection, RequestContext, DraftContext], Awaitable[Data]]
type CheckItems = Callable[[AsyncConnection, RequestContext, DraftContext], Awaitable[None]]


async def on_change(
    engine: AsyncEngine,
    ctx: RequestContext,
    key: str,
    change_id: UUID,
    operation: str,
    params: Data,
    mutate: Mutation,
    *,
    check_items: CheckItems | None = None,
    pin_release: bool = False,
) -> Result:
    """锁单早于占幂等键，首次执行才检查业务状态，重放仍需当前权限。"""
    access.web_only(ctx)
    change: DraftContext

    async def lock(conn: AsyncConnection, caller: RequestContext) -> None:
        nonlocal change
        if pin_release:
            caller.release = await ontology.lock_head_shared(conn)
        row = await load(conn, change_id, lock=True)
        if row is None:
            raise DomainError("not_found")
        change = row
        await refresh(conn, caller)

    async def authorize(conn: AsyncConnection, caller: RequestContext) -> None:
        await require_author(conn, caller, change, transfer=operation == "change.transfer")
        if check_items:
            await check_items(conn, caller, change)

    async def apply(conn: AsyncConnection, caller: RequestContext, data: Data) -> Reference:
        if operation in {"change.transfer", "change.abandon", "change.reopen"}:
            change.require_open()
        else:
            change.require_draft()
        ref = await mutate(conn, caller, change)
        await audit.append(
            conn,
            caller,
            operation=operation,
            object_ref=str(change.id),
            decision="allow",
            reason="authorized",
        )
        return Reference(ref, 200, caller.release)

    op = idempotency.Operation(operation, authorize, apply, receipt, lock)
    return await op.run(engine, ctx, key, {"changeId": str(change_id), **params})


async def start_draft_check(
    engine: AsyncEngine,
    ctx: RequestContext,
    key: str,
    change_id: UUID,
    expected: int,
    functions: health.FunctionChecks | None = None,
    commits: health.CommitSeqSource | None = None,
) -> Result:
    """草稿可以不完整。锁内仍按整单作者、当前修订和基线启动检查。"""

    async def mutate(conn: AsyncConnection, caller: RequestContext, change: DraftContext) -> Data:
        if expected != change.revision:
            raise DomainError("precondition_failed", revision=change.revision)
        if change.merge_batch_id:
            raise DomainError("state_conflict", "请先完成合并。")
        if change.base_release != await ontology.current_release(conn, caller):
            raise DomainError("state_conflict", "基线已落后，请更新到最新发布并重新检查。")
        if not change.item_domains:
            raise DomainError("state_conflict", "请先保存要检查的定义。")
        return await health.rerun(
            conn,
            caller,
            release=change.base_release,
            change_id=change.id,
            revision=change.revision,
            functions=functions,
            commits=commits,
        )

    return await on_change(
        engine, ctx, key, change_id, "health.rerun", {"expected": expected}, mutate
    )


async def transition(
    conn: AsyncConnection,
    change: DraftContext,
    status: str,
    *,
    author: UUID | None = None,
    publication: int | None = None,
) -> Data:
    """锁单后统一切状态。送审和审批保留已检查的修订，重开、转交或关闭使旧条件失效。"""
    change.require_open()
    allowed = {
        "draft": {"in_review", "approved", "abandoned"},
        "in_review": {"approved", "rejected", "draft", "abandoned"},
        "approved": {"draft", "abandoned", "published"},
        "rejected": {"draft", "abandoned"},
    }
    if author is not None:
        if status != "draft":
            raise ValueError("转交后改动单必须回到草稿")
    elif status not in allowed[change.status]:
        raise DomainError("state_conflict", "当前状态不支持此操作，请刷新改动单。")
    if status in {"draft", "abandoned", "rejected"}:
        await conn.execute(
            text("""
                UPDATE platform.approval_task SET status='cancelled', decided_at=clock_timestamp()
                WHERE change_id=:id AND status='pending'
            """),
            {"id": change.id},
        )
    revision = await conn.scalar(
        text("""
            UPDATE platform.change_set SET status=:status,author_id=:author,published_release=:publication,
                is_working=false,
                revision=revision+:bump,updated_at=clock_timestamp()
            WHERE id=:id RETURNING revision
        """),
        {
            "id": change.id,
            "status": status,
            "author": author or change.author_id,
            "publication": publication,
            "bump": int(status in {"draft", "abandoned"}),
        },
    )
    return {"id": str(change.id), "revision": revision}


async def update_change(
    engine: AsyncEngine,
    ctx: RequestContext,
    key: str,
    change_id: UUID,
    action: Literal["edit", "transfer", "abandon", "reopen"],
    expected: int,
    data: Data,
) -> Result:
    """改标题和说明、转交或放弃均使用整单 ETag，转交对象在锁内再次核对。"""

    async def mutate(conn: AsyncConnection, caller: RequestContext, change: DraftContext) -> Data:
        if change.revision != expected:
            raise DomainError("precondition_failed", revision=change.revision)
        if action == "transfer":
            target = UUID(data["newAuthorId"])
            candidates = await access.eligible_editors(
                conn, caller, change.required_domains, change.author_id, member=target
            )
            if not candidates or not change.eligible(
                await access.member_context(conn, target, trace=caller.trace)
            ):
                raise DomainError("state_conflict", "这位成员不能接手当前改动单，请重新选择。")
            return await transition(conn, change, "draft", author=target)
        if action == "abandon":
            if change.merge_batch_id:
                await conn.execute(
                    text("UPDATE platform.merge_batch SET status='superseded' WHERE id=:batch"),
                    {"batch": change.merge_batch_id},
                )
            await ontology.close_drafts(conn, change.id)
            return await transition(conn, change, "abandoned")
        if action == "reopen":
            return await transition(conn, change, "draft")
        if action != "edit":
            raise ValueError("未知改动单操作")
        revision = await conn.scalar(
            text("""
            UPDATE platform.change_set SET title=:title,description=:description,is_working=false,
                revision=revision+1,updated_at=clock_timestamp()
            WHERE id=:id RETURNING revision
            """),
            {
                "id": change.id,
                "title": change.title,
                "description": change.description,
                **fields(data),
            },
        )
        return {"id": str(change.id), "revision": revision}

    return await on_change(
        engine, ctx, key, change_id, "change." + action, {"expected": expected, **data}, mutate
    )


async def object_domains(conn: AsyncConnection, change: DraftContext, params: Data) -> set[UUID]:
    return await ontology.draft_domains(conn, change.id, params["document"])


type DraftDomains = Callable[[AsyncConnection, DraftContext, Data], Awaitable[Collection[UUID]]]
type StoreDraft = Callable[
    [AsyncConnection, RequestContext, DraftContext, Data], Awaitable[ontology.ItemRevision]
]


async def save_draft(
    engine: AsyncEngine,
    ctx: RequestContext,
    key: str,
    change_id: UUID,
    *,
    params: Data,
    domains: DraftDomains = object_domains,
    store: StoreDraft | None = None,
    check_sources: ontology.SourceCheck | None = None,
    functions: health.FunctionChecks | None = None,
) -> Result:
    """本体模块按库内事实和本次操作推导保存后的完整域集合，单项条件交给 store。"""
    item_domains: list[UUID]

    async def check_items(
        conn: AsyncConnection, caller: RequestContext, change: DraftContext
    ) -> None:
        # 关闭后不能重放草稿正文。重试撤回时也要复核该项的当前权限。
        nonlocal item_domains
        change.require_draft()
        if "withdraw" in params:
            item_domains = await ontology.removal_domains(
                conn, caller, change.id, UUID(params["id"]), withdraw=params["withdraw"]
            )
        else:
            item_domains = sorted(set(await domains(conn, change, params)))
        for domain in item_domains:
            access.require(caller, access.Operation.EDIT, access.ResourceRef(domain))

    async def mutate(conn: AsyncConnection, caller: RequestContext, change: DraftContext) -> Data:
        # 只在首次执行时校验空单。撤回最后一项后重试，单据已空仍应重放原回执。
        if not item_domains and not change.item_domains:
            raise DomainError("invalid_input", "无法确定定义所属的分组。")
        if (
            change.merge_batch_id
            and change.rollback_of
            and await conn.scalar(
                text("SELECT kind='rollback' FROM platform.merge_batch WHERE id=:id"),
                {"id": change.merge_batch_id},
            )
        ):
            raise DomainError("state_conflict", "请先完成回退合并，再编辑其他定义。")
        if "withdraw" in params:
            item = await ontology.change_item(conn, caller, change.id, params)
        elif store is None:
            if params["document"]["kind"] in {"function", "query"}:
                await health.validate_function(
                    conn, caller, change.id, params["document"], functions
                )
            item = await ontology.store_draft(conn, caller, change.id, params, check_sources)
        else:
            item = await store(conn, caller, change, params)
        remaining = item_domains
        if item.withdrawn:
            if params["expected"] is None:
                # 首次提交与已发布内容完全相同，不推进改动单修订或创建单项。
                return {
                    "changeId": str(change.id),
                    "changeRevision": change.revision,
                    "id": str(item.id),
                    "revision": change.revision,
                    "contentId": str(item.content_id),
                    "withdrawn": True,
                }
            if change.merge_batch_id:
                raise DomainError("state_conflict", "请先完成改动单合并。")
            remaining = await ontology.removal_domains(
                conn, caller, change.id, item.id, withdraw=True
            )
            await ontology.change_item(conn, caller, change.id, {**params, "withdraw": True})
        if "restoreRelease" in params or (
            store is None and ("withdraw" in params or params["document"]["kind"] == "objectType")
        ):
            await ontology.sync_links(conn, caller, change.id, change.base_release)
        revision = await conn.scalar(
            text("""
            UPDATE platform.change_set SET revision=revision+1,updated_at=clock_timestamp(),
                item_domains=CAST(:domains AS uuid[]),
                is_working=is_working AND CAST(:domains AS uuid[]) <@ ARRAY[main_domain_id]
            WHERE id=:id RETURNING revision
            """),
            {"id": change.id, "domains": remaining},
        )
        return {
            "changeId": str(change.id),
            "changeRevision": revision,
            "id": str(item.id),
            "revision": revision if params.get("withdraw") or item.withdrawn else item.revision,
            **({"withdrawn": True} if item.withdrawn else {}),
            **({"remove": True} if params.get("withdraw") is False else {}),
            **({"contentId": str(item.content_id)} if item.content_id else {}),
        }

    return await on_change(
        engine,
        ctx,
        key,
        change_id,
        "change.save",
        {"item": params},
        mutate,
        check_items=check_items,
        pin_release="restoreRelease" in params
        or (
            params.get("id") is not None and params.get("document", {}).get("kind") == "objectType"
        ),
    )
