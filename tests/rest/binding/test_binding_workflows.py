"""验证HTTP 接口在临时档案中的行为。"""

import json
import os
import sqlite3
import subprocess
import sys
from copy import deepcopy
from urllib.parse import parse_qs, quote, urlsplit

import pytest

from server.kernel.binding.assets import read_catalog, readonly_assets
from server.kernel.ontology.yaml_codec import dumps, loads
from server.kernel.storage.normalization import fingerprint
from tests.fixtures.bindings import (
    consumer_scope,
    foreign_map,
    library_bindings,
    object_map,
    typed_catalog,
)
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import common, draft, link_doc, object_doc, property_doc, replace_op
from tests.fixtures.http_host import ROOT, error, success


def prepare(live, *, scoped=True):
    profile = live.archive()
    definitions, bindings = library_bindings()
    profile.publish(draft(definitions))
    store = live.manager.open(profile.name)
    load_assets(store)
    scope = consumer_scope(definitions)
    commit = profile.publish(draft(bindings + ([scope] if scoped else []), 1))
    token = (
        success(
            profile.req(
                "POST",
                "/tokens",
                json={
                    "role": "consumer",
                    "operations": ["metadata:read", "instances:read"],
                    "scopeRid": scope["rid"],
                },
            ),
            201,
        )
        if scoped
        else None
    )
    return profile, store, definitions, bindings, scope, token, commit


def consume(profile, token, method, path, **kwargs):
    return profile.host.req(
        method, "/api/v1/profiles/" + profile.name + path, token=token["token"], **kwargs
    )


def recheck(profile, binding):
    return success(profile.req("POST", f"/bindings/{binding['rid']}/checks", json={}))


def test_http_assets_catalog_owner_fixtures_and_readonly(live, tmp_path):
    profile = live.archive()
    store = live.manager.open(profile.name)
    error(profile.req("GET", "/assets"), 409, "ASSET_CATALOG_UNINITIALIZED")
    from tests.fixtures.catalog import library_catalog

    source = tmp_path / "assets.yaml"
    source.write_text(dumps(library_catalog()), encoding="utf8")
    command = [
        sys.executable,
        str(ROOT / "dev.py"),
        "assets",
        "load",
        profile.name,
        "--file",
        str(source),
        "--data-root",
        str(live.root),
    ]
    loaded = subprocess.run(
        command,
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env={**os.environ, "PYTHONUTF8": "1"},
    )
    assert loaded.returncode == 0, loaded.stderr
    assert json.loads(loaded.stdout) == {"tables": 8, "rows": 15}
    repeat = subprocess.run(
        command,
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env={**os.environ, "PYTHONUTF8": "1"},
    )
    assert repeat.returncode == 1 and "已" in repeat.stdout
    assets = success(profile.req("GET", "/assets"))
    assert assets["total"] == 8 and sum(t["rowCount"] for t in assets["items"]) == 15
    assert success(profile.req("GET", "/assets?q=书架"))["total"] == 3
    detail = success(profile.req("GET", "/assets/books"))
    assert len(detail["columns"]) == 7 and detail["schemaVersion"] == detail["dataVersion"] == 1
    sample = success(profile.req("GET", "/assets/loan_records/preview"))
    assert sample["total"] == 2 and sample["items"][0]["page_count"] == "100"
    assert sample["asOf"] == "2026-10-21T01:00:00Z" and sample["notice"] == "图书资料"
    with readonly_assets(store) as db:
        assert db.execute("PRAGMA query_only").fetchone()[0] == 1
        for statement in (
            "INSERT INTO asset_rows VALUES ('books',99,'{}')",
            "UPDATE asset_tables SET document_json='{}'",
            "CREATE TABLE bad(x)",
        ):
            with pytest.raises(sqlite3.OperationalError, match="readonly"):
                db.execute(statement)
        catalog = read_catalog(db)
        assert detail["tableComment"] is None
        assert all(c["comment"] is None for c in detail["columns"])
        structure = [{k: v for k, v in c.items() if k != "comment"} for c in detail["columns"]]
        assert catalog["tables"]["books"]["schemaHash"] == fingerprint(structure)
    change_source(store, "books", "null-key", column="id")
    assert success(profile.req("GET", "/assets/books/preview"))["items"][0]["id"] is None
    error(profile.req("GET", "/assets/x%27%20OR%201=1--"), 404, "ASSET_NOT_FOUND")


