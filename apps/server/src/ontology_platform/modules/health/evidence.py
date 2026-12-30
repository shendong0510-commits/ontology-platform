"""健康检查的内部证据。授权、字段文案和展示样例由读取入口另行处理。"""

import json
from collections.abc import Collection, Iterable
from dataclasses import dataclass, field
from typing import Literal
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.canonical import digest
from ...infra.errors import DomainError
from ...infra.idempotency import Data


@dataclass(frozen=True)
class Observation:
    """一处问题。字段可以属于属性，definition_id 始终指向可重新打开的整份定义。"""

    rule: str
    definition_id: UUID
    stable_id: UUID
    pointer: str
    severity: Literal["blocking", "warning"]
    evidence: Data = field(default_factory=dict)


def fingerprint(manifest: Data) -> str:
    """快照和行动序号只在顶层各记一次。结构、来源设置、规则和有效内容都参与比较。"""
    return digest({k: v for k, v in manifest.items() if k not in {"snapshots", "actionSequence"}})


async def begin_run(
    conn: AsyncConnection,
    *,
    change_id: UUID | None,
    revision: int | None,
    release: int,
    stage: Literal["draft", "submit", "publish", "published"],
    manifest: Data,
    source_run: UUID | None = None,
) -> UUID:
    """冻结输入。局部重查同样保留完整的规则清单，未变化的项目沿用原证据。"""
    if not isinstance(manifest.get("rules"), dict) or not manifest["rules"]:
        raise ValueError("检查清单缺少规则版本")
    if source_run is not None and not await conn.scalar(
        text("""
            SELECT true FROM platform.check_run
            WHERE id=:source AND state='complete'
                AND change_id IS NOT DISTINCT FROM :change
                AND revision IS NOT DISTINCT FROM :revision
        """),
        {"source": source_run, "change": change_id, "revision": revision},
    ):
        raise DomainError("state_conflict", "原检查没有完成或不属于当前修订。")
    ident = await conn.scalar(
        text("""
            INSERT INTO platform.check_run
                (change_id, revision, release, stage, manifest, fingerprint, source_run)
            VALUES (:change,:revision,:release,:stage,CAST(:manifest AS jsonb),:digest,:source)
            RETURNING id
        """),
        {
            "change": change_id,
            "revision": revision,
            "release": release,
            "stage": stage,
            "manifest": json.dumps(manifest, allow_nan=False),
            "digest": fingerprint(manifest),
            "source": source_run,
        },
    )
    assert isinstance(ident, UUID)
    return ident


def _records(results: Iterable[Observation], versions: Data) -> str:
    """同一处问题从多个入口被发现时只记一次。证据里只放定位和汇总。"""
    records = {}
    for item in results:
        version = str(versions[item.rule])
        checksum = digest([version, item.severity, item.evidence])
        key = (item.rule, item.stable_id, item.pointer, checksum)
        records[key] = {
            "rule": item.rule,
            "version": version,
            "definition_id": str(item.definition_id),
            "stable_id": str(item.stable_id),
            "pointer": item.pointer,
            "severity": item.severity,
            "checksum": checksum,
            "evidence": item.evidence,
        }
    return json.dumps(list(records.values()), allow_nan=False)


async def lock_scope(conn: AsyncConnection, change_id: UUID | None) -> None:
    """问题结案和暂缓互斥。只在平台库内持锁，不等待读湖。"""
    await conn.execute(
        text("SELECT pg_advisory_xact_lock(hashtextextended(:scope, 0))"),
        {"scope": f"health:{change_id or 'published'}"},
    )


