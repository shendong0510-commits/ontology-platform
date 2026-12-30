"""只读链接向导。按选中的路径取样本，独立统计不能推导联合命中数。"""

from uuid import UUID

from ...infra.context import RequestContext
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..data import api as data
from ..ontology import api as ontology
from .mappings import link_tables


def _sample(side: str, source: Data, target: Data, result: data.Counted, keys: int) -> Data:
    """匹配率按有效源行算，平均条数按目标样本内所有不同有效键算。"""
    counts = result.problems
    valid = result.denominator - counts["null"] - counts["blank"]
    matched = valid - counts["unmatched"]
    entry: Data = {
        "side": side,
        "sourceSnapshotId": source["snapshotId"],
        "targetSnapshotId": target["snapshotId"],
        "rows": result.denominator,
        "nulls": counts["null"],
        "blanks": counts["blank"],
        "valid": valid,
        "duplicate": counts["duplicate"],
        "targetKeys": keys,
    }
    if not valid or not keys:
        return {**entry, "state": "empty", "reason": "无有效键样本。"}
    return {
        **entry,
        "state": "sample",
        "matched": matched,
        "unmatched": counts["unmatched"],
        "lowMatch": 100 * matched < 95 * valid,
        "average": matched / keys,
    }


async def sample_link(
    definitions: ontology.Definitions, catalog: data.Catalog, ctx: RequestContext, proposal: Data
) -> Data:
    """授权快照里解析两端；读湖表时不持有改动单锁，返回前复核整单修订。"""
    change = UUID(proposal["change"])
    domain = UUID(proposal["domainId"])
    async with definitions.view(ctx, change, edit=True) as (conn, meta):
        pairs = await ontology.resolve_link(conn, ctx, change, proposal)
    tables = await link_tables(catalog, ctx, proposal, pairs)
    groups: dict[str, list[tuple[str, data.MatchCheck]]] = {}
    samples: dict[str, Data] = {}
    for pair in pairs:
        side = pair.side
        if not pair.table or not pair.target_table or not pair.column or not pair.target:
            action = any(c and c["kind"] == "action" for c in (pair.column, pair.target))
            samples[side] = {
                "side": side,
                "state": "pending",
                "reason": "行动供数的键待核验。" if action else "请先补齐两端键的来源。",
            }
            continue
        source, target = tables[pair.table["tableId"]], tables[pair.target_table["tableId"]]
        if not source.get("snapshotId") or not target.get("snapshotId"):
            samples[side] = {"side": side, "state": "empty", "reason": "尚无可抽样的快照。"}
            continue
        if source["connectionId"] != target["connectionId"]:
            samples[side] = {"side": side, "state": "pending", "reason": "跨连接的键待核验。"}
            continue
        check = data.MatchCheck(
            data.ColumnRef(pair.column.get("fieldId"), pair.column["name"]),
            data.TableAt(
                UUID(target["id"]),
                int(target["snapshotId"]),
                data.ColumnRef(pair.target.get("fieldId"), pair.target["name"]),
            ),
        )
        groups.setdefault(source["id"], []).append((side, check))

    result = dict(meta)
    for table_id, group in groups.items():
        source = tables[table_id]
        counts, both = await data.link_counts(
            catalog, ctx, UUID(table_id), int(source["snapshotId"]), [c for _, c in group], domain
        )
        for (side, check), (counted, keys) in zip(group, counts, strict=True):
            samples[side] = _sample(side, source, tables[str(check.target.table)], counted, keys)
        if len(group) == 2:
            result["both"] = (
                {"state": "sample", "rows": counts[0][0].denominator, "matched": both}
                if all(s["state"] == "sample" for s in samples.values())
                else {"state": "empty", "reason": "无有效键样本。"}
            )
    if len(pairs) == 2 and "both" not in result:
        empty = any(s["state"] == "empty" for s in samples.values())
        result["both"] = {
            "state": "empty" if empty else "pending",
            "reason": "无样本。" if empty else "两端未取得同一批来源记录，无法统计同时命中的行数。",
        }
    async with definitions.view(ctx, change, edit=True) as (_, current):
        if current != meta:
            raise DomainError("state_conflict", "改动单已更新，请按最新选择重新核验。")
    return {**result, "samples": [samples[pair.side] for pair in pairs]}