def test_http_library_bindings_bindings_consumer_and_layout(live, tmp_path):
    profile = live.archive()
    definitions, bindings = library_bindings()
    profile.publish(draft(definitions))
    before = {
        d["rid"]: fingerprint(d)
        for d in success(profile.req("GET", "/metadata/resources"))["items"]
        if d["kind"] == "objectType"
    }
    error(profile.req("POST", "/objects/LoanRecord/search", json={}), 409, "OBJECT_TYPE_UNBOUND")
    diagnostic = success(profile.req("GET", "/diagnostics"))
    assert {t["state"] for t in diagnostic["types"]} == {"unbound"}
    store = live.manager.open(profile.name)
    load_assets(store)
    scope = consumer_scope(definitions)
    scope["properties"]["LoanRecord"].remove("branchId")
    scope["properties"]["LibraryBranch"] = ["id"]
    profile.publish(draft(bindings + [scope], 1))
    after = {
        d["rid"]: fingerprint(d)
        for d in success(profile.req("GET", "/metadata/resources"))["items"]
        if d["kind"] == "objectType"
    }
    assert before == after
    checks = [recheck(profile, b) for b in bindings]
    assert all(c["valid"] and c["state"] == "healthy" for c in checks)
    assert success(profile.req("GET", "/bindings"))["total"] == 5
    assert (
        success(profile.req("GET", f"/bindings/{bindings[0]['rid']}"))["target"] == "LibraryBranch"
    )
    assert success(profile.req("GET", "/scopes"))["items"][0]["rid"] == scope["rid"]
    assert len(success(profile.req("POST", "/checks", json={}))["bindings"]) == 5
    token = success(
        profile.req(
            "POST",
            "/tokens",
            json={
                "role": "consumer",
                "operations": ["metadata:read", "instances:read"],
                "scopeRid": scope["rid"],
            },
        ),
        201,
    )
    identity = success(consume(profile, token, "GET", "/whoami"))
    assert identity["role"] == "consumer" and "models:read" not in identity["operations"]
    response = consume(profile, token, "POST", "/objects/LoanRecord/search", json={})
    loans = success(response)
    assert loans["total"] == 2
    assert "branchId" not in loans["items"][0]["properties"]
    assert loans["readContext"] == response.json()["readContext"]
    assert loans["readContext"]["asOf"] == "2026-10-21T01:00:00Z"
    assert "bindingVersions" not in loans["readContext"]
    assert loans["readContext"]["scopeFingerprint"]
    privileged = success(profile.req("POST", "/objects/LoanRecord/search", json={}))
    assert privileged["readContext"]["bindingVersions"]
    assert privileged["items"][0]["sourceState"]["bindingRid"]
    assert all("assetId" not in asset for asset in loans["readContext"]["assets"])
    assert not any(
        word in response.text
        for word in ["loan_records", "branch_id", "propertyMappings", "assetId"]
    )
    one = success(consume(profile, token, "GET", "/objects/LoanRecord/LN-100"))
    assert one["properties"]["pagesRead"] == "100"
    branch = success(consume(profile, token, "GET", "/objects/LoanRecord/LN-100/links/branch"))
    assert branch["items"][0]["primaryKey"] == "BR-A"
    assert branch["items"][0]["properties"] == {"id": "BR-A"}
    assert branch["items"][0]["title"] == "BR-A"
    assert (
        success(consume(profile, token, "GET", "/objects/LibraryBranch/BR-A/links/loans"))["items"][
            0
        ]["primaryKey"]
        == "LN-100"
    )
    assert (
        success(consume(profile, token, "GET", "/objects/LoanRecord/LN-100/links/book"))["items"][
            0
        ]["primaryKey"]
        == "BK-001"
    )
    assert (
        success(consume(profile, token, "GET", "/objects/BookItem/BK-001/links/loans"))["items"][0][
            "primaryKey"
        ]
        == "LN-100"
    )
    graph = success(consume(profile, token, "GET", "/objects/LoanRecord/LN-100/neighbors?depth=2"))
    assert len(graph["nodes"]) == 3 and len(graph["edges"]) == 2
    assert success(
        consume(profile, token, "GET", "/objects/LoanRecord/LN-100/neighbors?nodeLimit=1")
    )["truncated"]
    metadata = success(consume(profile, token, "GET", "/metadata/resources"))
    assert {d["kind"] for d in metadata["items"]} == {"objectType", "linkType"}
    supplied = success(consume(profile, token, "GET", "/metadata/object-types/LibraryBranch"))
    assert [p["apiName"] for p in supplied["properties"]] == ["id"] and supplied[
        "titleProperty"
    ] is None
    hidden_prop = next(
        p
        for d in definitions
        if d["apiName"] == "LibraryBranch"
        for p in d["properties"]
        if p["apiName"] == "name"
    )
    error(
        consume(profile, token, "GET", "/metadata/resources/" + hidden_prop["rid"]),
        404,
        "RESOURCE_NOT_FOUND",
    )
    error(
        consume(
            profile, token, "POST", "/objects/LoanRecord/search", json={"select": ["branchId"]}
        ),
        422,
        "QUERY_SELECT_FIELDS",
    )
    for method, path, payload in [
        ("GET", "/assets", None),
        ("GET", "/bindings", None),
        ("POST", "/changesets", draft(definitions)),
        ("POST", "/proposals/fake/reviews", {}),
        ("POST", "/proposals/fake/merge", {}),
    ]:
        error(
            consume(
                profile, token, method, path, **({"json": payload} if payload is not None else {})
            ),
            403,
            "OPERATION_FORBIDDEN",
        )
    initial_layout = success(profile.req("GET", "/layouts/main"))
    assert initial_layout["layoutVersion"] == 0
    body = {
        "layoutVersion": 0,
        "viewKind": "typeGraph",
        "positions": {definitions[0]["rid"]: {"x": 40, "y": 50}},
    }
    saved = success(profile.req("PUT", "/layouts/main", json=body))
    assert saved["layoutVersion"] == 1 and saved["positions"] == body["positions"]
    error(profile.req("PUT", "/layouts/main", json=body), 409, "LAYOUT_CONFLICT")
    assert success(profile.req("GET", "/layouts/main")) == saved
    assert profile.req("GET", "/layouts/main").json()["readContext"]["ontologyVersion"] == 2
    assert {
        d["rid"]: fingerprint(d)
        for d in success(profile.req("GET", "/metadata/resources"))["items"]
        if d["kind"] == "objectType"
    } == before
    live.stop()
    live.start()
    assert (
        success(consume(profile, token, "GET", "/objects/LoanRecord/LN-100"))["primaryKey"]
        == "LN-100"
    )
    assert success(profile.req("GET", "/layouts/main")) == saved


