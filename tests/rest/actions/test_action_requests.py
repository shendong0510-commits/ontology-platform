"""验证HTTP 接口在临时档案中的行为。"""

from server.kernel import AuthContext
from server.kernel.objects.object_edits import ObjectEditService
from tests.fixtures.bindings import object_map, typed_catalog
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import common, draft, object_doc, replace_op
from tests.fixtures.http_host import error, success
from tests.rest.in_process import profile_host
from tests.rest.objects.test_object_property_edits import patch


def action_definition():
    return {
        **common("actionType", "AdjustUnits"),
        "parameters": [
            {
                "apiName": "item",
                "dataType": {
                    "base": "objectRef",
                    "array": False,
                    "objectType": "SampleRecord",
                },
                "required": True,
            },
            {
                "apiName": "quantity",
                "dataType": {"base": "integer", "array": False},
                "required": False,
                "defaultValue": {"literal": 8},
                "validation": {"minimum": 1},
            },
        ],
        "rules": [
            {
                "kind": "modifyObject",
                "targetParameter": "item",
                "set": {"units": {"parameter": "quantity"}, "flag": {"literal": True}},
            }
        ],
        "submissionCriteria": {
            "all": [
                {
                    "op": "lte",
                    "left": {"parameter": "quantity"},
                    "right": {"literal": 10},
                    "failureMessage": "单次调整不能超过10",
                },
                {
                    "op": "eq",
                    "left": {"context": "role"},
                    "right": {"literal": "operator"},
                    "failureMessage": "须由操作者提出",
                },
            ]
        },
    }


