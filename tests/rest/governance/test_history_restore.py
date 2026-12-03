"""验证HTTP 接口在临时档案中的行为。"""

from copy import deepcopy

from tests.fixtures.definitions import draft, link_doc, object_doc, replace_op
from tests.fixtures.http_host import error, success
from tests.rest.in_process import profile_host
from tests.rest.ontology.test_value_types import pin, value_type


def selection(doc, version=1):
    return {"rid": doc["rid"], "version": version}


def preview(profile, *selected):
    return profile.req("POST", "/history/restore/preview", json={"selections": list(selected)})


def confirm(profile, plan, *, single=False, **kwargs):
    selected = [selection(s, s["version"]) for s in plan["selections"]]
    data = {k: plan[k] for k in ("previewHash", "base_version")}
    if single:
        suffix = f"/history/{selected[0]['rid']}/{selected[0]['version']}/restore"
    else:
        suffix = "/history/restore"
        data["selections"] = selected
    return profile.req("POST", suffix, json=data, **kwargs)


def test_http_restore_deleted_resources_as_new_reviewed_versions(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        device, site = object_doc("Device"), object_doc("Facility")
        link = link_doc("DeviceFacility", "Device", "Facility", "site", "devices")
        profile.publish(draft([device, site, link]))
        operations = []
        for doc in (device, link):
            operation = replace_op(doc)
            operation.pop("value")
            operations.append({**operation, "op": "deleteResource"})
        profile.publish({"base_version": 1, "summary": "移除旧定义", "operations": operations})
        path = "/history?rid=" + device["rid"]
        before = success(profile.req("GET", path))["items"]
        reviews = success(profile.req("GET", "/proposals"))["items"]
        assert [(r["version"], r["deleted"]) for r in before] == [(1, False), (2, True)]
        rejected = success(preview(profile, selection(link)))
        assert not rejected["valid"]
        assert any(i["path"] == "/source" for i in rejected["issues"])
        error(confirm(profile, rejected), 422, "VALIDATION_FAILED")
        plan = success(preview(profile, selection(link), selection(device)))
        assert plan["valid"] and all(d["after"]["version"] == 3 for d in plan["diff"])
        key = {"headers": {"Idempotency-Key": "restore-missing-type-and-link"}}
        result = success(confirm(profile, plan, **key), 201)
        assert success(confirm(profile, plan, **key), 201) == result
        cs = result["changeSet"]
        assert cs["state"] == "draft" and cs["activeProposal"] is None
        assert cs["historyRestore"] == plan["selections"]
        assert success(profile.req("GET", path))["items"] == before
        assert success(profile.req("GET", f"/changesets/{cs['id']}/diff"))["diff"] == plan["diff"]
        proposal, validated = profile.approve(cs)
        success(
            profile.req(
                "POST",
                f"/proposals/{proposal['id']}/merge",
                role="reviewer",
                json={"base_version": 2, "digest": validated["digest"]},
            )
        )
        after = success(profile.req("GET", path))["items"]
        assert after[:2] == before and after[2]["version"] == 3 and not after[2]["deleted"]
        assert after[2]["commit"]["changeSetId"] == cs["id"]
        assert after[2]["document"]["properties"][0]["version"] == 3
        retained = success(profile.req("GET", "/proposals"))["items"]
        assert all(original in retained for original in reviews)
        no_op = success(preview(profile, selection(device)))
        assert no_op["noOp"] and no_op["valid"]
        error(confirm(profile, no_op, single=True), 409, "RESTORE_NO_CHANGES")
        # Selecting a tombstone proposes a deletion and checks active inbound references.
        removal = success(preview(profile, selection(device, 2)))
        assert not removal["valid"] and any(
            i["resourceRid"] == link["rid"] for i in removal["issues"]
        )
        error(preview(profile, selection(site, 913)), 404, "RESOURCE_NOT_FOUND")
        error(preview(profile, selection(site), selection(site)), 422, "SCHEMA_INVALID")
        error(confirm(profile, plan), 409, "RESTORE_PREVIEW_STALE")


def test_http_restore_exact_contracts_and_removed_properties(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        measure = value_type("Identifier", "string", {"minLength": 1})
        obj = object_doc("Device")
        obj["properties"][1]["valueType"] = pin(measure)
        profile.publish(draft([obj, measure]))
        changed = deepcopy(obj)
        changed["properties"].pop()
        changed["titleProperty"] = "id"
        next_release = {**measure, "valueVersion": "2.0.0", "constraints": {"maxLength": 15}}
        profile.publish(
            {
                "summary": "变更定义与约束",
                "base_version": 1,
                "operations": [replace_op(changed), replace_op(next_release)],
            }
        )
        plan = success(preview(profile, selection(obj), selection(measure)))
        assert plan["valid"] and not plan["noOp"]
        assert any(d["path"] == "/valueVersion" and d["after"] == "1.0.0" for d in plan["diff"])
        assert any(
            d["path"] == "/releases" and d["after"][0]["valueVersion"] == "2.0.0"
            for d in plan["diff"]
        )
        single = success(preview(profile, selection(obj)))
        error(confirm(profile, single, role="reviewer"), 403, "OPERATION_FORBIDDEN")
        cs = success(confirm(profile, single, single=True), 201)["changeSet"]
        proposal, checked = profile.approve(cs)
        success(
            profile.req(
                "POST",
                f"/proposals/{proposal['id']}/merge",
                role="reviewer",
                json={"base_version": 2, "digest": checked["digest"]},
            )
        )
        recovered = success(profile.req("GET", "/metadata/resources/" + obj["rid"]))
        assert recovered["properties"][1]["valueType"] == pin(measure)
        assert recovered["properties"][1]["rid"] == obj["properties"][1]["rid"]
        assert recovered["version"] == 3


def test_http_restore_explains_missing_exact_history(tmp_path, monkeypatch):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        measure = value_type("Identifier", "string", {"minLength": 1})
        obj = object_doc("Device")
        obj["properties"][1]["valueType"] = pin(measure)
        # Represent a legacy archive that stored the definition but lacked its exact contract.
        with monkeypatch.context() as patch:
            patch.setattr("server.kernel.governance.merging.insert_contract", lambda *_: None)
            profile.publish(draft([obj, measure]))
        changed = deepcopy(obj)
        changed["properties"][1]["valueType"] = None
        profile.publish(
            {
                "summary": "解除精确引用",
                "base_version": 1,
                "operations": [replace_op(changed)],
            }
        )
        plan = success(preview(profile, selection(obj)))
        issue = next(i for i in plan["issues"] if i.get("contractRid") == measure["rid"])
        assert not plan["valid"] and issue["contractVersion"] == "1.0.0"
        assert issue["path"].endswith("/valueType") and "缺失" in issue["message"]
        error(confirm(profile, plan, single=True), 422, "VALIDATION_FAILED")
