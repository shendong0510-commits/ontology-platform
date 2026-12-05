"""Check that the independent scorer distinguishes equal quantities on different receipts."""

import importlib
import json
import re
from pathlib import Path

import duckdb
import pytest

ROOT = Path(__file__).resolve().parents[3]
EVALUATION = ROOT / "examples/inbound-logistics-evaluation"
BLIND = EVALUATION / "v2/blind"
BLIND_2 = EVALUATION / "v2/blind-2"


def test_second_blind_bank_is_separate_and_covers_ten_categories():
    questions = json.loads((BLIND_2 / "questions.json").read_bytes())
    plans = json.loads((BLIND_2 / "reference.json").read_bytes())
    assert len(questions) == len(plans) == 10
    assert {q["category"] for q in questions} == {
        "到货和收货进度",
        "延误及原因",
        "数量差异",
        "供应商表现",
        "历史时点",
        "模糊澄清",
        "多轮追问",
        "普通对话",
        "补送承诺",
        "质检处置",
    }
    previous = set()
    for split in ("dev", "test", "v2/dev", "v2/test", "v2/follow-up", "v2/blind"):
        for q in json.loads((EVALUATION / split / "questions.json").read_bytes()):
            previous.update([q["question"], *q.get("followUps", [])])
    for q in questions:
        turns = [q["question"], *q.get("followUps", [])]
        assert set(q) <= {"id", "split", "category", "question", "asOf", "timeZone", "followUps"}
        assert q["split"] == "blind-2" and q["timeZone"] == "Asia/Shanghai"
        assert len(turns) == len(plans[q["id"]]) and previous.isdisjoint(turns)
    assert questions[0]["question"] == questions[1]["question"]
    assert questions[0]["asOf"] < questions[1]["asOf"]


def test_second_blind_oracle_uses_visible_receipts_and_original_documents(evaluation):
    oracle, _, warehouse = evaluation
    answers = oracle.build(BLIND_2, warehouse)
    assert sum(map(len, answers.values())) == 11
    before = answers["bolt-sync-before"][0]
    after = answers["bolt-sync-after"][0]
    assert before["receiptUnknown"] and before["rows"][0]["facts"]["receivedQuantity"] is None
    assert after["rows"][0]["facts"] == {"receiptCount": 1, "receivedQuantity": "400", "unit": "件"}
    assert answers["anchi-plant-week"][0]["metrics"] == {"arrived": 2, "onTime": 0}
    first, follow = answers["controller-slip-follow"]
    assert first["rows"][0]["key"] == follow["rows"][0]["key"] and follow["replay"]["followSubject"]
    assert answers["tuesday-harness-choice"][0]["mode"] == "clarify"
    assert answers["seat-return-reason"][0]["rows"][0]["facts"]["note"] == "骨架变形"
    for turns in answers.values():
        for turn in turns:
            visible = {tuple(source) for source in turn["visibleSources"]}
            for row in turn["rows"]:
                assert {tuple(source) for source in row["sources"]} <= visible


@pytest.fixture
def evaluation(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(EVALUATION))
    warehouse = tmp_path / "test.duckdb"
    with duckdb.connect(str(warehouse)) as db:
        db.execute((EVALUATION.parent / "inbound-logistics/warehouse.sql").read_text("utf-8"))
        db.execute((EVALUATION / "fixtures.sql").read_text("utf-8"))
    return importlib.import_module("oracle"), importlib.import_module("grader"), warehouse


def test_arrival_cutoff_uses_ingestion_and_includes_the_boundary(evaluation):
    oracle, _, warehouse = evaluation
    expectations = oracle.build(EVALUATION / "dev", warehouse) | oracle.build(
        EVALUATION / "test", warehouse
    )
    ids = ["before-first", "first-visible", "before-second", "second-visible"]
    assert [len(expectations[i][0]["rows"]) for i in ids] == [0, 1, 1, 2]
    assert ("WMS", "GR/20261202/0002/01") not in expectations["before-second"][0]["visibleSources"]
    assert ("WMS", "GR/20261202/0002/01") in expectations["second-visible"][0]["visibleSources"]


