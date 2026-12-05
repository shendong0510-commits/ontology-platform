"""Compute v2 answers from the warehouse and export lookup instructions without answer values."""

from datetime import datetime, timedelta
from decimal import Decimal


def prepare(db, *, follow_up=False):
    db.execute("SET TimeZone='Asia/Shanghai'")
    db.execute("CREATE TEMP TABLE review_clock(cutoff TIMESTAMPTZ)")
    times = {
        "inbound_request_line": None,
        "waybill_line": None,
        "goods_receipt_line": "received_at",
        "transport_exception": "reported_at",
        "stop_eta": "updated_at",
        "stop_event": "occurred_at",
        "pickup_readiness": "ready_at",
        "dispatch_record": None,
        "trip_stop": None,
    }
    if follow_up:
        times.update(replenishment_commitment="committed_at", quality_disposition="decided_at")
    for table, occurred in times.items():
        condition = f" AND {occurred} <= cutoff" if occurred else ""
        db.execute(
            f"CREATE TEMP VIEW {table} AS SELECT t.* FROM inbound.dwd_{table} t, review_clock "
            f"WHERE ingested_at <= cutoff{condition}"
        )
    db.execute("""
        CREATE TEMP VIEW orders AS
        SELECT q.*, m.material_name, p.plant_name, s.supplier_name, l.waybill_line_id,
               l.waybill_id, l.trip_id, l.delivery_stop_id, l.pickup_stop_id, l.loaded_quantity,
               l.source_system AS line_system, l.source_record_id AS line_record
        FROM inbound_request_line q JOIN inbound.dim_material m USING (material_id)
        JOIN inbound.dim_plant p USING (plant_code)
        JOIN inbound.dim_supplier s USING (supplier_id)
        LEFT JOIN waybill_line l USING (request_line_id)
    """)


def records(db, sql, args):
    relation = db.sql(sql, params=args)
    names = relation.columns
    stamps = {
        n
        for n, t in zip(names, relation.types, strict=True)
        if str(t) == "TIMESTAMP WITH TIME ZONE"
    }
    # Retrieve offset-bearing text via DuckDB's own timezone catalog on Windows.
    columns = [f'CAST("{n}" AS VARCHAR) AS "{n}"' if n in stamps else f'"{n}"' for n in names]
    return [
        {
            n: datetime.fromisoformat(v) if n in stamps and v else v
            for n, v in zip(names, row, strict=True)
        }
        for row in relation.project(", ".join(columns)).fetchall()
    ]


def scalar(v):
    if isinstance(v, datetime):
        return v.isoformat()
    if isinstance(v, Decimal):
        return format(v.normalize(), "f")
    return v


def proof(r):
    return [r["source_system"], r["source_record_id"]]


def gold(kind, key, values, fields, sources):
    return {
        "type": kind,
        "key": key,
        "facts": {f: scalar(values[f]) for f in fields},
        "sources": sources,
    }


def raw(kind, rows, mode="records"):
    if not rows:
        raise ValueError(f"No {kind} evidence in the requested business scope")
    lookup = {"type": kind, "keys": [r["key"] for r in rows], "fields": list(rows[0]["facts"])}
    return {"mode": mode, "rows": rows, "replay": {"lookupRows": [lookup], "mode": mode}}


def function(name, kind, key, rows, fields, **params):
    return {
        "mode": "records",
        "rows": rows,
        "replay": {
            "function": name,
            "type": kind,
            "key": key,
            "fields": fields,
            "parameters": params,
        },
    }


