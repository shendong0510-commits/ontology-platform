"""Read-only action previews use the same calculation as the operator form."""

from urllib.parse import parse_qs, urlsplit

import pytest

from tests.fixtures.bindings import consumer_scope, typed_catalog
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import common, draft
from tests.fixtures.http_host import success
from tests.rest.actions.test_action_requests import action_definition

from .test_protocol import call, issue, session


@pytest.mark.asyncio
async def test_scoped_preview_preserves_requests_and_returns_a_human_form(mcp_live):
    profile = mcp_live.archive()
    store = mcp_live.manager.open(profile.name)
    obj, binding, catalog = typed_catalog()
    obj["editsEnabled"] = True
    load_assets(store, catalog)
    action = action_definition()
    action["parameters"].extend(
        [
            {"apiName": "tags", "required": False, "dataType": {"base": "string", "array": True}},
            {"apiName": "note", "required": False, "dataType": {"base": "string", "array": False}},
        ]
    )
    scope = consumer_scope([obj])
    scope["actionTypes"] = [action["apiName"]]
    scope["operations"].append("actions:preview")
    empty = {**consumer_scope([obj], name="JustObjects"), "operations": scope["operations"]}
    hidden = {**action, **common("actionType", "Hidden")}
    profile.publish(draft([obj, binding, action, hidden, scope, empty]))
    parameters = {
        "item": {"objectType": "SampleRecord", "primaryKey": 1},
        "quantity": 4,
        "tags": ["需复核", "次日"],
        "note": "A&B / 次日",
    }
    saved = success(
        profile.req("POST", "/actions/AdjustUnits/preview", json={"parameters": parameters})
    )

    def count():
        with store.read() as db:
            return db.execute("SELECT COUNT(*) FROM action_requests").fetchone()[0]

    before = count()
    assert before == 1
    grant = issue(profile, "consumer", scope["operations"], scope)
    async with session(mcp_live, profile, grant) as (client, _, tools, _):
        annotations = tools["preview_action"].annotations
        assert annotations.read_only_hint and annotations.destructive_hint is False
        args = {"actionType": "AdjustUnits", "parameters": parameters}
        result = (await call(client, tools, "preview_action", args))["data"]
        assert (
            result["actionType"] == "AdjustUnits" and result["displayName"] == action["displayName"]
        )
        assert result["expectedEdits"] == saved["changes"] and result["parameters"] == parameters
        assert result["warnings"] == ["须由操作者提出"]
        address = urlsplit(result["submitHref"])
        assert (
            not address.scheme
            and not address.netloc
            and address.path == f"/p/{profile.name}/actions"
        )
        assert parse_qs(address.query) == {
            "action": ["AdjustUnits"],
            "p.item": ["1"],
            "p.quantity": ["4"],
            "p.note": ["A&B / 次日"],
        }
        assert (
            result["unprefilledParameters"] == ["tags"]
            and grant["token"] not in result["submitHref"]
        )
        await call(
            client,
            tools,
            "preview_action",
            {**args, "actionType": "Hidden"},
            "ACTION_TYPE_NOT_FOUND",
        )
        await call(
            client, tools, "preview_action", {**args, "parameters": {}}, "ACTION_PARAMETER_INVALID"
        )
    assert count() == before
    for ops, selected in [
        (["instances:read", "metadata:read"], scope),
        (scope["operations"], empty),
    ]:
        restricted = issue(profile, "consumer", ops, selected)
        async with session(mcp_live, profile, restricted) as (_, _, tools, _):
            assert "preview_action" not in tools
