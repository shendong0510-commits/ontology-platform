"""验证HTTP 接口在临时档案中的行为。"""

import subprocess
import sys
from contextlib import contextmanager
from time import monotonic, sleep

import duckdb
import pytest

from server.kernel.binding.materialization import ATTEMPT_SECONDS
from tests.fixtures.bindings import consumer_scope
from tests.fixtures.definitions import draft, replace_op
from tests.fixtures.http_host import ROOT, error, success
from tests.fixtures.warehouse import create_warehouse, warehouse_models
from tests.mcp_integration.test_protocol import call, issue, session
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.binding.test_materialized_read_models import (
    ASSOCIATION,
    BUILD,
    FOREIGN,
    LOAN,
    SUMMARY,
    keys,
    warehouse_relations,
)

STATUS = BUILD + LOAN
REFRESH = STATUS + "/refresh"
SEARCH = f"/objects/{LOAN}/search"
DETAIL = f"/objects/{LOAN}/1"
LINKS = DETAIL + "/links/possibleStatuses"


def fixture(live, path):
    profile = live.archive()
    create_warehouse(path, rows=9)
    with duckdb.connect(str(path)) as db:
        db.execute("ALTER TABLE dwd.loans ADD COLUMN approved_title VARCHAR DEFAULT '新映射'")
        db.execute("CREATE TABLE dwd.loan_status_options(loan_id INTEGER, status_id VARCHAR)")
        db.execute("INSERT INTO dwd.loan_status_options VALUES (1,'已借出'),(2,'已借出')")
    source = success(
        profile.req("POST", "/sources", json={"displayName": "借阅数据", "path": str(path)}), 201
    )
    assets = success(profile.req("GET", "/assets"))["items"]
    docs = warehouse_models(assets) + warehouse_relations(assets)
    for doc in docs:
        if doc["kind"] == "binding":
            doc["readMode"] = "materialized"
    scope = consumer_scope(docs)
    profile.publish(draft([*docs, scope]))
    binding = next(doc for doc in docs if doc.get("target") == LOAN)
    error(profile.req("POST", REFRESH, json={}), 409, "READ_MODEL_UNBUILT")
    original = success(profile.req("POST", STATUS + "/build", json={}))
    return profile, source, binding, scope, original


def repair_mapping(binding, name, schema=None):
    return {
        **binding,
        "propertyMappings": {**binding["propertyMappings"], "name": name},
        "title": {**binding["title"], "column": name},
        "expectedSchemaVersion": schema or binding["expectedSchemaVersion"],
    }


