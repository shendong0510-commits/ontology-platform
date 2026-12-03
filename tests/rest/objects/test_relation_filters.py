"""验证HTTP 接口在临时档案中的行为。"""

from tests.fixtures.associations import examples
from tests.fixtures.bindings import consumer_scope
from tests.fixtures.definitions import draft
from tests.fixtures.http_host import error, success
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.objects.test_object_property_edits import patch
from tests.rest.objects.test_relation_edits import association, foreign_key, keys, prepared


def relation(side, condition=None, quantifier="any"):
    return {"related": {"side": side, "quantifier": quantifier, "filter": condition}}


def equals(prop, value):
    return {"property": prop, "op": "eq", "value": value}


def test_relation_filters_use_complete_effective_sets_scope_and_dependency_cursors(live):
    profile, store, editor, ctx = prepared(live)
    source = store.assets_path.read_bytes()
    path = "/objects/LoanRecord/search"

    def search(condition, *, name="LoanRecord", **options):
        return success(
            profile.req("POST", f"/objects/{name}/search", json={"filter": condition, **options})
        )

    either = {"any": [equals("id", "LN-100"), relation("branch", equals("id", "BR-B"))]}
    first = search(either, pageSize=1)
    assert keys(first) == ["LN-100"] and first["total"] == 2
    assert {item["assetId"] for item in first["readContext"]["assets"]} == {
        "loan_records",
        "branches",
    }
    editor.apply_patches(
        ctx,
        [patch(editor, ctx, "Shelf", "SH-100", {"name": "first"})],
        idempotency_key="unrelated-to-filter",
    )
    second = search(either, pageSize=1, cursor=first["nextCursor"])
    assert keys(second) == ["LN-200"] and second["nextCursor"] is None
    editor.apply_patches(
        ctx,
        [patch(editor, ctx, "LibraryBranch", "BR-A", {"contactRole": "priority"})],
        idempotency_key="target-enters-filter",
    )
    error(
        profile.req(
            "POST",
            path,
            json={
                "filter": either,
                "pageSize": 1,
                "cursor": first["nextCursor"],
            },
        ),
        409,
        "CURSOR_STALE",
    )
    priority = relation("branch", equals("contactRole", "priority"))
    assert keys(search(priority)) == ["LN-100"]
    assert keys(search(relation("branch", equals("contactRole", "priority"), "none"))) == ["LN-200"]

    editor.apply_edits(
        ctx,
        [association(editor, ctx, "LN-100", "SH-200", "addLink")],
        idempotency_key="two-shelves",
    )
    editor.apply_patches(
        ctx,
        [patch(editor, ctx, "Shelf", "SH-200", {"name": "second"})],
        idempotency_key="second-shelf-label",
    )
    # Both predicates inside one relation must hold on the SAME target object.
    same_target = relation("shelves", {"all": [equals("id", "SH-100"), equals("name", "second")]})
    assert search(same_target)["total"] == 0
    independent = {
        "all": [
            relation("shelves", equals("id", "SH-100")),
            relation("shelves", equals("name", "second")),
        ]
    }
    assert keys(search(independent)) == ["LN-100"]
    nested = relation("loans", relation("shelves", equals("id", "SH-200")))
    assert keys(search(nested, name="LibraryBranch")) == ["BR-A", "BR-B"]
    reverse = relation("loans", equals("id", "LN-100"))
    assert keys(search(reverse, name="Shelf")) == ["SH-100", "SH-200"]

    any_branch = search(relation("branch"), pageSize=1)
    editor.apply_edits(
        ctx, [foreign_key(editor, ctx, "LN-100", None)], idempotency_key="empty-relation"
    )
    assert keys(search(relation("branch", quantifier="none"))) == ["LN-100"]
    assert keys(search(relation("branch"))) == ["LN-200"]
    error(
        profile.req(
            "POST",
            path,
            json={
                "filter": relation("branch"),
                "pageSize": 1,
                "cursor": any_branch["nextCursor"],
            },
        ),
        409,
        "CURSOR_STALE",
    )
    assert keys(search(nested, name="LibraryBranch")) == ["BR-B"]
    assert store.assets_path.read_bytes() == source

    scope = consumer_scope(examples()["associationDefinitions"])
    scope["linkTypes"].remove("LoanShelves")
    profile.publish(draft([scope], 1))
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
    assert keys(
        success(consume(profile, token, "POST", path, json={"filter": relation("branch")}))
    ) == ["LN-200"]
    denied = error(
        consume(profile, token, "POST", path, json={"filter": relation("shelves")}),
        404,
        "RESOURCE_NOT_FOUND",
    )
    assert "LoanShelves" not in str(denied) and "shelf_loan_links" not in str(denied)
    error(
        profile.req(
            "POST",
            path,
            json={"filter": relation("branch", relation("loans", relation("shelves")))},
        ),
        422,
        "QUERY_COMPLEXITY",
    )
