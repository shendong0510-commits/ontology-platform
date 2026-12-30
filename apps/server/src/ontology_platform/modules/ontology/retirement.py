"""停用对象时从基线推导关联链接。自动项没有独立的作者输入。"""

import json
from datetime import date
from uuid import UUID, uuid7

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import canonical
from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data
from .effective import DefinitionGraph, workspace_graph
from .review import model_domains
from .review_graph import review_view


def validate_status(entry: Data, path: list[str | int]) -> None:
    info = entry.get("deprecation")
    if entry.get("status") != "deprecated":
        if info is not None:
            raise DomainError(
                "invalid_input", fields=[field_error([*path, "deprecation"], "仅停用时填写。")]
            )
        return
    info = info or {}
    location = [*path, "deprecation"]
    if not info.get("reason", "").strip():
        raise DomainError(
            "invalid_input", fields=[field_error([*location, "reason"], "请填写停用原因。")]
        )
    try:
        date.fromisoformat(info.get("deadline", ""))
    except ValueError as exc:
        raise DomainError(
            "invalid_input", fields=[field_error([*location, "deadline"], "请填写停用期限。")]
        ) from exc
    if ("replacedBy" in info) == ("noReplacementReason" in info) or (
        "noReplacementReason" in info and not info["noReplacementReason"].strip()
    ):
        raise DomainError(
            "invalid_input", fields=[field_error(location, "请选择替代项或填写无替代的理由。")]
        )


def valid_replacement(part: Data, graph: DefinitionGraph) -> bool:
    """替代必须直接指向可用的同类项，因而也不可能形成替代环。"""
    key = part.get("deprecation", {}).get("replacedBy")
    if not key:
        return True
    owner = graph.documents.get(graph.owners.get(key, key))
    if not owner or owner["status"] == "deprecated" or key == part["stableId"]:
        return False
    if "kind" in part:
        return bool(key == owner["stableId"] and owner["kind"] == part["kind"])
    return owner["kind"] == "objectType" and any(
        p["stableId"] == key and p["status"] != "deprecated" for p in owner["properties"]
    )


async def check_replacements(
    conn: AsyncConnection, ctx: RequestContext, change: UUID | None, doc: Data, *, writing: bool
) -> None:
    parts = [doc, *doc.get("properties", [])]
    if not any("replacedBy" in p.get("deprecation", {}) for p in parts):
        return
    visible = review_view(await workspace_graph(conn, ctx, change), model_domains(ctx))
    if writing:
        visible = visible.overlay([doc])
    for index, part in enumerate(parts):
        if not valid_replacement(part, visible):
            if writing:
                path: list[str | int] = ["properties", index - 1] if index else []
                raise DomainError(
                    "invalid_input",
                    fields=[
                        field_error(
                            [*path, "deprecation", "replacedBy"], "请选择可用的同类替代项。"
                        )
                    ],
                )
            part["deprecation"].pop("replacedBy")


async def automatic_links(conn: AsyncConnection, change: UUID, base: int) -> dict[UUID, Data]:
    """同时停用两端时取更早的期限。显式编辑的链接自行核权，送审仍须满足停用约束。"""
    rows = await conn.execute(
        text("""
        WITH targets AS (
            SELECT d.stable_id, c.body->'deprecation' AS info
            FROM platform.change_draft d JOIN platform.def_content c ON c.id=d.content_id
            WHERE d.change_id=:change AND d.is_open AND NOT d.is_removal
              AND c.kind='objectType' AND c.body->>'status'='deprecated'
        )
        SELECT DISTINCT ON (i.stable_id) i.stable_id, c.body, t.info
        FROM targets t JOIN platform.def_release_item i ON i.parent_id IS NULL
            AND i.start_release<=:base AND (i.end_release IS NULL OR i.end_release>:base)
        JOIN platform.def_content c ON c.id=i.content_id
        WHERE c.kind='linkType' AND t.stable_id::text IN (c.body->>'from',c.body->>'to')
          AND (c.body->>'status'<>'deprecated' OR EXISTS (
              SELECT FROM platform.change_draft prior
              WHERE prior.content_id=c.id AND prior.automatic
          ))
          AND NOT EXISTS (
            SELECT FROM platform.change_draft d WHERE d.change_id=:change
              AND d.stable_id=i.stable_id AND d.is_open AND NOT d.automatic
          )
        ORDER BY i.stable_id,t.info->>'deadline',t.stable_id
    """),
        {"change": change, "base": base},
    )
    return {
        row.stable_id: {
            **row.body,
            "status": "deprecated",
            "deprecation": {
                "reason": row.info["reason"],
                "deadline": row.info["deadline"],
                "noReplacementReason": "随关联的对象类型一同停用。",
            },
        }
        for row in rows
        if row.body.get("status") != "deprecated"
        or any(
            row.body["deprecation"][field] != row.info[field] for field in ("reason", "deadline")
        )
    }


async def sync_links(conn: AsyncConnection, ctx: RequestContext, change: UUID, base: int) -> None:
    """单锁内成批增撤，只为发生变化的自动项追加正文。"""
    wanted = await automatic_links(conn, change, base)
    rows = await conn.execute(
        text("""
        SELECT d.stable_id,c.body FROM platform.change_draft d JOIN platform.def_content c ON c.id=d.content_id
        WHERE d.change_id=:change AND d.is_open AND d.automatic
    """),
        {"change": change},
    )
    existing = {r.stable_id: r.body for r in rows}
    if obsolete := existing.keys() - wanted.keys():
        await conn.execute(
            text("""
            UPDATE platform.change_draft SET is_open=false,revision=revision+1
            WHERE change_id=:change AND stable_id=ANY(CAST(:ids AS uuid[]))
        """),
            {"change": change, "ids": sorted(obsolete)},
        )
    changed = [
        {
            "id": uuid7(),
            "key": key,
            "domain": UUID(doc["domainId"]),
            "actor": ctx.actor,
            "digest": canonical.digest(doc),
            "body": json.dumps(doc),
            "change": change,
            "base": base,
        }
        for key, doc in wanted.items()
        if doc != existing.get(key)
    ]
    if changed:
        await conn.execute(
            text("""
            INSERT INTO platform.def_content
                (id,stable_id,domain_id,kind,body,digest,schema_version,saved_by)
            VALUES (:id,:key,:domain,'linkType',CAST(:body AS jsonb),:digest,1,:actor)
        """),
            changed,
        )
        await conn.execute(
            text("""
            INSERT INTO platform.change_draft
                (change_id,stable_id,content_id,revision,base_release,automatic)
            VALUES (:change,:key,:id,1,:base,true)
            ON CONFLICT (change_id,stable_id) DO UPDATE SET content_id=excluded.content_id,
                revision=change_draft.revision+1,is_open=true,automatic=true,is_removal=false,
                base_release=excluded.base_release
        """),
            changed,
        )
