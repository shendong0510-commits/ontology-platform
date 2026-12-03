"""主库被其他写事务占用时，单独持久化读取审计和游标。下次写入按序归入主库。"""

import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from uuid import uuid4

from .api_storage import CURSOR_SCHEMA
from .errors import DomainError

AUDIT_SCHEMA = (
    "CREATE TABLE audit_events (id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, "
    "source TEXT NOT NULL, operation TEXT NOT NULL, "
    "target TEXT NOT NULL, request_id TEXT NOT NULL, "
    "time TEXT NOT NULL, outcome TEXT NOT NULL, document_json TEXT NOT NULL)",
    "CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_events "
    "BEGIN SELECT RAISE(ABORT, 'audit is append only'); END",
    "CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_events "
    "BEGIN SELECT RAISE(ABORT, 'audit is append only'); END",
)


def _path(main: sqlite3.Connection) -> Path | None:
    filename = main.execute("PRAGMA database_list").fetchone()[2]
    if not filename:
        return None
    directory = Path(filename).parent
    path = directory / "read-journal.sqlite"
    if path.is_symlink() or path.resolve().parent != directory.resolve():
        raise DomainError("PROFILE_INVALID", "读取日志路径不允许重定向", 403)
    return path


def _archive(main: sqlite3.Connection) -> tuple[str, str]:
    meta = dict(
        main.execute("SELECT key,value FROM profile_meta WHERE key IN ('profileId','createdAt')")
    )
    return meta["profileId"], meta["createdAt"]


def _check_archive(main: sqlite3.Connection, journal: sqlite3.Connection) -> None:
    info = journal.execute("SELECT profile_id,created_at FROM journal_identity").fetchone()
    if info is None or tuple(info) != _archive(main):
        raise DomainError("PROFILE_FORMAT_UNSUPPORTED", "读取日志与当前档案不匹配", 409)


@contextmanager
def writer(main: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    path = _path(main)
    if path is None:
        raise DomainError("PROFILE_INVALID", "读取日志需要档案目录")
    with closing(sqlite3.connect(path, isolation_level=None)) as journal:
        journal.execute("BEGIN IMMEDIATE")
        if not journal.execute("PRAGMA user_version").fetchone()[0]:
            identity = "CREATE TABLE journal_identity (id TEXT, profile_id TEXT, created_at TEXT)"
            for sql in (*AUDIT_SCHEMA, CURSOR_SCHEMA, identity):
                journal.execute(sql)
            journal.execute(
                "INSERT INTO journal_identity VALUES (?,?,?)", (uuid4().hex, *_archive(main))
            )
            journal.execute("PRAGMA user_version=1")
        else:
            _check_archive(main, journal)
        yield journal
        journal.commit()


@contextmanager
def _reader(main: sqlite3.Connection) -> Iterator[sqlite3.Connection | None]:
    path = _path(main)
    if path is None or not path.is_file():
        yield None
        return
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as journal:
        journal.row_factory = sqlite3.Row
        journal.execute("BEGIN")
        # A concurrent creator may not have committed its first record yet.
        if journal.execute("PRAGMA user_version").fetchone()[0]:
            _check_archive(main, journal)
            yield journal
        else:
            yield None


def _checkpoint(
    main: sqlite3.Connection, journal: sqlite3.Connection, table: str
) -> tuple[str, int]:
    generation = journal.execute("SELECT id FROM journal_identity").fetchone()[0]
    key = f"readJournal.{generation}.{table}"
    head = main.execute("SELECT value FROM profile_meta WHERE key=?", (key,)).fetchone()
    return key, int(head[0]) if head else 0


def merge(main: sqlite3.Connection) -> None:
    with _reader(main) as journal:
        if journal is None:
            return
        for table, width in (("audit_events", 9), ("api_cursors", 7)):
            key, last = _checkpoint(main, journal, table)
            head = journal.execute(f"SELECT MAX(rowid) FROM {table}").fetchone()[0]
            if not head or head <= last:
                continue
            rows = journal.execute(f"SELECT * FROM {table} WHERE rowid>? ORDER BY rowid", (last,))
            main.executemany(
                f"INSERT INTO {table} VALUES ({','.join('?' for _ in range(width))})", rows
            )
            main.execute("INSERT OR REPLACE INTO profile_meta VALUES (?,?)", (key, str(head)))


def audit_history(main: sqlite3.Connection) -> list[dict[str, object]]:
    events = [dict(r) for r in main.execute("SELECT * FROM audit_events ORDER BY rowid")]
    with _reader(main) as journal:
        if journal is not None:
            _, last = _checkpoint(main, journal, "audit_events")
            events.extend(
                dict(r)
                for r in journal.execute(
                    "SELECT * FROM audit_events WHERE rowid>? ORDER BY rowid", (last,)
                )
            )
    return events


def find_cursor(main: sqlite3.Connection, key: str) -> sqlite3.Row | None:
    query = "SELECT * FROM api_cursors WHERE id_hash=?"
    row: sqlite3.Row | None = main.execute(query, (key,)).fetchone()
    if row is None:
        with _reader(main) as journal:
            if journal is not None:
                row = journal.execute(query, (key,)).fetchone()
    return row
