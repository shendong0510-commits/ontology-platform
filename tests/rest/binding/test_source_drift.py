"""验证HTTP 接口在临时档案中的行为。"""

import hashlib

import duckdb

from tests.fixtures.bindings import consumer_scope
from tests.fixtures.definitions import draft, replace_op
from tests.fixtures.http_host import error, success
from tests.fixtures.source_drift import create_source, source_models


def test_http_source_drift_repair_and_remove_bindings_keep_definitions(live, tmp_path):
    profile = live.archive()
    path = tmp_path / "漂移与修复.duckdb"
    create_source(path)
    source = success(
        profile.req("POST", "/sources", json={"displayName": "借阅来源", "path": str(path)}), 201
    )
    assert source["credentialRef"] is None and "path" not in source
    assets = success(profile.req("GET", "/assets"))["items"]
    documents = source_models(assets)
    scope = consumer_scope(documents)
    profile.publish(draft([*documents, scope]))
    consumer = success(
        profile.req(
            "POST",
            "/tokens",
            json={
                "role": "consumer",
                "scopeRid": scope["rid"],
                "operations": scope["operations"],
            },
        ),
        201,
    )
    bindings = {d["target"]: d for d in documents if d["kind"] == "binding"}
    order = bindings["DriftOrder"]
    query = "/objects/DriftOrder/search"
    relation = "/objects/DriftOrder/o1/links/"
    assert success(profile.req("GET", relation + "branch"))["total"] == 1
    assert success(profile.req("GET", relation + "alternatives"))["total"] == 2
    first = success(profile.req("POST", query, json={"pageSize": 1}))
    assert first["readContext"]["observedAt"] and first["readContext"]["asOf"] is None
    old_cursor = first["nextCursor"]

    def search_as_consumer():
        return live.req(
            "POST", f"/api/v1/profiles/{profile.name}{query}", token=consumer["token"], json={}
        )

    observed = search_as_consumer()
    external = success(observed)
    assert external["readContext"]["asOfBasis"] == "unknown"
    assert external["readContext"] == observed.json()["readContext"]
    assert observed.json()["warnings"][0]["code"] == "SOURCE_TIME_UNKNOWN"
    private_values = (str(path), order["assetId"], source["connectionRef"], consumer["token"])
    assert all(value not in observed.text for value in private_values)

    def change(sql):
        with duckdb.connect(str(path)) as db:
            db.execute(sql)

    def health():
        return success(profile.req("GET", f"/bindings/{order['rid']}"))["health"]

    def check():
        return success(profile.req("POST", f"/bindings/{order['rid']}/checks", json={}))

    def current_rule(rule, field):
        latest = health()
        assert latest["state"] == "stale" and latest["observedAt"]
        assert any(f["ruleId"] == rule and field in f["path"] for f in latest["currentFindings"])
        assert all(f["severity"] != "Error" for f in latest["findings"])
        assert check()["state"] == "invalid"
        error(profile.req("POST", query, json={}), 409, "BINDING_INVALID")

    change("ALTER TABLE loans DROP COLUMN name")
    stale = error(search_as_consumer(), 409, "BINDING_STALE")
    assert stale["recovery"] == {"action": "recheck_binding", "retryable": False}
    current_rule("ASSET_REFERENCE_VALID", "name")
    change("ALTER TABLE loans ADD COLUMN name VARCHAR DEFAULT '恢复名称'")
    assert check()["state"] == "healthy"

    change("ALTER TABLE loans ALTER name TYPE INTEGER USING 7")
    current_rule("MAPPING_TYPE_COMPATIBLE", "name")
    change("ALTER TABLE loans ALTER name TYPE VARCHAR")
    assert check()["state"] == "healthy"

    change("INSERT INTO loans SELECT * FROM loans WHERE id='o1'")
    current_rule("PRIMARY_KEY_UNIQUE", "rows")
    change("DELETE FROM loans WHERE rowid IN (SELECT max(rowid) FROM loans WHERE id='o1')")
    assert check()["state"] == "healthy"

    # A renamed column stays unresolved until an approved mapping chooses its new name.
    change("ALTER TABLE loans RENAME name TO label")
    current_rule("ASSET_REFERENCE_VALID", "name")
    success(profile.req("POST", f"/sources/{source['sourceId']}/refresh", json={}))
    current_asset = success(profile.req("GET", f"/assets/{order['assetId']}"))
    assert current_asset["sourceId"] == source["sourceId"] and current_asset["asOf"] is None
    repaired = success(profile.req("GET", f"/bindings/{order['rid']}"))
    repaired.pop("health")
    repaired["propertyMappings"]["name"] = "label"
    repaired["title"]["column"] = "label"
    repaired["expectedSchemaVersion"] = current_asset["schemaVersion"]
    body = {"base_version": 1, "summary": "修复名称列", "operations": [replace_op(repaired)]}
    change_set = success(profile.req("POST", "/changesets", json=body), 201)
    proposal, report = profile.approve(change_set)
    error(profile.req("POST", query, json={}), 409, "BINDING_INVALID")
    before = hashlib.sha256(path.read_bytes()).hexdigest()
    success(
        profile.req(
            "POST",
            f"/proposals/{proposal['id']}/merge",
            role="reviewer",
            json={"base_version": 1, "digest": report["digest"]},
        )
    )
    assert success(profile.req("POST", query, json={}))["total"] == 2
    error(
        profile.req("POST", query, json={"pageSize": 1, "cursor": old_cursor}), 409, "CURSOR_STALE"
    )
    assert success(profile.req("GET", relation + "alternatives"))["total"] == 2
    assert hashlib.sha256(path.read_bytes()).hexdigest() == before

    # Disconnection stays visible; no local fixture fallback and no absolute path in replies.
    disconnected = path.with_suffix(".offline")
    path.rename(disconnected)
    failure = error(profile.req("POST", query, json={}), 409, "SOURCE_UNAVAILABLE")
    assert str(path) not in str(failure)
    unavailable = search_as_consumer()
    assert error(unavailable, 409, "SOURCE_UNAVAILABLE")["recovery"] == {
        "action": "restore_source",
        "retryable": False,
    }
    assert "data" not in unavailable.json()
    assert all(value not in unavailable.text for value in private_values)
    catalog = success(profile.req("GET", "/assets"))["items"]
    assert all(a["availability"]["state"] == "unavailable" for a in catalog if a.get("sourceId"))
    assert "来源" in str(health()["currentFindings"])

    # Remove only mapping resources, through the existing governed changeset.
    current = success(profile.req("GET", "/bindings"))["items"]
    affected = [
        b
        for b in current
        if b["target"] in {"DriftOrder", "BranchLoans", "AlternativeLibraryBranchs"}
    ]
    operations = [
        {
            "opId": b["rid"],
            "op": "deleteResource",
            "resourceKind": "binding",
            "targetRid": b["rid"],
            "expectedResourceVersion": b["version"],
            "rationale": "保留本体，移除不可用挂接",
            "sourceRefs": [{"sourceId": "manual", "locator": "UI"}],
        }
        for b in affected
    ]
    # Restore the file so the other branch binding can be validated without a source outage.
    disconnected.rename(path)
    object_op = next(op for op in operations if op["targetRid"] == order["rid"])
    incomplete = success(
        profile.req(
            "POST",
            "/changesets",
            json={"base_version": 2, "summary": "仅移除对象挂接", "operations": [object_op]},
        ),
        201,
    )
    rejected = error(
        profile.req(
            "POST",
            f"/changesets/{incomplete['id']}/validate",
            json={"base_version": 2, "revision": incomplete["revision"]},
        ),
        422,
        "VALIDATION_FAILED",
    )
    assert any(r["status"] == "failed" for r in rejected["details"][0]["ledger"])
    profile.publish(
        {"base_version": 2, "summary": "移除需求及其依赖挂接", "operations": operations}
    )
    definitions = success(profile.req("GET", "/metadata/resources"))["items"]
    assert {"DriftOrder", "BranchLoans", "AlternativeLibraryBranchs"} <= {
        d["apiName"] for d in definitions
    }
    assert not any(
        b["target"] == "DriftOrder" for b in success(profile.req("GET", "/bindings"))["items"]
    )
    error(profile.req("POST", query, json={}), 409, "OBJECT_TYPE_UNBOUND")
    unbound = error(search_as_consumer(), 409, "OBJECT_TYPE_UNBOUND")
    assert unbound["recovery"] == {"action": "repair_binding", "retryable": False}
    assert success(profile.req("POST", "/objects/DriftLibraryBranch/search", json={}))["total"] == 2
