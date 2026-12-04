"""验证HTTP 接口在临时档案中的行为。"""

from server.kernel import AuthContext
from server.kernel.objects.object_edits import ObjectEditService
from tests.fixtures.bindings import consumer_scope, foreign_map, library_bindings, typed_catalog
from tests.fixtures.catalog import library_catalog, load_assets
from tests.fixtures.definitions import draft, link_doc
from tests.fixtures.http_host import error, success
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.objects.test_object_property_edits import patch


def test_aggregate_uses_full_effective_selected_set(live):
    profile = live.archive()
    store = live.manager.open(profile.name)
    obj, binding, catalog = typed_catalog()
    obj["editsEnabled"] = True
    next(prop for prop in obj["properties"] if prop["apiName"] == "amount")["required"] = False
    table = catalog["tables"][0]
    next(column for column in table["columns"] if column["name"] == "amount")["nullable"] = True
    later, first, second = table["rows"]
    later.update(name="尚未匹配", optional="借阅", amount="123456789012345678901234567890.1")
    first.update(optional="借阅", amount="0.2", score=1e308)
    second.update(optional="借阅", amount="0.20", score=1e308)
    table["rows"] += [
        {**first, "id": 4, "optional": "", "amount": "0"},
        {**first, "id": 5, "optional": None, "amount": "5"},
        {**first, "id": 6, "amount": None},
    ]
    scope = consumer_scope([obj])
    scope["properties"]["SampleRecord"] = ["id", "name"]
    load_assets(store, catalog)
    profile.publish(draft([obj, binding, scope]))
    path = "/objects/SampleRecord/aggregate"
    condition = {"property": "name", "op": "eq", "value": "同名"}
    query = {
        "filter": condition,
        "groupBy": ["optional"],
        "metrics": [
            {"op": "count"},
            {"op": "sum", "property": "amount"},
            {"op": "countDistinct", "property": "amount"},
        ],
    }

    def aggregate(payload):
        return success(profile.req("POST", path, json=payload))

    page = success(
        profile.req(
            "POST", "/objects/SampleRecord/search", json={"filter": condition, "pageSize": 1}
        )
    )
    original = aggregate(query)
    assert len(page["items"]) == 1 and page["total"] == original["matchedCount"] == 5
    assert (
        page["readContext"]["dependencyFingerprint"]
        == original["readContext"]["dependencyFingerprint"]
    )
    assert original["excludedNullCount"] == 1
    assert original["groups"] == [
        {"key": [""], "objectCount": 1, "values": [1, "0", 1]},
        {"key": ["借阅"], "objectCount": 3, "values": [3, "0.4", 1]},
    ]

    editor, ctx = ObjectEditService(store), AuthContext(profile.operator)
    editor.apply_patches(
        ctx,
        [patch(editor, ctx, "SampleRecord", 3, {"name": "同名"})],
        idempotency_key="aggregate-edited-into-filter",
    )
    updated = aggregate(query)
    assert updated["matchedCount"] == 6
    assert updated["groups"][1]["values"] == [4, "123456789012345678901234567890.5", 2]
    assert (
        updated["readContext"]["dependencyFingerprint"]
        != original["readContext"]["dependencyFingerprint"]
    )

    measures = {
        "metrics": [
            {"op": "countValues", "property": "amount"},
            {"op": "avg", "property": "amount"},
        ]
    }
    no_rows = aggregate({**measures, "filter": {"property": "id", "op": "eq", "value": 99}})
    assert no_rows["matchedCount"] == 0
    assert no_rows["groups"] == [{"key": [], "objectCount": 0, "values": [0, None]}]
    assert no_rows["metrics"][1]["precision"] == 34
    assert no_rows["metrics"][1]["rounding"] == "halfEven"
    average = aggregate(
        {
            **measures,
            "filter": {"property": "id", "op": "in", "value": [1, 2, 4]},
        }
    )
    assert average["groups"][0]["values"] == [3, "0.1333333333333333333333333333333333"]
    error(profile.req("POST", path, json={**query, "groupLimit": 1}), 422, "QUERY_BUDGET_EXCEEDED")
    error(
        profile.req(
            "POST",
            path,
            json={
                "metrics": [{"op": "sum", "property": "score"}],
            },
        ),
        422,
        "QUERY_VALUE_TYPE",
    )
    error(profile.req("POST", path, json={"metrics": [{"op": "median"}]}), 422, "SCHEMA_INVALID")

    token = success(
        profile.req(
            "POST",
            "/tokens",
            json={
                "role": "consumer",
                "scopeRid": scope["rid"],
                "operations": ["instances:read"],
            },
        ),
        201,
    )
    error(consume(profile, token, "POST", path, json=query), 422, "QUERY_SELECT_FIELDS")
    error(
        consume(
            profile,
            token,
            "POST",
            path,
            json={
                "metrics": [{"op": "sum", "property": "amount"}],
            },
        ),
        422,
        "QUERY_SELECT_FIELDS",
    )
    counted = success(
        consume(
            profile,
            token,
            "POST",
            path,
            json={
                "filter": {"property": "optional", "op": "isNull"},
                "metrics": [{"op": "count"}],
            },
        )
    )
    assert counted["groups"] == [{"key": [], "objectCount": 1, "values": [1]}]
    assert "bindingVersions" not in counted["readContext"]


