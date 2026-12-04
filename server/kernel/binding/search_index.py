"""在对象读模型切换时更新该类型的规范化名称索引。"""

import hashlib
import sqlite3
import unicodedata
from collections.abc import Iterable, Iterator
from contextlib import closing, contextmanager
from typing import Any

from .materialized_storage import PublishedMember


def normalized(text: str) -> str:
    return "".join(unicodedata.normalize("NFKC", text).lower().split())


def searchable_fields(obj: dict[str, Any]) -> list[str]:
    return list(
        dict.fromkeys(
            [
                obj["titleProperty"],
                obj["primaryKey"],
                *(p["apiName"] for p in obj["properties"] if p.get("searchable")),
            ]
        )
    )


def texts(row: dict[str, Any], fields: Iterable[str]) -> Iterator[tuple[str, str, str]]:
    for field in fields:
        value = row.get(field)
        for item in value if isinstance(value, list) else (value,):
            if isinstance(item, (str, int)) and type(item) is not bool:
                raw = str(item)
                if norm := normalized(raw):
                    yield field, raw, norm


def table_for(obj: dict[str, Any]) -> str:
    # Only the digest enters SQL identifiers. API names and text are never interpolated.
    return "find_" + hashlib.sha256(obj["rid"].encode()).hexdigest()


def build_index(
    db: sqlite3.Connection, obj: dict[str, Any], version: str, rows: Iterable[dict[str, Any]]
) -> None:
    table = table_for(obj)
    db.execute(
        "CREATE TABLE IF NOT EXISTS read_model_find_heads "
        "(type_rid TEXT PRIMARY KEY, version TEXT NOT NULL)"
    )
    db.execute(
        f"CREATE VIRTUAL TABLE IF NOT EXISTS {table} USING "
        "fts5(norm, field UNINDEXED, object_key UNINDEXED, tokenize='trigram')"
    )
    db.execute(f"DELETE FROM {table}")
    fields = searchable_fields(obj)
    db.executemany(
        f"INSERT INTO {table}(norm,field,object_key) VALUES (?,?,?)",
        (
            (norm, field, row[obj["primaryKey"]])
            for row in rows
            for field, _, norm in texts(row, fields)
        ),
    )
    db.execute("INSERT OR REPLACE INTO read_model_find_heads VALUES (?,?)", (obj["rid"], version))


def indexed_version(db: sqlite3.Connection, obj: dict[str, Any]) -> str | None:
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='read_model_find_heads'").fetchone():
        return None
    record = db.execute(
        "SELECT version FROM read_model_find_heads WHERE type_rid=?", (obj["rid"],)
    ).fetchone()
    return record[0] if record else None


@contextmanager
def candidate_index(
    db: sqlite3.Connection, obj: dict[str, Any], publication: PublishedMember | None
) -> Iterator[sqlite3.Connection]:
    if publication is None or indexed_version(db, obj) == publication.version:
        yield db
        return
    # Older publications have complete versioned rows. They can be read even in a read-only
    # transaction before the next materialization builds their persistent text index.
    with closing(sqlite3.connect(":memory:")) as temporary:
        build_index(temporary, obj, publication.version, publication.rows(db))
        yield temporary


def grams(text: str, size: int) -> set[str]:
    return {text[i : i + size] for i in range(len(text) - size + 1)}


def candidate_keys(
    db: sqlite3.Connection, obj: dict[str, Any], needle: str, fields: list[str], *, edit: bool
) -> set[str | int]:
    if not fields:
        return set()
    table = table_for(obj)
    args: list[Any]
    if edit:
        condition, args = "length(norm) BETWEEN ? AND ?", [len(needle) - 1, len(needle) + 1]
    elif len(needle) < 3:
        pattern = needle.replace("!", "!!").replace("%", "!%").replace("_", "!_")
        condition, args = "norm LIKE ? ESCAPE '!'", ["%" + pattern + "%"]
    elif "\x00" in needle:
        # FTS5's query grammar cannot quote NUL. Preserve literal substring semantics.
        pieces = sorted(grams(needle, 3))
        condition, args = (
            "(" + " OR ".join("instr(norm, ?) > 0" for _ in pieces) + ")",
            list(pieces),
        )
    else:
        match = " OR ".join(
            '"' + gram.replace('"', '""') + '"' for gram in sorted(grams(needle, 3))
        )
        condition, args = f"{table} MATCH ?", [match]
    placeholders = ",".join("?" for _ in fields)
    sql = f"SELECT DISTINCT object_key FROM {table} WHERE {condition} AND field IN ({placeholders})"
    return {row[0] for row in db.execute(sql, (*args, *fields))}
