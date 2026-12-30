"""读取清单冻结全局提交上限，确认只绑定目标对象在该上限内的最后一次编辑。"""

from datetime import UTC, datetime
from uuid import UUID
from zoneinfo import ZoneInfo

from sqlalchemy import text
from sqlalchemy.exc import ProgrammingError
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..ontology import api as ontology


async def action_data_summary(
    tx: AsyncConnection, ids: set[str], *, edited_types_after: int | None = None
) -> dict[str, int]:
    """只交付指定类型、属性和已执行行动的末次写入序号，不暴露对象键和值。"""
    if not ids:
        return {}
    keys = [UUID(key) for key in ids]
    if edited_types_after is not None:
        # 数仓对象只能编辑属性。没有新提交时无需读历史，有新提交也只查指定类型。
        if await commit_seq(tx) <= edited_types_after:
            return {}
        changed = await tx.execute(
            text("""
                SELECT object_type, max(commit_seq) AS last
                FROM action_data.property_edit
                WHERE object_type=ANY(CAST(:ids AS uuid[])) AND commit_seq>:upper
                GROUP BY object_type
            """),
            {"ids": keys, "upper": edited_types_after},
        )
        return {str(r.object_type): r.last for r in changed}
    rows = await tx.execute(
        text("""
        WITH affected AS (
            SELECT object_type id,commit_seq FROM action_data.created_object
                WHERE object_type=ANY(CAST(:ids AS uuid[]))
            UNION ALL
            SELECT object_type,commit_seq FROM action_data.property_edit
                WHERE object_type=ANY(CAST(:ids AS uuid[]))
            UNION ALL
            SELECT property_id,commit_seq FROM action_data.property_edit
                WHERE property_id=ANY(CAST(:ids AS uuid[]))
            UNION ALL
            SELECT action_id,commit_seq FROM platform.action_operation
                WHERE action_id=ANY(CAST(:ids AS uuid[])) AND status='applied'
        )
        SELECT id,max(commit_seq) AS last FROM affected GROUP BY id
    """),
        {"ids": keys},
    )
    return {str(r.id): r.last for r in rows}


def fits(prop: Data, value: object) -> bool:
    """在类型及值约束校验后检查存储范围。保留原精度，不经浮点转换。"""
    if prop["baseType"] == "decimal":
        scale = ontology.action_decimal_scale(prop)
        whole, _, fraction = str(value).lstrip("-").partition(".")
        return len(whole.lstrip("0")) <= 38 - scale and len(fraction.rstrip("0")) <= scale
    if prop["baseType"] == "integer":
        digits = str(value)
        return len(digits.lstrip("-")) <= 19 and -(2**63) <= int(digits) < 2**63
    return True


def storage_text(prop: Data, value: object) -> str | None:
    if value is None:
        return None
    kind, raw = prop["baseType"], str(value)
    if not fits(prop, value):
        raise DomainError("invalid_input")
    if kind == "decimal":
        scale = ontology.action_decimal_scale(prop)
        whole, _, fraction = raw.partition(".")
        if whole == "-0" and not fraction.rstrip("0"):
            whole = "0"
        return whole + ("." + fraction[:scale].ljust(scale, "0") if scale else "")
    if kind == "timestamp":
        instant = datetime.fromisoformat(raw).astimezone(UTC)
        return instant.replace(tzinfo=None).isoformat(" ", timespec="microseconds")
    if kind == "boolean":
        return raw.lower()
    return str(int(raw)) if kind == "integer" else raw


def external_value(prop: Data, raw: str | None, zone: str | None = None) -> object:
    if raw is None:
        return None
    kind = prop["baseType"]
    if kind == "timestamp":
        instant = datetime.fromisoformat(raw).replace(tzinfo=UTC)
        return instant.astimezone(ZoneInfo(zone) if zone else UTC).isoformat()
    if kind == "boolean":
        return raw == "true"
    if kind == "integer" and abs(int(raw)) < 2**53:
        return int(raw)
    return raw


async def commit_seq(tx: AsyncConnection) -> int:
    """在开清单的同一事务内冻结已提交的行动序号。"""
    seq = await tx.scalar(text("SELECT commit_seq FROM action_data.commit_counter WHERE singleton"))
    if seq is None:
        raise DomainError("data_not_ready")
    return int(seq)


async def latest_edit(tx: AsyncConnection, target: UUID, key: str, upper: int) -> int:
    """只供已核对目标行权限的调用方使用，不能以其他对象的编辑序号代替。"""
    if upper == 0:
        return 0
    try:
        seq = await tx.scalar(
            text("""
            SELECT coalesce(max(commit_seq), 0) FROM action_data.property_edit
            WHERE object_type=:type AND object_key=:key AND commit_seq<=:upper
        """),
            {"type": target, "key": key, "upper": upper},
        )
    except ProgrammingError as exc:
        raise DomainError("data_not_ready") from exc
    return int(seq)