async def finish_run(
    conn: AsyncConnection,
    run_id: UUID,
    completed: Collection[str],
    observations: Iterable[Observation],
) -> None:
    """由任务的结果事务提交全部结论，不能用未完成的扫描消除旧问题。"""
    row = (
        await conn.execute(
            text("""
                SELECT change_id, revision, release, ordinal, manifest, created_at
                FROM platform.check_run
                WHERE id=:id AND state IN ('queued','running') FOR UPDATE
            """),
            {"id": run_id},
        )
    ).one_or_none()
    if row is None:
        raise DomainError("state_conflict", "检查已结束。")
    rules = row.manifest["rules"]
    if set(completed) != set(rules):
        raise DomainError("state_conflict", "还有检查未完成。")
    records = _records(observations, rules)
    params = {
        "id": run_id,
        "change": row.change_id,
        "version": row.revision if row.change_id is not None else row.release,
        "ordinal": row.ordinal,
        "seen": row.created_at,
    }
    await lock_scope(conn, row.change_id)
    later = await conn.scalar(
        text("""
            SELECT created_at FROM platform.check_run
            WHERE change_id IS NOT DISTINCT FROM :change AND state='complete'
                AND (coalesce(revision, release), ordinal) > (:version, :ordinal)
            ORDER BY coalesce(revision, release), ordinal LIMIT 1
        """),
        params,
    )
    await conn.execute(
        text("""
            WITH reported AS (
                SELECT * FROM jsonb_to_recordset(CAST(:records AS jsonb)) AS r(
                    rule text, version text, definition_id uuid, stable_id uuid, pointer text,
                    severity text, checksum text, evidence jsonb)
            ), saved AS (
                INSERT INTO platform.finding AS f (
                    change_id,rule,version,definition_id,stable_id,pointer,severity,
                    evidence_digest,first_seen,last_seen,resolved_at
                )
                SELECT :change,rule,version,definition_id,stable_id,pointer,severity,
                    checksum,:seen,:seen,:later FROM reported
                ON CONFLICT (change_id,rule,stable_id,pointer,evidence_digest)
                DO UPDATE SET
                    first_seen=least(f.first_seen,excluded.first_seen),
                    last_seen=greatest(f.last_seen,excluded.last_seen),
                    resolved_at=CASE WHEN excluded.resolved_at IS NULL THEN NULL
                                     ELSE f.resolved_at END
                RETURNING id,rule,stable_id,pointer,evidence_digest
            )
            INSERT INTO platform.check_run_finding (run_id, finding_id, evidence)
            SELECT :id,s.id,r.evidence FROM saved s JOIN reported r
                USING (rule, stable_id, pointer) WHERE s.evidence_digest=r.checksum
        """),
        params | {"records": records, "later": later},
    )
    if later is None:
        await conn.execute(
            text("""
                WITH closed AS (
                    UPDATE platform.finding f SET resolved_at=:seen
                    WHERE change_id IS NOT DISTINCT FROM :change AND resolved_at IS NULL
                        AND NOT EXISTS (
                            SELECT FROM platform.check_run_finding
                            WHERE run_id=:id AND finding_id=f.id
                        )
                    RETURNING id
                )
                DELETE FROM platform.finding_snooze WHERE finding_id IN (SELECT id FROM closed)
            """),
            params,
        )
    await conn.execute(
        text("""
            UPDATE platform.check_run SET state='complete',finished_at=clock_timestamp()
            WHERE id=:id
        """),
        params,
    )


async def verified_manifest(
    conn: AsyncConnection,
    run_id: UUID,
    *,
    change_id: UUID,
    revision: int,
    current: Data,
    base_release: int | None = None,
    for_publish: bool = False,
) -> Data:
    """送审与发布均需核对整单、修订、检查种类和输入。返回当时实际读取的水位。"""
    row = (
        await conn.execute(
            text("""
                SELECT r.state, r.fingerprint, r.manifest,
                    j.result->'editedKeys' AS edited_keys,
                    j.result->'viewComparisons' AS comparisons, EXISTS (
                    SELECT FROM platform.check_run_finding rf
                    JOIN platform.finding f ON rf.finding_id=f.id
                    WHERE rf.run_id=r.id AND f.severity='blocking'
                ) AS blocked
                FROM platform.check_run r
                LEFT JOIN platform.job j ON j.id=r.job_id AND j.state='succeeded'
                WHERE r.id=:id AND r.change_id=:change AND r.revision=:revision
                    AND (CAST(:base AS bigint) IS NULL OR r.release=:base)
                    AND (r.stage='submit' OR (:publish AND r.stage='publish'))
            """),
            {
                "id": run_id,
                "change": change_id,
                "revision": revision,
                "base": base_release,
                "publish": for_publish,
            },
        )
    ).one_or_none()
    if row is None or row.fingerprint != fingerprint(current):
        raise DomainError("state_conflict", "检查与当前修订或输入不符，请重新检查。")
    if row.state != "complete":
        raise DomainError("state_conflict", "检查尚未完成。")
    if row.blocked:
        raise DomainError("state_conflict", "请先修复阻断问题，再重新检查。")
    for key in current.get("reboundTypes", ()):
        proof = (row.edited_keys or {}).get(key, {})
        if "actionSequence" not in row.manifest or proof.get("unmatched") != 0:
            raise DomainError("state_conflict", "换表缺少行动写入键的全表核验，请重新检查。")
    for key, digest_value in current.get("views", {}).items():
        proof = (row.comparisons or {}).get(key, {})
        if (
            proof.get("createSha256") != digest_value
            or not proof.get("snapshots")
            or any(proof.get(k) != 0 for k in ("onlyInView", "onlyInRequest", "duplicateKeys"))
        ):
            raise DomainError("state_conflict", "登记视图缺少同一版的完整对照，请重新检查。")
    return dict(row.manifest)
