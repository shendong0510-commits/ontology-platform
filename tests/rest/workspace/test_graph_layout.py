"""验证HTTP 接口在临时档案中的行为。"""

from server.kernel.storage.normalization import canonical_json, fingerprint
from server.kernel.storage.token_records import insert_token
from tests.fixtures.bindings import consumer_scope
from tests.fixtures.definitions import draft, object_doc
from tests.fixtures.http_host import error, success


def test_shared_layout_legacy_fallback_conflict_permissions_and_definition_hash(live):
    profile = live.archive()
    definition = object_doc("Device")
    scope = consumer_scope([definition])
    scope["linkTypes"] = []
    profile.publish(draft([definition, scope]))
    before = success(profile.req("GET", "/metadata/resources"))["items"]
    original_hash = fingerprint(before)
    store = live.manager.open(profile.name)
    legacy = {
        "identity": "typeGraph",
        "viewKind": "typeGraph",
        "positions": {definition["rid"]: {"x": 50, "y": 90}},
        "layoutVersion": 4,
    }
    with store.transaction() as db:
        db.execute(
            "INSERT INTO layouts VALUES (?,?,?,?,?)",
            ("old-actor:typeGraph", "old-actor", "typeGraph", canonical_json(legacy), 4),
        )
        old_reviewer = insert_token(
            db, live.clock, profile.name, "legacy-reviewer", "reviewer", {"models:read"}, "human"
        )
    live.secrets.append(old_reviewer.secret)
    assert success(profile.req("GET", "/layouts/typeGraph")) == legacy
    assert success(profile.req("GET", "/layouts/typeGraph", role="reviewer")) == legacy
    old_path = f"/api/v1/profiles/{profile.name}"
    assert (
        success(live.req("GET", old_path + "/layouts/typeGraph", token=old_reviewer.secret))
        == legacy
    )
    body = {key: value for key, value in legacy.items() if key != "identity"}
    body["positions"] = {definition["rid"]: {"x": 180, "y": 240}}
    error(
        live.req("PUT", old_path + "/layouts/typeGraph", token=old_reviewer.secret, json=body),
        403,
        "OPERATION_FORBIDDEN",
    )
    saved = success(profile.req("PUT", "/layouts/typeGraph", role="reviewer", json=body))
    assert saved["layoutVersion"] == 5
    assert success(profile.req("GET", "/layouts/typeGraph")) == saved
    error(profile.req("PUT", "/layouts/typeGraph", json=body), 409, "LAYOUT_CONFLICT")
    assert fingerprint(success(profile.req("GET", "/metadata/resources"))["items"]) == original_hash
    token = success(
        profile.req(
            "POST",
            "/tokens",
            json={"role": "consumer", "operations": ["metadata:read"], "scopeRid": scope["rid"]},
        ),
        201,
    )
    live.secrets.append(token["token"])
    error(
        live.req("PUT", old_path + "/layouts/typeGraph", token=token["token"], json=body),
        403,
        "OPERATION_FORBIDDEN",
    )
    error(
        live.req("GET", old_path + "/layouts/typeGraph", token=token["token"]),
        403,
        "OPERATION_FORBIDDEN",
    )
    assert (
        len(success(live.req("GET", old_path + "/metadata/graph", token=token["token"]))["nodes"])
        == 1
    )
    other = live.archive("other")
    assert success(other.req("GET", "/layouts/typeGraph"))["layoutVersion"] == 0
    error(
        live.req("GET", "/api/v1/profiles/other/layouts/typeGraph", token=profile.operator),
        401,
        "TOKEN_INVALID",
    )
    live.stop()
    live.start()
    assert success(profile.req("GET", "/layouts/typeGraph", role="reviewer")) == saved
    assert fingerprint(success(profile.req("GET", "/metadata/resources"))["items"]) == original_hash