def test_http_six_states_drift_recheck_and_invalid_rows(live, tmp_path):
    profile, store, _, bindings, _, token, _ = prepare(live)
    book = next(b for b in bindings if b["target"] == "BookItem")
    order = next(b for b in bindings if b["target"] == "LoanRecord")
    link = next(b for b in bindings if b["target"] == "LoanBook")
    states = ["unbound", recheck(profile, book)["state"]]
    change_source(store, "books", "clear-table")
    error(
        consume(profile, token, "POST", "/objects/BookItem/search", json={}), 409, "BINDING_STALE"
    )
    stale = success(profile.req("GET", f"/bindings/{book['rid']}"))["health"]
    assert (
        stale["state"] == "stale"
        and stale["currentDependencyFingerprint"] != stale["dependencyFingerprint"]
    )
    states.append(stale["state"])
    alerts = success(profile.req("GET", "/diagnostics"))["alerts"]
    assert alerts
    success(profile.req("POST", f"/diagnostics/alerts/{alerts[0]['id']}/acknowledgement", json={}))
    error(
        consume(profile, token, "POST", "/objects/BookItem/search", json={}), 409, "BINDING_STALE"
    )
    empty_check = recheck(profile, book)
    assert (
        empty_check["state"] == "empty" and empty_check["coverage"]["values"]["titleRatio"] is None
    )
    empty = success(consume(profile, token, "POST", "/objects/BookItem/search", json={}))
    assert empty["items"] == [] and empty["total"] == 0 and empty["bound"]
    states.append("empty")
    change_source(store, "books", "reset-table")
    assert recheck(profile, book)["state"] == "healthy"
    failures = []
    for action, column, value, rule in [
        ("drop-column", "id", None, "ASSET_REFERENCE_VALID"),
        ("change-type", "id", "integer", "MAPPING_TYPE_COMPATIBLE"),
        ("duplicate-key", "id", None, "PRIMARY_KEY_UNIQUE"),
        ("null-key", "id", None, "PRIMARY_KEY_NON_NULL"),
    ]:
        change_source(store, "books", action, column=column, value=value)
        error(
            consume(profile, token, "POST", "/objects/BookItem/search", json={}),
            409,
            "BINDING_STALE",
        )
        check = recheck(profile, book)
        assert check["state"] == "invalid" and rule in {f["ruleId"] for f in check["findings"]}
        failed = error(
            consume(profile, token, "POST", "/objects/BookItem/search", json={}),
            409,
            "BINDING_INVALID",
        )
        failures.append({"fixture": action, "check": check, "readError": failed})
        change_source(store, "books", "reset-table")
        assert recheck(profile, book)["state"] == "healthy"
    states.append("invalid")
    change_source(store, "loan_records", "dangling-key", column="book_id", value="NO-SUCH-KEY")
    error(
        consume(profile, token, "GET", "/objects/LoanRecord/LN-100/links/book"),
        409,
        "BINDING_STALE",
    )
    assert recheck(profile, order)["state"] == "healthy"
    bad_link = recheck(profile, link)
    assert bad_link["state"] == "invalid" and any(
        f["ruleId"] == "LINK_REFERENCE_COVERAGE" for f in bad_link["findings"]
    )
    error(
        consume(profile, token, "GET", "/objects/LoanRecord/LN-100/links/book"),
        409,
        "BINDING_INVALID",
    )
    change_source(store, "loan_records", "reset-table")
    success(profile.req("POST", "/checks", json={}))
    current = success(profile.req("GET", f"/bindings/{book['rid']}"))
    current.pop("health")
    current["enabled"] = False
    dependent = success(profile.req("GET", f"/bindings/{link['rid']}"))
    dependent.pop("health")
    dependent["enabled"] = False
    profile.publish(
        {
            "base_version": 2,
            "summary": "停用对象及其依赖链接挂接",
            "operations": [replace_op(current), replace_op(dependent)],
        }
    )
    assert success(profile.req("GET", f"/bindings/{book['rid']}"))["health"]["state"] == "disabled"
    error(
        consume(profile, token, "POST", "/objects/BookItem/search", json={}),
        409,
        "BINDING_DISABLED",
    )
    states.append("disabled")
    assert set(states) == {"unbound", "healthy", "stale", "empty", "invalid", "disabled"}


