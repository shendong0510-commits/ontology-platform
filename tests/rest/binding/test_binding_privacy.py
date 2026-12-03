"""验证临时档案中的接口契约。"""

import asyncio
import json

import pytest

from server.kernel.storage.normalization import canonical_json
from tests.fixtures.bindings import consumer_scope, library_bindings, object_map
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import common, draft, link_doc, object_doc
from tests.fixtures.http_host import error, success

SOURCE_NAMES = (
    "loan_records",
    "branches",
    "books",
    "shelves",
    "shelf_loan_links",
    "branch_id",
    "book_id",
    "updated_at",
    "page_count",
    "contact_role",
    "aliases_text",
    "loan_id",
    "shelf_id",
    "源列",
    "主键列",
    "关联列",
)
KEY_SAMPLES = ("LN-100", "LN-200", "BR-A", "BK-001", "SH-100", "PRIVATE-MISSING")


def prepare(live):
    profile = live.archive()
    store = live.manager.open(profile.name)
    load_assets(store)
    definitions, bindings = library_bindings()
    shelf = object_doc("Shelf")
    relation = link_doc("LoanShelves", "LoanRecord", "Shelf", "deliveries", "loans")
    relation["sourceToTarget"]["cardinality"] = "MANY"
    definitions += [shelf, relation]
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
    bindings += [object_map("Shelf", "shelves", {"id": "id", "name": "name"}), association]
    scope = consumer_scope(definitions)
    profile.publish(draft(definitions + bindings + [scope]))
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
    return profile, store, bindings, token


def consume(profile, token, method, path, **kwargs):
    return profile.host.req(
        method, "/api/v1/profiles/" + profile.name + path, token=token["token"], **kwargs
    )


def check(profile, binding):
    return success(profile.req("POST", f"/bindings/{binding['rid']}/checks", json={}))


def assert_private_error(profile, token, method, path, state, *, json_body=None):
    kwargs = {"json": json_body} if json_body is not None else {}
    response = consume(profile, token, method, path, **kwargs)
    if path.endswith("/neighbors") and response.status_code == 200:
        safe = success(response)
        full = success(profile.req(method, path, **kwargs))
        assert safe["skippedCount"] == full["skippedCount"] > 0
        assert "skippedSides" not in safe
        assert all(word not in response.text for word in SOURCE_NAMES)
        side = next(side for side in full["skippedSides"] if side["state"] == state)
        return side["details"][0] if side["details"] else {}
    consumer = error(response, 409, "BINDING_" + state.upper())
    privileged = error(profile.req(method, path, **kwargs), 409, "BINDING_" + state.upper())
    assert len(consumer["details"]) == len(privileged["details"]) == 1
    safe, full = consumer["details"][0], privileged["details"][0]
    assert set(safe) == {"state", "ruleIds", "count"}
    assert safe == {
        "state": state,
        "ruleIds": sorted({f["ruleId"] for f in full["findings"]}),
        "count": len(full["findings"]),
    }
    assert isinstance(full.get("bindingRid"), str) or full["findings"]
    assert all(word not in response.text for word in (*SOURCE_NAMES, *KEY_SAMPLES))
    assert not any(
        key in response.text
        for key in ('"bindingRid"', '"findings"', '"path"', '"checkedAt"', '"id"', '"name"')
    )
    return full


@pytest.mark.parametrize(
    ("action", "column", "value", "asset", "target", "rule", "source_detail"),
    [
        (
            "duplicate-key",
            "id",
            None,
            "loan_records",
            "LoanRecord",
            "PRIMARY_KEY_UNIQUE",
            "LN-100",
        ),
        (
            "drop-column",
            "branch_id",
            None,
            "loan_records",
            "LoanRecord",
            "ASSET_REFERENCE_VALID",
            "branch_id",
        ),
        (
            "change-type",
            "branch_id",
            "integer",
            "loan_records",
            "LoanRecord",
            "MAPPING_TYPE_COMPATIBLE",
            "branch_id",
        ),
        (
            "null-key",
            "id",
            None,
            "loan_records",
            "LoanRecord",
            "PRIMARY_KEY_NON_NULL",
            "主键列 id",
        ),
        (
            "dangling-key",
            "branch_id",
            "PRIVATE-MISSING",
            "loan_records",
            "BranchLoans",
            "LINK_REFERENCE_COVERAGE",
            "PRIVATE-MISSING",
        ),
        ("delete-row", None, None, "shelf_loan_links", "LoanShelves", None, None),
    ],
    ids=[
        "duplicate-key",
        "drop-column",
        "change-type",
        "null-key",
        "dangling-key",
        "association-delete-row",
    ],
)
def test_consumer_drift_errors_redact_asset_evidence(
    live, action, column, value, asset, target, rule, source_detail
):
    profile, store, bindings, token = prepare(live)
    binding = next(b for b in bindings if b["target"] == target)
    paths = (
        [("POST", "/objects/LoanRecord/search"), ("GET", "/objects/LoanRecord/LN-100")]
        if target == "LoanRecord"
        else [
            (
                "GET",
                "/objects/LoanRecord/LN-100/links/"
                + ("branch" if target == "BranchLoans" else "deliveries"),
            )
        ]
    )
    paths += [("GET", "/objects/LoanRecord/LN-100/neighbors")]
    change_source(store, asset, action, column=column, value=value)
    for method, path in paths:
        assert_private_error(
            profile, token, method, path, "stale", json_body={} if method == "POST" else None
        )
    report = check(profile, binding)
    # Neighbors may visit another link first; certify the whole current snapshot so
    # that an unrelated stale link cannot hide the invalid target under test.
    success(profile.req("POST", "/checks", json={}))
    if action == "delete-row":
        # Removing one association is a valid data change, not an invalid mapping.
        assert report["state"] == "healthy" and report["rowCount"] == 1
        for method, path in paths:
            response = consume(profile, token, method, path)
            success(response)
            assert all(word not in response.text for word in SOURCE_NAMES)
        remaining = success(consume(profile, token, "GET", paths[0][1]))
        assert remaining["total"] == 0
    else:
        assert report["state"] == "invalid"
        assert rule in {f["ruleId"] for f in report["findings"]}
        for method, path in paths:
            full = assert_private_error(
                profile, token, method, path, "invalid", json_body={} if method == "POST" else None
            )
            assert source_detail in json.dumps(full, ensure_ascii=False)

    # Stale can retain a previous invalid report, including its source/key samples.
    # Exercise this separately from the initial stale report with no findings.
    change_source(store, asset, "set-value", column="id", value="PRIVATE-MISSING-2")
    for method, path in paths:
        full = assert_private_error(
            profile, token, method, path, "stale", json_body={} if method == "POST" else None
        )
        if source_detail and binding["bindingKind"] == "object":
            assert source_detail in json.dumps(full, ensure_ascii=False)


