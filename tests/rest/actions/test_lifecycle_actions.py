"""验证HTTP 接口在临时档案中的行为。"""

from tests.fixtures.bindings import typed_catalog
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import common, draft
from tests.fixtures.http_host import error, success
from tests.rest.actions.test_action_execution import command
from tests.rest.actions.test_relation_actions import approve
from tests.rest.in_process import profile_host


def lifecycle_action(api_name, kind, fields=None):
    rule = {"kind": kind, "targetParameter": "record"}
    if fields is not None:
        rule["set"] = fields
    return {
        **common("actionType", api_name),
        "parameters": [
            {
                "apiName": "record",
                "required": True,
                "dataType": {"base": "objectRef", "objectType": "SampleRecord", "array": False},
            }
        ],
        "rules": [rule],
        "submissionCriteria": {"all": []},
    }


def test_source_delete_recreate_and_undo_keep_distinct_generations(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        obj, binding, assets = typed_catalog()
        obj["editsEnabled"] = True
        for prop in obj["properties"]:
            prop["required"] = prop["apiName"] in {"id", "name"}
        create = lifecycle_action("CreateRecord", "createObject", {"name": {"literal": "重建"}})
        delete = lifecycle_action("DeleteRecord", "deleteObject")
        incomplete = lifecycle_action("IncompleteRecord", "createObject", {})
        load_assets(store, assets)
        profile.publish(draft([obj, binding, create, delete, incomplete]))
        baseline = store.assets_path.read_bytes()
        path = "/objects/SampleRecord/1"
        params = {"parameters": {"record": {"objectType": "SampleRecord", "primaryKey": 1}}}

        def preview(action):
            return profile.req("POST", f"/actions/{action['apiName']}/preview", json=params)

        def execute(plan, key):
            accepted = approve(profile, plan)
            return success(command(profile, accepted, "execute", key))

        original = success(profile.req("GET", path))["properties"]
        error(preview(create), 409, "OBJECT_ALREADY_EXISTS")
        plan = success(preview(delete))
        assert plan["changes"][0]["before"] == {"generation": 0, "properties": original}
        assert plan["changes"][0]["after"] is None
        stale = approve(profile, plan)
        assert success(profile.req("GET", path))["properties"] == original
        removed = execute(success(preview(delete)), "delete")
        error(profile.req("GET", path), 404, "OBJECT_NOT_FOUND")
        undone = success(command(profile, removed, "undo", "restore-source"))
        assert undone["undo"]["changes"][0]["after"]["properties"] == original
        assert success(profile.req("GET", path))["properties"] == original
        error(command(profile, stale, "execute", "old-delete"), 409, "ACTION_PREVIEW_STALE")

        execute(success(preview(delete)), "delete-again")
        error(preview(incomplete), 422, "OBJECT_EDIT_REQUIRED")
        create_plan = success(preview(create))
        error(profile.req("GET", path), 404, "OBJECT_NOT_FOUND")
        created = execute(create_plan, "create")
        row = success(profile.req("GET", path))
        assert row["generation"] == 1 and row["properties"]["name"] == "重建"
        assert row["properties"]["units"] is None
        assert created["execution"]["changes"][0]["after"]["properties"] == row["properties"]
        undone = success(command(profile, created, "undo", "restore-tombstone"))
        assert undone["undo"]["changes"][0]["after"] is None
        error(profile.req("GET", path), 404, "OBJECT_NOT_FOUND")
        execute(success(preview(create)), "create-new-generation")
        assert success(profile.req("GET", path))["generation"] == 2
        assert store.assets_path.read_bytes() == baseline
