"""按挂接保留最近二十版和近七天的发布，回收不再可见的增量记录。"""

import sqlite3
from datetime import timedelta

from server.kernel.storage.clock import Clock, timestamp

KEEP_VERSIONS = 20
KEEP_DAYS = 7
BATCH_VERSIONS = 4


def _discard_member(db: sqlite3.Connection, version: str, rid: str) -> int:
    # 增量行可能起于待删版本、仍对后面的版本有效。转存到同一谱系的下一版，
    # 保持原结束代数。全量重建会另起谱系，不会错误继承旧键或旧外键。
    successor = db.execute(
        "SELECT n.version,n.generation FROM read_model_sync s JOIN read_model_sync n "
        "ON n.binding_rid=s.binding_rid AND n.lineage=s.lineage AND n.generation>s.generation "
        "WHERE s.version=? AND s.binding_rid=? ORDER BY n.generation LIMIT 1",
        (version, rid),
    ).fetchone()
    saved = removed = 0
    where = " WHERE version=? AND binding_rid=?"
    for table, fields in (
        ("objects", "object_key,values_json,end_generation"),
        ("pairs", "source_key,target_key,end_generation"),
    ):
        if successor:
            sql = (
                f"INSERT INTO read_model_{table}(version,binding_rid,{fields}) "
                f"SELECT ?,binding_rid,{fields} FROM read_model_{table}"
                + where
                + " AND (end_generation IS NULL OR end_generation>?)"
            )
            saved += db.execute(sql, (successor[0], version, rid, successor[1])).rowcount
        if table == "objects":
            if successor:
                db.execute(
                    "INSERT INTO read_model_origins SELECT ?,o.binding_rid,o.object_key,"
                    "o.origins_json FROM read_model_origins o JOIN read_model_objects r "
                    "USING(version,binding_rid,object_key) WHERE o.version=? AND o.binding_rid=? "
                    "AND (r.end_generation IS NULL OR r.end_generation>?)",
                    (successor[0], version, rid, successor[1]),
                )
            db.execute("DELETE FROM read_model_origins" + where, (version, rid))
        removed += db.execute(f"DELETE FROM read_model_{table}" + where, (version, rid)).rowcount
    for table in ("invalidations", "sync", "members"):
        db.execute(f"DELETE FROM read_model_{table}" + where, (version, rid))
    return removed - saved


def prune(db: sqlite3.Connection, clock: Clock) -> dict[str, int]:
    cutoff = timestamp(lambda: clock() - timedelta(days=KEEP_DAYS))
    # 以发布顺序打破同一微秒的平局。跨组发布的旧版本只要有一个成员仍保留就不删。
    sql = """
        WITH ranked AS (
          SELECT m.version, row_number() OVER (
            PARTITION BY m.binding_rid ORDER BY v.built_at DESC,v.rowid DESC
          ) AS age FROM read_model_members m JOIN read_model_versions v USING(version)
        )
        SELECT version FROM read_model_versions v WHERE built_at < ?
        AND version NOT IN (SELECT version FROM ranked WHERE age<=?)
        AND version NOT IN (SELECT version FROM read_model_heads)
        AND version NOT IN (SELECT expected_version FROM read_model_attempts
                            WHERE expected_version IS NOT NULL)
    """
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='action_requests'").fetchone():
        sql += """
          AND NOT EXISTS (
            SELECT 1 FROM action_requests a, json_each(a.document_json,'$.indexVersions') pin
            WHERE json_extract(a.document_json,'$.status')='approved' AND pin.value=v.version
          )
          AND NOT EXISTS (
            SELECT 1 FROM action_requests a JOIN read_model_members m ON m.version=v.version
            WHERE json_extract(a.document_json,'$.status')='approved'
            AND json_type(a.document_json,'$.indexVersions') IS NULL
            AND v.built_at<=json_extract(a.document_json,'$.previewedAt')
            AND NOT EXISTS (
              SELECT 1 FROM read_model_members n JOIN read_model_versions newer USING(version)
              WHERE n.binding_rid=m.binding_rid AND newer.built_at>v.built_at
              AND newer.built_at<=json_extract(a.document_json,'$.previewedAt')
            )
          )
        """
    versions = db.execute(
        sql + " ORDER BY built_at,rowid LIMIT ?", (cutoff, KEEP_VERSIONS, BATCH_VERSIONS)
    ).fetchall()
    rows = 0
    for (version,) in versions:
        members = db.execute(
            "SELECT binding_rid FROM read_model_members WHERE version=?", (version,)
        ).fetchall()
        for (rid,) in members:
            rows += _discard_member(db, version, rid)
        db.execute("DELETE FROM read_model_versions WHERE version=?", (version,))
    return {"versions": len(versions), "records": rows}
