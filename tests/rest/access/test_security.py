"""验证HTTP 接口在临时档案中的行为。"""

from server.kernel.access.identity import ROLE_OPERATIONS
from server.kernel.storage.normalization import MAX_BYTES
from server.kernel.storage.token_records import insert_token
from tests.fixtures.definitions import draft, object_doc
from tests.fixtures.http_host import error, success


def test_http_identity_tokens_and_profile_isolation(live):
    profile = live.archive()
    other = live.archive("other")
    identity = success(profile.req("GET", "/whoami"))
    assert identity["role"] == "operator" and identity["source"] == "human"
    assert identity["profileId"] == "library" and "token" not in identity
    headers = {"X-Profile-Id": "library"}
    profiles = success(live.req("GET", "/api/v1/profiles", token=profile.operator, headers=headers))
    assert profiles["items"] == [{"profileId": "library", "ontologyVersion": 0}]
    error(
        live.req(
            "POST",
            "/api/v1/profiles",
            token=profile.reviewer,
            headers=headers,
            json={"profileId": "copy"},
        ),
        403,
        "OPERATION_FORBIDDEN",
    )
    error(
        live.req(
            "POST",
            "/api/v1/profiles",
            token=profile.operator,
            headers=headers,
            json={"profileId": "not-allowed"},
        ),
        404,
        "PROFILE_NOT_FOUND",
    )
    error(
        live.req(
            "POST",
            "/api/v1/profiles",
            token=profile.operator,
            headers=headers,
            json={"profileId": "../outside"},
        ),
        422,
        "PROFILE_INVALID",
    )
    error(
        live.req("GET", "/api/v1/profiles/other/whoami", token=profile.operator),
        401,
        "TOKEN_INVALID",
    )
    assert success(other.req("GET", "/metadata/resources"))["items"] == []
    error(
        live.req(
            "POST",
            "/api/v1/bootstrap/exchange",
            token=live.owner_secret,
            json={"profileId": "owner"},
        ),
        401,
        "TOKEN_INVALID",
    )
    issued = success(
        profile.req(
            "POST",
            "/tokens",
            json={
                "role": "operator",
                "operations": ["metadata:read"],
                "ttlSeconds": 1,
                "source": "human",
            },
        ),
        201,
    )
    assert success(live.req("GET", "/api/v1/profiles/library/whoami", token=issued["token"]))[
        "operations"
    ] == ["metadata:read"]
    error(
        live.req(
            "POST",
            "/api/v1/profiles/library/changesets",
            token=issued["token"],
            json=draft([object_doc("Denied")]),
        ),
        403,
        "OPERATION_FORBIDDEN",
    )
    live.advance(2)
    error(
        live.req("GET", "/api/v1/profiles/library/whoami", token=issued["token"]),
        401,
        "TOKEN_INVALID",
    )
    issued = success(
        profile.req("POST", "/tokens", json={"role": "operator", "operations": ["metadata:read"]}),
        201,
    )
    success(profile.req("DELETE", "/tokens/" + issued["tokenId"]))
    error(
        live.req("GET", "/api/v1/profiles/library/whoami", token=issued["token"]),
        401,
        "TOKEN_INVALID",
    )
    error(
        profile.req("POST", "/tokens", json={"role": "reviewer", "operations": ["models:approve"]}),
        403,
        "OPERATION_FORBIDDEN",
    )
    error(
        profile.req("POST", "/tokens", json={"role": "consumer", "operations": []}),
        422,
        "SCOPE_REQUIRED",
    )
    rotated = success(profile.req("POST", "/tokens/rotate", json={}))
    error(profile.req("GET", "/whoami"), 401, "TOKEN_INVALID")
    profile.operator = rotated["token"]
    assert success(profile.req("GET", "/whoami"))["actorId"] == identity["actorId"]


