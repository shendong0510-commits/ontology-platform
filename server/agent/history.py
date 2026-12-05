"""档案内的问答历史。一次事务提交本轮答复和下一轮可恢复的记忆。"""

import json
import logging
import os
import re
import sqlite3
from datetime import UTC, timedelta
from typing import Any

from server.kernel import DomainError, ProfileManager
from server.kernel.storage.clock import timestamp
from server.kernel.storage.profile_store import ProfileStore

from .receipts import without_citations


def text_pair(turn: dict[str, Any]) -> dict[str, str]:
    reply = turn["reply"] or {}
    message = "\n".join(value for key in ("message", "basis") if (value := reply.get(key)))
    return {"问题": turn["question"][:600], "答复": without_citations(message)[:600]}


def retention_days() -> int:
    raw = os.getenv("ONTOLOGY_AGENT_HISTORY_DAYS", "30")
    try:
        days = int(raw)
        if days < 0:
            raise ValueError
        return days
    except ValueError:
        raise DomainError("AGENT_HISTORY_CONFIG_INVALID", "会话保留天数需为非负整数", 503) from None


def missing() -> DomainError:
    return DomainError("AGENT_CONVERSATION_GONE", "找不到这段对话，请新建对话后继续", 404)


def _schema(db: sqlite3.Connection) -> None:
    db.execute(
        "CREATE TABLE IF NOT EXISTS agent_conversations (id TEXT PRIMARY KEY, owner TEXT NOT NULL,"
        " title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,"
        " turn_count INTEGER NOT NULL, state_json TEXT NOT NULL)"
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS agent_conversation_list "
        "ON agent_conversations(owner, updated_at DESC, id DESC)"
    )
    db.execute(
        "CREATE TABLE IF NOT EXISTS agent_history_turns (seq INTEGER PRIMARY KEY,"
        " conversation_id TEXT NOT NULL REFERENCES agent_conversations(id) ON DELETE CASCADE,"
        " owner TEXT NOT NULL, key_hash TEXT, digest TEXT, access_json TEXT,"
        " document TEXT NOT NULL,"
        " UNIQUE(owner, key_hash))"
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS agent_conversation_turns "
        "ON agent_history_turns(conversation_id, seq)"
    )


def _exists(db: sqlite3.Connection) -> bool:
    return bool(
        db.execute("SELECT 1 FROM sqlite_master WHERE name='agent_conversations'").fetchone()
    )


