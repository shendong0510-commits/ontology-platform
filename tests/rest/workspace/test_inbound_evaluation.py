"""Check that the independent scorer distinguishes equal quantities on different receipts."""

import importlib
from pathlib import Path

import duckdb
import pytest

ROOT = Path(__file__).resolve().parents[3]
EVALUATION = ROOT / "examples/inbound-logistics-evaluation"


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
