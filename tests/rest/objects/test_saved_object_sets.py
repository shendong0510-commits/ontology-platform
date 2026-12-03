"""验证HTTP 接口在临时档案中的行为。"""

from copy import deepcopy

from tests.fixtures.associations import examples
from tests.fixtures.bindings import consumer_scope
from tests.fixtures.definitions import draft, replace_op
from tests.fixtures.http_host import error, success
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.objects.test_object_property_edits import patch
from tests.rest.objects.test_relation_edits import keys, prepared
from tests.rest.objects.test_relation_filters import equals, relation


def test_saved_set_reopens_current_objects_and_checks_private_dependencies(live):
    profile, store, editor, ctx = prepared(live)
    scope = consumer_scope(examples()["associationDefinitions"])
    profile.publish(draft([scope], 1))

    def grant():
        return success(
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

    owner, stranger = grant(), grant()
    path = "/saved-object-sets"
    condition = {
        "any": [equals("id", "LN-200"), relation("branch", equals("contactRole", "priority"))]
    }
    query = {
        "filter": condition,
        "select": ["id", "name"],
        "sort": [{"property": "id", "direction": "asc"}],
        "pageSize": 1,
    }
    payload = {
        "name": "优先分馆的借阅记录",
        "objectType": "LoanRecord",
        "query": query,
        "display": {
            "perspective": "summary",
            "aggregate": {
                "groupBy": ["branchId"],
                "metrics": [{"op": "count"}],
                "groupLimit": 4,
            },
        },
    }

    def save(token, data, key):
        return consume(profile, token, "POST", path, json=data, headers={"Idempotency-Key": key})

    created = success(save(owner, payload, "purchase-watch"), 201)
    assert success(save(owner, payload, "purchase-watch"), 201) == created
    assert "query" not in created
    location = f"{path}/{created['id']}"
    invalid = {**payload, "query": {**query, "cursor": "not-a-view-preference"}}
    error(save(owner, invalid, "with-cursor"), 422, "SCHEMA_INVALID")
    error(consume(profile, stranger, "GET", location), 404, "RESOURCE_NOT_FOUND")
    error(consume(profile, stranger, "DELETE", location), 404, "RESOURCE_NOT_FOUND")
    assert success(consume(profile, stranger, "GET", path))["items"] == []
    error(live.owner.req("GET", location), 404, "RESOURCE_NOT_FOUND")

    extra = success(save(owner, {**payload, "name": "二次查看"}, "second-view"), 201)
    first = success(consume(profile, owner, "GET", path, params={"pageSize": 1}))
    last = success(
        consume(
            profile,
            owner,
            "GET",
            path,
            params={"pageSize": 1, "cursor": first["nextCursor"]},
        )
    )
    assert first["total"] == last["total"] == 2 and last["nextCursor"] is None
    assert {item["id"] for page in (first, last) for item in page["items"]} == {
        created["id"],
        extra["id"],
    }
    error(
        consume(
            profile,
            stranger,
            "GET",
            path,
            params={"pageSize": 1, "cursor": first["nextCursor"]},
        ),
        422,
        "CURSOR_INVALID",
    )

    def read():
        return success(consume(profile, owner, "GET", location))

    def reopen(saved):
        return success(
            consume(
                profile,
                owner,
                "POST",
                "/objects/" + saved["objectType"] + "/search",
                json=saved["query"],
            )
        )

    before = read()
    assert before["status"] == "ready" and before["query"] == query
    assert before["savedOntologyVersion"] == before["currentOntologyVersion"] == 2
    assert before["display"]["aggregate"] == payload["display"]["aggregate"]
    assert keys(reopen(before)) == ["LN-200"]
    original_assets = store.assets_path.read_bytes()
    editor.apply_patches(
        ctx,
        [patch(editor, ctx, "LibraryBranch", "BR-A", {"contactRole": "priority"})],
        idempotency_key="branch-enters-saved-filter",
    )
    live.stop()
    live.start()
    current = reopen(read())
    assert keys(current) == ["LN-100"] and current["total"] == 2 and current["nextCursor"]

    rotated = success(consume(profile, owner, "POST", "/tokens/rotate", json={}))
    error(consume(profile, owner, "GET", location), 401, "TOKEN_INVALID")
    owner = rotated
    assert read()["status"] == "ready"

    changed = deepcopy(scope)
    changed["displayName"] = "借阅数据读取"
    change = {**draft([], 2), "operations": [replace_op(changed)]}
    profile.publish(change)
    usable = read()
    assert usable["status"] == "changed" and usable["changes"] == ["scope"]
    assert usable["savedOntologyVersion"] == 2 and usable["currentOntologyVersion"] == 3
    assert reopen(usable)["total"] == 2

    link_binding = next(
        b for b in examples()["associationBindings"] if b["target"] == "BranchLoans"
    )
    link_binding["enabled"] = False
    profile.publish({**draft([], 3), "operations": [replace_op(link_binding, expected=1)]})
    disabled = read()
    assert disabled["status"] == "unavailable" and disabled["reason"]["code"] == "BINDING_DISABLED"
    assert "query" not in disabled and "display" not in disabled

    changed["linkTypes"].remove("BranchLoans")
    profile.publish({**draft([], 4), "operations": [replace_op(changed, expected=2)]})
    unavailable = read()
    assert unavailable["status"] == "unavailable" and "query" not in unavailable
    assert "display" not in unavailable and unavailable["reason"]["code"] == "RESOURCE_NOT_FOUND"
    assert "LN-200" not in str(unavailable) and "contactRole" not in str(unavailable)
    assert success(consume(profile, owner, "DELETE", location)) == {
        "id": created["id"],
        "deleted": True,
    }
    error(consume(profile, owner, "GET", location), 404, "RESOURCE_NOT_FOUND")
    assert success(consume(profile, owner, "GET", path))["total"] == 1
    assert (
        success(consume(profile, owner, "GET", "/objects/LoanRecord/LN-100"))["primaryKey"]
        == "LN-100"
    )
    assert store.assets_path.read_bytes() == original_assets