def test_consumer_cannot_read_repair_findings_through_other_endpoints(live):
    profile, store, bindings, token = prepare(live)
    binding = next(b for b in bindings if b["target"] == "LoanRecord")
    change_source(store, "loan_records", "duplicate-key", column="id")
    check(profile, binding)
    identity = success(consume(profile, token, "GET", "/whoami"))
    assert identity["role"] == "consumer"
    assert set(identity["operations"]) == {"metadata:read", "instances:read"}
    assert "findings" not in identity
    metadata = success(consume(profile, token, "GET", "/metadata/resources"))
    assert {d["kind"] for d in metadata["items"]} == {"objectType", "linkType"}
    assert not any(word in canonical_json(metadata) for word in SOURCE_NAMES)
    for suffix in ("", "?version=1"):
        error(
            consume(profile, token, "GET", "/metadata/resources/" + binding["rid"] + suffix),
            404,
            "RESOURCE_NOT_FOUND",
        )
    projected_bindings = success(consume(profile, token, "GET", "/metadata/resources?kind=binding"))
    assert projected_bindings["total"] == 0
    for path in (
        "/metadata/object-types/LoanRecord",
        "/metadata/object-types/LoanRecord/links",
        "/metadata/graph",
    ):
        projected = success(consume(profile, token, "GET", path))
        assert not any(word in canonical_json(projected) for word in SOURCE_NAMES)
    for method, path, payload in [
        ("GET", "/assets", None),
        ("GET", "/assets/loan_records/preview", None),
        ("GET", "/bindings", None),
        ("GET", "/bindings/" + binding["rid"], None),
        ("POST", "/bindings/" + binding["rid"] + "/checks", {}),
        ("GET", "/diagnostics", None),
        ("POST", "/checks", {}),
        ("POST", "/diagnostics/alerts/hidden/acknowledgement", {}),
        ("GET", "/validations/hidden", None),
        ("GET", "/changesets", None),
        ("GET", "/history", None),
        ("GET", "/exports", None),
        ("GET", "/rules", None),
    ]:
        response = consume(
            profile, token, method, path, **({"json": payload} if payload is not None else {})
        )
        error(response, 403, "OPERATION_FORBIDDEN")
        assert all(word not in response.text for word in (*SOURCE_NAMES, *KEY_SAMPLES))
    for surface in ("model", "consume"):
        response = profile.host.req(
            "POST",
            "/mcp/" + surface,
            token=token["token"],
            headers={"X-Profile-Id": profile.name},
            json={},
        )
        if surface == "model":
            error(response, 403, "MCP_ROLE_FORBIDDEN")
        else:
            assert response.status_code == 400
            assert response.json()["error"]["code"] == -32602
        assert all(word not in response.text for word in (*SOURCE_NAMES, *KEY_SAMPLES))
    from tests.mcp_integration.privacy_probe import assert_private_binding_error

    asyncio.run(
        assert_private_binding_error(
            profile.host,
            profile,
            token,
            (*SOURCE_NAMES, *KEY_SAMPLES),
        )
    )


def test_consumer_fresh_read_invalid_branch_redacts_asset_evidence(live):
    profile, store, bindings, token = prepare(live)
    binding = next(b for b in bindings if b["target"] == "LoanRecord")
    change_source(store, "loan_records", "duplicate-key", column="id")
    report = check(profile, binding)
    # A stored healthy assertion is not sufficient: reads also inspect the current rows.
    # Keep the real dependency snapshot but mark this report healthy to reach that guard.
    report.update(state="healthy", valid=True, findings=[])
    with store.transaction() as db:
        db.execute(
            "UPDATE binding_checks SET document_json=? WHERE id=?",
            (canonical_json(report), report["id"]),
        )
    response = consume(profile, token, "POST", "/objects/LoanRecord/search", json={})
    issue = error(response, 409, "BINDING_INVALID")
    assert issue["message"] == "读取遇到坏行，整次读取已阻断"
    assert issue["details"] == [{"state": "invalid", "ruleIds": ["PRIMARY_KEY_UNIQUE"], "count": 1}]
    assert all(word not in response.text for word in (*SOURCE_NAMES, *KEY_SAMPLES))
    privileged = error(
        profile.req("POST", "/objects/LoanRecord/search", json={}), 409, "BINDING_INVALID"
    )
    assert "LN-100" in json.dumps(privileged, ensure_ascii=False)
