"""验证临时档案中的接口契约。"""

import json

import pytest

from tests.fixtures.bindings import consumer_scope, library_bindings
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import draft
from tests.fixtures.http_host import error, success


@pytest.mark.parametrize("failed", ["target", "link"])
@pytest.mark.parametrize("state", ["unbound", "disabled", "stale", "invalid"])
def test_neighbors_partial_one_two_hops_and_private_reasons(live, failed, state):
    profile = live.archive()
    store = live.manager.open(profile.name)
    load_assets(store)
    definitions, bindings = library_bindings()
    scope = consumer_scope(definitions)
    scope["properties"]["LoanRecord"].remove("bookId")
    book = next(b for b in bindings if b["target"] == "BookItem")
    link = next(b for b in bindings if b["target"] == "LoanBook")
    unavailable = [link] + ([book] if failed == "target" else [])
    if state == "unbound":
        bindings = [b for b in bindings if b not in unavailable]
    elif state == "disabled":
        for binding in unavailable:
            binding["enabled"] = False
    profile.publish(draft(definitions + bindings + [scope]))
    success(profile.req("POST", "/checks", json={}))
    if state in {"stale", "invalid"}:
        if failed == "target":
            change_source(
                store,
                "books",
                "set-value" if state == "stale" else "duplicate-key",
                column="name" if state == "stale" else "id",
                value="变化（示意）",
            )
        else:
            change_source(store, "loan_records", "dangling-key", column="book_id", value="MISSING")
            # The root and the other side remain readable; only this link's
            # certificate is left stale (or rechecked invalid).
            for binding in bindings:
                if binding["target"] in {"LoanRecord", "BranchLoans"}:
                    success(profile.req("POST", f"/bindings/{binding['rid']}/checks", json={}))
        if state == "invalid":
            success(profile.req("POST", "/checks", json={}))
    code = (
        ("OBJECT_TYPE_UNBOUND" if failed == "target" else "LINK_TYPE_UNBOUND")
        if state == "unbound"
        else "BINDING_" + state.upper()
    )
    for root, depth in [("LoanRecord/LN-100", 1), ("LibraryBranch/BR-A", 2)]:
        result = success(profile.req("GET", f"/objects/{root}/neighbors?depth={depth}"))
        assert {n["objectType"] for n in result["nodes"]} == {"LoanRecord", "LibraryBranch"}
        assert result["edges"] and result["skippedCount"] == len(result["skippedSides"]) == 1
        skipped = result["skippedSides"][0]
        assert skipped["apiName"] == "book" and skipped["target"] == "BookItem"
        assert skipped["state"] == state and skipped["code"] == code
        assert skipped["bindingTarget"] == ("BookItem" if failed == "target" else "LoanBook")
    direct = profile.req("GET", "/objects/LoanRecord/LN-100/links/book")
    error(direct, 409, code)
    if failed == "target":
        error(profile.req("GET", "/objects/BookItem/BK-001/neighbors?depth=2"), 409, code)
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
    consumed = success(
        profile.host.req(
            "GET",
            f"/api/v1/profiles/{profile.name}/objects/LoanRecord/LN-100/neighbors?depth=2",
            token=grant["token"],
        )
    )
    assert consumed["skippedCount"] >= 1 and "skippedSides" not in consumed
    assert not any(
        word in json.dumps(consumed)
        for word in (
            '"bindingTarget"',
            '"reason"',
            '"details"',
            code,
            '"state": "' + state + '"',
            "books",
            "book_id",
            "MISSING",
        )
    )
    error(
        profile.req("GET", "/objects/LoanRecord/NO-SUCH-OBJECT/neighbors"),
        404,
        "OBJECT_NOT_FOUND",
    )


def test_neighbors_hidden_sides_do_not_even_contribute_to_skip_count(live):
    profile = live.archive()
    load_assets(live.manager.open(profile.name))
    definitions, bindings = library_bindings()
    bindings = [b for b in bindings if b["target"] not in {"BookItem", "LoanBook"}]
    visible = [d for d in definitions if d["apiName"] not in {"BookItem", "LoanBook"}]
    scope = consumer_scope(visible)
    profile.publish(draft(definitions + bindings + [scope]))
    grant = success(
        profile.req(
            "POST",
            "/tokens",
            json={
                "role": "consumer",
                "operations": ["instances:read"],
                "scopeRid": scope["rid"],
            },
        ),
        201,
    )
    result = success(
        profile.host.req(
            "GET",
            f"/api/v1/profiles/{profile.name}/objects/LoanRecord/LN-100/neighbors?depth=2",
            token=grant["token"],
        )
    )
    assert result["skippedCount"] == 0 and "skippedSides" not in result
    assert all(node["objectType"] != "BookItem" for node in result["nodes"])
    assert all(side["target"] != "BookItem" for node in result["nodes"] for side in node["links"])
