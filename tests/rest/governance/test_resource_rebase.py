"""验证HTTP 接口在临时档案中的行为。"""

from copy import deepcopy

from tests.fixtures.definitions import draft, object_doc, replace_op
from tests.fixtures.http_host import error, success
from tests.rest.ontology.test_shared_properties import attach, shared_code


def change(profile, base, *documents):
    return success(
        profile.req(
            "POST",
            "/changesets",
            json={
                "base_version": base,
                "summary": "多域协作修改",
                "operations": [replace_op(doc) for doc in documents],
            },
        ),
        201,
    )


def plan_for(profile, cs):
    return success(profile.req("GET", f"/changesets/{cs['id']}/rebase"))


def apply_plan(profile, plan, choices=(), **kwargs):
    return profile.req(
        "POST",
        f"/changesets/{plan['changeSetId']}/rebase",
        json={
            "base_version": plan["baseVersion"],
            "targetVersion": plan["currentVersion"],
            "revision": plan["revision"],
            "planHash": plan["planHash"],
            "resolutions": list(choices),
        },
        **kwargs,
    )


def merge_rebased(profile, response):
    proposal, report = profile.approve(response["changeSet"])
    return success(
        profile.req(
            "POST",
            f"/proposals/{proposal['id']}/merge",
            role="reviewer",
            json={
                "base_version": response["changeSet"]["base_version"],
                "digest": report["digest"],
            },
        )
    )


def test_http_resource_rebase_preserves_parallel_changes_and_rechecks_conflicts(live):
    profile = live.archive()
    device, site = object_doc("Device"), object_doc("Facility")
    profile.publish(draft([device, site]))
    mine = {**device, "description": "阅读域的设备说明"}
    work = change(profile, 1, mine)
    old_proposal, old_report = profile.approve(work)
    current_site = {**site, "description": "工厂域补充的场地说明"}
    other = change(profile, 1, current_site)
    other_proposal, other_report = profile.approve(other)
    success(
        profile.req(
            "POST",
            f"/proposals/{other_proposal['id']}/merge",
            role="reviewer",
            json={"base_version": 1, "digest": other_report["digest"]},
        )
    )
    plan = plan_for(profile, work)
    assert plan["conflictCount"] == 0 and plan["requiresWithdrawal"]
    error(apply_plan(profile, plan), 409, "STATE_TRANSITION_INVALID")
    success(profile.req("POST", f"/changesets/{work['id']}/withdraw", json={"base_version": 1}))
    error(apply_plan(profile, plan), 409, "REBASE_PLAN_STALE")
    plan = plan_for(profile, work)
    rebased = success(apply_plan(profile, plan, headers={"Idempotency-Key": "align-disjoint"}))
    assert rebased["validation"]["valid"] and rebased["changeSet"]["state"] == "validated"
    assert rebased["changeSet"]["base_version"] == 2 and rebased["changeSet"]["revision"] == 2
    assert rebased["changeSet"]["activeProposal"] is None
    assert rebased["validation"]["digest"] != old_report["digest"]
    assert (
        success(apply_plan(profile, plan, headers={"Idempotency-Key": "align-disjoint"})) == rebased
    )
    assert success(profile.req("GET", f"/proposals/{old_proposal['id']}"))["status"] == "withdrawn"
    merge_rebased(profile, rebased)
    device = success(profile.req("GET", "/metadata/object-types/Device"))
    site = success(profile.req("GET", "/metadata/object-types/Facility"))
    assert (
        device["description"] == mine["description"]
        and site["description"] == current_site["description"]
    )

    conflict = change(profile, 3, {**device, "description": "我的新说明"})
    incoming = change(profile, 3, {**device, "description": "另一团队的新说明"})
    merge_rebased(profile, {"changeSet": incoming})
    plan = plan_for(profile, conflict)
    assert plan["conflictCount"] == 1
    row = next(row for row in plan["resources"] if row["decision"] == "conflict")
    assert row["base"]["description"] == mine["description"]
    assert row["current"]["description"] == "另一团队的新说明"
    assert row["candidate"]["description"] == "我的新说明"
    error(apply_plan(profile, plan), 409, "REBASE_RESOLUTION_REQUIRED")
    # A newer main commit invalidates every earlier conflict choice before any write.
    merge_rebased(
        profile, {"changeSet": change(profile, 4, {**site, "description": "再次更新场地"})}
    )
    choice = [{"resourceRid": device["rid"], "choice": "candidate"}]
    error(apply_plan(profile, plan, choice), 409, "REBASE_PLAN_STALE")
    assert success(profile.req("GET", f"/changesets/{conflict['id']}"))["revision"] == 1
    plan = plan_for(profile, conflict)
    current = next(
        row["current"] for row in plan["resources"] if row["resourceRid"] == device["rid"]
    )
    custom = {**current, "description": "双方确认的设备说明"}
    result = success(
        apply_plan(
            profile, plan, [{"resourceRid": device["rid"], "choice": "custom", "value": custom}]
        )
    )
    merge_rebased(profile, result)
    assert (
        success(profile.req("GET", "/metadata/object-types/Device"))["description"]
        == custom["description"]
    )
    facility = success(profile.req("GET", "/metadata/object-types/Facility"))
    assert facility["description"] == "再次更新场地"