def supplier(db, plan, day):
    # Compare first delivery check-ins with deadlines. Open orders are outside the denominator.
    pairs = records(
        db,
        """
        SELECT q.request_line_id, q.arrival_window_end, q.source_system, q.source_record_id,
               q.waybill_line_id, q.delivery_stop_id, q.line_system, q.line_record,
               e.event_id, e.stop_id, e.occurred_at,
               e.source_system AS event_system, e.source_record_id AS event_record
        FROM orders q JOIN stop_event e ON e.stop_id=q.delivery_stop_id AND e.event_kind='签到'
        WHERE q.supplier_name LIKE ? AND CAST(q.arrival_window_end AS DATE) BETWEEN ? AND ?
          AND (? IS NULL OR q.plant_name=?)
        QUALIFY row_number() OVER (PARTITION BY q.waybill_line_id
                                   ORDER BY e.occurred_at, e.event_id)=1
        ORDER BY q.waybill_line_id
    """,
        [
            plan["supplier"] + "%",
            day - timedelta(days=day.weekday()),
            day,
            plan.get("plant"),
            plan.get("plant"),
        ],
    )
    if not pairs:
        raise ValueError("No deliveries in the supplier's week")
    on_time = sum(p["occurred_at"] <= p["arrival_window_end"] for p in pairs)
    counts = {"arrived": len(pairs), "onTime": on_time, "late": len(pairs) - on_time}
    rows, groups = [], []
    for kind, key, columns, system, record in [
        (
            "InboundRequestLine",
            "request_line_id",
            {"arrivalWindowEnd": "arrival_window_end"},
            "source_system",
            "source_record_id",
        ),
        (
            "WaybillLine",
            "waybill_line_id",
            {"requestLineId": "request_line_id", "deliveryStopId": "delivery_stop_id"},
            "line_system",
            "line_record",
        ),
        (
            "StopEvent",
            "event_id",
            {"occurredAt": "occurred_at", "stopId": "stop_id"},
            "event_system",
            "event_record",
        ),
    ]:
        keys = []
        for p in pairs:
            if p[key] in keys:
                continue
            values = {label: p[col] for label, col in columns.items()}
            row = gold(kind, p[key], values, columns, [[p[system], p[record]]])
            rows.append({**row, "say": []})
            keys.append(p[key])
        groups.append({"type": kind, "fields": list(columns), "keys": keys})
    return {
        "mode": "records",
        "rows": rows,
        "metrics": {k: counts[k] for k in plan["metrics"]},
        "replay": {
            "lookupRows": groups,
            "mode": "records",
            "comparison": {
                "link": {
                    "type": "WaybillLine",
                    "thresholdKey": "requestLineId",
                    "eventKey": "deliveryStopId",
                },
                "threshold": {"type": "InboundRequestLine", "time": "arrivalWindowEnd"},
                "event": {"type": "StopEvent", "key": "stopId", "time": "occurredAt"},
                "format": "已到 {total} 票，准时 {within} 票，晚到 {over} 票。",
            },
        },
    }


def candidates(db, plan, day):
    rows = records(
        db,
        """
        SELECT DISTINCT material_id, material_name FROM orders
        WHERE CAST(arrival_window_end AS DATE)=? AND contains(material_name, ?)
          AND (? IS NULL OR plant_name=?) AND starts_with(supplier_name, ?)
        ORDER BY material_id
    """,
        [day, plan.get("term", ""), plan.get("plant"), plan.get("plant"), plan.get("supplier", "")],
    )
    if len(rows) < 2:
        raise ValueError("Expected multiple materials in the selected orders")
    result = raw(
        "Material",
        [
            gold(
                "Material",
                r["material_id"],
                {"materialName": r["material_name"]},
                plan["fields"],
                [],
            )
            for r in rows
        ],
        "clarify",
    )
    result["titleProperty"] = "materialName"
    return result


