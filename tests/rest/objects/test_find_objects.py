import pytest

from tests.fixtures.bindings import consumer_scope, typed_catalog
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import draft
from tests.fixtures.http_host import error, success
from tests.mcp_integration.test_protocol import issue
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.in_process import profile_host


@pytest.mark.parametrize("materialized", [False, True], ids=["virtual", "index"])
def test_edit_matching_uses_name_role_but_keeps_codes_searchable(tmp_path, materialized):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        obj, binding, catalog = typed_catalog()
        props = {p["apiName"]: p for p in obj["properties"]}
        props["name"]["semanticRole"] = (
            "identifier"  # This type displays a business code as its title.
        )
        props["tags"].update(searchable=True, semanticRole="name")
        props["optional"]["searchable"] = True
        first = catalog["tables"][0]["rows"][0]
        first.update(name="M4BX", tags=["维修南区泵"], optional="Q6DZ")
        if materialized:
            binding["readMode"] = "materialized"
        load_assets(host.manager.open(profile.name), catalog)
        scope = consumer_scope([obj])
        scope["properties"]["SampleRecord"].remove("tags")
        profile.publish(draft([obj, binding, scope]))
        if materialized:
            success(profile.req("POST", "/read-models/SampleRecord/build", json={}))

        def find(term, *fields):
            response = success(
                profile.req(
                    "POST",
                    "/objects/SampleRecord/find",
                    json={"text": term, **({"properties": list(fields)} if fields else {})},
                )
            )
            assert response["mode"] == ("index" if materialized else "scan")
            return [(r["matchedProperty"], r["matchedText"], r["match"]) for r in response["items"]]

        assert find("维修区泵", "tags") == [("tags", "维修南区泵", "fuzzy")]
        assert find("M4AX", "name") == []
        assert find("Q6AZ", "optional") == []
        assert find("Ｍ４ ｂ", "name") == [("name", "M4BX", "prefix")]
        assert find("Q6DZ", "optional") == [("optional", "Q6DZ", "exact")]
        grant = issue(profile, "consumer", ["instances:read"], scope)
        path = "/objects/SampleRecord/find"
        assert (
            success(consume(profile, grant, "POST", path, json={"text": "维修南"}))["items"] == []
        )
        for denied in ("tags", "unknown"):
            error(
                consume(
                    profile, grant, "POST", path, json={"text": "维修南", "properties": [denied]}
                ),
                422,
                "SCHEMA_INVALID",
            )