def test_action_approval_keeps_objects_unchanged(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        obj, binding, catalog = typed_catalog()
        obj["editsEnabled"] = True
        obj["displayName"] = "测试记录"
        for prop in obj["properties"]:
            if prop["apiName"] in {"units", "flag"}:
                prop["displayName"] = {"units": "件数", "flag": "已标记"}[prop["apiName"]]
        load_assets(store, catalog)
        action = action_definition()
        action.update(displayName="调整数量", description="调整记录的件数并标记")
        action["parameters"][0]["displayName"] = "目标记录"
        action["parameters"][1]["displayName"] = "新件数"
        action["submissionCriteria"]["all"].append(
            {
                "op": "gt",
                "left": {"objectProperty": {"parameter": "item", "property": "units"}},
                "right": {"literal": 0},
                "failureMessage": "目标件数须大于零",
            }
        )
        profile.publish(draft([obj, binding, action]))
        before_source = store.assets_path.read_bytes()
        object_path = "/objects/SampleRecord/1"
        before = success(profile.req("GET", object_path))
        path = "/actions/AdjustUnits"
        params = {"item": {"objectType": "SampleRecord", "primaryKey": 1}}

        def preview(**extra):
            return success(
                profile.req("POST", path + "/preview", json={"parameters": {**params, **extra}})
            )

        def submit(doc):
            return profile.req(
                "POST",
                path + "/proposals",
                json={
                    "previewId": doc["previewId"],
                    "digest": doc["digest"],
                },
            )

        valid = success(profile.req("POST", path + "/validate", json={"parameters": params}))
        assert valid["submittable"] and "previewId" not in valid
        p = preview()
        snapshot = p["definitionSnapshot"]
        assert snapshot == {
            "displayName": "调整数量",
            "description": "调整记录的件数并标记",
            "parameters": {"item": "目标记录", "quantity": "新件数"},
            "objectTypes": {
                "SampleRecord": {
                    "displayName": "测试记录",
                    "properties": {
                        "units": "件数",
                        "flag": "已标记",
                    },
                }
            },
            "criteria": [
                {
                    "index": 0,
                    "description": "新件数小于或等于10",
                    "failureMessage": "单次调整不能超过10",
                },
                {
                    "index": 1,
                    "description": '提出人的角色等于"operator"',
                    "failureMessage": "须由操作者提出",
                },
                {
                    "index": 2,
                    "description": "目标记录的件数大于0",
                    "failureMessage": "目标件数须大于零",
                },
            ],
        }
        limited = success(
            profile.req(
                "POST",
                "/tokens",
                json={
                    "role": "operator",
                    "operations": ["actions:preview", "instances:read"],
                },
            ),
            201,
        )
        limited_preview = success(
            host.req(
                "POST",
                f"/api/v1/profiles/{profile.name}{path}/preview",
                token=limited["token"],
                json={"parameters": params},
            )
        )
        assert limited_preview["submittable"] and "definitionSnapshot" not in limited_preview
        assert p["parameters"]["quantity"] == 8
        assert {c["property"]: (c["before"], c["after"]) for c in p["changes"]} == {
            "units": (2, 8),
            "flag": (False, True),
        }
        assert valid["digest"] == p["digest"] and p["definitionVersion"] == 1
        pending = success(submit(p), 201)
        assert pending["status"] == "pending" and success(submit(p), 201)["id"] == pending["id"]
        detail_path = "/action-proposals/" + pending["id"]
        review_body = {"digest": p["digest"], "decision": "approve"}
        error(
            profile.req("POST", detail_path + "/review", json=review_body),
            403,
            "OPERATION_FORBIDDEN",
        )
        approved = success(
            profile.req("POST", detail_path + "/review", role="reviewer", json=review_body)
        )
        assert approved["status"] == "approved" and approved["reviewedBy"] != approved["proposedBy"]
        assert "bindingRid" not in approved["objects"][0]["sourceState"]
        assert success(profile.req("GET", detail_path))["status"] == "approved"
        assert (
            success(profile.req("GET", detail_path, role="reviewer"))["definitionSnapshot"]
            == snapshot
        )
        error(
            profile.req("GET", "/metadata/resources", role="reviewer"), 403, "OPERATION_FORBIDDEN"
        )
        queue = success(profile.req("GET", "/action-proposals", role="reviewer"))
        assert queue["total"] == 1 and queue["items"][0]["actionDisplayName"] == "调整数量"
        assert success(profile.req("GET", object_path))["properties"] == before["properties"]
        with store.read() as db:
            assert (
                db.execute(
                    "SELECT 1 FROM profile_meta WHERE key='objectEditFormatVersion'"
                ).fetchone()
                is None
            )
        assert store.assets_path.read_bytes() == before_source

        disallowed = preview(quantity=11)
        assert (
            not disallowed["submittable"]
            and disallowed["criteria"][0]["reason"] == "单次调整不能超过10"
        )
        error(submit(disallowed), 422, "ACTION_CONDITIONS_FAILED")
        error(
            profile.req("POST", path + "/preview", json={"parameters": {**params, "quantity": 0}}),
            422,
            "ACTION_PARAMETER_INVALID",
        )
        rejected = success(submit(preview(quantity=5)), 201)
        reject = {"digest": rejected["digest"], "decision": "reject", "comment": "数量有误"}
        assert (
            success(
                profile.req(
                    "POST",
                    "/action-proposals/" + rejected["id"] + "/review",
                    role="reviewer",
                    json=reject,
                )
            )["status"]
            == "rejected"
        )

        # Prepare one later edit only through the existing internal trusted fixture.
        waiting_preview = preview(quantity=6)
        waiting = success(submit(preview(quantity=7)), 201)
        editor, ctx = ObjectEditService(store), AuthContext(profile.operator)
        editor.apply_patches(
            ctx,
            [patch(editor, ctx, "SampleRecord", 1, {"units": 4})],
            idempotency_key="change-target",
        )
        assert (
            error(submit(waiting_preview), 409, "ACTION_PREVIEW_STALE")["details"][0]["code"]
            == "ACTION_OBJECT_CHANGED"
        )
        error(
            profile.req(
                "POST",
                "/action-proposals/" + waiting["id"] + "/review",
                role="reviewer",
                json={"decision": "approve", "digest": waiting["digest"]},
            ),
            409,
            "ACTION_PREVIEW_STALE",
        )
        assert success(profile.req("GET", detail_path))["status"] == "expired"
        assert success(profile.req("GET", object_path))["properties"]["units"] == 4

        another = preview()
        profile.publish(
            {
                "base_version": 1,
                "summary": "更新说明",
                "operations": [
                    replace_op({**action, "displayName": "重新调整", "description": "再次调整"})
                ],
            }
        )
        reason = error(submit(another), 409, "ACTION_PREVIEW_STALE")["details"][0]
        assert reason["code"] == "ACTION_DEFINITION_CHANGED"
        assert preview()["definitionSnapshot"]["displayName"] == "重新调整"
        archived = success(profile.req("GET", detail_path, role="reviewer"))
        assert archived["status"] == "expired" and archived["definitionSnapshot"] == snapshot


def test_action_rechecks_published_input_after_virtual_target_observation(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        target, binding, catalog = typed_catalog()
        load_assets(store, catalog)
        asset = binding["assetId"]
        snapshot = object_doc("ObservedRecord")
        snapshot["properties"][0]["dataType"]["base"] = "integer"
        snapshot_map = object_map("ObservedRecord", asset, {"id": "id", "name": "name"})
        snapshot_map["readMode"] = "materialized"
        profile.publish(draft([snapshot, snapshot_map]))
        success(profile.req("POST", "/read-models/ObservedRecord/build", json={}))

        # The new virtual binding is governed against the changed source; the previously
        # published read model has not observed that change when the action starts.
        change_source(store, asset, "set-value", row=1, column="name", value="已调整")
        target["editsEnabled"] = True
        action = action_definition()
        action["parameters"].insert(
            0,
            {
                "apiName": "reference",
                "required": True,
                "dataType": {"base": "objectRef", "array": False, "objectType": "ObservedRecord"},
            },
        )
        action["submissionCriteria"]["all"].append(
            {
                "op": "eq",
                "left": {"objectProperty": {"parameter": "reference", "property": "name"}},
                "right": {"literal": "同名"},
                "failureMessage": "参考记录名称已改变",
            }
        )
        profile.publish(draft([target, binding, action], base=1))
        assert success(profile.req("GET", "/read-models/ObservedRecord"))["state"] == "ready"
        params = {
            "reference": {"objectType": "ObservedRecord", "primaryKey": 1},
            "item": {"objectType": "SampleRecord", "primaryKey": 1},
        }
        error(
            profile.req("POST", "/actions/AdjustUnits/preview", json={"parameters": params}),
            409,
            "READ_MODEL_SOURCE_CHANGED",
        )
        error(profile.req("GET", "/objects/ObservedRecord/1"), 409, "READ_MODEL_SOURCE_CHANGED")
