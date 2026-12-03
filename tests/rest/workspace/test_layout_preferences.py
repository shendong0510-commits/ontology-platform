"""验证HTTP 接口在临时档案中的行为。"""

from server.kernel.storage.normalization import fingerprint
from tests.fixtures.definitions import draft, object_doc
from tests.fixtures.http_host import error, success


def test_layout_limit_cleanup_selected_draft_and_definition_integrity(live):
    profile = live.archive()
    current = object_doc("CurrentType")
    profile.publish(draft([current]))
    candidate = object_doc("CandidateType")
    cs = success(profile.req("POST", "/changesets", json=draft([candidate], base=1)), 201)
    baseline = fingerprint(success(profile.req("GET", "/metadata/resources")))

    def put(positions, **extra):
        version = success(profile.req("GET", "/layouts/typeGraph"))["layoutVersion"]
        return profile.req(
            "PUT",
            "/layouts/typeGraph",
            json={
                "layoutVersion": version,
                "viewKind": "typeGraph",
                "positions": positions,
                **extra,
            },
        )

    real = {current["rid"]: {"x": 13, "y": 21}}
    stale = {f"obsolete-{i}": {"x": i, "y": i} for i in range(999)}
    assert success(put({**real, **stale}))["positions"] == real
    error(put({**real, **stale, "over-limit": {"x": 0, "y": 0}}), 422, "SCHEMA_INVALID")
    with_draft = {**real, candidate["rid"]: {"x": 333, "y": 444}}
    assert success(put(with_draft, changeSetId=cs["id"]))["positions"] == with_draft
    assert success(put(with_draft))["positions"] == real
    layout_only = success(
        profile.req(
            "POST",
            "/tokens",
            json={"role": "operator", "operations": ["layouts:read", "layouts:write"]},
        ),
        201,
    )
    saved = success(profile.req("GET", "/layouts/typeGraph"))
    error(
        live.req(
            "PUT",
            f"/api/v1/profiles/{profile.name}/layouts/typeGraph",
            token=layout_only["token"],
            json={
                "layoutVersion": saved["layoutVersion"],
                "viewKind": "typeGraph",
                "positions": with_draft,
                "changeSetId": cs["id"],
            },
        ),
        403,
        "OPERATION_FORBIDDEN",
    )
    assert success(profile.req("GET", "/layouts/typeGraph")) == saved
    malformed = object_doc("MalformedType")
    malformed_body = draft([malformed], base=1)
    del malformed["rid"]
    malformed["properties"] = []
    invalid_cs = success(profile.req("POST", "/changesets", json=malformed_body), 201)
    assert success(put(real, changeSetId=invalid_cs["id"]))["positions"] == real
    assert fingerprint(success(profile.req("GET", "/metadata/resources"))) == baseline
    live.stop()
    live.start()
    assert success(profile.req("GET", "/layouts/typeGraph"))["positions"] == real
