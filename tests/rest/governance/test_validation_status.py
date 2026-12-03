"""验证HTTP 接口在临时档案中的行为。"""

from tests.fixtures.definitions import draft, link_doc, object_doc
from tests.fixtures.http_host import error, success


def test_status_suggestions_readonly(live):
    profile = live.owner
    a, b = object_doc("Alpha"), object_doc("Beta")
    link = link_doc("AlphaBeta", "Alpha", "Beta", "beta", "alphas")
    link["status"] = "active"
    cs = success(profile.req("POST", "/changesets", json=draft([a, b, link])), 201)
    path = f"/changesets/{cs['id']}"
    before = success(profile.req("GET", path))
    suggestions = success(profile.req("GET", path + "/status-suggestions"))
    assert suggestions["statusSuggestions"][0]["targetStatus"] == "experimental"
    assert success(profile.req("GET", path)) == before
    assert success(profile.req("GET", "/metadata/resources"))["items"] == []
    rejected = error(
        profile.req("POST", path + "/validate", json={"base_version": 0, "revision": 1}),
        422,
        "VALIDATION_FAILED",
    )
    assert rejected["details"][0]["statusSuggestions"] == suggestions["statusSuggestions"]
    assert success(profile.req("GET", path + "/status-suggestions", role="reviewer"))[
        "statusSuggestions"
    ]
    error(live.req("GET", f"/api/v1/profiles/owner{path}/status-suggestions"), 401, "TOKEN_INVALID")