def test_http_errors_secrets_limits_and_disabled(live):
    profile = live.archive()
    path = "/api/v1/profiles/library"
    error(live.req("GET", path + "/metadata/resources"), 401, "TOKEN_INVALID")
    error(live.req("POST", "/api/v1/profiles", json={"profileId": "copy"}), 401, "TOKEN_INVALID")
    error(
        profile.req("POST", "/changesets", role="reviewer", json=draft([object_doc("Wrong")])),
        403,
        "OPERATION_FORBIDDEN",
    )
    error(
        profile.req(
            "POST",
            "/changesets",
            json={**draft([object_doc("Unknown")]), "unknown": profile.operator},
        ),
        422,
        "SCHEMA_INVALID",
    )
    secret_key = live.req(
        "POST",
        path + "/changesets",
        token=profile.operator,
        json={**draft([object_doc("SecretKey")]), profile.operator: 1},
    )
    error(secret_key, 422, "SCHEMA_INVALID")
    assert profile.operator not in secret_key.text
    error(
        profile.req(
            "POST",
            "/changesets",
            content=b"x" * (MAX_BYTES + 1),
            headers={"Content-Type": "application/json"},
        ),
        413,
        "BODY_TOO_LARGE",
    )
    # No Content-Length: the streaming limit must also be checked as bytes arrive.
    error(
        profile.req(
            "POST",
            "/changesets",
            content=iter([b" " * MAX_BYTES, b"x"]),
            headers={"Content-Type": "application/json"},
        ),
        413,
        "BODY_TOO_LARGE",
    )
    error(
        profile.req("POST", "/changesets", content=b"{}", headers={"Content-Encoding": "gzip"}),
        415,
        "CONTENT_ENCODING_UNSUPPORTED",
    )
    error(
        profile.req("POST", "/changesets", content=b"{}", headers={"Content-Type": "text/yaml"}),
        415,
        "CONTENT_TYPE_UNSUPPORTED",
    )
    for raw in (
        b'{"base_version":0,"base_version":1}',
        b'{"token":"unterminated',
        b'{"x":NaN}',
        rb'{"summary":"\uD800"}',
        b"\xff",
        b"[" * 55 + b"0" + b"]" * 55,
    ):
        response = profile.req(
            "POST", "/changesets", content=raw, headers={"Content-Type": "application/json"}
        )
        assert response.status_code == 422
        assert profile.operator not in response.text and "Traceback" not in response.text
    error(
        live.req("GET", "/api/v1/profiles/%2E%2E%5Coutside/whoami", token=profile.operator),
        422,
        "PROFILE_INVALID",
    )
    error(profile.req("GET", "/metadata/resources?surprise=1"), 422, "SCHEMA_INVALID")
    error(profile.req("GET", "/metadata/resources?pageSize=1&pageSize=2"), 422, "SCHEMA_INVALID")
    assert success(profile.req("GET", "/metadata/resources?kind=actionType"))["total"] == 0
    error(profile.req("GET", "/no-such-api"), 404, "ROUTE_NOT_FOUND")
    error(live.req("GET", "/mcp/missing"), 404, "ROUTE_NOT_FOUND")
    error(profile.req("GET", "/metadata/resources/missing"), 404, "RESOURCE_NOT_FOUND")
    body = draft([object_doc("Authentic")])
    cs = success(
        profile.req(
            "POST",
            "/changesets",
            json={**body, "source": "llm", "actorId": "forged", "reviewerId": "forged"},
        ),
        201,
    )
    proposal, report = profile.approve(cs)
    error(
        profile.req(
            "POST",
            f"/proposals/{proposal['id']}/reviews",
            json={
                "base_version": 0,
                "digest": report["digest"],
                "decision": "approve",
                "reviewerId": "forged",
                "actorId": "forged",
            },
        ),
        403,
        "OPERATION_FORBIDDEN",
    )
    error(
        profile.req(
            "POST",
            f"/proposals/{proposal['id']}/merge",
            json={"base_version": 0, "digest": report["digest"]},
        ),
        403,
        "OPERATION_FORBIDDEN",
    )
    # Controlled local injection uses the normal hash-backed token issuer, never body identity.
    machine_grants = []
    with live.manager.open("library").transaction() as db:
        for origin in ("mcp", "llm"):
            grant = insert_token(
                db,
                live.clock,
                "library",
                "machine-" + origin,
                "reviewer",
                ROLE_OPERATIONS["reviewer"],
                origin,
            )
            live.secrets.append(grant.secret)
            machine_grants.append((origin, grant))
    for origin, grant in machine_grants:
        info = success(live.req("GET", path + "/whoami", token=grant.secret))
        assert info["source"] == origin and "models:merge" not in info["operations"]
        error(
            live.req(
                "POST",
                path + f"/proposals/{proposal['id']}/merge",
                token=grant.secret,
                json={"base_version": 0, "digest": report["digest"]},
            ),
            403,
            "OPERATION_FORBIDDEN",
        )
    model_routes = (
        ("POST", "/model-jobs"),
        ("GET", "/model-jobs"),
        ("GET", "/model-jobs/unused"),
        ("POST", "/model-jobs/unused/cancel"),
        ("POST", "/model-jobs/unused/proposal"),
        ("GET", "/model-providers"),
        ("GET", "/model-providers/unused"),
        ("PUT", "/model-providers/unused"),
        ("POST", "/model-providers/unused/test"),
    )
    for method, suffix in model_routes:
        kwargs = {"json": {}} if method != "GET" else {}
        error(live.req(method, path + suffix, **kwargs), 401, "TOKEN_INVALID")
        error(profile.req(method, suffix, role="reviewer", **kwargs), 403, "OPERATION_FORBIDDEN")
    assert success(profile.req("GET", "/model-jobs"))["items"] == []
    assert success(profile.req("GET", "/model-providers"))["items"][0]["kind"] == "mock"
    for surface in ("model", "consume"):
        for method in ("GET", "POST", "DELETE"):
            error(
                live.req(
                    method,
                    "/mcp/" + surface,
                    token=profile.operator,
                    headers={"X-Profile-Id": "library"},
                ),
                403,
                "MCP_ROLE_FORBIDDEN",
            )
    with live.manager.open("library").read() as db:
        dump = "\n".join(db.iterdump())
        for secret in set(live.secrets):
            assert secret not in dump, "credential leaked to ontology database"