def test_http_asset_change_invalidates_approval(live):
    profile, store, _, bindings, _, _, _ = prepare(live)
    current = success(profile.req("GET", f"/bindings/{bindings[0]['rid']}"))
    current.pop("health")
    current["description"] = "重新审核挂接依赖"
    cs = success(
        profile.req(
            "POST",
            "/changesets",
            json={"base_version": 2, "summary": "审核", "operations": [replace_op(current)]},
        ),
        201,
    )
    proposal, report = profile.approve(cs)
    change_source(store, "branches", "set-value", column="name", value="资产变化")
    error(
        profile.req(
            "POST",
            f"/proposals/{proposal['id']}/merge",
            role="reviewer",
            json={"base_version": 2, "digest": report["digest"]},
        ),
        409,
        "APPROVAL_STALE",
    )
    invalid = success(profile.req("GET", f"/changesets/{cs['id']}"))
    assert invalid["state"] == "invalid" and invalid["digest"] is None
    assert profile.req("GET", "/metadata/resources").json()["readContext"]["ontologyVersion"] == 2
    error(profile.req("GET", "/objects/LibraryBranch/BR-A"), 409, "BINDING_STALE")


def test_http_typed_query_matrix_and_stable_pages(live, tmp_path):
    profile = live.archive()
    obj, binding, catalog = typed_catalog()
    store = live.manager.open(profile.name)
    load_assets(store, catalog)
    profile.publish(draft([obj, binding]))

    def search(body):
        return profile.req("POST", "/objects/SampleRecord/search", json=body)

    def ids(body):
        return [item["primaryKey"] for item in success(search(body))["items"]]

    matrix = [
        ("name", "eq", "同名", [1, 2, 3]),
        ("name", "ne", "同名", []),
        ("name", "contains", "同", [1, 2, 3]),
        ("name", "in", ["同名", None], [1, 2, 3]),
        ("name", "gt", "a", [1, 2, 3]),
        ("name", "gte", "同名", [1, 2, 3]),
        ("name", "lt", "同名", []),
        ("name", "lte", "同名", [1, 2, 3]),
        ("units", "eq", 2, [1, 2]),
        ("units", "ne", 2, [3]),
        ("units", "in", [10, None], [3]),
        ("units", "gt", 2, [3]),
        ("units", "gte", 10, [3]),
        ("units", "lt", 10, [1, 2]),
        ("units", "lte", 2, [1, 2]),
        ("score", "eq", 1.5, [1]),
        ("score", "ne", 1.5, [2, 3]),
        ("score", "in", [-1.0, 2.5], [2, 3]),
        ("score", "gt", 1.5, [3]),
        ("score", "gte", 1.5, [1, 3]),
        ("score", "lt", 0, [2]),
        ("score", "lte", -1, [2]),
        ("amount", "eq", "20.00", [1, 2]),
        ("amount", "eq", "1e2", [3]),
        ("amount", "ne", "20", [3]),
        ("amount", "in", ["100.0"], [3]),
        ("amount", "gt", "20", [3]),
        ("amount", "gte", "20.0", [1, 2, 3]),
        ("amount", "lt", "100", [1, 2]),
        ("amount", "lte", "20", [1, 2]),
        ("day", "eq", "2026-10-20", [1]),
        ("day", "ne", "2026-10-20", [2, 3]),
        ("day", "in", ["2026-10-21"], [3]),
        ("day", "gt", "2026-10-20", [3]),
        ("day", "gte", "2026-10-20", [1, 3]),
        ("day", "lt", "2026-10-20", [2]),
        ("day", "lte", "2026-10-20", [1, 2]),
        ("at", "eq", "2026-10-21T01:00:00Z", [1, 3]),
        ("at", "ne", "2026-10-21T01:00:00.000Z", [2]),
        ("at", "in", ["2026-10-21T01:00:00Z"], [1, 3]),
        ("at", "gt", "2026-10-21T01:00:00Z", [2]),
        ("at", "gte", "2026-10-21T01:00:00.001Z", [2]),
        ("at", "lt", "2026-10-21T01:00:00.001Z", [1, 3]),
        ("at", "lte", "2026-10-21T01:00:00Z", [1, 3]),
        ("flag", "eq", False, [1, 2]),
        ("flag", "ne", False, [3]),
        ("flag", "in", [True, None], [3]),
        ("tags", "eq", ["a", "b"], [3]),
        ("tags", "ne", ["a", "b"], [1, 2]),
        ("tags", "contains", "a", [1, 3]),
        ("numbers", "eq", ["1", "2.00"], [2, 3]),
        ("numbers", "contains", "1.0", [1, 2, 3]),
        ("optional", "eq", None, [3]),
        ("optional", "ne", None, [1, 2]),
        ("optional", "in", [None, "z"], [1, 3]),
        ("optional", "isNull", True, [3]),
        ("optional", "isNull", False, [1, 2]),
        ("optional", "gt", None, []),
    ]
    observed = []
    for prop, op, value, expected in matrix:
        body = {"filter": {"property": prop, "op": op, "value": value}}
        assert ids(body) == expected, body
        observed.append({"query": body, "expectedPrimaryKeys": expected, "result": "passed"})
    for prop in [p["apiName"] for p in obj["properties"]]:
        expected = [3] if prop == "optional" else []
        assert ids({"filter": {"property": prop, "op": "isNull"}}) == expected
    bad_operators = [(p, "contains") for p in ["units", "score", "amount", "day", "at", "flag"]]
    bad_operators += [("flag", op) for op in ["gt", "gte", "lt", "lte"]]
    bad_operators += [("tags", op) for op in ["in", "gt", "gte", "lt", "lte"]]
    for prop, op in bad_operators:
        error(
            search({"filter": {"property": prop, "op": op, "value": "bad"}}),
            422,
            "QUERY_OPERATOR_TYPE",
        )
    bad_values = {
        "id": [True, 1.0, "1", 2**53, -(2**53)],
        "units": [False, "2", 2.5],
        "name": [1, []],
        "score": [True, "1.5"],
        "amount": [20, "NaN", "bad", "01"],
        "day": ["2026-02-30", "2026-1-1", 20261021],
        "at": ["2026-10-21", "2026-10-21T01:00:00+00:00", "2026-10-21T01:00:00.0001Z"],
        "flag": [1, "true"],
        "tags": ["a", [None], [["a"]]],
        "numbers": [[1], ["NaN"]],
    }
    for prop, values in bad_values.items():
        for value in values:
            error(
                search({"filter": {"property": prop, "op": "eq", "value": value}}),
                422,
                "QUERY_VALUE_TYPE",
            )
    for body in [
        {"filter": {"property": "tags", "op": "contains", "value": None}},
        {"filter": {"property": "name", "op": "contains", "value": None}},
        {"filter": {"property": "flag", "op": "isNull", "value": None}},
        {"filter": {"property": "units", "op": "in", "value": [2, True]}},
    ]:
        error(search(body), 422, "QUERY_VALUE_TYPE")
    for prop in ["name", "units", "score", "amount", "day", "at", "flag", "optional"]:
        result = ids({"sort": [{"property": prop, "direction": "asc"}]})
        assert len(result) == 3
    assert ids({"sort": [{"property": "amount", "direction": "asc"}]}) == [1, 2, 3]
    assert ids({"sort": [{"property": "at", "direction": "asc"}]}) == [1, 3, 2]
    assert ids({"sort": [{"property": "optional", "direction": "desc"}]}) == [1, 2, 3]
    for sort in [
        [{"property": "tags", "direction": "asc"}],
        [{"property": "id", "direction": "bad"}],
        [{"property": "id", "direction": []}],
        [{"property": "id", "direction": "asc"}] * 4,
    ]:
        error(search({"sort": sort}), 422, "QUERY_OPERATOR_TYPE")
    assert ids(
        {
            "filter": {
                "all": [
                    {"property": "units", "op": "eq", "value": 2},
                    {
                        "any": [
                            {"property": "id", "op": "eq", "value": 1},
                            {"property": "id", "op": "eq", "value": 3},
                        ]
                    },
                ]
            }
        }
    ) == [1]
    condition = {"property": "id", "op": "eq", "value": 1}
    for _ in range(5):
        condition = {"all": [condition]}
    error(search({"filter": condition}), 422, "QUERY_COMPLEXITY")
    query = {"sort": [{"property": "name", "direction": "asc"}], "pageSize": 1}
    items, cursor = [], None
    while True:
        page = success(search({**query, **({"cursor": cursor} if cursor else {})}))
        assert page["total"] == 3
        items.extend(item["primaryKey"] for item in page["items"])
        cursor = page["nextCursor"]
        if not cursor:
            break
    assert items == [1, 2, 3]
    page = success(search(query))
    error(search({**query, "cursor": page["nextCursor"], "select": ["id"]}), 422, "CURSOR_INVALID")
    change_source(store, "sample_records", "set-value", column="name", value="新示意名称")
    error(search({**query, "cursor": page["nextCursor"]}), 409, "CURSOR_STALE")
    error(search(query), 409, "BINDING_STALE")
    recheck(profile, binding)
    assert success(search(query))["total"] == 3
    error(profile.req("GET", "/objects/SampleRecord/01"), 422, "QUERY_VALUE_TYPE")
    error(profile.req("GET", "/objects/SampleRecord/9007199254740992"), 422, "QUERY_VALUE_TYPE")
    error(profile.req("GET", "/objects/SampleRecord/99"), 404, "OBJECT_NOT_FOUND")
    for payload, code in [
        ({"sql": "DROP TABLE asset_rows"}, "SCHEMA_INVALID"),
        ({"filter": {"property": "id", "op": "regex", "value": ".*"}}, "QUERY_OPERATOR_TYPE"),
        (
            {"filter": {"property": "id); DROP TABLE asset_rows;--", "op": "eq", "value": 1}},
            "QUERY_OPERATOR_TYPE",
        ),
    ]:
        error(search(payload), 422, code)
    assert ids({"filter": {"property": "name", "op": "eq", "value": "' OR 1=1;--"}}) == []
    assert success(search({}))["total"] == 3


