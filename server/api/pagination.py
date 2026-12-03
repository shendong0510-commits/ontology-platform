"""按平台读取快照生成和消费元数据分页游标。"""

import secrets
import sqlite3
from datetime import timedelta
from typing import Any

from server.kernel import AuthContext, DomainError, OntologyService
from server.kernel.storage.clock import timestamp
from server.kernel.storage.normalization import fingerprint
from server.kernel.storage.profile_store import head_version
from server.kernel.storage.read_journal import find_cursor
from server.kernel.storage.read_limits import CURSOR_TTL_SECONDS, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE
from server.kernel.storage.token_records import token_hash


def page(
    service: OntologyService,
    ctx: AuthContext,
    items: list[dict[str, Any]],
    *,
    operation: str,
    scope: str,
    parameters: dict[str, str],
    size: int = DEFAULT_PAGE_SIZE,
    cursor: str | None = None,
    snapshot_items: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    if not 1 <= size <= MAX_PAGE_SIZE:
        raise DomainError("SCHEMA_INVALID", f"pageSize 必须在 1–{MAX_PAGE_SIZE} 之间")
    with service.store.transaction() as db:
        principal = service.authorize(ctx, operation)
        query_hash = fingerprint({"parameters": parameters, "pageSize": size})
        current_hash = fingerprint(
            {
                "items": items if snapshot_items is None else snapshot_items,
                "ontologyVersion": head_version(db),
            }
        )
        offset = 0
        if cursor is not None:
            row = find_cursor(db, token_hash(cursor))
            if (
                row is None
                or row["token_id"] != principal.token_id
                or row["scope"] != scope
                or row["filter_hash"] != query_hash
                or row["expires_at"] <= timestamp(service.clock)
            ):
                raise DomainError("CURSOR_INVALID", "游标无效、已过期或与身份/条件不符")
            if row["snapshot_hash"] != current_hash:
                raise DomainError("CURSOR_STALE", "列表已变化，请重新读取第一页", 409)
            offset = row["offset"]
        next_cursor = None
        if offset + size < len(items):
            next_cursor = secrets.token_urlsafe(32)
            record = (
                token_hash(next_cursor),
                principal.token_id,
                scope,
                query_hash,
                current_hash,
                offset + size,
                timestamp(lambda: service.clock() + timedelta(seconds=CURSOR_TTL_SECONDS)),
            )

            def save_cursor(authority: sqlite3.Connection, writer: sqlite3.Connection) -> None:
                if service.authorize(ctx, operation) != principal:
                    raise DomainError("READ_CONTEXT_STALE", "读取期间授权变化，请重试", 409)
                writer.execute("INSERT INTO api_cursors VALUES (?, ?, ?, ?, ?, ?, ?)", record)

            service.store.finish_read(db, save_cursor)
        return {
            "items": items[offset : offset + size],
            "nextCursor": next_cursor,
            "pageSize": size,
            "total": len(items),
        }
