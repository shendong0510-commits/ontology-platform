"""以表 UUID 和快照父链识别来源，只有持锁的观察与人工确认可以推进确认边界。"""

import json
from uuid import UUID, uuid7

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import jobs
from ...infra.tracing import Trace
from .discovery import Observation
from .probe import Probe
from .structure import compare_columns

_UUID_UNAVAILABLE = "暂时不能核对原表 UUID。请恢复元数据服务后重新同步。"


def connected(previous: int, current: int, parents: dict[int, int | None]) -> bool:
    """主分支前进和回滚都允许，同祖先的两条分支不可互认。"""

    def ancestor(target: int, start: int) -> bool:
        seen: set[int] = set()
        point: int | None = start
        while point is not None and point not in seen:
            if point == target:
                return True
            seen.add(point)
            point = parents.get(point)
        return False

    return ancestor(previous, current) or ancestor(current, previous)


async def lock_table(conn: AsyncConnection, table: UUID) -> None:
    await conn.execute(
        text("SELECT pg_advisory_xact_lock(hashtextextended(CAST(:id AS text),57))"),
        {"id": str(table)},
    )


async def record_structure(conn: AsyncConnection, table: UUID, obs: Observation) -> None:
    """历史结构只插入，已存在快照可在元数据服务恢复后补齐结构号。"""
    sources = [
        {
            "id": table,
            "schema": sid,
            "source": "metadata" if obs.uuid else ("doris" if sid == obs.schema_id else "snapshot"),
            "columns": json.dumps(columns),
        }
        for sid, columns in obs.schemas.items()
    ]
    await conn.execute(
        text("""
        INSERT INTO platform.data_schema(table_id,schema_id,columns,source)
        VALUES(:id,:schema,CAST(:columns AS jsonb),:source)
        ON CONFLICT DO NOTHING"""),
        sources,
    )
    if obs.history:
        await conn.execute(
            text("""
            INSERT INTO platform.data_snapshot AS stored(table_id,snapshot_id,parent_id,committed_at,operation,estimated_rows,schema_id)
            VALUES(:id,:snapshot,:parent,:stamp,:op,:rows,:schema)
            ON CONFLICT(table_id,snapshot_id) DO UPDATE SET schema_id=EXCLUDED.schema_id
            WHERE EXCLUDED.schema_id IS NOT NULL AND stored.schema_id IS DISTINCT FROM EXCLUDED.schema_id
        """),
            [
                {
                    "id": table,
                    "snapshot": s.id,
                    "parent": s.parent,
                    "stamp": s.committed,
                    "op": s.operation,
                    "rows": s.rows,
                    "schema": s.schema_id,
                }
                for s in obs.history.values()
            ],
        )