def receipts(db, q, recipe, fields):
    slips = records(
        db,
        """
        SELECT *, received_at AS receivedAt, receipt_no AS receiptNo,
               received_quantity AS receivedQuantity, short_quantity AS shortQuantity,
               damaged_quantity AS damagedQuantity, discrepancy_note AS discrepancyNote
        FROM goods_receipt_line WHERE waybill_line_id=? ORDER BY received_at, receipt_line_id
    """,
        [q["waybill_line_id"]],
    )
    if recipe == "slips":
        return raw(
            "GoodsReceiptLine",
            [gold("GoodsReceiptLine", s["receipt_line_id"], s, fields, [proof(s)]) for s in slips],
        )
    received = sum(s["received_quantity"] for s in slips)
    short = sum(s["short_quantity"] for s in slips)
    damaged = sum(s["damaged_quantity"] for s in slips)
    pending = max(0, q["loaded_quantity"] - received - short)
    diffs = [name for n, name in [(short, "短收"), (damaged, "破损")] if n]
    status = (
        "已确认" + "、".join(diffs)
        if diffs
        else "未签收"
        if not slips
        else "差额待核"
        if pending
        else "已收齐"
    )
    facts = {
        "receivedQuantity": received if slips else None,
        "pendingQuantity": pending,
        "receiptCount": len({s["receipt_no"] for s in slips}),
        "unit": q["unit"],
        "status": status,
    }
    sources = [[q["line_system"], q["line_record"]], *map(proof, slips)]
    row = gold("WaybillLine", q["waybill_line_id"], facts, fields, sources)
    result = function("ReconcileWaybillReceipts", "Waybill", q["waybill_id"], [row], fields)
    if slips and set(fields) <= {"receivedQuantity", "unit"} and "receivedQuantity" in fields:
        # A complete set of original WMS receipts is an independent proof of the total.
        result["receiptSlips"] = [
            gold("GoodsReceiptLine", slip["receipt_line_id"], slip, fields, [proof(slip)])
            for slip in slips
        ]
        result["receiptTotal"] = scalar(received)
    if not slips and "receivedQuantity" in fields:
        result["receiptUnknown"] = True
        result["replay"]["unknownWhen"] = {
            "count": "receiptCount",
            "amount": "receivedQuantity",
            "message": "这个时点查不到收货凭证，实收数量还无法确认。",
        }
    return result


def receipt_follow_up(db, q, fields, day):
    (slip,) = records(
        db, "SELECT * FROM goods_receipt_line WHERE waybill_line_id=?", [q["waybill_line_id"]]
    )
    key = slip["receipt_line_id"]
    decisions = records(
        db,
        "SELECT * FROM quality_disposition WHERE receipt_line_id=? ORDER BY disposition_id",
        [key],
    )
    commitments = records(
        db,
        "SELECT * FROM replenishment_commitment WHERE receipt_line_id=? ORDER BY commitment_id",
        [key],
    )
    accepted = sum(r["quantity"] for r in decisions if r["decision"] == "让步接收")
    returned = sum(r["quantity"] for r in decisions if r["decision"] == "退货")
    pending = slip["damaged_quantity"] - sum(r["quantity"] for r in decisions)
    facts = {
        "shortQuantity": slip["short_quantity"],
        "unit": slip["unit"],
        "pendingQualityQuantity": pending,
        "dispositionCount": len(decisions),
        "concessionQuantity": accepted,
        "returnQuantity": returned,
        "usableQuantity": slip["received_quantity"] - slip["damaged_quantity"] + accepted,
        "commitmentCount": len(commitments),
    }
    sources = [proof(slip), *map(proof, decisions)]
    rows = []
    for c in commitments:
        values = {
            **facts,
            "committedQuantity": c["committed_quantity"],
            "commitmentUnit": c["unit"],
            "promisedArrivalAt": c["promised_arrival_at"],
            "shipmentStatus": "已发运" if c["replenishment_waybill_line_id"] else "尚未发运",
        }
        rows.append(
            gold(
                "ReplenishmentCommitment", c["commitment_id"], values, fields, [*sources, proof(c)]
            )
        )
    if not rows:
        rows.append(gold("GoodsReceiptLine", key, facts, fields, sources))
    result = function("ReviewReceiptFollowUp", "GoodsReceiptLine", key, rows, fields)
    if "promisedArrivalAt" in fields:
        result["queryDay"] = day.isoformat()
    if not commitments and "commitmentCount" in fields:
        result["replay"]["unknownWhen"] = {
            "count": "commitmentCount",
            "amount": "committedQuantity",
            "message": "截至该时点没有补送承诺。",
        }
    return result


