import json
import subprocess
import sys
from datetime import datetime
from pathlib import Path

import duckdb

from server.agent.examples import example_questions
from server.kernel import AuthContext, OntologyService, ProfileManager
from server.kernel.functions.trusted_discovery import discover, use_content

ROOT = Path(__file__).resolve().parents[3]
EXAMPLE = ROOT / "examples" / "inbound-logistics"


def check_sources(output):
    for row, sources in zip(output["result"], output["rowSources"], strict=True):
        assert [f"{s['system']} | {s['recordId']}" for s in sources] == row["sourceRecords"]
        assert all(s.get("ingestedAt") for s in sources)
        for source in sources:
            if source["system"] in {"WMS", "QMS", "SRM", "TMS_APP"}:
                assert source.get("occurredAt")
            if source["recordId"] == "GR/20261202/0002/01":
                assert datetime.fromisoformat(source["occurredAt"]) == datetime.fromisoformat(
                    "2026-12-02T11:26:00+08:00"
                )
                assert datetime.fromisoformat(source["ingestedAt"]) == datetime.fromisoformat(
                    "2026-12-02T11:28:00+08:00"
                )
    return output["result"]


def check_receipt_follow_up(service, operator, consumer, scope):
    clip, seat = "RC-L-20261202-005", "RC-L-20261202-006"
    promise, quality = "ReplenishmentCommitment", "QualityDisposition"
    assert {"promisedArrivalAt", "replenishmentWaybillLineId"} <= set(scope["properties"][promise])
    assert {"decision", "quantity", "note", "ingestedAt"} <= set(scope["properties"][quality])
    assert "待处理" in scope["description"] and "尚未发运" in scope["description"]

    def related(kind, key, side, clock):
        return service.instances(
            consumer, kind, key=key, side=side, known_at="2026-12-02T" + clock + ":00+08:00"
        )["items"]

    assert not related("GoodsReceiptLine", seat, "dispositions", "14:11")
    decisions = related("GoodsReceiptLine", seat, "dispositions", "14:12")
    assert {r["properties"]["decision"] for r in decisions} == {"让步接收", "退货"}
    assert {r["properties"]["sourceSystem"] for r in decisions} == {"QMS"}
    assert not related("GoodsReceiptLine", clip, "commitments", "13:21")
    (commitment,) = related("GoodsReceiptLine", clip, "commitments", "13:22")
    assert commitment["properties"]["sourceSystem"] == "SRM"
    assert commitment["properties"]["replenishmentWaybillLineId"] is None
    assert not related(promise, commitment["primaryKey"], "replenishmentWaybillLine", "16:00")

    def review(utc_clock, key=seat):
        output = service.run_function(
            operator,
            "ReviewReceiptFollowUp",
            {
                "implementationVersion": "1.0.1",
                "parameters": {
                    "focus": {"objectType": "GoodsReceiptLine", "primaryKey": key},
                    "asOf": "2026-12-02T" + utc_clock + ":00Z",
                },
            },
        )
        labels = {f["apiName"]: f["displayName"] for f in output["returns"]["fields"]}
        assert labels["committedQuantity"] == "承诺补送数量"
        assert labels["commitmentUnit"] == "承诺补送单位"
        return check_sources(output)[0]

    before = review("06:11")
    assert (float(before["usableQuantity"]), float(before["pendingQualityQuantity"])) == (38, 2)
    assert before["dispositionCount"] == 0 and len(before["sourceRecords"]) == 1
    partial = review("07:01")
    assert float(partial["usableQuantity"]) == 39 and partial["commitmentCount"] == 0
    after = review("07:02")
    assert float(after["pendingQualityQuantity"]) == 0 and float(after["committedQuantity"]) == 1
    assert after["shipmentStatus"] == "尚未发运" and len(after["sourceRecords"]) == 4
    follow_up = review("05:22", clip)
    assert float(follow_up["shortQuantity"]) == float(follow_up["committedQuantity"]) == 4
    assert follow_up["commitmentUnit"] == "件"
    assert datetime.fromisoformat(follow_up["promisedArrivalAt"]) == datetime.fromisoformat(
        "2026-12-03T09:00:00+08:00"
    )


