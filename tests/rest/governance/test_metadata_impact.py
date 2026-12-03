"""验证HTTP 接口在临时档案中的行为。"""

from copy import deepcopy

from tests.fixtures.catalog import change_source
from tests.fixtures.definitions import replace_op
from tests.fixtures.http_host import error, success
from tests.rest.binding.test_binding_workflows import prepare


def test_http_metadata_edit_keeps_unrelated_asset_failure_outside_approval(live):
    profile, store, definitions, bindings, _, _, _ = prepare(live, scoped=False)
    order = next(doc for doc in definitions if doc["apiName"] == "LoanRecord")
    mappings = {binding["target"]: binding["rid"] for binding in bindings}
    book_link = f"/bindings/{mappings['LoanBook']}"
    branch_link = f"/bindings/{mappings['BranchLoans']}"
    original_health = success(profile.req("GET", book_link))["health"]
    assert original_health["state"] == "healthy"

    change_source(store, "branches", "duplicate-key", column="id")
    failed_link = success(profile.req("POST", branch_link + "/checks", json={}))
    assert failed_link["state"] == "invalid"
    assert any(f["ruleId"] == "LINK_REFERENCE_COVERAGE" for f in failed_link["findings"])

    renamed = deepcopy(order)
    renamed["displayName"] = "借阅需求单"
    renamed["aliases"] = ["补货单"]
    renamed["properties"][0]["description"] = "业务单号说明"
    changeset = success(
        profile.req(
            "POST",
            "/changesets",
            json={
                "base_version": 2,
                "summary": "修订借阅单展示信息",
                "operations": [replace_op(renamed)],
            },
        ),
        201,
    )
    proposal, report = profile.approve(changeset)
    assert report["bindingChecks"] == []
    assert mappings["BranchLoans"] in report["impactScope"]["bindingRids"]
    ledger = {rule["id"]: rule for rule in report["ledger"]}
    assert ledger["REFERENCE_RESOLVE"]["status"] == "passed"
    assert ledger["BIND_TARGET_EXISTS"]["status"] == "passed"
    assert ledger["PRIMARY_KEY_UNIQUE"]["status"] == "skipped"
    assert not ledger["PRIMARY_KEY_UNIQUE"]["checkedResourceRids"]

    commit = success(
        profile.req(
            "POST",
            f"/proposals/{proposal['id']}/merge",
            role="reviewer",
            json={"base_version": 2, "digest": report["digest"]},
        )
    )
    assert commit["ontologyVersion"] == 3
    published = success(profile.req("GET", f"/metadata/resources/{order['rid']}"))
    assert published["displayName"] == renamed["displayName"]
    assert published["aliases"] == renamed["aliases"]
    assert published["properties"][0]["description"] == renamed["properties"][0]["description"]
    assert success(profile.req("POST", "/objects/LoanRecord/search", json={}))["total"] == 2
    assert success(profile.req("GET", "/objects/LoanRecord/LN-100/links/book"))["total"] == 1
    assert success(profile.req("GET", book_link))["health"] == original_health
    assert success(profile.req("GET", branch_link))["health"] == failed_link

    published["displayName"] = "借阅执行单"
    next(prop for prop in published["properties"] if prop["apiName"] == "branchId")["required"] = (
        False
    )
    mixed = success(
        profile.req(
            "POST",
            "/changesets",
            json={
                "base_version": 3,
                "summary": "同时修改名称及外键必需性",
                "operations": [replace_op(published)],
            },
        ),
        201,
    )
    rejected = error(
        profile.req(
            "POST",
            f"/changesets/{mixed['id']}/validate",
            json={"base_version": 3, "revision": mixed["revision"]},
        ),
        422,
        "VALIDATION_FAILED",
    )
    rejected_rules = {rule["id"]: rule for rule in rejected["details"][0]["ledger"]}
    assert rejected_rules["PRIMARY_KEY_UNIQUE"]["status"] == "failed"
    assert mappings["LibraryBranch"] in rejected_rules["PRIMARY_KEY_UNIQUE"]["checkedResourceRids"]
