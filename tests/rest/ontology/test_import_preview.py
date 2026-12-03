"""验证HTTP 接口在临时档案中的行为。"""

from server.kernel.ontology.yaml_codec import dumps
from tests.fixtures.http_host import error, success
from tests.rest.ontology.test_yaml import package


def test_http_import_preview_and_confirmation(live):
    profile = live.archive()
    before = success(profile.req("GET", "/changesets"))["total"]
    from tests.fixtures.definitions import pack

    content = dumps(package(pack()))
    preview = success(
        profile.req(
            "POST",
            "/imports/preview",
            json={
                "base_version": 0,
                "yaml": content,
            },
        )
    )
    assert preview["persisted"] is False and preview["validation"]["valid"]
    assert success(profile.req("GET", "/changesets"))["total"] == before
    error(
        profile.req(
            "POST",
            "/imports/preview",
            role="reviewer",
            json={
                "base_version": 0,
                "yaml": content,
            },
        ),
        403,
        "OPERATION_FORBIDDEN",
    )
    rejected = error(
        profile.req(
            "POST",
            "/imports/preview",
            json={
                "base_version": 0,
                "yaml": "x: 1\nx: 2",
            },
        ),
        422,
        "YAML_DUPLICATE_KEY",
    )
    assert rejected["details"][0]["line"] == 2 and rejected["details"][0]["key"] == "x"
    imported = success(
        profile.req(
            "POST",
            "/imports",
            json={
                "base_version": 0,
                "yaml": content,
                "previewHash": preview["previewHash"],
            },
            headers={"Idempotency-Key": "preview-confirm"},
        ),
        201,
    )
    replay = success(
        profile.req(
            "POST",
            "/imports",
            json={
                "base_version": 0,
                "yaml": content,
                "previewHash": preview["previewHash"],
            },
            headers={"Idempotency-Key": "preview-confirm"},
        ),
        201,
    )
    assert imported == replay
    assert len(imported["changeSet"]["operations"]) == preview["counts"]["added"]
    error(
        profile.req(
            "POST",
            "/imports",
            json={
                "base_version": 0,
                "yaml": dumps(package()),
                "previewHash": preview["previewHash"],
            },
        ),
        409,
        "IMPORT_PREVIEW_STALE",
    )
