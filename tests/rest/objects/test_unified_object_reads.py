"""验证HTTP 接口在临时档案中的行为。"""

from copy import deepcopy

from tests.fixtures.catalog import change_source
from tests.fixtures.definitions import draft, object_doc, replace_op
from tests.fixtures.http_host import error, success
from tests.rest.binding.test_binding_workflows import consume, prepare, recheck


def test_single_type_read_context_ignores_unrelated_data_and_tracks_definition_and_binding(live):
    profile, store, definitions, bindings, _, token, _ = prepare(live)
    search_path = "/objects/LoanRecord/search"
    detail_path = "/objects/LoanRecord/LN-200"
    query = {
        "filter": {"property": "pagesRead", "op": "gte", "value": "100"},
        "sort": [{"property": "pagesRead", "direction": "desc"}],
        "select": ["id", "name", "pagesRead"],
        "pageSize": 1,
    }

    def search(**overrides):
        return consume(profile, token, "POST", search_path, json={**query, **overrides})

    asset_bytes = store.assets_path.read_bytes()
    first_response = search()
    first = success(first_response)
    row = first["items"][0]
    assert first["total"] == 2 and row["primaryKey"] == "LN-200" and first["nextCursor"]
    detail = success(
        consume(profile, token, "GET", detail_path, params={"select": "id,name,pagesRead"})
    )
    detail_context = detail.pop("readContext")
    assert row == detail
    assert first["readContext"] == detail_context
    assert first_response.json()["readContext"] == detail_context
    assert first["readContext"]["ontologyVersion"] == 2
    assert first["readContext"]["asOfBasis"] == "catalog"
    assert first["readContext"]["consistency"] == {
        "scope": "request",
        "dependencyCheck": "verified",
        "upstream": "unknown",
        "replayable": False,
    }
    assert len(first["readContext"]["assets"]) == 1
    assert set(first["readContext"]["assets"][0]) == {"dependency"}
    assert "bindingVersions" not in first["readContext"]

    order_binding = next(b for b in bindings if b["target"] == "LoanRecord")
    operator_context = success(profile.req("GET", detail_path))["readContext"]
    assert [asset["assetId"] for asset in operator_context["assets"]] == ["loan_records"]
    assert set(operator_context["bindingVersions"]) == {order_binding["rid"]}
    assert store.assets_path.read_bytes() == asset_bytes

    profile.publish(draft([object_doc("UnrelatedRecord")], 2))
    # A visible link side names BookItem, but a search never traverses it.
    change_source(store, "books", "set-value", column="name", value="其他对象变更（示意）")
    second = success(search(cursor=first["nextCursor"]))
    assert second["total"] == 2 and second["nextCursor"] is None
    assert [item["primaryKey"] for item in second["items"]] == ["LN-100"]
    assert second["readContext"]["ontologyVersion"] == 3
    assert (
        first["readContext"]["dependencyFingerprint"]
        == second["readContext"]["dependencyFingerprint"]
    )

    order = next(doc for doc in definitions if doc["apiName"] == "LoanRecord")
    profile.publish(
        {
            "base_version": 3,
            "summary": "更新当前对象定义",
            "operations": [replace_op({**order, "description": "借阅记录定义已修订（示意）"})],
        }
    )
    error(search(cursor=first["nextCursor"]), 409, "CURSOR_STALE")
    recheck(profile, order_binding)
    latest = success(search())
    mapping = {**order_binding["propertyMappings"], "code": "status"}
    profile.publish(
        {
            "base_version": 4,
            "summary": "更新当前对象属性挂接",
            "operations": [replace_op({**order_binding, "propertyMappings": mapping})],
        }
    )
    error(search(cursor=latest["nextCursor"]), 409, "CURSOR_STALE")
    assert success(consume(profile, token, "GET", detail_path))["properties"]["code"] == "open"


def test_object_cursor_binds_real_grant_and_responds_to_scope_shrink_and_revocation(live):
    profile, _, _, _, scope, grant, _ = prepare(live)
    another_grant = success(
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
    path = "/objects/LoanRecord/search"

    def search(token, **query):
        return consume(profile, token, "POST", path, json={"pageSize": 1, **query})

    first = success(search(grant))
    another = success(search(another_grant))
    assert first["readContext"]["scopeFingerprint"] == another["readContext"]["scopeFingerprint"]
    assert (
        first["readContext"]["dependencyFingerprint"]
        != another["readContext"]["dependencyFingerprint"]
    )
    error(search(another_grant, cursor=first["nextCursor"]), 422, "CURSOR_INVALID")

    narrowed = deepcopy(scope)
    narrowed["properties"]["LoanRecord"] = ["id"]
    profile.publish(
        {
            "base_version": 2,
            "summary": "收窄当前消费字段",
            "operations": [replace_op(narrowed)],
        }
    )
    stale = error(search(grant, cursor=first["nextCursor"]), 409, "CURSOR_STALE")
    assert stale["recovery"] == {"action": "restart_pagination", "retryable": False}
    fresh = success(search(grant))
    assert fresh["items"][0]["properties"] == {"id": "LN-100"}
    assert fresh["items"][0]["title"] == "LN-100"
    assert fresh["nextCursor"]
    success(profile.req("DELETE", "/tokens/" + grant["tokenId"]))
    revoked = error(search(grant, cursor=fresh["nextCursor"]), 401, "TOKEN_INVALID")
    assert revoked["recovery"] == {"action": "reauthenticate", "retryable": False}