def check_verified_questions(service, ctx, warehouse):
    stamp = "2026-12-02T06:00:00Z"

    def run(name, kind, key, **params):
        output = service.run_function(
            ctx,
            name,
            {
                "implementationVersion": "1.0.0",
                "parameters": {
                    "focus": {"objectType": kind, "primaryKey": key},
                    "asOf": stamp,
                    **params,
                },
            },
        )
        return check_sources(output)

    with duckdb.connect(str(warehouse), read_only=True) as db:
        db.execute("SET TimeZone='Asia/Shanghai'")
        signed = db.sql(
            """
            SELECT l.waybill_line_id, q.plant_code, min(e.occurred_at) <=
            q.arrival_window_end AS timely
            FROM inbound.dwd_inbound_request_line q JOIN inbound.dwd_waybill_line l
            USING(request_line_id)
            JOIN inbound.dwd_stop_event e ON e.stop_id=l.delivery_stop_id AND e.event_kind='签到'
            WHERE q.supplier_id='SUP-A' AND q.arrival_window_end::DATE BETWEEN
            '2026-11-30' AND '2026-12-02'
            AND greatest(q.ingested_at,l.ingested_at,e.ingested_at,e.occurred_at)<=?::TIMESTAMPTZ
            GROUP BY l.waybill_line_id, q.plant_code, q.arrival_window_end
        """,
            params=[stamp],
        ).fetchall()
        slip_rows = db.sql(
            """
            SELECT r.receipt_no,r.received_quantity,r.source_record_id FROM
            inbound.dwd_goods_receipt_line r
            JOIN inbound.dwd_waybill_line l USING(waybill_line_id)
            JOIN inbound.dwd_inbound_request_line q USING(request_line_id)
            WHERE q.plant_code='PLANT-A' AND q.material_id='MAT-A' AND
            q.arrival_window_end::DATE='2026-12-02'
            AND greatest(q.ingested_at,l.ingested_at,r.ingested_at,r.received_at)<=?::TIMESTAMPTZ
        """,
            params=[stamp],
        ).fetchall()
        (report,) = db.sql(
            """
            SELECT l.request_line_id,e.exception_id,e.reported_by,e.description,e.source_record_id
            FROM inbound.dwd_transport_exception e JOIN inbound.dwd_waybill_line l USING(trip_id)
            WHERE greatest(e.ingested_at,e.reported_at,l.ingested_at)<=?::TIMESTAMPTZ
            ORDER BY e.exception_id LIMIT 1
        """,
            params=[stamp],
        ).fetchall()
    for plant in (None, "PLANT-A"):
        expected = [(key, timely) for key, code, timely in signed if not plant or plant == code]
        data = run(
            "SummarizeSupplierArrivals",
            "Supplier",
            "SUP-A",
            startDate="2026-11-30",
            endDate="2026-12-02",
            **({"plantCode": plant} if plant else {}),
        )
        assert expected and {(r["line"]["primaryKey"], r["onTime"]) for r in data} == set(expected)
        assert all(
            r["arrivedCount"] == len(expected)
            and r["onTimeCount"] == sum(v for _, v in expected)
            and len(r["sourceRecords"]) == 3
            for r in data
        )
    empty = run(
        "SummarizeSupplierArrivals",
        "Supplier",
        "SUP-A",
        startDate="2020-01-01",
        endDate="2020-01-01",
    )
    assert empty[0]["arrivedCount"] == 0 and empty[0]["event"] is None
    slips = run(
        "FindRequestReceipts", "Plant", "PLANT-A", serviceDate="2026-12-02", materialId="MAT-A"
    )
    assert slip_rows and {(no, float(qty), "WMS | " + source) for no, qty, source in slip_rows} == {
        (r["receiptNo"], float(r["receivedQuantity"]), r["sourceRecords"][-1]) for r in slips
    }
    reconciled = run("ReconcileWaybillReceipts", "Waybill", "WB-001")
    second_slip = "WMS | GR/20261202/0002/01"
    assert any(second_slip in row["sourceRecords"] for row in slips)
    assert any(second_slip in row["sourceRecords"] for row in reconciled)
    assert report
    reasons = run("ExplainShipmentDelay", "InboundRequestLine", report[0])
    assert any(
        r["exception"]
        and r["exception"]["primaryKey"] == report[1]
        and r["reportedBy"] == report[2]
        and r["description"] == report[3]
        and r["sourceRecords"][-1].endswith(" | " + report[4])
        for r in reasons
    )