def test_http_scope_ceiling_updates_revocation_and_machine_gate(live):
    profile, store, definitions, bindings, scope, _, _ = prepare(live)
    narrow = deepcopy(scope)
    narrow.update(
        objectTypes=["LoanRecord"], linkTypes=[], properties={"LoanRecord": ["id", "name"]}
    )
    profile.publish({"base_version": 2, "summary": "限制范围", "operations": [replace_op(narrow)]})
    token = success(
        profile.req(
            "POST",
            "/tokens",
            json={
                "role": "consumer",
                "operations": ["metadata:read", "instances:read"],
                "scopeRid": scope["rid"],
            },
        ),
        201,
    )
    page = success(
        consume(profile, token, "POST", "/objects/LoanRecord/search", json={"pageSize": 1})
    )
    assert set(page["items"][0]["properties"]) == {"id", "name"}
    assert page["items"][0]["links"] == []
    error(
        consume(profile, token, "GET", "/metadata/object-types/LibraryBranch"),
        404,
        "RESOURCE_NOT_FOUND",
    )
    error(
        consume(profile, token, "POST", "/objects/LibraryBranch/search", json={}),
        404,
        "RESOURCE_NOT_FOUND",
    )
    error(
        consume(profile, token, "GET", "/objects/LoanRecord/LN-100/links/branch"),
        404,
        "RESOURCE_NOT_FOUND",
    )
    narrow_current = next(
        d for d in success(profile.req("GET", "/scopes"))["items"] if d["rid"] == scope["rid"]
    )
    expanded = {**scope, "version": narrow_current["version"]}
    profile.publish(
        {"base_version": 3, "summary": "扩大范围", "operations": [replace_op(expanded)]}
    )
    assert set(
        success(consume(profile, token, "GET", "/objects/LoanRecord/LN-100"))["properties"]
    ) == {"id", "name"}
    error(
        consume(profile, token, "POST", "/objects/LibraryBranch/search", json={}),
        404,
        "RESOURCE_NOT_FOUND",
    )
    error(
        consume(
            profile,
            token,
            "POST",
            "/objects/LoanRecord/search",
            json={"pageSize": 1, "cursor": page["nextCursor"]},
        ),
        409,
        "CURSOR_STALE",
    )
    fresh = success(
        profile.req(
            "POST",
            "/tokens",
            json={
                "role": "consumer",
                "operations": ["metadata:read", "instances:read"],
                "scopeRid": scope["rid"],
            },
        ),
        201,
    )
    assert (
        success(consume(profile, fresh, "POST", "/objects/LibraryBranch/search", json={}))["total"]
        == 2
    )
    shrink = {**narrow, "version": 3, "properties": {"LoanRecord": ["id"]}}
    profile.publish({"base_version": 4, "summary": "收缩范围", "operations": [replace_op(shrink)]})
    assert success(consume(profile, fresh, "GET", "/objects/LoanRecord/LN-100"))["properties"] == {
        "id": "LN-100"
    }
    restored = {**scope, "version": 4}
    profile.publish(
        {
            "base_version": 5,
            "summary": "以新提案恢复先前范围内容",
            "operations": [replace_op(restored)],
        }
    )
    assert set(
        success(consume(profile, token, "GET", "/objects/LoanRecord/LN-100"))["properties"]
    ) == {"id", "name"}
    error(
        consume(profile, token, "POST", "/objects/LibraryBranch/search", json={}),
        404,
        "RESOURCE_NOT_FOUND",
    )
    rotation = success(consume(profile, token, "POST", "/tokens/rotate", json={}))
    error(consume(profile, token, "GET", "/whoami"), 401, "TOKEN_INVALID")
    error(
        consume(profile, rotation, "POST", "/objects/LibraryBranch/search", json={}),
        404,
        "RESOURCE_NOT_FOUND",
    )
    success(profile.req("DELETE", "/tokens/" + rotation["tokenId"]))
    error(consume(profile, rotation, "GET", "/objects/LoanRecord/LN-100"), 401, "TOKEN_INVALID")
    for op in ["assets:read", "models:propose", "models:approve", "models:merge", "tokens:manage"]:
        error(
            profile.req(
                "POST",
                "/tokens",
                json={"role": "consumer", "operations": [op], "scopeRid": scope["rid"]},
            ),
            403,
            "OPERATION_FORBIDDEN",
        )
    error(
        profile.req("POST", "/tokens", json={"role": "consumer", "operations": ["instances:read"]}),
        422,
        "SCOPE_REQUIRED",
    )
    machine = success(
        profile.req(
            "POST", "/tokens", json={"role": "modelerMcp", "operations": ["models:propose"]}
        ),
        201,
    )
    forged_scope = consumer_scope(definitions, name="ForgedScope")
    error(
        consume(profile, machine, "POST", "/changesets", json=draft([forged_scope], 6)),
        403,
        "OPERATION_FORBIDDEN",
    )
    with store.read() as db:
        ceilings = db.execute(
            "SELECT ceiling_json FROM token_scopes WHERE token_id=?", (rotation["tokenId"],)
        ).fetchone()
        assert json.loads(ceilings[0])["objectTypes"] == ["LoanRecord"]


