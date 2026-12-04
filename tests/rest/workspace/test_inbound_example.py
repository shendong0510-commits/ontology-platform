import subprocess
import sys
from pathlib import Path

from server.agent.examples import example_questions
from server.kernel import AuthContext, OntologyService, ProfileManager
from server.kernel.functions.trusted_discovery import discover, use_content

ROOT = Path(__file__).resolve().parents[3]
EXAMPLE = ROOT / "examples" / "inbound-logistics"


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
                service.revoke_token(ctx, reader.id)
                assets = service.assets(ctx)
                assert len(assets) == 19
                asset_ids.append({a["assetId"] for a in assets})
                evidence = service.interface_metadata(ctx, "InboundEvidence")
                assert {t["apiName"] for t in evidence["implementations"]} == {
                    "StopEvent",
                    "GoodsReceiptLine",
                    "TransportException",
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
                assert len(service.layout(ctx, "typeGraph")["positions"]) == 19
            finally:
                service.close_local_session(ctx)
    assert asset_ids[0].isdisjoint(asset_ids[1])
    repeated = subprocess.run(command, cwd=tmp_path, capture_output=True)
    assert repeated.returncode != 0