def yard(db, plan, day):
    rows = records(
        db,
        """
        SELECT DISTINCT s.stop_id, v.plate_no AS plateNo, e.source_system, e.source_record_id,
               date_diff('minute', e.occurred_at, clock.cutoff) AS waitMinutes
        FROM orders q JOIN trip_stop s ON s.stop_id=q.delivery_stop_id
        JOIN stop_event e ON e.stop_id=s.stop_id AND e.event_kind='签到'
        JOIN dispatch_record d ON d.trip_id=q.trip_id AND e.occurred_at>=d.effective_from
          AND (d.effective_to IS NULL OR e.occurred_at<d.effective_to)
        JOIN inbound.dim_vehicle v USING(vehicle_id) CROSS JOIN review_clock clock
        WHERE q.plant_name=? AND CAST(q.arrival_window_end AS DATE)=?
          AND NOT EXISTS (SELECT 1 FROM stop_event n WHERE n.stop_id=s.stop_id
                          AND n.event_kind IN ('进门','开始卸货','卸货完成'))
        ORDER BY s.stop_id
    """,
        [plan["plant"], day],
    )
    (plant,) = db.execute(
        "SELECT plant_code FROM inbound.dim_plant WHERE plant_name=?", [plan["plant"]]
    ).fetchall()[0]
    result = [
        gold("TripStop", r["stop_id"], {**r, "status": "等进门"}, plan["fields"], [proof(r)])
        for r in rows
    ]
    if not result:
        raise ValueError("No vehicle waiting at the gate")
    return function("ListYardWaiting", "Plant", plant, result, plan["fields"])