def test_fresh_inbound_workspaces_have_independent_assets_and_receipts(tmp_path, monkeypatch):
    monkeypatch.delenv("ONTOLOGY_AGENT_SCOPE", raising=False)
    clean = tmp_path / "public"
    experiment = tmp_path / "experiment"
    asset_ids = []
    for directory in (clean, experiment):
        command = [sys.executable, "-B", str(EXAMPLE / "setup.py"), str(directory)]
        if directory == experiment:
            command.extend(["--warehouse", str(clean / "warehouse.duckdb")])
        subprocess.run(command, cwd=tmp_path, check=True, capture_output=True)
        manager = ProfileManager(directory / "profiles", {"inbound-demo"})
        with use_content(discover([EXAMPLE])):
            service = OntologyService(manager.open("inbound-demo"))
            ctx = AuthContext(service.open_local_session("test-example")["operator"].secret)
            try:
                configured = json.loads((EXAMPLE / "agent-examples.json").read_text("utf-8"))
                assert configured
                assert example_questions(service, ctx) == [
                    {"label": q["label"], "question": q["question"]} for q in configured
                ]
                scope = service.scopes(ctx)[0]
                guidance = scope["description"]
                assert "上午/早上/一早/今早=00:00-12:00" in guidance
                assert "下午=12:00-24:00" in guidance
                assert "要的/要货=InboundRequestLine.arrivalWindowEnd" in guidance
                assert "GoodsReceiptLine.receivedAt" in guidance
                reader = service.issue_token(
                    ctx,
                    role="consumer",
                    operations={"instances:read", "metadata:read"},
                    scope_rid=scope["rid"],
                )
                assert example_questions(service, AuthContext(reader.secret)) == []
                if directory == clean:
                    check_receipt_follow_up(service, ctx, AuthContext(reader.secret), scope)
                    check_verified_questions(service, ctx, directory / "warehouse.duckdb")
                service.revoke_token(ctx, reader.id)
                assets = service.assets(ctx)
                assert len(assets) == 21
                asset_ids.append({a["assetId"] for a in assets})
                evidence = service.interface_metadata(ctx, "InboundEvidence")
                assert {t["apiName"] for t in evidence["implementations"]} == {
                    "StopEvent",
                    "GoodsReceiptLine",
                    "TransportException",
                    "ReplenishmentCommitment",
                    "QualityDisposition",
                }
                output = service.run_function(
                    ctx,
                    "TraceInboundDelay",
                    {
                        "implementationVersion": "1.0.0",
                        "parameters": {
                            "focus": {
                                "objectType": "InboundRequestLine",
                                "primaryKey": "RL-20261202-001",
                            },
                            "asOf": "2026-12-02T06:00:00Z",
                        },
                    },
                )
                rows = check_sources(output)
                assert rows[0]["earliestObservedStage"] == "提货签到"
                assert rows[0]["pickupDelayMinutes"] == 32
                assert "TMS_APP | APP/20261202/0001/P-IN" in rows[0]["sourceRecords"]
                if directory == clean:
                    focus = {"objectType": "Plant", "primaryKey": "PLANT-A"}
                    for name, field, expected in (
                        ("ListReadinessGaps", "gapQuantity", 50),
                        ("ListYardWaiting", "waitMinutes", 8),
                        ("AssessTransitArrivals", "delayMinutes", 25),
                    ):
                        parameters = {"focus": focus, "asOf": "2026-12-02T06:00:00Z"}
                        if name == "ListReadinessGaps":
                            parameters["serviceDate"] = "2026-12-02"
                        output = service.run_function(
                            ctx, name, {"implementationVersion": "1.0.0", "parameters": parameters}
                        )
                        result = check_sources(output)
                        assert [float(item[field]) for item in result] == [expected]
                assert len(service.layout(ctx, "typeGraph")["positions"]) == 21
            finally:
                service.close_local_session(ctx)
    assert asset_ids[0].isdisjoint(asset_ids[1])
    repeated = subprocess.run(command, cwd=tmp_path, capture_output=True)
    assert repeated.returncode != 0


def test_copying_a_legacy_warehouse_keeps_follow_up_tables_empty(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(EXAMPLE))
    from setup import build_warehouse

    old = tmp_path / "old.duckdb"
    copy = tmp_path / "copy.duckdb"
    tables = {"inbound.dwd_quality_disposition", "inbound.dwd_replenishment_commitment"}
    with duckdb.connect(str(old)) as db:
        db.execute((EXAMPLE / "warehouse.sql").read_text("utf-8"))
        for table in tables:
            db.execute("DROP TABLE " + table)
    build_warehouse(copy, old, tables | {"inbound.dim_material"})
    with duckdb.connect(str(copy), read_only=True) as db:
        assert all(
            db.execute("SELECT COUNT(*) FROM " + table).fetchone() == (0,) for table in tables
        )
