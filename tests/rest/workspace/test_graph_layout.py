"""验证HTTP 接口在临时档案中的行为。"""

from server.kernel.storage.normalization import canonical_json, fingerprint
from server.kernel.storage.token_records import insert_token
from tests.fixtures.bindings import consumer_scope
from tests.fixtures.definitions import draft, link_doc, object_doc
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


def test_repeating_a_layout_save_does_not_invalidate_another_edit(live):
    profile = live.archive()
    device = object_doc("Device")
    profile.publish(draft([device]))
    rid = device["rid"]
    path = "/layouts/typeGraph"

    def put(version, x):
        return profile.req(
            "PUT",
            path,
            json={
                "viewKind": "typeGraph",
                "layoutVersion": version,
                "positions": {rid: {"x": x, "y": 8}},
            },
        )

    saved = success(put(0, 24))
    version = saved["layoutVersion"]
    assert success(put(version, 24)) == saved
    assert success(put(version, 48))["layoutVersion"] == version + 1
    error(put(version, 72), 409, "LAYOUT_CONFLICT")
    with live.manager.open(profile.name).read() as db:
        count = db.execute(
            "SELECT count(*) FROM audit_events WHERE operation='layoutSaved'"
        ).fetchone()
    assert count[0] == 2


def test_link_ports_are_shared_layout_preferences_keyed_by_link_rid(live):
    profile = live.archive()
    objects = [object_doc("Branch"), object_doc("Book")]
    catalogued = link_doc("CataloguedBook", "Branch", "Book", "catalogued", "catalogue")
    borrowed = link_doc("BorrowedBook", "Branch", "Book", "borrowed", "lender")
    profile.publish(draft([*objects, catalogued]))
    cs = success(profile.req("POST", "/changesets", json=draft([borrowed], base=1)), 201)
    before = success(profile.req("GET", "/metadata/resources"))["items"]
    path = "/layouts/typeGraph"
    positions = {objects[0]["rid"]: {"x": 24, "y": 32}}

    def save(**patch):
        version = success(profile.req("GET", path))["layoutVersion"]
        return profile.req(
            "PUT",
            path,
            json={
                "layoutVersion": version,
                "viewKind": "typeGraph",
                "positions": positions,
                **patch,
            },
        )

    first = {catalogued["rid"]: {"source": "b", "target": "t"}}
    second = {borrowed["rid"]: {"source": "b"}}
    assert success(save(edgePorts=first))["edgePorts"] == first
    assert success(save(edgePorts=second))["edgePorts"] == first
    assert success(save(edgePorts=second, changeSetId=cs["id"]))["edgePorts"] == first | second
    assert success(save())["edgePorts"] == first | second
    error(save(edgePorts={catalogued["rid"]: {"source": "middle"}}), 422, "SCHEMA_INVALID")
    assert success(profile.req("GET", path, role="reviewer"))["positions"] == positions
    assert success(profile.req("GET", "/metadata/resources"))["items"] == before
    success(profile.req("POST", f"/changesets/{cs['id']}/close", json={"base_version": 1}))
    assert success(save())["edgePorts"] == first
    assert not success(save(edgePorts={catalogued["rid"]: {}})).get("edgePorts")