@pytest.mark.asyncio
async def test_http_refresh_publishes_source_changes_and_rejects_confirmed_failure(live, tmp_path):
    path = tmp_path / "交付数据.duckdb"
    profile, source, binding, scope, original = fixture(live, path)
    grant = issue(profile, "consumer", ["metadata:read", "instances:read"], scope)
    query = {"pageSize": 2, "sort": [{"property": "id", "direction": "asc"}]}
    old_page = success(consume(profile, grant, "POST", SEARCH, json=query))
    find = f"/objects/{LOAN}/find"
    assert not success(profile.req("POST", find, json={"text": "新需求"}))["items"]
    assert keys(old_page) == [1, 2] and keys(success(profile.req("GET", LINKS))) == ["已借出"]
    with duckdb.connect(str(path)) as db:
        db.execute("UPDATE dwd.loans SET quantity=42 WHERE loan_id=1")
        db.execute("DELETE FROM dwd.loans WHERE loan_id=2")
        db.execute("INSERT INTO dwd.loans VALUES (12,'新需求',5,'待借出','新映射')")
        db.execute("DELETE FROM dwd.loan_status_options WHERE loan_id=2")
        db.execute("UPDATE dwd.loan_status_options SET status_id='待借出' WHERE loan_id=1")
    assert success(profile.req("GET", DETAIL))["properties"]["quantity"] == 1
    declared = "2026-10-19T09:10:00.000Z"
    asset = binding["assetId"]
    semantics = {
        "layer": "DWD",
        "grain": "每行一条借阅需求",
        "stateModel": "current",
        "candidateKeys": ["loan_id"],
        "businessTime": "借阅需求状态",
        "owner": "借阅",
        "sourceUpdatedAt": declared,
        "ontologyReady": {"confirmed": True, "evidence": "每个需求编号一条有效记录"},
    }
    semantics_path = f"/assets/{asset}/semantics"
    success(profile.req("PUT", semantics_path, json=semantics))
    live.advance(2)
    current = success(profile.req("POST", REFRESH, json={}))
    assert current["version"] != original["version"] and current["asOf"] == declared
    assert current["builtAt"] > original["builtAt"] and current["sourceObservedAt"] > declared
    assert {
        success(profile.req("GET", BUILD + name))["version"]
        for name in (LOAN, SUMMARY, FOREIGN, ASSOCIATION)
    } == {current["version"]}
    assert keys(success(profile.req("GET", LINKS))) == ["待借出"]
    assert success(profile.req("GET", f"/objects/{LOAN}/12"))["title"] == "新需求"
    candidate = success(profile.req("POST", find, json={"text": "新需求"}))
    assert keys(candidate) == [12]
    assert candidate["readContext"]["readModels"][0]["version"] == current["version"]
    error(profile.req("GET", f"/objects/{LOAN}/2"), 404, "OBJECT_NOT_FOUND")
    error(
        consume(
            profile,
            grant,
            "POST",
            SEARCH,
            json={
                **query,
                "cursor": old_page["nextCursor"],
            },
        ),
        409,
        "CURSOR_STALE",
    )
    current_page = success(consume(profile, grant, "POST", SEARCH, json=query))
    assert keys(current_page) == [1, 3] and current_page["items"][0]["properties"]["quantity"] == 42

    async with session(live, profile, grant) as (client, _, tools, _):
        args = {"objectType": LOAN, "query": query}
        mcp = await call(client, tools, "search_objects", args)
        assert mcp["readContext"] == current_page["readContext"]
        assert mcp["data"]["items"] == current_page["items"]
        with duckdb.connect(str(path)) as db:
            db.execute("INSERT INTO dwd.loans SELECT * FROM dwd.loans WHERE loan_id=1")
        refused = error(profile.req("POST", REFRESH, json={}), 409, "READ_MODEL_REFRESH_FAILED")
        receipt = refused["details"][0]
        assert receipt["cause"] == "PRIMARY_KEY_UNIQUE"
        state = success(profile.req("GET", STATUS))
        assert state["readable"] and state["state"] == "failed"
        assert receipt["readModel"]["failedAt"] == state["failedAt"]
        assert state["lastSuccess"]["version"] == current["version"]
        assert state["lastSuccess"]["builtAt"] == current["builtAt"]
        diagnostics = success(profile.req("GET", "/diagnostics"))
        row = next(item for item in diagnostics["types"] if item["apiName"] == LOAN)
        assert row["state"] == "readModelRefreshFailed" and row["code"] is None
        following = success(
            consume(
                profile,
                grant,
                "POST",
                SEARCH,
                json={
                    **query,
                    "cursor": current_page["nextCursor"],
                },
            )
        )
        assert keys(following) == [4, 5]
        stable = await call(client, tools, "search_objects", args)
        assert keys(stable["data"]) == keys(current_page)
        assert stable["readContext"]["readModels"][0]["version"] == current["version"]
        assert keys(success(profile.req("GET", LINKS))) == ["待借出"]
        success(profile.req("GET", f"/assets/{asset}/preview"))
        assert success(profile.req("GET", STATUS))["failureCode"] == "PRIMARY_KEY_UNIQUE"

    with duckdb.connect(str(path)) as db:
        db.execute("DELETE FROM dwd.loans WHERE rowid=(SELECT max(rowid) FROM dwd.loans)")
        db.execute("ALTER TABLE dwd.loans RENAME COLUMN loan_title TO order_label")
    source_refresh = f"/sources/{source['sourceId']}/refresh"
    error(
        profile.req("PUT", semantics_path, json={**semantics, "candidateKeys": ["loan_title"]}),
        422,
        "SCHEMA_INVALID",
    )
    assert success(profile.req("GET", DETAIL))["properties"]["quantity"] == 42
    success(profile.req("POST", source_refresh, json={}))
    new_schema = success(profile.req("GET", f"/assets/{asset}"))["schemaVersion"]
    scope["properties"][LOAN].remove("quantity")
    profile.publish(
        {
            "base_version": 1,
            "summary": "修复来源名称并收窄消费字段",
            "operations": [
                replace_op(repair_mapping(binding, "order_label", new_schema)),
                replace_op(scope),
            ],
        }
    )
    restored = success(profile.req("POST", REFRESH, json={}))
    current_item = success(consume(profile, grant, "GET", DETAIL))
    assert current_item["title"] == "借阅需求 1" and "quantity" not in current_item["properties"]
    saved = path.with_suffix(".offline")
    path.rename(saved)
    try:
        error(profile.req("POST", source_refresh, json={}), 409, "SOURCE_UNAVAILABLE")
        assert success(profile.req("GET", DETAIL))["title"] == current_item["title"]
        error(profile.req("POST", REFRESH, json={}), 409, "READ_MODEL_SOURCE_UNAVAILABLE")
        state = success(profile.req("GET", STATUS))
        assert state["readable"] and state["lastSuccess"]["version"] == restored["version"]
    finally:
        saved.rename(path)
    assert success(profile.req("POST", REFRESH, json={}))["readable"]


WORKER = """
import sys
from datetime import datetime
from pathlib import Path
from time import sleep
from server.kernel import AuthContext, DomainError, ProfileManager
from server.kernel.binding.materialization import MaterializationService

root, profile, clock, ready, release = sys.argv[1:]
manager = ProfileManager(Path(root), {profile},
    clock=lambda: datetime.fromisoformat(Path(clock).read_text(encoding='utf-8')))
ctx = AuthContext(sys.stdin.readline().strip())

def hold(stage):
    if stage == 'read_model_candidate_prepared':
        Path(ready).touch()
        while not Path(release).exists():
            sleep(0.025)

try:
    service = MaterializationService(manager.open(profile), fault_injector=hold)
    service.refresh(ctx, 'WarehouseLoan')
except DomainError as exc:
    print(exc.code)
else:
    print('published')
"""