class History:
    def __init__(self, store: ProfileStore) -> None:
        self.store = store
        self.days = retention_days()
        self.prune()

    def prune(self) -> None:
        now = self.store.manager.clock().astimezone(UTC)
        cutoff = now - timedelta(days=min(self.days, now.toordinal() - 1))
        before = timestamp(lambda: cutoff)
        where = " WHERE updated_at<=?" if self.days else ""
        params = (before,) if self.days else ()
        with self.store.read() as db:
            if (
                not _exists(db)
                or not db.execute(
                    "SELECT 1 FROM agent_conversations" + where + " LIMIT 1", params
                ).fetchone()
            ):
                return
        with self.store.transaction() as db:
            db.execute("DELETE FROM agent_conversations" + where, params)

    def snapshot(self, owner: str, identity: str) -> sqlite3.Row | None:
        with self.store.read() as db:
            if self.days and _exists(db):
                row: sqlite3.Row | None = db.execute(
                    "SELECT * FROM agent_conversations WHERE owner=? AND id=?", (owner, identity)
                ).fetchone()
                return row
            return None

    def cached(self, owner: str, key_hash: str) -> sqlite3.Row | None:
        with self.store.read() as db:
            if self.days and _exists(db):
                row: sqlite3.Row | None = db.execute(
                    "SELECT t.digest,t.document,t.access_json FROM agent_history_turns t "
                    "WHERE t.owner=? AND t.key_hash=?",
                    (owner, key_hash),
                ).fetchone()
                return row
            return None

    def save(
        self,
        owner: str,
        identity: str,
        revision: int,
        turn: dict[str, Any],
        state: dict[str, Any],
        key_hash: str | None,
        digest: str,
    ) -> None:
        if not self.days:
            return
        updated = timestamp(self.store.manager.clock)
        encoded = json.dumps(state, ensure_ascii=False)
        with self.store.transaction() as db:
            if not _exists(db):
                _schema(db)
            if (
                key_hash
                and db.execute(
                    "SELECT 1 FROM agent_history_turns WHERE owner=? AND key_hash=?",
                    (owner, key_hash),
                ).fetchone()
            ):
                raise DomainError("IDEMPOTENCY_CONFLICT", "同一问答请求已经完成，请重试读取", 409)
            if revision == 0:
                db.execute(
                    "INSERT INTO agent_conversations VALUES(?,?,?,?,?,1,?)",
                    (
                        identity,
                        owner,
                        " ".join(turn["question"].split())[:48],
                        turn["startedAt"],
                        updated,
                        encoded,
                    ),
                )
            else:
                changed = db.execute(
                    "UPDATE agent_conversations SET updated_at=?,turn_count=turn_count+1,"
                    "state_json=? "
                    "WHERE owner=? AND id=? AND turn_count=?",
                    (updated, encoded, owner, identity, revision),
                )
                if not changed.rowcount:
                    raise DomainError(
                        "AGENT_CONVERSATION_CHANGED", "对话已更新或删除，请刷新列表", 409
                    )
            db.execute(
                "INSERT INTO agent_history_turns"
                "(conversation_id,owner,key_hash,digest,access_json,document) "
                "VALUES(?,?,?,?,?,?)",
                (
                    identity,
                    owner,
                    key_hash,
                    digest,
                    json.dumps(state["access"]),
                    json.dumps(turn, ensure_ascii=False),
                ),
            )

    @staticmethod
    def item(row: sqlite3.Row) -> dict[str, Any]:
        return dict(
            conversationId=row["id"],
            title=row["title"],
            createdAt=row["created_at"],
            updatedAt=row["updated_at"],
            turnCount=row["turn_count"],
        )

    def page(self, owner: str, size: int, cursor: str | None) -> dict[str, Any]:
        after = ""
        params = [owner]
        if cursor is not None:
            match = re.fullmatch(
                r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)\|(conv-[0-9a-f]{32})", cursor
            )
            if not match:
                raise DomainError("CURSOR_INVALID", "会话分页游标无效", 422)
            after = " AND (updated_at,id)<(?,?)"
            params.extend(match.groups())
        with self.store.read() as db:
            if not self.days or not _exists(db):
                return dict(items=[], total=0, pageSize=size, nextCursor=None)
            total = db.execute(
                "SELECT COUNT(*) FROM agent_conversations WHERE owner=?", (owner,)
            ).fetchone()[0]
            rows = db.execute(
                "SELECT id,title,created_at,updated_at,turn_count "
                "FROM agent_conversations WHERE owner=?"
                + after
                + " ORDER BY updated_at DESC,id DESC LIMIT ?",
                (*params, size + 1),
            ).fetchall()
        last = rows[size - 1] if len(rows) > size else None
        return dict(
            items=[self.item(row) for row in rows[:size]],
            total=total,
            pageSize=size,
            nextCursor=f"{last['updated_at']}|{last['id']}" if last else None,
        )

    def detail(self, owner: str, identity: str) -> dict[str, Any]:
        with self.store.read() as db:
            if not self.days or not _exists(db):
                raise missing()
            row = db.execute(
                "SELECT * FROM agent_conversations WHERE owner=? AND id=?", (owner, identity)
            ).fetchone()
            if row is None:
                raise missing()
            turns = db.execute(
                "SELECT document FROM agent_history_turns WHERE conversation_id=? ORDER BY seq",
                (identity,),
            )
            return {**self.item(row), "turns": [json.loads(turn[0]) for turn in turns]}

    def text(self, owner: str, identity: str) -> str:
        with self.store.read() as db:
            rows = db.execute(
                "SELECT document FROM agent_history_turns WHERE owner=? AND conversation_id=? "
                "ORDER BY seq DESC LIMIT 8",
                (owner, identity),
            ).fetchall()
        pairs = [text_pair(json.loads(row[0])) for row in reversed(rows)]
        return json.dumps(pairs, ensure_ascii=False)

    def delete(self, owner: str, identity: str) -> None:
        with self.store.transaction() as db:
            if (
                not self.days
                or not _exists(db)
                or not db.execute(
                    "DELETE FROM agent_conversations WHERE owner=? AND id=?", (owner, identity)
                ).rowcount
            ):
                raise missing()


def prune_profiles(manager: ProfileManager) -> None:
    for profile in tuple(manager.allowed_profiles):
        try:
            History(manager.open(profile))
        except DomainError as exc:
            if exc.code != "PROFILE_NOT_FOUND":
                logging.getLogger(__name__).warning("会话历史清理暂缓 %s", exc.code)
