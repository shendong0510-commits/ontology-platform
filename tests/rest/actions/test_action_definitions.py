"""验证HTTP 接口在临时档案中的行为。"""

from copy import deepcopy

from server.kernel.ontology.yaml_codec import loads
from tests.fixtures.bindings import typed_catalog
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import common, draft, object_doc, replace_op
from tests.fixtures.http_host import error, success
from tests.rest.in_process import profile_host
from tests.rest.ontology.test_shared_properties import reject_validation


def test_action_definition_review_references_and_yaml(tmp_path):
    target = object_doc("Warehouse")
    action = {
        **common("actionType", "RenameWarehouse"),
        "displayName": "更改仓库名称",
        "description": "将仓库显示名称设为输入值",
        "parameters": [
            {
                "apiName": "target",
                "dataType": {"base": "objectRef", "objectType": "Warehouse", "array": False},
                "required": True,
            },
            {
                "apiName": "label",
                "dataType": {"base": "string", "array": False},
                "required": True,
                "defaultValue": {"literal": "Central"},
                "validation": {"minLength": 1},
            },
        ],
        "rules": [
            {
                "kind": "modifyObject",
                "targetParameter": "target",
                "set": {"name": {"parameter": "label"}},
            }
        ],
        "submissionCriteria": {
            "all": [
                {
                    "op": "eq",
                    "left": {"context": "role"},
                    "right": {"literal": "operator"},
                    "failureMessage": "仅限操作者提交",
                }
            ]
        },
        "toolDescription": "修改仓库显示名称",
        "parameterOrder": ["target", "label"],
    }
    with profile_host(tmp_path) as host:
        profile = host.archive()
        profile.publish(draft([action, target]))
        read = f"/metadata/resources/{action['rid']}"
        assert success(profile.req("GET", read)) == action
        catalog = success(profile.req("GET", "/metadata/resources", params={"kind": "actionType"}))
        assert [item["rid"] for item in catalog["items"]] == [action["rid"]]

        def rejected(doc, rule):
            cs = success(
                profile.req(
                    "POST",
                    "/changesets",
                    json={
                        "summary": "检查候选",
                        "base_version": 1,
                        "operations": [replace_op(doc)],
                    },
                ),
                201,
            )
            return reject_validation(profile, cs, rule)

        unsupported = {**action, "rules": [{"kind": "sendMessage", "targetParameter": "target"}]}
        assert rejected(unsupported, "ACTION_RULE_CONTRACT")[0]["code"] == "ACTION_RULE_UNSUPPORTED"

        renamed = deepcopy(target)
        renamed["titleProperty"] = renamed["properties"][1]["apiName"] = "newName"
        missing = rejected(renamed, "REFERENCE_RESOLVE")
        assert any(
            f["resourceRid"] == action["rid"] and f["path"] == "/rules/0/set/name" for f in missing
        )

        exported = success(profile.req("GET", "/exports"))["yaml"]
        assert loads(exported)["ontology"]["actionTypes"] == [action]
        copy = host.archive("copy")
        body = {"yaml": exported, "base_version": 0}
        preview = success(copy.req("POST", "/imports/preview", json=body))
        assert not preview["persisted"] and preview["validation"]["valid"]
        imported = success(copy.req("POST", "/imports", json=body), 201)["changeSet"]
        proposal, report = copy.approve(imported)
        success(
            copy.req(
                "POST",
                f"/proposals/{proposal['id']}/merge",
                role="reviewer",
                json={"base_version": 0, "digest": report["digest"]},
            )
        )
        assert success(copy.req("GET", read)) == action


def test_action_preview_preserves_typed_form_values(tmp_path):
    obj, binding, catalog = typed_catalog()
    obj["editsEnabled"] = True
    target = {
        "apiName": "item",
        "required": True,
        "dataType": {
            "base": "objectRef",
            "objectType": obj["apiName"],
            "array": False,
        },
    }
    fields = {"tags": "aliases", "flag": "enabled", "optional": "note"}
    action = {
        **common("actionType", "EditFormValues"),
        "parameters": [
            target,
            *[
                {
                    "apiName": fields[p["apiName"]],
                    "dataType": p["dataType"],
                    "required": p["required"],
                }
                for p in obj["properties"]
                if p["apiName"] in fields
            ],
        ],
        "rules": [
            {
                "kind": "modifyObject",
                "targetParameter": "item",
                "set": {name: {"parameter": param} for name, param in fields.items()},
            }
        ],
        "submissionCriteria": {
            "all": [
                {
                    "op": "eq",
                    "left": {"parameter": name},
                    "right": {"literal": value},
                    "failureMessage": "类型或值不匹配",
                }
                for name, value in [("aliases", ["x", "x"]), ("enabled", False), ("note", None)]
            ]
        },
    }
    with profile_host(tmp_path) as host:
        profile = host.archive()
        load_assets(host.manager.open(profile.name), catalog)
        profile.publish(draft([obj, binding, action]))
        ref = {"objectType": obj["apiName"], "primaryKey": 1}
        form = {"item": ref, "aliases": ["x", "x"], "enabled": False}
        path = "/actions/EditFormValues/preview"
        result = success(profile.req("POST", path, json={"parameters": form}))
        assert result["submittable"] and result["parameters"] == {**form, "note": None}
        assert {c["property"]: c["after"] for c in result["changes"]} == {
            "tags": ["x", "x"],
            "flag": False,
            "optional": None,
        }
        for bad in ({"enabled": 0}, {"item": {**ref, "primaryKey": True}}, {"item": {"id": 1}}):
            error(
                profile.req("POST", path, json={"parameters": {**form, **bad}}),
                422,
                "ACTION_PARAMETER_INVALID",
            )
