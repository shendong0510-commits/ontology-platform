"""局部重查只沿用输入完全相同的表批次，静态规则每次重算。"""

from dataclasses import asdict
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.canonical import digest
from ...infra.idempotency import Data
from ..data import api as data
from .evidence import Observation
from .lake_checks import Check, LakePlan


def _identity(check: Check, sources: dict[str, str]) -> Data:
    """目标键或其快照改变时，引用它的来源表需要一起重查。"""
    if isinstance(check, data.ValueCheck):
        return {
            "column": asdict(check.column),
            "constraints": check.constraints,
            "sourceTimezone": check.source_timezone,
        }
    if isinstance(check, (data.MatchCheck, data.BothEndsCheck)):
        columns: tuple[data.ColumnRef, ...]
        targets: tuple[data.TableAt, ...]
        if isinstance(check, data.MatchCheck):
            columns, targets = (check.column,), (check.target,)
        else:
            columns, targets = check.columns, check.targets
        return {
            "columns": [asdict(column) for column in columns],
            "targets": [[str(t.table), sources[str(t.table)], asdict(t.column)] for t in targets],
        }
    return asdict(check)


def record_batches(plan: LakePlan, manifest: Data) -> None:
    """读数批次含快照，放在读取清单中，不能让它参与发布时的结构指纹。"""
    points = manifest["snapshots"]
    sources = {key: digest([manifest["tables"][key], point]) for key, point in points.items()}
    for key, group in plan.groups.items():
        checks = []
        for check, locations in group.items():
            fields = sorted(
                (str(loc.definition), str(loc.target), loc.pointer) for loc in locations
            )
            checks.append(digest([type(check).__name__, _identity(check, sources), fields]))
        points[key]["checksDigest"] = digest(
            [manifest["rules"], manifest["tableRuleVersion"], sources[key], sorted(checks)]
        )


async def reuse_batches(
    conn: AsyncConnection, source_run: UUID, plan: LakePlan, manifest: Data
) -> list[Observation]:
    """只从已完成的原运行提取表级证据。零问题的批次也能跳过。"""
    previous = await conn.scalar(
        text(
            "SELECT manifest->'snapshots' FROM platform.check_run WHERE id=:id AND state='complete'"
        ),
        {"id": source_run},
    )
    if not previous:
        return []
    same = {
        k
        for k in plan.groups
        if previous.get(k, {}).get("checksDigest") == manifest["snapshots"][k]["checksDigest"]
    }
    if not same:
        return []
    rows = await conn.execute(
        text("""
            SELECT f.rule, f.definition_id, f.stable_id, f.pointer, f.severity, rf.evidence
            FROM platform.check_run_finding rf JOIN platform.finding f ON f.id=rf.finding_id
            WHERE rf.run_id=:id AND rf.evidence->>'scope'='full'
                AND NOT (rf.evidence ? 'actionSequence')
                AND rf.evidence->>'tableId'=ANY(CAST(:tables AS text[]))
        """),
        {"id": source_run, "tables": sorted(same)},
    )
    for table in same:
        del plan.groups[table]
    return [Observation(*row) for row in rows]
