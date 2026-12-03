"""验证HTTP 接口在临时档案中的行为。"""

from server.kernel import AuthContext
from server.kernel.objects.object_edits import ObjectEditService
from tests.fixtures.bindings import consumer_scope, typed_catalog
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import draft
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
