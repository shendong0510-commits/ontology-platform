"""验证HTTP 接口在临时档案中的行为。"""

from uuid import uuid4

from tests.fixtures.http_host import error, success
from tests.rest.binding.test_binding_workflows import consume, prepare


def test_http_scope_token_impact_and_governed_deletion(live):
    profile, store, _, _, scope, token, _ = prepare(live)
    path = f"/scopes/{scope['rid']}/tokens"
    actor = success(profile.req("GET", "/whoami"))["actorId"]
    first = success(profile.req("GET", path))
    assert first["total"] == 1
    record = first["items"][0]
    assert record["tokenId"] == token["tokenId"]
    assert record["createdBy"] == actor and record["status"] == "active"
    assert record["creation"] == "issue" and record["createdAt"]
    assert set(record) == {
        "tokenId",
        "scopeRid",
        "createdBy",
        "creation",
        "createdAt",
        "expiresAt",
        "revokedAt",
        "status",
    }
    error(consume(profile, token, "GET", path), 403, "OPERATION_FORBIDDEN")
    rotated = success(consume(profile, token, "POST", "/tokens/rotate", json={}))
    first = success(profile.req("GET", path, params={"pageSize": 1}))
    second = success(
        profile.req("GET", path, params={"pageSize": 1, "cursor": first["nextCursor"]})
    )
    assert first["total"] == second["total"] == 2 and second["nextCursor"] is None
    records = {item["tokenId"]: item for item in first["items"] + second["items"]}
    assert records[token["tokenId"]]["status"] == "revoked"
    assert records[rotated["tokenId"]]["creation"] == "rotation"

    changeset = success(
        profile.req(
            "POST",
            "/changesets",
            json={
                "base_version": 2,
                "summary": "经审批删除消费范围",
                "operations": [
                    {
                        "opId": str(uuid4()),
                        "op": "deleteResource",
                        "resourceKind": "scope",
                        "targetRid": scope["rid"],
                        "expectedResourceVersion": 1,
                        "rationale": "移除本范围授予的访问能力",
                        "sourceRefs": [{"sourceId": "manual", "locator": "UI"}],
                    }
                ],
            },
        ),
        201,
    )
    proposal, report = profile.approve(changeset)
    assert (
        success(consume(profile, rotated, "GET", "/objects/LoanRecord/LN-100"))["primaryKey"]
        == "LN-100"
    )
    late = success(
        profile.req(
            "POST",
            "/tokens",
            json={
                "role": "consumer",
                "scopeRid": scope["rid"],
                "operations": ["metadata:read", "instances:read"],
            },
        ),
        201,
    )
    error(
        profile.req("GET", path, params={"pageSize": 1, "cursor": first["nextCursor"]}),
        409,
        "CURSOR_STALE",
    )
    success(
        profile.req(
            "POST",
            f"/proposals/{proposal['id']}/merge",
            role="reviewer",
            json={
                "base_version": 2,
                "digest": report["digest"],
            },
        )
    )
    for credential in (rotated, late):
        error(
            consume(profile, credential, "GET", "/objects/LoanRecord/LN-100"),
            403,
            "OPERATION_FORBIDDEN",
        )
    remaining = success(profile.req("GET", path))
    assert remaining["total"] == 3
    assert success(profile.req("GET", "/scopes"))["total"] == 0
    success(profile.req("DELETE", "/tokens/" + rotated["tokenId"]))
    assert (
        next(
            item
            for item in success(profile.req("GET", path))["items"]
            if item["tokenId"] == rotated["tokenId"]
        )["status"]
        == "revoked"
    )
    with store.read() as db:
        assert (
            db.execute(
                "SELECT COUNT(*) FROM token_scopes WHERE scope_rid=?", (scope["rid"],)
            ).fetchone()[0]
            == 3
        )
