"""验证HTTP 接口在临时档案中的行为。"""

import hashlib
import json
from time import perf_counter

import duckdb
import pytest

from server.kernel import AuthContext, OntologyService
from server.kernel.binding.source_reader import RegisteredSourceReader
from server.kernel.objects.object_edits import ObjectEditService
from tests.fixtures.bindings import consumer_scope, foreign_map, object_map
from tests.fixtures.definitions import common, draft, link_doc, object_doc, replace_op
from tests.fixtures.http_host import error, success
from tests.fixtures.warehouse import create_warehouse, warehouse_models
from tests.mcp_integration.test_protocol import CONSUME, call, issue, session
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.in_process import profile_host
from tests.rest.objects.test_object_property_edits import patch

LOAN = "WarehouseLoan"
SUMMARY = "LoanSummary"
EMPTY = "PendingLoan"
FOREIGN = "LoanStatus"
ASSOCIATION = "LoanStatusOptions"
BUILD = "/read-models/"


def register(profile, path):
    success(
        profile.req("POST", "/sources", json={"displayName": "构建验证数仓", "path": str(path)}),
        201,
    )
    return success(profile.req("GET", "/assets"))["items"]


def warehouse_relations(assets):
    foreign = link_doc(FOREIGN, LOAN, SUMMARY, "currentStatus", "currentLoans")
    association = link_doc(ASSOCIATION, LOAN, SUMMARY, "possibleStatuses", "possibleLoans")
    association["sourceToTarget"]["cardinality"] = "MANY"
    association_asset = next(a for a in assets if a["locator"]["table"] == "loan_status_options")
    assoc_binding = {
        **common("binding", "Bind" + ASSOCIATION),
        "bindingKind": "link",
        "target": ASSOCIATION,
        "mode": "associationTable",
        "readMode": "virtual",
        "enabled": True,
        "assetId": association_asset["assetId"],
        "expectedSchemaVersion": 1,
        "sourceColumn": "loan_id",
        "targetColumn": "status_id",
    }
    return [foreign, association, foreign_map(FOREIGN, LOAN, "status"), assoc_binding]


def keys(page):
    return [row["primaryKey"] for row in page["items"]]


