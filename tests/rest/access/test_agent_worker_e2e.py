"""Exercise the actual Node worker against the platform's scoped HTTP/MCP endpoints."""

import json
import os
import shutil
import subprocess
import sys
from datetime import UTC, datetime
from uuid import uuid4

import pytest

from server.agent.worker import agent_entry
from server.agent.worker_protocol import protocol_schema
from server.kernel import AuthContext, OntologyService
from server.local.runtime import load_manager
from tests.fixtures.http_host import ROOT, LiveServer, error, success

FIXTURES = ROOT / "tests/fixtures/agent_faux"
SCHEMA = ROOT / "docs/agent-worker-protocol.schema.json"


def test_exported_schema_matches_worker_models():
    published = json.loads(SCHEMA.read_text("utf-8"))
    assert published == protocol_schema()
    companion = (
        agent_entry().resolve().parents[1] / "test/fixtures/agent-worker-protocol.schema.json"
    )
    if companion.is_file():
        assert json.loads(companion.read_text("utf-8")) == published


@pytest.mark.parametrize("drop_fingerprint", [False, True], ids=["verified", "missing-scope"])
def test_worker_reads_isolated_receipt(tmp_path, monkeypatch, drop_fingerprint):
    entry = agent_entry().resolve()
    node = shutil.which("node")
    if not node or not entry.is_file():
        if os.getenv("ONTOLOGY_REQUIRE_AGENT_E2E") == "1":
            pytest.fail("Node and ONTOLOGY_AGENT_ENTRY are required for this CI job")
        pytest.skip("install the companion ontology-agent to run this cross-repository test")

    monkeypatch.setenv("ONTOLOGY_AGENT_ENTRY", str(entry))
    model = "fake/" + str(FIXTURES / "receipt.mjs")
    monkeypatch.setenv("ONTOLOGY_AGENT_MODEL", model)
    monkeypatch.setenv("ONTOLOGY_AGENT_RUNS_DIR", str(tmp_path / "receipts"))
    trace_dir = tmp_path / "traces"
    monkeypatch.setenv("ONTOLOGY_TRACE_DIR", str(trace_dir))
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_ENDPOINT", raising=False)
    monkeypatch.setenv("DEEPSEEK_API_KEY", "TRACE_KEY_MUST_STAY_PRIVATE")
    monkeypatch.delenv("ONTOLOGY_AGENT_SCOPE", raising=False)
    if drop_fingerprint:
        # Corrupt the real worker's JSON at the process boundary. All reads and model
        # steps still run normally, so a 502 here specifically exercises the wire contract.
        wrapper = tmp_path / "omit-scope.mjs"
        wrapper.write_text(
            'import { spawnSync } from "node:child_process";\n'
            'import { readFileSync } from "node:fs";\n'
            f"const result = spawnSync(process.execPath, [{json.dumps(str(entry))}], "
            '{ input: readFileSync(0), encoding: "utf8" });\n'
            "if (result.status !== 0) process.exit(1);\n"
            "const output = JSON.parse(result.stdout);\n"
            "delete output.scopeFingerprint;\nprocess.stdout.write(JSON.stringify(output));\n",
            encoding="utf-8",
        )
        monkeypatch.setenv("ONTOLOGY_AGENT_ENTRY", str(wrapper))

    profile = "worker-contract"
    workspace = tmp_path / "workspace"
    subprocess.run(
        [
            sys.executable,
            "-B",
            str(ROOT / "examples/inbound-logistics-evaluation/prepare.py"),
            str(workspace),
            "--profile",
            profile,
        ],
        check=True,
        capture_output=True,
    )
    manager = load_manager(workspace / "profiles")
    service = OntologyService(manager.open(profile))
    operator = service.open_local_session("contract-test")["operator"]
    clock = tmp_path / "clock.txt"
    clock.write_text(datetime.now(UTC).isoformat(), encoding="utf-8")
    host = LiveServer(manager.root, clock, tmp_path / "http.log", 0, manager, operator.secret)
    try:
        host.start()
        response = host.req(
            "POST",
            f"/api/v1/profiles/{profile}/agent/chat",
            token=operator.secret,
            headers={"Idempotency-Key": str(uuid4())},
            json={
                "question": "运单行 WL-001 有哪些签收记录？",
                "asOf": "2026-12-02T11:00:00+08:00",
                "timeZone": "Asia/Shanghai",
            },
            timeout=45,
        )
        if drop_fingerprint:
            error(response, 502, "AGENT_BAD_RESPONSE")
            assert not list((tmp_path / "receipts").glob("web-*.json"))
            return
        reply = success(response)
        assert reply["outcome"] == "verified"
        assert "55" in reply["message"]
        assert "查询明细" not in reply["message"] and "查询明细" in reply["details"]
        archived = json.loads(
            (tmp_path / "receipts" / f"web-{reply['receiptId']}.json").read_text("utf-8")
        )
        assert (
            archived["readContext"]["ontologyVersion"]
            == response.json()["readContext"]["ontologyVersion"]
            == 2
        )
        assert archived["readContext"]["profileId"] == profile
        assert archived["reply"] == reply
        reads = {read["id"]: read for read in archived["reads"]}
        trace_path = f"/api/v1/profiles/{profile}/agent/receipts/"
        plain = host.req("GET", trace_path + reply["receiptId"] + "/trace", token=operator.secret)
        assert any(s["name"] == "POST /agent/chat" for s in success(plain)["spans"])
        waybill = next(read for read in reads.values() if read["tool"] == "get_object")
        assert waybill["arguments"]["primaryKey"] == "WL-001" and waybill["total"] == 1
        assert len(reply["evidence"]) == 1
        for item in reply["evidence"]:
            call, row = item["ref"].split("/")
            assert reads[call]["tool"] == "search_objects"
            assert reads[call]["requestId"] == item["requestId"]
            assert int(call[1:]) < int(waybill["id"][1:])
            assert reads[call]["requestId"] != waybill["requestId"]
            assert 0 <= int(row) < reads[call]["total"] == 1
            assert item["object"]["primaryKey"] == "RC-L-001"
            assert [(src["system"], src["recordId"]) for src in item["sources"]] == [
                ("WMS", "GR/20261202/0001/01")
            ]
        streamed = host.req(
            "POST",
            f"/api/v1/profiles/{profile}/agent/chat/stream",
            token=operator.secret,
            headers={"Idempotency-Key": str(uuid4())},
            timeout=45,
            json={
                "question": "运单行 WL-001 有哪些签收记录？ TRACE_PRIVATE_QUESTION",
                "asOf": "2026-12-02T11:00:00+08:00",
            },
        )
        assert streamed.status_code == 200
        frames = [frame.splitlines() for frame in streamed.text.strip().split("\n\n")]
        kinds = [kind.removeprefix("event: ") for kind, _ in frames]
        values = [json.loads(data.removeprefix("data: ")) for _, data in frames]
        assert kinds == ["progress"] * (len(values) - 1) + ["reply"]
        final = values[-1]
        receipt = json.loads(
            (tmp_path / "receipts" / f"web-{final['receiptId']}.json").read_bytes()
        )
        assert len(receipt["reads"]) == len(values) - 1 > 0
        assert values[:-1] == final["steps"] and receipt["reply"] == final
        assert "TRACE_PRIVATE_QUESTION" not in host.log_file.read_text("utf-8")
        assert [item["object"] for item in final["evidence"]] == [reply["evidence"][0]["object"]]
        assert final["outcome"] == "verified" and "55" in final["message"]
        assert final["details"] == reply["details"]
        receipt_id = final["receiptId"]
        address = trace_path + receipt_id + "/trace"
        traced = host.req("GET", address, token=operator.secret)
        document = success(traced)
        assert traced.json()["readContext"]["profileId"] == profile
        history_base = f"/api/v1/profiles/{profile}/agent/conversations"
        history = success(
            host.req("GET", history_base + "/" + final["conversationId"], token=operator.secret)
        )
        assert history["turns"][0]["reply"] == final
        assert history["turns"][0]["receiptId"] == receipt_id
        assert any(
            item["conversationId"] == final["conversationId"]
            for item in success(host.req("GET", history_base, token=operator.secret))["items"]
        )
        assert set(document) == {"receiptId", "traceId", "spans"}
        assert document["receiptId"] == receipt_id
        spans = document["spans"]
        assert {s["traceId"] for s in spans} == {document["traceId"]}
        assert [s["startTimeMs"] for s in spans] == sorted(s["startTimeMs"] for s in spans)
        assert all(isinstance(s["durationMs"], int) and s["durationMs"] >= 0 for s in spans)
        (root,) = (s for s in spans if s["parentSpanId"] is None)
        assert (root["name"], root["source"], root["kind"]) == (
            "POST /agent/chat/stream",
            "platform",
            "SERVER",
        )
        (worker,) = (s for s in spans if s["parentSpanId"] == root["spanId"])
        (agent,) = (s for s in spans if s["parentSpanId"] == worker["spanId"])
        assert worker["name"] == agent["name"] == "invoke_agent ontology-agent"
        assert (worker["source"], agent["source"]) == ("platform", "agent")
        children = [s for s in spans if s["parentSpanId"] == agent["spanId"]]
        assert len([s for s in children if s["name"] == "chat faux-1"]) == 2
        (checks,) = (s for s in children if s["name"] == "execute_tool submit_answer")
        assert checks["attributes"]["ontology.verification.result"] == "accepted"
        for read in receipt["reads"]:
            (tool,) = (
                s
                for s in children
                if s["source"] == "agent" and s["attributes"].get("ontology.callId") == read["id"]
            )
            (remote,) = (s for s in spans if s["parentSpanId"] == tool["spanId"])
            assert remote["source"] == "platform" and remote["kind"] == "SERVER"
            assert remote["attributes"]["ontology.requestId"] == read["requestId"]
            assert remote["attributes"]["ontology.callId"] == read["id"]
            assert remote["attributes"]["ontology.rowCount"] == 1
            assert remote["attributes"]["ontology.ontologyVersion"] == 2
        stored = (trace_dir / (receipt_id + ".jsonl")).read_text("utf-8")
        voucher = final["evidence"][0]["sources"][0]["recordId"]
        for marker in (
            "TRACE_PRIVATE_QUESTION",
            "TRACE_KEY_MUST_STAY_PRIVATE",
            voucher,
            "RC-L-001",
            operator.secret,
        ):
            assert marker not in stored and marker not in traced.text
        reopened = service.open_local_session("reopened-tab")["operator"]
        assert success(host.req("GET", address, token=reopened.secret)) == document
        other = service.issue_token(
            AuthContext(operator.secret), role="operator", operations={"instances:read"}
        )
        error(host.req("GET", address, token=other.secret), 404, "TRACE_NOT_FOUND")
        error(
            host.req("GET", history_base + "/" + final["conversationId"], token=other.secret),
            404,
            "AGENT_CONVERSATION_GONE",
        )
        # The second receipt happened at 11:26, but the warehouse learned of it at 11:28.
        for minute, expected in (("27", ["RC-L-001"]), ("28", ["RC-L-001", "RC-L-002"])):
            next_reply = success(
                host.req(
                    "POST",
                    f"/api/v1/profiles/{profile}/agent/chat",
                    token=operator.secret,
                    headers={"Idempotency-Key": str(uuid4())},
                    json={
                        "question": "运单行 WL-001 有哪些签收记录？",
                        "asOf": f"2026-12-02T11:{minute}:00+08:00",
                        "timeZone": "Asia/Shanghai",
                    },
                    timeout=45,
                )
            )
            assert next_reply["outcome"] == "verified"
            assert sorted(e["object"]["primaryKey"] for e in next_reply["evidence"]) == expected
    finally:
        host.stop()
        service.close_local_session(AuthContext(operator.secret))