@contextmanager
def prepared(live, profile, path):
    ready = path.with_suffix(".ready")
    release = path.with_suffix(".release")
    process = subprocess.Popen(
        [
            sys.executable,
            "-c",
            WORKER,
            str(live.root),
            profile.name,
            str(live.clock_file),
            str(ready),
            str(release),
        ],
        cwd=ROOT,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )
    try:
        assert process.stdin is not None and process.stdout is not None
        process.stdin.write(profile.operator + "\n")
        process.stdin.close()
        limit = monotonic() + 12
        while not ready.exists() and process.poll() is None and monotonic() < limit:
            sleep(0.025)
        assert ready.exists(), "worker did not prepare a candidate"
        yield process, release
    finally:
        if process.poll() is None:
            process.terminate()
        process.wait(timeout=5)
        if process.stdout is not None:
            process.stdout.close()


def test_http_refresh_rejects_superseded_candidates_and_recovers_after_worker_exit(live, tmp_path):
    source_path = tmp_path / "loans.duckdb"
    profile, _, binding, _, original = fixture(live, source_path)
    # Recreate the 42 storage shape around the actual published projection.
    with live.manager.open(profile.name).transaction() as db:
        db.execute("DROP TABLE read_model_invalidations")
        db.execute("DROP TABLE read_model_attempts")
        db.execute("ALTER TABLE read_model_failures DROP COLUMN read_error")
        db.execute(
            "UPDATE profile_meta SET value='read-models.1' WHERE key='readModelFormatVersion'"
        )
    assert success(profile.req("GET", STATUS))["version"] == original["version"]
    with prepared(live, profile, tmp_path / "old") as (old, release):
        state = success(profile.req("GET", STATUS))
        assert state["state"] == "refreshing" and state["readable"]
        page = success(profile.req("POST", SEARCH, json={"pageSize": 1}))
        marker = page["readContext"]["readModels"][0]
        assert marker["version"] == original["version"] and marker["refreshing"] is True
        assert marker["refreshStartedAt"] == state["refreshStartedAt"]
        error(profile.req("POST", REFRESH, json={}), 409, "READ_MODEL_BUSY")
        profile.publish(
            {
                "base_version": 1,
                "summary": "签发生效中的新名称映射",
                "operations": [replace_op(repair_mapping(binding, "approved_title"))],
            }
        )
        error(profile.req("GET", DETAIL), 409, "READ_MODEL_STALE")
        live.advance(ATTEMPT_SECONDS + 1)
        newer = success(profile.req("POST", REFRESH, json={}))
        release.touch()
        assert old.wait(timeout=5) == 0
        assert old.stdout is not None and old.stdout.read().strip() == "READ_MODEL_REFRESH_STALE"
        assert success(profile.req("GET", STATUS))["version"] == newer["version"]
        assert success(profile.req("GET", DETAIL))["title"] == "新映射"

    with prepared(live, profile, tmp_path / "lost") as (lost, _):
        lost.terminate()
        lost.wait(timeout=5)
    live.stop()
    live.start()
    assert success(profile.req("GET", STATUS))["version"] == newer["version"]
    live.advance(ATTEMPT_SECONDS + 1)
    status = success(profile.req("GET", STATUS))
    assert status["state"] == "interrupted" and status["readable"]
    assert status["lastSuccess"]["version"] == newer["version"]
    assert success(profile.req("GET", DETAIL))["title"] == "新映射"
    aggregate = f"/objects/{LOAN}/aggregate"
    counted = success(profile.req("POST", aggregate, json={"metrics": [{"op": "count"}]}))
    assert counted["groups"][0]["values"] == [newer["rowCount"]]
    recovered = success(profile.req("POST", REFRESH, json={}))
    assert recovered["readable"] and recovered["version"] != newer["version"]
    assert success(profile.req("GET", DETAIL))["title"] == "新映射"

    with prepared(live, profile, tmp_path / "source-change") as (worker, release):
        with duckdb.connect(str(source_path)) as db:
            db.execute("UPDATE dwd.loans SET quantity=77 WHERE loan_id=1")
        release.touch()
        assert worker.wait(timeout=5) == 0
        assert worker.stdout is not None
        assert worker.stdout.read().strip() == "READ_MODEL_REFRESH_STALE"
    assert success(profile.req("GET", DETAIL))["properties"]["quantity"] == 1
    refused = success(profile.req("GET", STATUS))
    assert refused["readable"] and refused["lastSuccess"]["version"] == recovered["version"]
    success(profile.req("POST", REFRESH, json={}))
    assert success(profile.req("GET", DETAIL))["properties"]["quantity"] == 77