@pytest.mark.asyncio
async def test_http_materialized_first_build_and_published_reads(live, tmp_path, monkeypatch):
    profile = live.archive()
    path = tmp_path / "物化独立数仓.duckdb"
    create_warehouse(path)
    with duckdb.connect(str(path)) as db:
        db.execute("CREATE TABLE dwd.loan_status_options(loan_id INTEGER, status_id VARCHAR)")
        db.execute(
            "INSERT INTO dwd.loan_status_options VALUES (1,'待借出'),(1,'已借出'),(2,'已借出')"
        )
        db.execute("CREATE TABLE ads.pending_loans AS SELECT * FROM ads.loan_summary WHERE false")
    assets = register(profile, path)
    docs = warehouse_models(assets) + warehouse_relations(assets)
    empty_asset = next(a for a in assets if a["locator"]["table"] == "pending_loans")
    empty = object_doc(EMPTY)
    empty_map = {
        **object_map(EMPTY, empty_asset["assetId"], {"id": "status_id", "name": "summary_name"}),
        "readMode": "materialized",
    }
    docs.extend((empty, empty_map))
    scope = consumer_scope(docs)
    profile.publish(draft([*docs, scope]))
    token = issue(profile, "consumer", ["metadata:read", "instances:read"], scope)
    builds = {doc["target"]: doc for doc in docs if doc["kind"] == "binding"}
    order_asset = builds[LOAN]["assetId"]
    query_path = f"/objects/{LOAN}/search"
    foreign_path = f"/objects/{LOAN}/1/links/currentStatus"
    assoc_path = f"/objects/{LOAN}/1/links/possibleStatuses"
    original_foreign = keys(success(profile.req("GET", foreign_path)))
    original_association = keys(success(profile.req("GET", assoc_path)))
    assert original_foreign == ["已借出"]
    assert set(original_association) == {"已借出", "待借出"}

    profile.publish(
        {
            "base_version": 1,
            "summary": "切换借阅需求的读取方式",
            "operations": [replace_op({**builds[LOAN], "readMode": "materialized"})],
        }
    )
    assert success(profile.req("GET", BUILD + LOAN))["state"] == "unbuilt"
    error(profile.req("POST", query_path, json={}), 409, "READ_MODEL_UNBUILT")
    error(profile.req("GET", assoc_path), 409, "READ_MODEL_UNBUILT")
    error(
        profile.req("POST", BUILD + LOAN + "/build", role="reviewer", json={}),
        403,
        "OPERATION_FORBIDDEN",
    )
    with duckdb.connect(str(path)) as db:
        db.execute("INSERT INTO dwd.loans SELECT * FROM dwd.loans WHERE loan_id=1")
    refused = error(
        profile.req("POST", BUILD + LOAN + "/build", json={}), 409, "READ_MODEL_BUILD_FAILED"
    )
    assert refused["details"][0]["cause"] == "PRIMARY_KEY_UNIQUE"
    failed = success(profile.req("GET", BUILD + LOAN))
    assert failed["state"] == "failed" and failed["failureCode"] == "PRIMARY_KEY_UNIQUE"
    diagnostics = success(profile.req("GET", "/diagnostics"))
    row = next(item for item in diagnostics["types"] if item["apiName"] == LOAN)
    assert row["state"] == "readModelFailed" and not failed["readable"]
    public_failure = error(
        consume(profile, token, "POST", query_path, json={}), 409, "READ_MODEL_BUILD_FAILED"
    )
    assert public_failure["details"] == [{"state": "failed"}]
    assert public_failure["recovery"] == {"action": "build_read_model", "retryable": False}
    with duckdb.connect(str(path)) as db:
        db.execute(
            "DELETE FROM dwd.loans WHERE rowid=(SELECT max(rowid) FROM dwd.loans WHERE loan_id=1)"
        )
    warehouse_hash = hashlib.sha256(path.read_bytes()).hexdigest()
    order_model = success(profile.req("POST", BUILD + LOAN + "/build", json={}))
    assert order_model["state"] == "ready" and order_model["rowCount"] == 5200
    assert keys(success(profile.req("GET", foreign_path))) == original_foreign
    assert keys(success(profile.req("GET", assoc_path))) == original_association

    store = live.manager.open(profile.name)
    service = OntologyService(store)
    ctx = AuthContext(profile.operator)
    observe = RegisteredSourceReader.snapshot

    def only_virtual_sources(reader, ids, **options):
        assert order_asset not in ids
        return observe(reader, ids, **options)

    with monkeypatch.context() as patch_reader:
        patch_reader.setattr(RegisteredSourceReader, "snapshot", only_virtual_sources)
        assert keys(service.instances(ctx, LOAN, key="1", side="possibleStatuses")) == (
            original_association
        )
        service.diagnostics(ctx)

    renamed_order = next(d for d in docs if d["apiName"] == LOAN)
    profile.publish(
        {
            "base_version": 2,
            "summary": "仅调整展示名称",
            "operations": [replace_op({**renamed_order, "displayName": "借阅需求明细（已改名）"})],
        }
    )
    assert success(profile.req("GET", BUILD + LOAN))["version"] == order_model["version"]
    assert success(profile.req("GET", f"/objects/{LOAN}/1"))["primaryKey"] == 1

    profile.publish(
        {
            "base_version": 3,
            "summary": "启用端点与关系同版物化",
            "operations": [
                replace_op({**builds[name], "readMode": "materialized"})
                for name in (SUMMARY, FOREIGN, ASSOCIATION)
            ],
        }
    )
    error(profile.req("GET", assoc_path), 409, "READ_MODEL_UNBUILT")
    combined = success(profile.req("POST", BUILD + ASSOCIATION + "/build", json={}))
    assert combined["rowCount"] == 3
    assert {
        success(profile.req("GET", BUILD + name))["version"]
        for name in (
            LOAN,
            SUMMARY,
            FOREIGN,
            ASSOCIATION,
        )
    } == {combined["version"]}
    assert (
        success(profile.req("POST", BUILD + LOAN + "/build", json={}))["version"]
        == (combined["version"])
    )
    assert success(profile.req("POST", BUILD + EMPTY + "/build", json={}))["rowCount"] == 0
    empty_page = success(profile.req("POST", f"/objects/{EMPTY}/search", json={}))
    assert empty_page["items"] == [] and empty_page["sourceState"]["state"] == "empty"

    query = {"filter": {"property": "id", "op": "gte", "value": 5000}, "pageSize": 200}
    live.stop()
    live.start()
    times = []
    start = perf_counter()
    first = success(profile.req("POST", query_path, json=query))
    times.append((perf_counter() - start) * 1000)
    start = perf_counter()
    second = success(profile.req("POST", query_path, json={**query, "cursor": first["nextCursor"]}))
    times.append((perf_counter() - start) * 1000)
    assert keys(first) + keys(second) == list(range(5000, 5201))
    for page in (first, second):
        assert page["sourceState"]["mode"] == "materialized"
        assert [model["version"] for model in page["readContext"]["readModels"]] == [
            combined["version"]
        ]
    assert keys(success(profile.req("GET", foreign_path))) == original_foreign
    assert keys(success(profile.req("GET", assoc_path))) == original_association
    assert keys(success(profile.req("GET", f"/objects/{SUMMARY}/已借出/links/possibleLoans"))) == [
        1,
        2,
    ]

    def source_read_forbidden(*_, **__):
        pytest.fail("routine published reads scanned the source")

    with monkeypatch.context() as patch_reader:
        patch_reader.setattr(RegisteredSourceReader, "snapshot", source_read_forbidden)
        patch_reader.setattr(RegisteredSourceReader, "query_page", source_read_forbidden)
        assert service.instances(ctx, LOAN, key="1")["primaryKey"] == 1
        assert service.instances(ctx, LOAN, query)["total"] == 201
        assert keys(service.instances(ctx, LOAN, key="1", side="possibleStatuses")) == (
            original_association
        )
        assert service.diagnostics(ctx)["types"]
        assert service.bindings(ctx, builds[LOAN]["rid"])["health"]["readModel"]["state"] == "ready"

    small_query = {"pageSize": 1, "select": ["name"]}
    rest = success(consume(profile, token, "POST", query_path, json=small_query))
    async with session(live, profile, token) as (client, _, tools, _):
        assert set(tools) == CONSUME
        mcp = await call(
            client, tools, "search_objects", {"objectType": LOAN, "query": small_query}
        )
        assert keys(rest) == keys(mcp["data"]) and rest["items"] == mcp["data"]["items"]
        assert rest["readContext"] == mcp["readContext"]
        serialized = json.dumps(mcp, ensure_ascii=False)
        assert order_asset not in serialized and str(path) not in serialized
    scope["properties"][LOAN].remove("name")
    profile.publish(
        {
            "base_version": 4,
            "summary": "收窄实例返回字段",
            "operations": [replace_op(scope)],
        }
    )
    error(consume(profile, token, "POST", query_path, json=small_query), 422, "QUERY_SELECT_FIELDS")
    assert hashlib.sha256(path.read_bytes()).hexdigest() == warehouse_hash
    (tmp_path / "materialized-query-times.json").write_text(
        json.dumps({"rows": 5200, "coldProcessRequestMs": times[0], "secondPageMs": times[1]}),
        encoding="utf-8",
    )


def test_materialized_first_build_preserves_existing_edits(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        path = tmp_path / "已有编辑.duckdb"
        create_warehouse(path, rows=12)
        order, mapped, *_ = warehouse_models(register(profile, path))
        order["editsEnabled"] = True
        profile.publish(draft([order, mapped]))
        editor = ObjectEditService(host.manager.open(profile.name))
        ctx = AuthContext(profile.operator)
        editor.apply_patches(
            ctx, [patch(editor, ctx, LOAN, 1, {"quantity": 91})], idempotency_key="existing"
        )
        profile.publish(
            {
                "base_version": 1,
                "summary": "保留已有编辑并切换至只读物化",
                "operations": [
                    replace_op({**order, "editsEnabled": False}),
                    replace_op({**mapped, "readMode": "materialized"}),
                ],
            }
        )
        error(profile.req("GET", f"/objects/{LOAN}/1"), 409, "READ_MODEL_UNBUILT")
        success(profile.req("POST", BUILD + LOAN + "/build", json={}))
        assert success(profile.req("GET", f"/objects/{LOAN}/1"))["properties"]["quantity"] == 91
