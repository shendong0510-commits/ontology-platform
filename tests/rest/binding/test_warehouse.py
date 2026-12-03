"""验证HTTP 接口在临时档案中的行为。"""

import hashlib
import json
from time import perf_counter

import duckdb
import pytest

from server.kernel import AuthContext, DomainError
from server.kernel.binding.warehouse import connection, registry
from server.kernel.objects.object_edits import ObjectEditService
from tests.fixtures.bindings import consumer_scope
from tests.fixtures.definitions import draft, replace_op
from tests.fixtures.http_host import error, success
from tests.fixtures.warehouse import create_warehouse, warehouse_models
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.objects.test_object_property_edits import patch


def registered(profile, path):
    create_warehouse(path)
    source = success(
        profile.req("POST", "/sources", json={"displayName": "独立示意数仓", "path": str(path)}),
        201,
    )
    assets = success(profile.req("GET", "/assets"))["items"]
    return source, [a for a in assets if a.get("sourceId") == source["sourceId"]]


def test_http_registered_warehouse_pagination_contract_and_readonly(live, tmp_path):
    profile = live.archive()
    path = tmp_path / "中文与 空格数仓.duckdb"
    source, assets = registered(profile, path)
    before = hashlib.sha256(path.read_bytes()).hexdigest()
    assert source["tableCount"] == 2 and source["credentialRef"] is None
    assert "path" not in source and source["capabilities"]["authentication"] == "local-file"
    assert success(profile.req("GET", "/sources"))["items"] == [source]
    error(profile.req("GET", "/sources", role="reviewer"), 403, "OPERATION_FORBIDDEN")
    detail = next(a for a in assets if a["locator"]["schema"] == "dwd")
    assert detail["rowCount"] == 5200 and detail["sourceUpdatedAt"] is None
    semantics = {
        "layer": "DWD",
        "grain": "每行一条借阅需求",
        "stateModel": "current",
        "candidateKeys": ["loan_id"],
        "businessTime": "当前交付状态",
        "owner": "借阅示意团队",
        "sourceUpdatedAt": None,
        "ontologyReady": {"confirmed": True, "evidence": "身份为需求编号，当前状态一行一编号"},
    }
    saved = success(profile.req("PUT", f"/assets/{detail['assetId']}/semantics", json=semantics))
    assert saved["ontologyReady"]["confirmedBy"] and saved["ontologyReady"]["confirmedAt"]
    assert "rows" not in saved and saved["grain"] == semantics["grain"]
    sample = success(profile.req("GET", f"/assets/{detail['assetId']}/preview"))
    assert sample["total"] == 5200 and len(sample["items"]) == 200 and sample["truncated"]
    definitions = warehouse_models(assets)
    scope = consumer_scope(definitions)
    profile.publish(draft([*definitions, scope]))
    query_path = "/objects/WarehouseLoan/search"
    query = {"pageSize": 200, "sort": [{"property": "id", "direction": "asc"}]}
    keys, cursor, times = [], None, []
    while True:
        started = perf_counter()
        page = success(
            profile.req(
                "POST", query_path, json={**query, **({"cursor": cursor} if cursor else {})}
            )
        )
        times.append((perf_counter() - started) * 1000)
        keys.extend(item["primaryKey"] for item in page["items"])
        assert page["total"] == 5200
        cursor = page["nextCursor"]
        if cursor is None:
            break
    assert keys == list(range(1, 5201))
    output = live.root.parent / "warehouse-query-times.json"
    output.write_text(
        json.dumps({"rows": 5200, "requestMs": times, "mode": "rest"}), encoding="utf-8"
    )
    selected = {"filter": {"property": "quantity", "op": "gte", "value": 15}, "pageSize": 200}
    page = success(profile.req("POST", query_path, json=selected))
    assert page["total"] == sum(i % 17 >= 15 for i in range(1, 5201))
    injection = {"filter": {"property": "name", "op": "eq", "value": "' OR TRUE --"}}
    assert success(profile.req("POST", query_path, json=injection))["total"] == 0
    error(
        profile.req("POST", query_path, json={"sql": "SELECT * FROM dwd.loans"}),
        422,
        "SCHEMA_INVALID",
    )
    token = success(
        profile.req(
            "POST",
            "/tokens",
            json={"role": "consumer", "operations": ["instances:read"], "scopeRid": scope["rid"]},
        ),
        201,
    )
    result = success(consume(profile, token, "POST", query_path, json=selected))
    assert result["items"][0]["properties"] == page["items"][0]["properties"]
    assert "provenance" not in result["items"][0] and str(path) not in json.dumps(result)
    error(consume(profile, token, "GET", "/sources"), 403, "OPERATION_FORBIDDEN")
    store = live.manager.open(profile.name)
    with store.read() as db:
        registered_source = registry(db)[source["sourceId"]]
    with connection(registered_source) as read_only:
        with pytest.raises(duckdb.Error):
            read_only.execute("DELETE FROM dwd.loans")
    assert hashlib.sha256(path.read_bytes()).hexdigest() == before

    # A source-filter shortcut must not miss an edited row that enters the filtered set.
    obj = next(d for d in definitions if d.get("apiName") == "WarehouseLoan")
    profile.publish(
        {
            "base_version": 1,
            "summary": "批准明细编辑",
            "operations": [replace_op({**obj, "editsEnabled": True})],
        }
    )
    editor = ObjectEditService(store)
    ctx = AuthContext(profile.operator)
    editor.apply_patches(
        ctx,
        [patch(editor, ctx, "WarehouseLoan", 1, {"quantity": 99})],
        idempotency_key="external-edit",
    )
    edited = success(
        profile.req(
            "POST", query_path, json={"filter": {"property": "quantity", "op": "eq", "value": 99}}
        )
    )
    assert edited["total"] == 1 and edited["items"][0]["primaryKey"] == 1
    assert hashlib.sha256(path.read_bytes()).hexdigest() == before

    # Disconnect stays an explicit failure, rather than switching to bundled example assets.
    renamed = path.with_suffix(".offline")
    path.rename(renamed)
    try:
        failure = error(profile.req("POST", query_path, json={}), 409, "SOURCE_UNAVAILABLE")
        assert str(path) not in json.dumps(failure)
    finally:
        renamed.rename(path)


