"""按送审证据寻找相同修订、当前输入的发布重查。仅返回运行定位和阻断位置。"""

from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.errors import DomainError
from ...infra.idempotency import Data
from .evidence import Observation, fingerprint
from .rules import RULES
from .run_state import RUN_STATE
from .structure import ActionDataSummary


@dataclass(frozen=True)
class PublicationCheck:
    run_id: UUID
    state: str
    blockers: tuple[Observation, ...]


def blocking_reason(item: Observation) -> str:
    """发布页面沿用检查规则的原因和处理办法，不返回原始证据或样例。"""
    if item.rule == "LIVE-001" and "detail" in item.evidence:
        return str(item.evidence["detail"])
    rule = RULES[item.rule]
    return f"{rule['title']}。{rule['resolution']}"


async def publication_check(
    conn: AsyncConnection,
    *,
    change_id: UUID,
    revision: int,
    release: int,
    submission_run: UUID,
    requested: UUID,
    current: Data,
    action_data: ActionDataSummary | None = None,
) -> PublicationCheck | None:
    """只接受该送审运行和继承它的重查。找不到当前指纹时由发布方在锁单后创建重查。"""
    params = {
        "id": change_id,
        "revision": revision,
        "base": release,
        "source": submission_run,
        "requested": requested,
        "fingerprint": fingerprint(current),
    }
    # 先验证请求来源，再采用同一次送审、同一输入下最后启动的运行。
    # 迟到的旧成功、显式带来的旧编号都不能跳过更新的阻断、未完成或已失败的重查。
    selected = (
        await conn.execute(
            text(f"""
                WITH related AS (
                    SELECT id, ordinal, release, fingerprint, state, job_id,
                           (manifest->>'actionSequence')::bigint AS action_seq
                    FROM platform.check_run WHERE change_id=:id AND revision=:revision
                      AND ((stage='submit' AND id=:source) OR (stage='publish' AND source_run=:source))
                )
                SELECT r.id,r.action_seq,{RUN_STATE} AS state
                FROM related requested
                LEFT JOIN LATERAL (
                    SELECT * FROM related WHERE release=:base AND fingerprint=:fingerprint
                    ORDER BY ordinal DESC LIMIT 1
                ) AS r ON true
                LEFT JOIN platform.job j ON j.id=r.job_id
                WHERE requested.id=:requested
            """),
            params,
        )
    ).one_or_none()
    if selected is None:
        raise DomainError("state_conflict", "请使用该送审版的检查或发布重查。")
    if not selected.id or selected.state in {"failed", "timeout"}:
        return None
    if affected := current.get("reboundTypes"):
        if not action_data:
            raise DomainError("data_not_ready", "无法核对主表上的行动写入。")
        if selected.action_seq is None or await action_data(
            conn, set(affected), edited_types_after=selected.action_seq
        ):
            return None
    if selected.state != "complete":
        return PublicationCheck(selected.id, selected.state, ())
    problems = await conn.execute(
        text("""
            SELECT f.rule,f.definition_id,f.stable_id,f.pointer,f.severity,
                   CASE WHEN f.rule='LIVE-001' AND rf.evidence ? 'detail'
                       THEN jsonb_build_object('detail',rf.evidence->'detail')
                       ELSE '{}'::jsonb END
            FROM platform.check_run_finding rf JOIN platform.finding f ON f.id=rf.finding_id
            WHERE rf.run_id=:run AND f.severity='blocking'
            ORDER BY f.definition_id,f.pointer,f.rule
        """),
        {"run": selected.id},
    )
    return PublicationCheck(
        selected.id, selected.state, tuple(Observation(*row) for row in problems)
    )