def test_http_association_bidirectional_quantity_and_cursor(live, tmp_path):
    profile = live.archive()
    definitions, bindings = library_bindings()
    shelf = object_doc("Shelf")
    item = object_doc("ShelfEntry")
    item["properties"].extend(
        [property_doc("shelfId", "ShelfEntry"), property_doc("quantity", "ShelfEntry")]
    )
    item["properties"][-1]["dataType"]["base"] = "decimal"
    relation = link_doc("LoanShelves", "LoanRecord", "Shelf", "shelves", "loans")
    relation["sourceToTarget"]["cardinality"] = "MANY"
    detail_link = link_doc("ShelfEntries", "Shelf", "ShelfEntry", "items", "shelf")
    detail_link["sourceToTarget"]["cardinality"] = "MANY"
    detail_link["targetToSource"]["cardinality"] = "ONE"
    definitions += [shelf, item, relation, detail_link]
    association = {
        **common("binding", "BindLoanShelves"),
        "bindingKind": "link",
        "target": "LoanShelves",
        "enabled": True,
        "readMode": "virtual",
        "mode": "associationTable",
        "assetId": "shelf_loan_links",
        "sourceColumn": "loan_id",
        "targetColumn": "shelf_id",
        "expectedSchemaVersion": 1,
    }
    bindings += [
        object_map("Shelf", "shelves", {"id": "id", "name": "name"}),
        object_map(
            "ShelfEntry",
            "shelf_entries",
            {"id": "id", "name": "name", "shelfId": "shelf_id", "quantity": "quantity"},
        ),
        association,
        foreign_map("ShelfEntries", "ShelfEntry", "shelfId"),
    ]
    store = live.manager.open(profile.name)
    load_assets(store)
    profile.publish(draft(definitions + bindings + [consumer_scope(definitions)]))
    page = success(profile.req("GET", "/objects/LoanRecord/LN-100/links/shelves"))
    assert page["items"][0]["primaryKey"] == "SH-100"
    reverse = success(profile.req("GET", "/objects/Shelf/SH-100/links/loans"))
    assert reverse["items"][0]["primaryKey"] == "LN-100"
    quantities = success(profile.req("GET", "/objects/Shelf/SH-100/links/items"))
    assert quantities["items"][0]["objectType"] == "ShelfEntry"
    assert quantities["items"][0]["properties"]["quantity"] == "80"
    with readonly_assets(store) as db:
        table = read_catalog(db)["tables"]["shelf_loan_links"]
        assert "quantity" not in table["rows"][0]
    extra = {**table["rows"][0], "id": "REL-NEW", "name": "示意新增关系", "shelf_id": "SH-200"}
    change_source(store, "shelf_loan_links", "append-row", value=extra)
    error(profile.req("GET", "/objects/LoanRecord/LN-100/links/shelves"), 409, "BINDING_STALE")
    assert recheck(profile, association)["state"] == "healthy"
    first = success(profile.req("GET", "/objects/LoanRecord/LN-100/links/shelves?pageSize=1"))
    assert first["total"] == 2 and first["nextCursor"]
    search = success(profile.req("POST", "/objects/LoanRecord/search", json={"pageSize": 1}))
    change_source(store, "shelf_loan_links", "delete-row", row=2)
    error(
        profile.req(
            "GET",
            "/objects/LoanRecord/LN-100/links/shelves",
            params={"pageSize": 1, "cursor": first["nextCursor"]},
        ),
        409,
        "CURSOR_STALE",
    )
    continued = success(
        profile.req(
            "POST",
            "/objects/LoanRecord/search",
            json={"pageSize": 1, "cursor": search["nextCursor"]},
        )
    )
    assert continued["total"] == 2 and continued["nextCursor"] is None
    assert [item["primaryKey"] for item in continued["items"]] == ["LN-200"]
    recheck(profile, association)
    change_source(store, "shelf_loan_links", "duplicate-key", column="loan_id")
    invalid = recheck(profile, association)
    assert invalid["state"] == "invalid" and any(
        f["ruleId"] == "PAIR_UNIQUE" for f in invalid["findings"]
    )
    error(profile.req("GET", "/objects/LoanRecord/LN-100/links/shelves"), 409, "BINDING_INVALID")
    change_source(store, "shelf_loan_links", "reset-table")
    recheck(profile, association)
    change_source(store, "shelf_loan_links", "dangling-key", column="shelf_id", value="missing")
    assert any(
        f["ruleId"] == "LINK_REFERENCE_COVERAGE" for f in recheck(profile, association)["findings"]
    )
    change_source(store, "shelf_loan_links", "clear-table")
    assert recheck(profile, association)["state"] == "empty"
    assert success(profile.req("GET", "/objects/LoanRecord/LN-100/links/shelves"))["total"] == 0


