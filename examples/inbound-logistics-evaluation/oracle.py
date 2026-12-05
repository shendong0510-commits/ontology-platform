"""Compute answers, record identities and visibility independently of the platform and Agent."""

import argparse
import json
import os
import re
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path

import business_oracle
import duckdb

# Identifiers used to build SQL come exclusively from this small, fixed schema.
TABLES = {
    "GoodsReceiptLine": (
        "dwd_goods_receipt_line",
        "receiptLineId",
        "receiptNo receivedAt receivedQuantity unit discrepancyNote",
    ),
    "PickupReadiness": ("dwd_pickup_readiness", "readinessId", "readyQuantity unit"),
    "StopEvent": ("dwd_stop_event", "eventId", "eventKind occurredAt stopId"),
    "TripStop": ("dwd_trip_stop", "stopId", "stopKind"),
    "Waybill": ("dwd_waybill", "waybillId", "waybillNo"),
    "Material": ("dim_material", "materialId", "materialName baseUnit"),
    "Plant": ("dim_plant", "plantCode", "plantName"),
    "Supplier": ("dim_supplier", "supplierId", "supplierName"),
}
JOINS = {
    (
        "GoodsReceiptLine",
        "Waybill",
    ): "JOIN inbound.dwd_waybill_line l ON l.waybill_line_id = obj.waybill_line_id "
    "JOIN inbound.dwd_waybill related ON related.waybill_id = l.waybill_id",
    (
        "StopEvent",
        "TripStop",
    ): "JOIN inbound.dwd_trip_stop related ON related.stop_id = obj.stop_id",
}


def field(kind, name):
    _, key, props = TABLES[kind]
    if name not in [key, *props.split()]:
        raise ValueError(f"Unexpected field {kind}.{name}")
    return re.sub(r"(?<!^)(?=[A-Z])", "_", name).lower()


def value(item):
    if isinstance(item, datetime):
        return item.astimezone(UTC).isoformat()
    if isinstance(item, Decimal):
        return format(item.normalize(), "f")
    return item


def answer(db, plan, at):
    if "act" in plan:
        return {"mode": "conversation", "act": plan["act"], "rows": []}
    if "function" in plan:
        # Receipt status depends on the loaded amount and all slips known at the cutoff.
        # The controlled warehouse contains one unit and has no short/damaged receipts.
        records = db.execute(
            """SELECT l.waybill_line_id, l.loaded_quantity, l.unit,
                      l.source_system, l.source_record_id,
                      r.received_quantity, r.damaged_quantity, r.source_system, r.source_record_id
               FROM inbound.dwd_waybill_line l LEFT JOIN inbound.dwd_goods_receipt_line r
                 ON l.waybill_line_id = r.waybill_line_id
                AND r.ingested_at <= ? AND r.received_at <= ?
               WHERE l.waybill_id = ? AND l.ingested_at <= ? ORDER BY r.received_at""",
            [at, at, plan["key"], at],
        ).fetchall()
        if not records:
            return {"mode": "records", "rows": []}
        key, loaded, unit, system, record = records[0][:5]
        slips = [r for r in records if r[8] is not None]
        received = sum(r[5] for r in slips)
        pending = max(0, loaded - received)
        fields = {
            "receivedQuantity": received if slips else None,
            "unit": unit,
            "pendingQuantity": pending,
            "damagedQuantity": sum(r[6] for r in slips) if slips else None,
            "status": "未签收" if not slips else ("差额待核" if pending else "已收齐"),
        }
        refs = [[system, record], *[[r[7], r[8]] for r in slips]]
        return {
            "mode": "records",
            "rows": [
                {
                    "type": "WaybillLine",
                    "key": key,
                    "facts": {k: value(fields[k]) for k in plan["fields"]},
                    "sources": refs,
                }
            ],
        }
    kind = plan["type"]
    table, pk, _ = TABLES[kind]
    conditions = []
    args = []
    join = ""
    for cond in plan["where"]:
        target = cond.get("type", kind)
        alias = "obj" if target == kind else "related"
        if target != kind:
            join = JOINS[(kind, target)]
        conditions.append(f"{alias}.{field(target, cond['property'])} = ?")
        args.append(cond["value"])
    timed = table.startswith("dwd_")
    for alias in (
        (["obj"] if timed else [])
        + (["related"] if join else [])
        + (["l"] if " l ON " in join else [])
    ):
        conditions.append(f"{alias}.ingested_at <= ?")
        args.append(at)
    columns = []
    for name in [pk, *plan["fields"]]:
        column = f"obj.{field(kind, name)}"
        if name in {"receivedAt", "occurredAt"}:
            # Return ISO UTC text across DuckDB/Python timezone implementations.
            column = f"strftime({column} AT TIME ZONE 'UTC', '%Y-%m-%dT%H:%M:%SZ')"
        columns.append(column)
    if timed:
        columns.extend(["obj.source_system", "obj.source_record_id"])
    sql = (
        f"SELECT {', '.join(columns)} FROM inbound.{table} obj {join} "
        f"WHERE {' AND '.join(conditions)} ORDER BY 1"
    )
    found = db.execute(sql, args).fetchall()
    return {
        "mode": plan.get("mode", "records"),
        "type": kind,
        "requested": [c["value"] for c in plan["where"]],
        "rows": [
            {
                "type": kind,
                "key": row[0],
                "facts": dict(
                    zip(plan["fields"], map(value, row[1 : 1 + len(plan["fields"])]), strict=True)
                ),
                "sources": [list(row[-2:])] if timed else [],
            }
            for row in found
        ],
    }