def delivery_checkpoint(db, q, recipe, fields):
    if recipe == "latestDeliveryEvent":
        events = records(
            db,
            """SELECT *, event_kind AS eventKind, occurred_at AS occurredAt
               FROM stop_event WHERE stop_id=?
               ORDER BY occurred_at DESC, event_id DESC LIMIT 1""",
            [q["delivery_stop_id"]],
        )
        return raw(
            "StopEvent", [gold("StopEvent", e["event_id"], e, fields, [proof(e)]) for e in events]
        )
    (check_in,) = records(
        db,
        """SELECT * FROM stop_event WHERE stop_id=? AND event_kind='签到'
           ORDER BY occurred_at, event_id LIMIT 1""",
        [q["delivery_stop_id"]],
    )
    actual, deadline = check_in["occurred_at"], q["arrival_window_end"]
    facts = {
        "arrivalCheckIn": actual,
        "arrivalDeadline": deadline,
        "arrivalDelayMinutes": int((actual - deadline).total_seconds() // 60),
    }
    sources = [proof(q), [q["line_system"], q["line_record"]], proof(check_in)]
    row = gold("WaybillLine", q["waybill_line_id"], facts, fields, sources)
    return function("TraceInboundDelay", "InboundRequestLine", q["request_line_id"], [row], fields)


def shipment(db, plan, q, day):
    recipe, fields = plan["recipe"], plan["fields"]
    if recipe in {"latestDeliveryEvent", "arrival"}:
        return delivery_checkpoint(db, q, recipe, fields)
    if recipe == "disposition":
        decisions = records(
            db,
            """SELECT d.* FROM quality_disposition d
               JOIN goods_receipt_line r USING (receipt_line_id)
               WHERE r.waybill_line_id=? AND d.decision=? ORDER BY d.disposition_id""",
            [q["waybill_line_id"], plan["decision"]],
        )
        return raw(
            "QualityDisposition",
            [
                gold("QualityDisposition", d["disposition_id"], d, fields, [proof(d)])
                for d in decisions
            ],
        )
    if recipe == "receiptFollowUp":
        return receipt_follow_up(db, q, fields, day)
    if recipe in {"receipt", "slips"}:
        return receipts(db, q, recipe, fields)
    if recipe == "exception":
        reports = records(
            db,
            """
            SELECT *, exception_type AS exceptionType FROM transport_exception
            WHERE trip_id=? ORDER BY reported_at, exception_id
        """,
            [q["trip_id"]],
        )
        return raw(
            "TransportException",
            [gold("TransportException", r["exception_id"], r, fields, [proof(r)]) for r in reports],
        )
    if recipe == "ready":
        updates = records(
            db, "SELECT * FROM pickup_readiness WHERE request_line_id=?", [q["request_line_id"]]
        )
        confirmed = sum(r["ready_quantity"] for r in updates)
        facts = {
            "confirmedQuantity": confirmed,
            "gapQuantity": q["requested_quantity"] - confirmed,
            "unit": q["unit"],
        }
        row = gold(
            "InboundRequestLine",
            q["request_line_id"],
            facts,
            fields,
            [proof(q), *map(proof, updates)],
        )
        return function(
            "ListReadinessGaps",
            "Plant",
            q["plant_code"],
            [row],
            fields,
            serviceDate=day.isoformat(),
        )
    if recipe == "transit":
        (eta,) = records(
            db,
            """
            SELECT * FROM stop_eta t WHERE t.stop_id=?
              AND EXISTS (SELECT 1 FROM stop_event e WHERE e.stop_id=? AND e.event_kind='发车')
              AND NOT EXISTS (SELECT 1 FROM stop_event e WHERE e.stop_id=t.stop_id
                              AND e.event_kind='签到')
            ORDER BY updated_at DESC, eta_id LIMIT 1
        """,
            [q["delivery_stop_id"], q["pickup_stop_id"]],
        )
        when = eta["estimated_arrival_at"]
        delay = int((when - q["arrival_window_end"]).total_seconds() // 60)
        if delay <= 0:
            raise ValueError("The shipment has no forecast delay")
        facts = {
            "eta": when,
            "dueAt": q["arrival_window_end"],
            "delayMinutes": delay,
            "status": "预计晚到",
        }
        row = gold("WaybillLine", q["waybill_line_id"], facts, fields, [proof(q), proof(eta)])
        return function("AssessTransitArrivals", "Plant", q["plant_code"], [row], fields)
    raise ValueError(f"Unknown business question recipe {recipe}")


def answer(db, plan, at):
    db.execute("DELETE FROM review_clock")
    db.execute("INSERT INTO review_clock VALUES (?)", [at])
    day = db.execute("SELECT CAST(cutoff AS DATE) FROM review_clock").fetchall()[0][0]
    if "act" in plan:
        return {
            "mode": "conversation",
            "act": plan["act"],
            "rows": [],
            "replay": {"act": plan["act"]},
        }
    recipe = plan["recipe"]
    if recipe == "supplier":
        return supplier(db, plan, day)
    if recipe == "candidates":
        return candidates(db, plan, day)
    if recipe == "yard":
        return yard(db, plan, day)
    (q,) = records(
        db,
        """
        SELECT * FROM orders WHERE plant_name=? AND material_name=?
          AND CAST(arrival_window_end AS DATE)=?
          AND (? IS NULL OR strftime(arrival_window_end, '%H:%M')=?) ORDER BY request_line_id
    """,
        [plan["plant"], plan["material"], day, plan.get("due"), plan.get("due")],
    )
    result = shipment(db, plan, q, day)
    result["replay"]["subject"] = {"type": "InboundRequestLine", "key": q["request_line_id"]}
    result["replay"]["followSubject"] = bool(plan.get("followSubject"))
    return result