def test_http_yaml_binding_scope_import_still_requires_review(live):
    profile, _, definitions, bindings, scope, _, _ = prepare(live)
    exported = success(profile.req("GET", "/exports"))
    payload = loads(exported["yaml"])
    assert len(payload["bindings"]) == 5 and len(payload["scopes"]) == 1
    copy = live.archive("copy")
    load_assets(live.manager.open(copy.name))
    imported = success(
        copy.req("POST", "/imports", json={"base_version": 0, "yaml": exported["yaml"]}), 201
    )
    assert imported["changeSet"]["source"] == "import"
    assert success(copy.req("GET", "/metadata/resources"))["total"] == 0
    error(copy.req("POST", "/objects/LoanRecord/search", json={}), 404, "RESOURCE_NOT_FOUND")
    cs = imported["changeSet"]
    proposal, report = copy.approve(cs)
    success(
        copy.req(
            "POST",
            f"/proposals/{proposal['id']}/merge",
            role="reviewer",
            json={"base_version": 0, "digest": report["digest"]},
        )
    )
    assert success(copy.req("POST", "/objects/LoanRecord/search", json={}))["total"] == 2
    assert success(copy.req("GET", "/scopes"))["items"][0]["rid"] == scope["rid"]
    assert success(copy.req("GET", "/bindings"))["total"] == len(bindings)
    payload = loads(success(copy.req("GET", "/exports"))["yaml"])
    for invalid in [
        {**payload, "bindings": [{**payload["bindings"][0], "sql": "SELECT anything"}]},
        {**payload, "scopes": [{**payload["scopes"][0], "operations": ["models:merge"]}]},
    ]:
        response = copy.req("POST", "/imports", json={"base_version": 1, "yaml": dumps(invalid)})
        if "sql" in invalid["bindings"][0]:
            error(response, 422, "SCHEMA_INVALID")
        else:
            # Import never grants authority; semantic checks still happen at validate.
            generated = success(response, 201)["changeSet"]
            error(
                copy.req(
                    "POST",
                    f"/changesets/{generated['id']}/validate",
                    json={"base_version": 1, "revision": generated["revision"]},
                ),
                422,
                "VALIDATION_FAILED",
            )