def test_grader_checks_the_cited_row_value_and_source_separately(evaluation):
    oracle, grader, warehouse = evaluation
    answer = oracle.build(EVALUATION / "dev", warehouse)["before-second"][0]
    props = {
        "receiptNo": "GR20261202-0001",
        "receivedQuantity": "55",
        "unit": "套",
        "sourceSystem": "WMS",
        "sourceRecordId": "GR/20261202/0001/01",
    }
    row = {"objectType": "GoodsReceiptLine", "primaryKey": "RC-L-001", "properties": props}
    call = {
        "id": "c2",
        "requestId": "warehouse-read",
        "tool": "search_objects",
        "arguments": {},
        "rows": [row],
        "readContext": {"profileId": "inbound-eval", "ontologyVersion": 1},
    }
    trace = {"submission": {"mode": "records", "sources": [{"call": "c2"}]}, "calls": [call]}

    def score(message):
        return grader.grade_turn(answer, trace, message, "Asia/Shanghai")

    assert score("GR20261202-0001 实收 55 套") == [True, True, True]
    assert score("GR20261202-0001 实收 155 套") == [False, True, True]
    props["sourceRecordId"] = "GR/20261202/0002/01"
    assert score("GR20261202-0001 实收 55 套") == [True, True, False]
    row["primaryKey"] = "RC-L-002"
    assert score("GR20261202-0001 实收 55 套") == [False, False, False]


def test_business_bank_keeps_late_receipt_unknown_until_sync(evaluation):
    oracle, grader, warehouse = evaluation
    answers = oracle.build(EVALUATION / "v2/test", warehouse)
    before = answers["seat-before"][0]
    after = answers["seat-after"][0]
    assert before["receiptUnknown"] and before["rows"][0]["facts"]["receivedQuantity"] is None
    assert ("WMS", "GR/20261202/0107/01") not in before["visibleSources"]
    assert after["rows"][0]["facts"] == {"receiptCount": 1, "receivedQuantity": "24", "unit": "套"}
    assert ["WMS", "GR/20261202/0107/01"] in after["rows"][0]["sources"]
    timely = answers["henggu-week"][0]
    assert timely["metrics"] == {"onTime": 6, "late": 0}
    assert {row["type"] for row in timely["rows"]} == {
        "InboundRequestLine",
        "WaybillLine",
        "StopEvent",
    }
    assert grader.count_mentioned("late", 0, "已到 6 票，准时 6 票，晚到 0 票。")
    assert not grader.count_mentioned("late", 0, "已到 6 票，准时 0 票，晚到 6 票。")


def test_follow_up_deadline_includes_the_arrival_day(evaluation):
    oracle, grader, warehouse = evaluation
    answers = oracle.build(EVALUATION / "v2/follow-up", warehouse)
    before = answers["replenish-before"][0]["rows"][0]
    assert before["facts"] == {"shortQuantity": "4", "unit": "件", "commitmentCount": 0}
    after = answers["qc-after"][0]
    facts = after["rows"][0]["facts"]
    assert facts["usableQuantity"] == "39"
    assert (
        facts["concessionQuantity"] == facts["returnQuantity"] == facts["committedQuantity"] == "1"
    )
    deadline, day, zone = facts["promisedArrivalAt"], after["queryDay"], "Asia/Shanghai"
    assert grader.arrival_day_mentioned(deadline, day, "12月3日 10:30 前到厂", zone)
    assert grader.arrival_day_mentioned(deadline, day, "明早 10:30", zone)
    assert not grader.arrival_day_mentioned(deadline, day, "12月2日 10:30 前到厂", zone)


