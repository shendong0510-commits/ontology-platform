"""对象历史只跟随本对象实际改动的发布，恢复经过现有草稿写入事务。"""

from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from ...infra import canonical
from ...infra.config import CursorKeys
from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data, Result
from ...infra.pagination import Cursor, page_size
from ..access import api as access
from ..ontology import api as ontology
from .changes import DraftContext, read_context
from .history import definition_versions, summaries
from .review_queue import review_snapshot
from .writes import save_draft

_UNAVAILABLE = "引用的定义已变更或不可见，无法恢复此版本。"


async def list_object_history(
    engine: AsyncEngine,
    ctx: RequestContext,
    keys: CursorKeys,
    item: UUID,
    change: UUID | None,
    size: int | None,
    cursor: str | None,
) -> Data:
    async with review_snapshot(engine, ctx) as (conn, current):
        selected = None
        if change is not None:
            selected = await read_context(conn, current, change)
            if not selected or selected.status != "draft":
                raise DomainError("not_found")
        own = change if selected and selected.author_id == current.actor else None
        state = await ontology.object_state(conn, current, item, own)
        binding = Cursor(
            current,
            keys,
            {
                "list": "objectHistory",
                "item": str(item),
                "change": str(change),
                "revision": state.revision,
            },
        )
        after = (await binding.read(cursor))[0] if cursor is not None else None
        limit = page_size(size)
        rows = await definition_versions(conn, current, item, limit=limit + 1, after=after)
        page: Data = {"currentRelease": state.release, "items": []}
        if len(rows) > limit:
            page["next"] = binding.issue([rows[limit - 1]["release"]])
            rows = rows[:limit]
        records = await summaries(conn, rows)
        names = await access.authors(conn, {(r["saved_by"], r["domain_id"]) for r in rows})
        live, viewed, *versions = await ontology.history_documents(
            conn,
            current,
            own,
            [
                (0, state.published),
                (0, state.working),
                *(
                    version
                    for row in rows
                    for version in (
                        (row["release"] - 1, row["previous"] or {}),
                        (row["release"], row["body"]),
                    )
                ),
            ],
        )
        match = None
        if state.draft:
            if (
                own
                and selected
                and selected.can_edit(current)
                and not live.hidden
                and not viewed.hidden
            ):
                match = await ontology.published_match(
                    conn,
                    current,
                    own,
                    state.published,
                    [target.working for target in versions[1::2] if not target.hidden],
                )
            page["draftFields"] = ontology.document_fields(
                live.working, {} if state.removal else viewed.working
            )
        for row, record, (before, target) in zip(
            rows, records, zip(versions[::2], versions[1::2], strict=True), strict=True
        ):
            reason = ontology.restore_issue(state, row["body"])
            withdraw = match is not None and match.digest == canonical.digest(target.working)
            if selected and not selected.can_edit(current):
                reason = "请切换到自己的工作草稿。"
            elif selected and selected.merge_batch_id:
                reason = "请先完成改动单合并。"
            elif target.hidden or viewed.hidden:
                reason = _UNAVAILABLE
            elif withdraw and match and match.blocked:
                reason = match.blocked
            elif not withdraw and viewed.working == target.working:
                reason = "与当前内容相同。"
            page["items"].append(
                {
                    "record": record,
                    "difference": "changed" if row["previous"] else "created",
                    "fields": ontology.document_fields(before.saved, target.saved),
                    "modifiedBy": str(row["saved_by"]),
                    "modifiedByName": names[row["saved_by"], row["domain_id"]].name,
                    "restoreFields": ontology.document_fields(viewed.working, target.working),
                    "canRestore": reason is None,
                    **({"withdrawsDraft": True} if withdraw and not reason else {}),
                    **({"restoreBlockedReason": reason} if reason else {}),
                }
            )
        return page


async def restore_object(
    engine: AsyncEngine,
    ctx: RequestContext,
    key: str,
    change_id: UUID,
    *,
    params: Data,
    check_sources: ontology.SourceCheck,
) -> Result:
    """锁内从历史选择正文。重放复核可见性，首次执行另查当前发布和草稿条件。"""
    item = UUID(params["id"])
    target: Data

    async def domains(conn: AsyncConnection, change: DraftContext, data: Data) -> set[UUID]:
        nonlocal target
        number = data["restoreRelease"]
        if not 1 <= number <= ctx.release:
            raise DomainError("not_found")
        rows = await definition_versions(conn, ctx, item, limit=1, number=number)
        if not rows:
            raise DomainError("not_found")
        target = rows[0]["body"]
        return await ontology.draft_domains(conn, change.id, target)

    async def store(
        conn: AsyncConnection, caller: RequestContext, change: DraftContext, data: Data
    ) -> ontology.ItemRevision:
        state = await ontology.object_state(conn, caller, item, change.id)
        if state.revision != data["expected"]:
            raise DomainError("precondition_failed", revision=state.revision or 0)
        if change.merge_batch_id:
            raise DomainError("state_conflict", "请先完成改动单合并。")
        if state.release != data["currentRelease"]:
            raise DomainError("base_outdated", "此对象已有新发布，请刷新历史并重新确认。")
        if reason := ontology.restore_issue(state, target):
            raise DomainError("state_conflict", reason)
        current, restored = await ontology.history_documents(
            conn, caller, change.id, [(0, state.working), (0, target)]
        )
        if current.hidden or restored.hidden:
            raise DomainError("state_conflict", _UNAVAILABLE)
        if data.get("withdrawDraft") and not state.draft:
            raise DomainError("state_conflict", "此对象没有可撤回的草稿修改。")
        if current.working == restored.working and not data.get("withdrawDraft"):
            raise DomainError("state_conflict", "与当前内容相同。")
        return await ontology.store_draft(
            conn, caller, change.id, {**data, "document": target}, check_sources
        )

    return await save_draft(
        engine, ctx, key, change_id, params=params, domains=domains, store=store
    )