def test_http_pagination_cursor_identity_expiry_and_changes(live):
    profile = live.archive()
    for name in ("First", "Second", "Third"):
        success(profile.req("POST", "/changesets", json=draft([object_doc(name)])), 201)
    listing = success(profile.req("GET", "/changesets?pageSize=1"))
    cursor = listing["nextCursor"]
    assert len(cursor) >= 32 and listing["pageSize"] == 1
    following = success(profile.req("GET", "/changesets", params={"pageSize": 1, "cursor": cursor}))
    assert following["items"][0]["id"] != listing["items"][0]["id"]
    for params in ({"pageSize": 201}, {"pageSize": 0}, {"pageSize": "01"}):
        error(profile.req("GET", "/changesets", params=params), 422, "SCHEMA_INVALID")
    for params in (
        {"pageSize": 2, "cursor": cursor},
        {"pageSize": 1, "cursor": cursor + "x"},
        {"pageSize": 1, "cursor": cursor, "state": "draft"},
    ):
        error(profile.req("GET", "/changesets", params=params), 422, "CURSOR_INVALID")
    error(
        profile.req(
            "GET", "/changesets", role="reviewer", params={"pageSize": 1, "cursor": cursor}
        ),
        422,
        "CURSOR_INVALID",
    )
    live.stop()
    live.start()
    assert (
        success(profile.req("GET", "/changesets", params={"pageSize": 1, "cursor": cursor}))[
            "items"
        ]
        == following["items"]
    )
    success(profile.req("POST", "/changesets", json=draft([object_doc("Fourth")])), 201)
    error(
        profile.req("GET", "/changesets", params={"pageSize": 1, "cursor": cursor}),
        409,
        "CURSOR_STALE",
    )
    cursor = success(profile.req("GET", "/changesets?pageSize=1"))["nextCursor"]
    live.advance(601)
    error(
        profile.req("GET", "/changesets", params={"pageSize": 1, "cursor": cursor}),
        422,
        "CURSOR_INVALID",
    )
