import pytest

from tests.fixtures.bindings import consumer_scope
from tests.fixtures.definitions import draft, object_doc
from tests.fixtures.http_host import success

from .test_protocol import call, issue, session


@pytest.mark.asyncio
async def test_scope_projects_roles_with_their_properties(mcp_live):
    p = mcp_live.archive()
    obj = object_doc("Voucher")
    obj["properties"][0]["semanticRole"] = "sourceRecordId"
    obj["properties"][1]["semanticRole"] = "sourceSystem"
    scope = consumer_scope([obj], name="VoucherRead")
    scope["properties"]["Voucher"] = ["id"]
    p.publish(draft([obj, scope]))
    token = issue(p, "consumer", ["metadata:read"], scope)
    rest = success(
        mcp_live.req(
            "GET",
            f"/api/v1/profiles/{p.name}/metadata/resources/{obj['rid']}",
            token=token["token"],
        )
    )
    async with session(mcp_live, p, token) as (client, _, tools, _):
        detail = (await call(client, tools, "get_type", {"apiName": "Voucher"}))["data"]
        catalog = (await call(client, tools, "describe_ontology", {"kind": "objectType"}))["data"][
            "items"
        ][0]
    for view in (rest, detail, catalog):
        assert [(field["apiName"], field.get("semanticRole")) for field in view["properties"]] == [
            ("id", "sourceRecordId")
        ]