def test_http_group_and_owner_do_not_grant_consumer_types(live):
    profile, _, definitions, _, scope, _, _ = prepare(live)
    narrow = {
        **scope,
        "objectTypes": ["LoanRecord"],
        "linkTypes": [],
        "properties": {"LoanRecord": ["id", "name"]},
    }
    profile.publish(
        {"base_version": 2, "summary": "显式限制消费范围", "operations": [replace_op(narrow)]}
    )
    grant = success(
        profile.req(
            "POST",
            "/tokens",
            json={
                "role": "consumer",
                "operations": ["metadata:read", "instances:read"],
                "scopeRid": scope["rid"],
            },
        ),
        201,
    )
    group = {
        **common("typeGroup", "NewGroup"),
        "members": [d["apiName"] for d in definitions if d["kind"] == "objectType"],
        "color": "#607d8b",
        "displayOrder": 1,
    }
    branch = next(d for d in definitions if d["apiName"] == "LibraryBranch")
    branch["owner"] = "new-owner"
    from tests.fixtures.definitions import create_op

    profile.publish(
        {
            "base_version": 3,
            "summary": "改组与负责人",
            "operations": [create_op(group), replace_op(branch)],
        }
    )
    listing = success(consume(profile, grant, "GET", "/metadata/resources"))
    assert [d["apiName"] for d in listing["items"]] == ["LoanRecord"]
    error(
        consume(profile, grant, "POST", "/objects/LibraryBranch/search", json={}),
        404,
        "RESOURCE_NOT_FOUND",
    )
    assert success(consume(profile, grant, "GET", "/objects/LoanRecord/LN-100"))[
        "properties"
    ].keys() == {"id", "name"}


def test_http_encoded_string_primary_key_keeps_one_url_segment(live):
    profile, store, _, _, _, token, _ = prepare(live)
    for key in ["示意/links/branch", "literal%2Fid", "x' OR 1=1;--/part"]:
        change_source(store, "loan_records", "set-value", column="id", value=key)
        success(profile.req("POST", "/checks", json={}))
        path = "/objects/LoanRecord/" + quote(key, safe="")
        row = success(consume(profile, token, "GET", path))
        assert row["primaryKey"] == key
        reference = row["objectRef"]
        assert reference["primaryKey"] == key and reference["objectType"] == "LoanRecord"
        url = urlsplit(reference["href"])
        assert url.path == f"/p/{profile.name}/objects"
        assert not (url.scheme or url.netloc or url.fragment)
        assert parse_qs(url.query) == {"type": ["LoanRecord"], "pk": [key], "view": ["full"]}
        assert (
            success(consume(profile, token, "GET", path + "/links/branch"))["items"][0][
                "primaryKey"
            ]
            == "BR-A"
        )
        assert len(success(consume(profile, token, "GET", path + "/neighbors"))["nodes"]) == 3


def test_http_array_property_named_aliases_preserves_order_and_duplicates(live):
    profile = live.archive()
    obj, binding, catalog = typed_catalog()
    prop = next(p for p in obj["properties"] if p["apiName"] == "tags")
    prop["apiName"] = "aliases"
    binding["propertyMappings"].pop("tags")
    binding["propertyMappings"]["aliases"] = "aliases"
    table = catalog["tables"][0]
    next(c for c in table["columns"] if c["name"] == "tags")["name"] = "aliases"
    for row in table["rows"]:
        row["aliases"] = row.pop("tags")
    table["rows"][0]["aliases"] = ["a", "a", "b"]
    load_assets(live.manager.open(profile.name), catalog)
    profile.publish(draft([obj, binding]))
    result = success(profile.req("GET", "/objects/SampleRecord/3"))
    assert result["properties"]["aliases"] == ["a", "a", "b"]
    response = success(
        profile.req(
            "POST",
            "/objects/SampleRecord/search",
            json={
                "filter": {"property": "aliases", "op": "eq", "value": ["a", "a", "b"]},
            },
        )
    )
    assert [item["primaryKey"] for item in response["items"]] == [3]
