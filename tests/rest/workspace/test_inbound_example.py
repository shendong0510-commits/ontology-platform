import subprocess
import sys
from pathlib import Path

import duckdb

from server.agent.examples import example_questions
from server.kernel import AuthContext, OntologyService, ProfileManager
from server.kernel.functions.trusted_discovery import discover, use_content

ROOT = Path(__file__).resolve().parents[3]
EXAMPLE = ROOT / "examples" / "inbound-logistics"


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

    def review(utc_clock):
        return service.run_function(
            operator,
            "ReviewReceiptFollowUp",
            {
                "implementationVersion": "1.0.0",
                "parameters": {
                    "focus": {"objectType": "GoodsReceiptLine", "primaryKey": seat},
                    "asOf": "2026-12-02T" + utc_clock + ":00Z",
                },
            },
        )["result"][0]

    before = review("06:11")
    assert (float(before["usableQuantity"]), float(before["pendingQualityQuantity"])) == (38, 2)
    assert before["dispositionCount"] == 0 and len(before["sourceRecords"]) == 1
    partial = review("07:01")
    assert float(partial["usableQuantity"]) == 39 and partial["commitmentCount"] == 0
    after = review("07:02")
    assert float(after["pendingQualityQuantity"]) == 0 and float(after["committedQuantity"]) == 1
    assert after["shipmentStatus"] == "尚未发运" and len(after["sourceRecords"]) == 4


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
                assert [q["label"] for q in example_questions(service, ctx)] == [
                    "查收货进度",
                    "查到厂时间",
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
                rows = service.run_function(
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
                )["result"]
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
                        result = service.run_function(
                            ctx, name, {"implementationVersion": "1.0.0", "parameters": parameters}
                        )["result"]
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