def test_http_warehouse_actual_contracts_and_budget_block_without_layer_gates(live, tmp_path):
    profile = live.archive()
    path = tmp_path / "contract.duckdb"
    _, assets = registered(profile, path)
    docs = warehouse_models(assets)
    order = next(a for a in assets if a["locator"]["schema"] == "dwd")
    # ODS is a semantic label, not an automatic refusal.
    success(
        profile.req(
            "PUT",
            f"/assets/{order['assetId']}/semantics",
            json={
                "layer": "ODS",
                "grain": "每行一个编号",
                "stateModel": "mixed",
                "candidateKeys": ["loan_id"],
                "businessTime": "待澄清",
                "owner": "",
                "ontologyReady": {"confirmed": False, "evidence": ""},
            },
        )
    )
    profile.publish(draft(docs))
    assert success(profile.req("POST", "/objects/WarehouseLoan/search", json={}))["total"] == 5200
    with duckdb.connect(str(path)) as db:
        db.execute("INSERT INTO dwd.loans SELECT * FROM dwd.loans WHERE loan_id=1")
    binding = next(d for d in docs if d["kind"] == "binding" and d["target"] == "WarehouseLoan")
    check_path = f"/bindings/{binding['rid']}/checks"
    error(profile.req("POST", "/objects/WarehouseLoan/search", json={}), 409, "BINDING_STALE")
    assert not success(profile.req("POST", check_path, json={}))["valid"]
    error(profile.req("POST", "/objects/WarehouseLoan/search", json={}), 409, "BINDING_INVALID")
    with duckdb.connect(str(path)) as db:
        db.execute("DELETE FROM dwd.loans WHERE loan_id=1")
        db.execute("ALTER TABLE dwd.loans DROP COLUMN loan_title")
    assert not success(profile.req("POST", check_path, json={}))["valid"]
    failure = error(
        profile.req("POST", "/objects/WarehouseLoan/search", json={}), 409, "BINDING_INVALID"
    )
    assert "ASSET_REFERENCE_VALID" in json.dumps(failure)
    with duckdb.connect(str(path)) as db:
        db.execute("ALTER TABLE dwd.loans ADD COLUMN loan_title VARCHAR DEFAULT '恢复列'")
        db.execute("ALTER TABLE dwd.loans ALTER COLUMN quantity TYPE VARCHAR")
    assert not success(profile.req("POST", check_path, json={}))["valid"]
    error(profile.req("POST", "/objects/WarehouseLoan/search", json={}), 409, "BINDING_INVALID")
    with duckdb.connect(str(path)) as db:
        db.execute("INSERT INTO dwd.loans SELECT loans.* FROM dwd.loans CROSS JOIN range(10)")
    error(profile.req("POST", "/objects/WarehouseLoan/search", json={}), 409, "SOURCE_QUERY_BUDGET")
    with pytest.raises(DomainError):
        from server.kernel.binding.warehouse import checked_file

        checked_file("https://example.com/source.duckdb")


def test_http_warehouse_source_registration_refresh_and_catalog_pages(live, tmp_path):
    profile = live.archive()
    path = tmp_path / "目录登记.duckdb"
    source, _ = registered(profile, path)
    page = success(profile.req("GET", "/assets", params={"q": "独立", "pageSize": 1}))
    second = success(
        profile.req(
            "GET", "/assets", params={"q": "独立", "pageSize": 1, "cursor": page["nextCursor"]}
        )
    )
    assert second["total"] == 2 and second["nextCursor"] is None
    assert second["items"][0]["assetId"] != page["items"][0]["assetId"]
    with duckdb.connect(str(path)) as db:
        db.execute("CREATE TABLE dwd.new_entity AS SELECT 1::INTEGER AS id")
    refreshed = success(profile.req("POST", f"/sources/{source['sourceId']}/refresh", json={}))
    assert refreshed["tableCount"] == 3
    error(
        profile.req(
            "GET", "/assets", params={"q": "独立", "pageSize": 1, "cursor": page["nextCursor"]}
        ),
        409,
        "CURSOR_STALE",
    )
    assert success(profile.req("GET", "/sources"))["items"] == [refreshed]