async def observe(
    conn: AsyncConnection,
    connection: UUID,
    obs: Observation,
    used: set[UUID],
    probe: Probe,
    trace: Trace,
) -> None:
    """写入前在同一把表锁内重读 main。若已改变则抛弃旧观察，由队列重读。"""
    loc = obs.location
    where = {"connection": connection, "ns": loc.namespace, "name": loc.name}
    old_id = await conn.scalar(
        text("""
        SELECT id FROM platform.data_table WHERE connection_id=:connection AND namespace=:ns AND name=:name AND status<>'replaced'
    """),
        where,
    )
    if not old_id and obs.uuid:
        # 删除连接不会删除历史。重新登记同一目录时仅复用位置和 UUID 都一致的原表。
        old_id = await conn.scalar(
            text("""
            SELECT t.id FROM platform.data_table t JOIN platform.data_connection c ON t.connection_id=c.id
            WHERE c.status='deleted' AND c.catalog=:catalog AND t.namespace=:ns AND t.name=:name
              AND t.table_uuid=:uuid AND t.status<>'replaced'
            """),
            where | {"catalog": loc.catalog, "uuid": obs.uuid},
        )
    table = old_id or uuid7()
    await lock_table(conn, table)
    if await loc.main(probe, trace) != obs.main:
        raise jobs.TemporaryFailure("主分支已前进")
    old = (
        (
            await conn.execute(
                text("""
        SELECT t.*,s.columns FROM platform.data_table t JOIN platform.data_schema s
        ON s.table_id=t.id AND s.schema_id=t.schema_id WHERE t.id=:table FOR UPDATE OF t
    """),
                {"table": table},
            )
        )
        .mappings()
        .first()
    )
    warning = obs.warning
    pending = False
    previous_id = None
    if old and old["table_uuid"] and not obs.uuid:
        # 来源不可核实时保留原表的结构和父链，不能混入同名新表的历史。
        await conn.execute(
            text("""
            UPDATE platform.data_table SET identity_state='pending', warning=:warning, revision=revision+1
            WHERE id=:id AND (identity_state<>'pending' OR warning IS DISTINCT FROM :warning)"""),
            {"id": table, "warning": _UUID_UNAVAILABLE},
        )
        return
    if old and old["table_uuid"] and obs.uuid and old["table_uuid"] != obs.uuid:
        # 旧表和映射仍持有原编号。新表确认后也不能沿用旧编号。
        await conn.execute(
            text("""
            UPDATE platform.data_table SET status='replaced',revision=revision+1,
            warning='同名表的 UUID 已变更，请核对来源并重新映射。' WHERE id=:table"""),
            {"table": table},
        )
        previous_id = table
        table = uuid7()
        await lock_table(conn, table)
        warning = "同名表已重建，表 UUID 已变化。请核对来源和键的含义。"
        pending = True
        old = None

    seq = 0
    boundary = 0
    changes = []
    if old:
        previous_id = old["previous_id"]
        pending = old["identity_state"] == "pending"
        boundary = old["confirmed_seq"]
        seq = (
            await conn.scalar(
                text(
                    "SELECT COALESCE(max(seq),0) FROM platform.data_main_change WHERE table_id=:id"
                ),
                {"id": table},
            )
            or 0
        )
        if old["schema_id"] != obs.schema_id:
            changes = compare_columns(old["columns"], obs.schemas[obs.schema_id])
        else:
            changes = old["changes"]
        if old["status"] == "missing" and not (obs.uuid and old["table_uuid"] == obs.uuid):
            pending = True
            warning = "同名表重新出现，请核对表身份和键的含义。"
        elif pending:
            warning = (
                "表 UUID 已恢复可查，请核实身份和键的含义。"
                if old["warning"] == _UUID_UNAVAILABLE
                else old["warning"] or "请确认表身份。"
            )
        elif not (old["table_uuid"] and obs.uuid) and boundary and old["main_snapshot"] != obs.main:
            confirmed = await conn.scalar(
                text(
                    "SELECT snapshot_id FROM platform.data_main_change WHERE table_id=:id AND seq=:seq"
                ),
                {"id": table, "seq": boundary},
            )
            history = (
                await conn.execute(
                    text(
                        "SELECT snapshot_id,parent_id FROM platform.data_snapshot WHERE table_id=:id"
                    ),
                    {"id": table},
                )
            ).all()
            parents = {key: parent for key, parent in history}
            parents.update({s.id: s.parent for s in obs.history.values()})
            if obs.main is None or not connected(confirmed, obs.main, parents):
                pending = table in used
                warning = (
                    "快照历史不连续。核对表和键的含义后再确认身份。"
                    if pending
                    else "快照历史不连续。此表暂无发布引用，已按新历史记录。"
                )
        elif old["main_snapshot"] == obs.main and not warning and not obs.uuid:
            warning = old["warning"]

    moved = obs.main is not None and (not old or old["main_snapshot"] != obs.main)
    if moved:
        seq += 1
    if not pending:
        boundary = seq
    main = obs.history.get(obs.main) if obs.main is not None else None
    values = where | {
        "id": table,
        "uuid": obs.uuid or (old["table_uuid"] if old else None),
        "identity": "pending" if pending else "confirmed",
        "boundary": boundary,
        "previous": previous_id,
        "schema": obs.schema_id,
        "source": "metadata" if obs.uuid else "doris",
        "version": obs.version,
        "format": obs.format_version,
        "partitions": obs.partitions,
        "main": obs.main,
        "rows": main.rows if main else None,
        "changes": json.dumps(changes),
        "warning": warning,
    }
    await conn.execute(
        text("""
        INSERT INTO platform.data_table AS t
        (id,connection_id,namespace,name,table_uuid,status,identity_state,confirmed_seq,previous_id,
         schema_id,schema_source,metadata_version,format_version,partitions,main_snapshot,estimated_rows,changes,warning)
        VALUES(:id,:connection,:ns,:name,:uuid,'listed',:identity,:boundary,:previous,:schema,:source,
               :version,:format,:partitions,:main,:rows,CAST(:changes AS jsonb),:warning)
        ON CONFLICT(id) DO UPDATE SET
         connection_id=EXCLUDED.connection_id,table_uuid=EXCLUDED.table_uuid,
         status='listed',identity_state=EXCLUDED.identity_state,
         confirmed_seq=EXCLUDED.confirmed_seq,schema_id=EXCLUDED.schema_id,schema_source=EXCLUDED.schema_source,
         metadata_version=EXCLUDED.metadata_version,format_version=EXCLUDED.format_version,
         partitions=EXCLUDED.partitions,main_snapshot=EXCLUDED.main_snapshot,estimated_rows=EXCLUDED.estimated_rows,
         changes=EXCLUDED.changes,warning=EXCLUDED.warning,synced_at=clock_timestamp(),
         revision=t.revision+CASE WHEN
           (t.connection_id,t.status,t.identity_state,t.schema_id,t.metadata_version,t.main_snapshot,t.warning)
           IS DISTINCT FROM (EXCLUDED.connection_id,'listed',EXCLUDED.identity_state,EXCLUDED.schema_id,
                             EXCLUDED.metadata_version,EXCLUDED.main_snapshot,EXCLUDED.warning)
           THEN 1 ELSE 0 END
    """),
        values,
    )
    await record_structure(conn, table, obs)
    if not pending:
        # 已过期的最近读点仍参与选取，不能被更早的好快照悄悄替代。
        await conn.execute(
            text("""
            UPDATE platform.data_snapshot SET expired=true
            WHERE table_id=:id AND NOT expired AND snapshot_id<>ALL(CAST(:live AS bigint[]))
            """),
            {"id": table, "live": list(obs.history)},
        )
    if moved:
        await conn.execute(
            text("""INSERT INTO platform.data_main_change(table_id,seq,snapshot_id)
             VALUES(:id,:seq,:main)"""),
            {"id": table, "seq": seq, "main": obs.main},
        )