def visible_sources(db, at):
    tables = db.execute(
        "SELECT table_name FROM information_schema.columns WHERE table_schema='inbound' "
        "AND column_name IN ('source_record_id','source_system','ingested_at') "
        "GROUP BY table_name HAVING count(*)=3 ORDER BY table_name"
    ).fetchall()
    result = set()
    for (table,) in tables:
        # Table names come from the isolated warehouse catalog, never from question text.
        name = '"' + table.replace('"', '""') + '"'
        result.update(
            db.execute(
                f"SELECT source_system,source_record_id FROM inbound.{name} WHERE ingested_at <= ?",
                [at],
            ).fetchall()
        )
    return sorted(result)


def build(bank, warehouse):
    result = {}
    with duckdb.connect(str(warehouse.resolve(strict=True)), read_only=True) as db:
        business = bank.parent.name == "v2"
        if business:
            business_oracle.prepare(db, follow_up=bank.name in {"follow-up", "blind", "blind-2"})
        answer_turn = business_oracle.answer if business else answer
        references = json.loads((bank / "reference.json").read_text("utf-8"))
        for q in json.loads((bank / "questions.json").read_text("utf-8")):
            at = datetime.fromisoformat(q["asOf"])
            if not at.tzinfo or len(references[q["id"]]) != 1 + len(q.get("followUps", [])):
                raise ValueError(f"Invalid time or turn count for {q['id']}")
            result[q["id"]] = [
                dict(answer_turn(db, plan, at), visibleSources=visible_sources(db, at))
                for plan in references[q["id"]]
            ]
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--questions", type=Path, required=True)
    parser.add_argument("--warehouse", type=Path, default=os.getenv("ONTOLOGY_EVAL_WAREHOUSE"))
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument(
        "--replay-plans",
        action="store_true",
        help="Export v2 lookup instructions without answer values",
    )
    args = parser.parse_args()
    if not args.warehouse:
        parser.error("provide --warehouse or ONTOLOGY_EVAL_WAREHOUSE")
    answers = build(args.questions, args.warehouse)
    if args.replay_plans:
        answers = {k: [turn["replay"] for turn in turns] for k, turns in answers.items()}
    args.output.write_text(
        json.dumps(answers, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
