"""验证HTTP 接口在临时档案中的行为。"""

import json
import shutil

import duckdb

from tests.fixtures.bindings import foreign_map, object_map
from tests.fixtures.definitions import draft, link_doc, object_doc, property_doc
from tests.fixtures.http_host import error, success


def test_http_warehouse_directory_isolates_bad_tables_and_preserves_query_semantics(live, tmp_path):
    profile = live.archive()
    path = tmp_path / "A.duckdb"
    with duckdb.connect(str(path)) as db:
        db.execute("CREATE TABLE items (id VARCHAR, name VARCHAR, x FLOAT)")
        db.execute("INSERT INTO items VALUES ('one','first',16777216),('two','second',16777218)")
        db.execute(
            "CREATE TABLE children AS SELECT 'child' AS id, 'child' AS name, 'one' AS parent_id"
        )
        db.execute("CREATE TABLE unbound_table AS SELECT 1 AS id")
        db.execute('CREATE TABLE "Ａ" AS SELECT 1 AS id')
        db.execute('CREATE TABLE "A" AS SELECT 1 AS id')
    source = success(
        profile.req("POST", "/sources", json={"displayName": "独立边界数仓", "path": str(path)}),
        201,
    )
    assets = success(profile.req("GET", "/assets"))["items"]
    external = [a for a in assets if a.get("sourceId")]
    assert len({a["assetId"] for a in external}) == 5
    unsupported = [a for a in external if a["availability"]["state"] == "unavailable"]
    assert (
        len(unsupported) == 1
        and unsupported[0]["availability"]["code"] == "SOURCE_IDENTIFIER_UNSUPPORTED"
    )
    assert all(a["dataVersion"] is None and a["dataHash"] is None for a in external)
    tables = {
        a["locator"]["table"]: a for a in external if a["availability"]["state"] == "available"
    }
    root = object_doc("PrecisionItem")
    root["properties"].append(property_doc("x", "PrecisionItem"))
    root["properties"][-1]["dataType"]["base"] = "double"
    child = object_doc("PrecisionChild")
    child["properties"].append(property_doc("parentId", "PrecisionChild"))
    relation = link_doc(
        "PrecisionChildren", "PrecisionItem", "PrecisionChild", "children", "parent"
    )
    relation["sourceToTarget"]["cardinality"] = "MANY"
    relation["targetToSource"]["cardinality"] = "ONE"
    root_binding = object_map(
        "PrecisionItem", tables["items"]["assetId"], {"id": "id", "name": "name", "x": "x"}
    )
    child_binding = object_map(
        "PrecisionChild",
        tables["children"]["assetId"],
        {"id": "id", "name": "name", "parentId": "parent_id"},
    )
    profile.publish(
        draft(
            [
                root,
                child,
                relation,
                root_binding,
                child_binding,
                foreign_map("PrecisionChildren", "PrecisionChild", "parentId"),
            ]
        )
    )
    query = "/objects/PrecisionItem/search"
    for operation, expected in (("eq", 0), ("lt", 1), ("in", 0)):
        value = [16777217] if operation == "in" else 16777217
        result = success(
            profile.req(
                "POST", query, json={"filter": {"property": "x", "op": operation, "value": value}}
            )
        )
        assert result["total"] == expected

    # A full-width path must not silently select the different ASCII-named file.
    alternate = path.with_name("Ａ.duckdb")
    shutil.copyfile(path, alternate)
    error(
        profile.req(
            "POST", "/sources", json={"displayName": "不可改名寻址", "path": str(alternate)}
        ),
        422,
        "SOURCE_PATH_INVALID",
    )
    error(
        profile.req(
            "POST", "/sources", json={"displayName": "不可改键寻址", "ｐａｔｈ": str(path)}
        ),
        422,
        "SOURCE_PATH_INVALID",
    )

    page = success(profile.req("POST", query, json={"pageSize": 1}))
    with duckdb.connect(str(path)) as db:
        db.execute("DROP TABLE unbound_table")
        db.execute("DROP TABLE children")
    updated = success(profile.req("POST", f"/sources/{source['sourceId']}/refresh", json={}))
    assert updated["tableCount"] == 3
    assets = success(profile.req("GET", "/assets"))["items"]
    disappeared = next(a for a in assets if a["assetId"] == tables["children"]["assetId"])
    assert disappeared["availability"]["code"] == "SOURCE_TABLE_MISSING"
    assert (
        success(profile.req("POST", query, json={"pageSize": 1, "cursor": page["nextCursor"]}))[
            "items"
        ][0]["primaryKey"]
        == "two"
    )
    health = success(profile.req("GET", "/bindings"))["items"]
    assert (
        next(b for b in health if b["rid"] == root_binding["rid"])["health"]["state"] == "healthy"
    )
    assert success(profile.req("POST", f"/bindings/{root_binding['rid']}/checks", json={}))["valid"]
    error(
        profile.req("GET", "/objects/PrecisionItem/one/links/children"), 409, "SOURCE_TABLE_MISSING"
    )
    neighbors = success(
        profile.req("GET", "/objects/PrecisionItem/one/neighbors", params={"depth": 1})
    )
    assert len(neighbors["nodes"]) == 1 and len(neighbors["skippedSides"]) == 1

    with duckdb.connect(str(path)) as db:
        db.execute("UPDATE items SET name='Ｋ' WHERE id='one'")
    assert success(profile.req("POST", f"/bindings/{root_binding['rid']}/checks", json={}))["valid"]
    for spelling in ("K", "Ｋ"):
        matched = success(
            profile.req(
                "POST", query, json={"filter": {"property": "name", "op": "eq", "value": spelling}}
            )
        )
        assert matched["total"] == 1 and matched["items"][0]["properties"]["name"] == "Ｋ"
    page = success(profile.req("POST", query, json={"pageSize": 1}))
    with duckdb.connect(str(path)) as db:
        db.execute("UPDATE items SET name='K' WHERE id='one'")
    error(
        profile.req("POST", query, json={"pageSize": 1, "cursor": page["nextCursor"]}),
        409,
        "CURSOR_STALE",
    )

    with duckdb.connect(str(path)) as db:
        db.execute(
            "CREATE VIEW expensive AS SELECT sum(sin(i)) AS total FROM range(10000000000) t(i)"
        )
    success(profile.req("POST", f"/sources/{source['sourceId']}/refresh", json={}))
    asset = next(
        a
        for a in success(profile.req("GET", "/assets"))["items"]
        if a.get("locator", {}).get("table") == "expensive"
    )
    failure = error(
        profile.req("GET", f"/assets/{asset['assetId']}/preview"), 409, "SOURCE_QUERY_BUDGET"
    )
    assert str(path) not in json.dumps(failure)
    assert failure["recovery"] == {"action": "reduce_source", "retryable": False}