def test_blind_questions_are_separate_from_the_reference_plans_and_other_banks():
    questions = json.loads((BLIND / "questions.json").read_text("utf-8"))
    plans = json.loads((BLIND / "reference.json").read_text("utf-8"))
    assert 14 <= len(questions) <= 16
    assert len(questions) == len(plans) and {q["id"] for q in questions} == plans.keys()
    assert {q["category"] for q in questions} >= {
        "到货和收货进度",
        "延误及原因",
        "数量差异",
        "供应商表现",
        "历史时点",
        "模糊澄清",
        "多轮追问",
        "普通对话",
        "补送承诺",
        "质检处置",
    }
    issued_id = re.compile(r"\b[A-Z]{2,}(?:\d{6,}|-[A-Z0-9])", re.ASCII)
    other_prompts = set()
    for split in ("dev", "test", "v2/dev", "v2/test", "v2/follow-up"):
        for previous in json.loads((EVALUATION / split / "questions.json").read_text("utf-8")):
            other_prompts.update([previous["question"], *previous.get("followUps", [])])
            assert previous["id"] not in plans
    numbered = 0
    for q in questions:
        assert set(q) <= {"id", "split", "category", "question", "asOf", "timeZone", "followUps"}
        assert q["split"] == "blind" and q["timeZone"] == "Asia/Shanghai"
        turns = [q["question"], *q.get("followUps", [])]
        assert len(turns) == len(plans[q["id"]]) and other_prompts.isdisjoint(turns)
        numbered += any(issued_id.search(text) for text in turns)
    assert numbered * 5 <= len(questions)
    historical = [q for q in questions if q["category"] == "历史时点"]
    assert historical[0]["question"] == historical[1]["question"]
    assert historical[0]["asOf"] < historical[1]["asOf"]


def test_blind_oracle_respects_sync_scope_and_follow_up_subject(evaluation):
    oracle, _, warehouse = evaluation
    answers = oracle.build(BLIND, warehouse)
    assert (
        answers["module-road-risk"][0]["rows"][0]["facts"]["dueAt"] == "2026-12-01T12:15:00+08:00"
    )
    before, after = (answers[q][0] for q in ("unloading-before-sync", "unloading-at-sync"))
    assert before["rows"][0]["facts"] == {
        "eventKind": "开始卸货",
        "occurredAt": "2026-12-01T12:30:00+08:00",
    }
    event = after["rows"][0]
    assert event["facts"] == {"eventKind": "卸货完成", "occurredAt": "2026-12-01T12:42:00+08:00"}
    source = tuple(event["sources"][0])
    assert source not in before["visibleSources"] and source in after["visibleSources"]
    assert answers["seats-plant-week"][0]["metrics"] == {"arrived": 3, "late": 3}
    assert answers["electronics-signed-week"][0]["metrics"] == {"arrived": 3, "onTime": 2}
    choice, resolved = answers["fastener-delivery-choice"]
    assert choice["mode"] == "clarify"
    assert {r["facts"]["materialName"] for r in choice["rows"]} == {"M8法兰螺栓", "车门内饰卡扣"}
    assert resolved["rows"][0]["facts"] == {"receivedQuantity": "160", "unit": "件"}
    signing, arrival = answers["two-logbooks"]
    assert (
        arrival["replay"]["followSubject"]
        and arrival["replay"]["subject"] == signing["replay"]["subject"]
    )
    assert signing["rows"][0]["facts"]["receivedAt"] == "2026-12-01T13:22:00+08:00"
    assert arrival["rows"][0]["facts"]["arrivalCheckIn"] == "2026-12-01T13:00:00+08:00"