def test_two_hop_grouping_uses_visible_targets_and_same_snapshot_evidence(live):
    profile = live.archive()
    docs, bindings = library_bindings()
    books = next(d for d in docs if d["apiName"] == "BookItem")
    loans = next(d for d in docs if d["apiName"] == "LoanRecord")
    next(p for p in books["properties"] if p["apiName"] == "updatedAt")["semanticRole"] = (
        "knowledgeTime"
    )
    next(p for p in loans["properties"] if p["apiName"] == "code")["semanticRole"] = (
        "sourceRecordId"
    )
    docs.append(link_doc("HomeBranch", "BookItem", "LibraryBranch", "home", "holdings"))
    bindings.append(foreign_map("HomeBranch", "BookItem", "code"))
    catalog = library_catalog()
    tables = {t["assetId"]: t for t in catalog["tables"]}
    for book in tables["books"]["rows"]:
        book["code"] = "BR-A"
    tables["books"]["rows"][1]["updated_at"] = "2026-10-21T03:28:00Z"
    for loan in tables["loan_records"]["rows"]:
        loan["code"] = "登记-" + loan["id"]
    load_assets(live.manager.open(profile.name), catalog)
    limited = consumer_scope(docs)
    limited["linkTypes"].remove("HomeBranch")
    profile.publish(draft([*docs, *bindings, limited]))
    path = "/objects/LoanRecord/aggregate"
    query = {
        "groupBy": [{"via": ["book", "home"], "property": "name"}],
        "metrics": [{"op": "sum", "property": "pagesRead"}],
        "evidence": {"sample": 1},
    }
    before = success(profile.req("POST", path, json={**query, "knownAt": "2026-10-21T03:27:00Z"}))
    assert before["excludedNullCount"] == 1 and before["groups"][0]["values"] == ["100"]
    assert before["groups"][0]["sampleComplete"]
    after = success(profile.req("POST", path, json={**query, "knownAt": "2026-10-21T03:28:00Z"}))
    assert after["groupBy"] == [{"property": "book.home.name", "valueType": "string"}]
    assert after["matchedCount"] == 2 and after["excludedNullCount"] == 0
    assert after["groups"] == [
        {
            "key": ["分馆甲"],
            "objectCount": 2,
            "values": ["300"],
            "sample": ["LN-100"],
            "sampleComplete": False,
            "sampleSources": [
                {"primaryKey": "LN-100", "system": "LoanRecord", "recordId": "登记-LN-100"}
            ],
        }
    ]
    token = success(
        profile.req(
            "POST",
            "/tokens",
            json={"role": "consumer", "scopeRid": limited["rid"], "operations": ["instances:read"]},
        ),
        201,
    )
    # The previous query shape needs a directory of members and one filtered total per member.
    branches = success(profile.req("POST", "/objects/LibraryBranch/search", json={}))["items"]
    totals = []
    for branch in branches:
        leaf = {"property": "id", "op": "eq", "value": branch["primaryKey"]}
        for side in ("home", "book"):
            leaf = {"related": {"side": side, "quantifier": "any", "filter": leaf}}
        result = success(
            profile.req(
                "POST",
                path,
                json={
                    "knownAt": "2026-10-21T03:28:00Z",
                    "filter": leaf,
                    "metrics": query["metrics"],
                },
            )
        )
        totals.append(result["groups"][0]["values"][0])
    assert len(branches) == 2 and [v for v in totals if v is not None] == ["300"]
    error(consume(profile, token, "POST", path, json=query), 404, "RESOURCE_NOT_FOUND")
    error(
        profile.req(
            "POST",
            "/objects/BookItem/aggregate",
            json={
                "metrics": [{"op": "count"}],
                "groupBy": [{"via": ["loans"], "property": "name"}],
            },
        ),
        422,
        "QUERY_OPERATOR_TYPE",
    )