def test_http_rebase_reprojects_shared_fields_and_keeps_invalid_resolution_editable(live):
    profile = live.archive()
    shared = shared_code()
    device = object_doc("Device")
    device["properties"][1] = attach(device["properties"][1], shared)
    profile.publish(draft([device, shared]))
    work = change(profile, 1, {**device, "description": "设备独立修改"})
    central = change(profile, 1, {**shared, "displayName": "当前中央名称"})
    merge_rebased(profile, {"changeSet": central})
    plan = plan_for(profile, work)
    assert plan["conflictCount"] == 0
    result = success(apply_plan(profile, plan))
    assert result["validation"]["valid"]
    proposed = next(doc for doc in result["validation"]["candidate"] if doc["rid"] == device["rid"])
    assert proposed["description"] == "设备独立修改"
    assert proposed["properties"][1]["displayName"] == "当前中央名称"
    merge_rebased(profile, result)
    device = success(profile.req("GET", "/metadata/object-types/Device"))
    first = change(profile, 3, {**device, "displayName": "候选名称"})
    second = change(profile, 3, {**device, "displayName": "主线名称"})
    merge_rebased(profile, {"changeSet": second})
    plan = plan_for(profile, first)
    wrong = deepcopy(device)
    wrong["titleProperty"] = "missing"
    response = success(
        apply_plan(
            profile, plan, [{"resourceRid": device["rid"], "choice": "custom", "value": wrong}]
        )
    )
    assert not response["validation"]["valid"]
    assert response["changeSet"]["state"] == "invalid"
    assert response["changeSet"]["base_version"] == 4
    assert success(profile.req("GET", "/metadata/object-types/Device"))["displayName"] == "主线名称"


def test_http_rebase_checks_original_versions_and_keeps_property_evidence(live):
    profile = live.archive()
    device, site = object_doc("Device"), object_doc("Facility")
    profile.publish(draft([device, site]))
    merge_rebased(profile, {"changeSet": change(profile, 1, {**device, "description": "当前说明"})})
    # The draft declares baseline v2 but its replacement still expects resource v1.
    outdated = change(profile, 2, {**device, "description": "旧全文不能冒充当前基线"})
    current = success(profile.req("GET", "/metadata/object-types/Device"))
    operations = []
    for index, prop in enumerate(current["properties"]):
        operations.append(
            {
                "opId": f"property-{index}",
                "op": "replaceProperty",
                "objectTypeRid": current["rid"],
                "targetRid": prop["rid"],
                "expectedResourceVersion": current["version"],
                "value": {**prop, "description": f"属性依据 {index}"},
                "rationale": f"第 {index} 项来源支持的属性更新",
                "sourceRefs": [
                    {"sourceId": "manual", "locator": f"property-{index}/source-{number}"}
                    for number in range(26)
                ],
            }
        )
    granular = success(
        profile.req(
            "POST",
            "/changesets",
            json={"base_version": 2, "summary": "保留每个属性的依据", "operations": operations},
        ),
        201,
    )
    merge_rebased(profile, {"changeSet": change(profile, 2, {**site, "description": "并行修改"})})
    error(profile.req("GET", f"/changesets/{outdated['id']}/rebase"), 422, "REBASE_INVALID_DRAFT")
    untouched = success(profile.req("GET", f"/changesets/{outdated['id']}"))
    assert untouched["operations"] == outdated["operations"]
    assert untouched["revision"] == 1
    result = success(apply_plan(profile, plan_for(profile, granular)))
    assert not result["validation"]["valid"]
    assert {
        rule["id"]
        for rule in result["validation"]["ledger"]
        if rule["severity"] == "Error" and rule["status"] == "failed"
    } == {"EVIDENCE_RESOLVE"}  # All 52 unregistered citations survive for normal validation.
    assert result["changeSet"]["operations"] == operations
    # If the same resource now conflicts, a full-resource choice cannot silently lose evidence.
    merge_rebased(
        profile,
        {"changeSet": change(profile, 3, {**current, "description": "同一资源也有主线修改"})},
    )
    plan = plan_for(profile, result["changeSet"])
    assert plan["conflictCount"] == 1
    error(
        apply_plan(profile, plan, [{"resourceRid": current["rid"], "choice": "candidate"}]),
        422,
        "REBASE_EVIDENCE_LIMIT",
    )
    retained = success(profile.req("GET", f"/changesets/{granular['id']}"))
    assert retained["operations"] == operations
    assert retained["revision"] == result["changeSet"]["revision"]