def test_blind_oracle_distinguishes_qms_decision_from_supplier_commitment(evaluation):
    oracle, _, warehouse = evaluation
    with duckdb.connect(str(warehouse)) as db:
        db.execute(
            "UPDATE inbound.dwd_quality_disposition SET note='复检可装配' WHERE decision='让步接收'"
        )
    answers = oracle.build(BLIND, warehouse)
    rejected = answers["replacement-authorization"][0]["rows"][0]
    assert rejected["facts"] == {"returnQuantity": "1", "unit": "套", "commitmentCount": 0}
    assert {system for system, _ in rejected["sources"]} == {"WMS", "QMS"}
    (release,) = answers["quality-release-note"][0]["rows"]
    assert release["facts"] == {
        "decision": "让步接收",
        "note": "复检可装配",
        "quantity": "1",
        "unit": "套",
    }
    assert release["sources"] == [["QMS", "QD/20261202/001"]]


def test_clarification_compares_canonical_titles_and_not_matched_aliases(evaluation):
    _, grader, _ = evaluation
    expected = {
        "mode": "clarify",
        "titleProperty": "name",
        "visibleSources": [],
        "rows": [{"type": "Item", "key": "A", "facts": {"name": "正式名称"}, "sources": []}],
    }
    row = {"objectType": "Item", "primaryKey": "A", "title": "正式名称", "matchedText": "旧称"}
    trace = {
        "submission": {"mode": "clarify", "sources": [{"call": "c1"}]},
        "calls": [
            {
                "id": "c1",
                "tool": "find_objects",
                "requestId": "req",
                "readContext": {"ontologyVersion": 1},
                "rows": [row],
            }
        ],
    }
    assert grader.grade_turn(expected, trace, "", "UTC") == [True, True, True]
    row.update(title="另一个名称", matchedText="正式名称")
    assert grader.grade_turn(expected, trace, "", "UTC") == [False, True, True]


def test_receipt_proof_requires_all_visible_slips_and_distinguishes_unknown_from_zero(evaluation):
    _, grader, _ = evaluation
    vouchers = [["WMS", "W1"], ["WMS", "W2"]]
    slips = [
        {
            "type": "GoodsReceiptLine",
            "key": key,
            "facts": {"receivedQuantity": qty, "unit": "件"},
            "sources": [voucher],
        }
        for key, qty, voucher in zip(["A", "B"], [2, 3], vouchers, strict=True)
    ]
    expected = {
        "mode": "records",
        "visibleSources": vouchers,
        "receiptSlips": slips,
        "receiptTotal": 5,
        "rows": [
            {
                "type": "WaybillLine",
                "key": "L",
                "facts": {"receivedQuantity": 5},
                "sources": vouchers,
            }
        ],
    }
    rows = [
        {
            "objectType": "GoodsReceiptLine",
            "primaryKey": row["key"],
            "properties": {
                **row["facts"],
                "sourceSystem": "WMS",
                "sourceRecordId": row["sources"][0][1],
            },
        }
        for row in slips
    ]
    trace = {
        "submission": {"mode": "records", "sources": [{"call": "c1"}]},
        "calls": [
            {
                "id": "c1",
                "tool": "search_objects",
                "requestId": "req",
                "readContext": {"ontologyVersion": 1},
                "rows": rows,
            }
        ],
    }
    assert all(grader.grade_turn(expected, trace, "两单分别为 2 件和 3 件，合计 5 件。", "UTC"))
    rows.pop()
    assert not all(grader.grade_turn(expected, trace, "实收合计 5 件。", "UTC"))
    absent = {
        "mode": "records",
        "visibleSources": [],
        "receiptUnknown": True,
        "rows": [
            {"type": "WaybillLine", "key": "L", "facts": {"receivedQuantity": None}, "sources": []}
        ],
    }
    trace["calls"][0]["rows"] = [
        {"objectType": "WaybillLine", "primaryKey": "L", "properties": {"receivedQuantity": None}}
    ]
    assert all(grader.grade_turn(absent, trace, "未签收，实收未记录。", "UTC"))
    assert not all(grader.grade_turn(absent, trace, "未签收，实收 0 件。", "UTC"))
