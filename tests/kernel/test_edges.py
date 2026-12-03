"""验证内核在临时档案中的行为。"""

import json
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy

import pytest

from server.kernel import AuthContext, DomainError, EntryPoint, OntologyService
from tests.fixtures.definitions import common, draft, object_doc, pack, property_doc, replace_op

from .conftest import Environment, approve, publish
from .test_workflow import assert_error, database_snapshot


def test_concurrent_merges_serialize_and_second_is_stale(env: Environment):
    first = env.service.create_changeset(env.operator, draft([object_doc("ConcurrentA")]))
    second = env.service.create_changeset(env.operator, draft([object_doc("ConcurrentB")]))
    reports = [approve(env, cs) for cs in (first, second)]

    def merge_one(index):
        try:
            return env.service.merge(
                env.reviewer, (first, second)[index]["id"], {"digest": reports[index]["digest"]}
            )["ontologyVersion"]
        except DomainError as exc:
            return exc.code

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(merge_one, (0, 1)))
    assert set(results) == {1, "CHANGESET_STALE"}
    assert env.service.resources(env.operator)["ontologyVersion"] == 1
    assert len(env.service.history(env.reviewer)["commits"]) == 1


def test_token_expires_inside_merge_rolls_back_everything(env: Environment):
    cs = env.service.create_changeset(env.operator, draft(pack()))
    report = approve(env, cs)
    before = database_snapshot(env)

    def expire(point):
        if point == "before_commit":
            env.clock.advance(28800)

    service = OntologyService(env.service.store, fault_injector=expire)
    assert_error(
        "TOKEN_INVALID",
        lambda: service.merge(env.reviewer, cs["id"], {"digest": report["digest"]}),
        401,
    )
    assert database_snapshot(env) == before


def test_evidence_registry_change_requires_new_review(env: Environment):
    cs = env.service.create_changeset(env.operator, draft(pack()))
    report = approve(env, cs)
    changed = OntologyService(env.service.store, evidence_registry={})
    assert_error(
        "APPROVAL_STALE",
        lambda: changed.merge(env.reviewer, cs["id"], {"digest": report["digest"]}),
        409,
    )
    assert env.service.changeset(env.operator, cs["id"])["state"] == "invalid"


def test_restricted_origin_is_retained_on_human_entry_and_default_mcp_role(env: Environment):
    for origin in (EntryPoint.LLM, EntryPoint.MCP, EntryPoint.HUMAN):
        grant = env.service.issue_token(
            env.operator, role="modelerMcp", operations={"models:read"}, origin=origin
        )
        ctx = AuthContext(grant.secret)
        info = env.service.whoami(ctx)
        assert info["source"] == ("mcp" if origin == EntryPoint.HUMAN else origin.value)
        assert info["operations"] == ["models:read"]
        assert_error(
            "OPERATION_FORBIDDEN", lambda ctx=ctx: env.service.create_changeset(ctx, draft(pack()))
        )


def test_property_replace_delete_and_group_member_shortcuts_use_same_gate(env: Environment):
    publish(env, draft(pack()))
    device = next(
        d for d in env.service.resources(env.operator)["resources"] if d["apiName"] == "Device"
    )
    extra = property_doc("serial", "Device")
    device["properties"].append(extra)
    publish(env, {"base_version": 1, "summary": "加字段", "operations": [replace_op(device)]})
    changed = deepcopy(extra)
    changed.update(displayName="序列号", version=2)
    common_op = {
        "opId": "property",
        "rationale": "编辑字段",
        "sourceRefs": [{"sourceId": "manual", "locator": "UI"}],
        "objectTypeRid": device["rid"],
        "expectedResourceVersion": 2,
        "targetRid": extra["rid"],
    }
    commit = publish(
        env,
        {
            "base_version": 2,
            "summary": "属性替换",
            "operations": [{**common_op, "op": "replaceProperty", "value": changed}],
        },
    )
    assert commit["snapshot"] != []
    op = {**common_op, "expectedResourceVersion": 3, "op": "deleteProperty"}
    publish(env, {"base_version": 3, "summary": "删除属性", "operations": [op]})
    group = next(
        d for d in env.service.resources(env.operator)["resources"] if d["kind"] == "typeGroup"
    )
    group_op = {
        "opId": "group",
        "op": "setGroupMembers",
        "rationale": "调整显式成员",
        "sourceRefs": [{"sourceId": "manual", "locator": "UI"}],
        "targetRid": group["rid"],
        "expectedResourceVersion": 1,
        "members": ["Device"],
    }
    publish(env, {"base_version": 4, "summary": "成员调整", "operations": [group_op]})
    resources = env.service.resources(env.operator)
    device = next(d for d in resources["resources"] if d["apiName"] == "Device")
    group = next(d for d in resources["resources"] if d["kind"] == "typeGroup")
    assert device["version"] == 4 and all(p["version"] == 4 for p in device["properties"])
    assert extra["rid"] not in {p["rid"] for p in device["properties"]}
    assert group["version"] == 2 and group["members"] == ["Device"]


@pytest.mark.parametrize("case", ["properties", "objects", "groups"])
def test_candidate_capacity_is_enforced_on_server(env: Environment, case):
    if case == "properties":
        doc = object_doc("ManyFields")
        doc["properties"] += [property_doc(f"field{i}", "ManyFields") for i in range(199)]
        docs = [doc]
    elif case == "objects":
        docs = [object_doc(f"ObjectNumber{i}") for i in range(201)]
    else:
        docs = [
            {
                **common("typeGroup", f"GroupNumber{i}"),
                "members": [],
                "color": "#607d8b",
                "displayOrder": i,
            }
            for i in range(51)
        ]
    cs = env.service.create_changeset(env.operator, draft(docs))
    report = env.service.validate(env.operator, cs["id"], 1)
    assert not report["valid"]
    assert next(r for r in report["ledger"] if r["id"] == "CAPACITY_LIMIT")["status"] == "failed"
    assert_error(
        "STATE_TRANSITION_INVALID",
        lambda: env.service.submit(
            env.operator, cs["id"], {"revision": 1, "digest": report["digest"]}
        ),
    )
    assert env.service.resources(env.operator)["resources"] == []


@pytest.mark.parametrize("bad", [0, True, "false"])
def test_reserved_capabilities_reject_coercion_or_claimed_implementation(env: Environment, bad):
    doc = object_doc("CapabilityTest")
    doc["capabilities"] = {"struct": {"supported": bad, "note": "后续阶段提供"}}
    cs = env.service.create_changeset(env.operator, draft([doc]))
    report = env.service.validate(env.operator, cs["id"], 1)
    assert not report["valid"]
    assert next(r for r in report["ledger"] if r["id"] == "OBJECT_FIELDS")["status"] == "failed"


def test_rid_change_kind_change_and_parent_child_overlap_are_rejected(env: Environment):
    publish(env, draft(pack()))
    current = next(
        d for d in env.service.resources(env.operator)["resources"] if d["apiName"] == "Device"
    )
    op = replace_op(current)
    op["value"] = {**current, "rid": object_doc("Different")["rid"]}
    cs = env.service.create_changeset(
        env.operator, {"base_version": 1, "summary": "坏身份", "operations": [op]}
    )
    report = env.service.validate(env.operator, cs["id"], 1)
    assert next(r for r in report["ledger"] if r["id"] == "RID_IMMUTABLE")["status"] == "failed"
    op = replace_op(current)
    op["resourceKind"] = "linkType"
    assert_error(
        "RID_IMMUTABLE",
        lambda: env.service.create_changeset(
            env.operator, {"base_version": 1, "summary": "坏 kind", "operations": [op]}
        ),
    )
    property_op = {
        "opId": "child",
        "op": "createProperty",
        "rationale": "与父路径冲突",
        "sourceRefs": [{"sourceId": "manual", "locator": "UI"}],
        "objectTypeRid": current["rid"],
        "expectedResourceVersion": 1,
        "value": property_doc("newField", "Device"),
    }
    cs = env.service.create_changeset(
        env.operator,
        {
            "base_version": 1,
            "summary": "冲突操作",
            "operations": [replace_op(current), property_op],
        },
    )
    report = env.service.validate(env.operator, cs["id"], 1)
    assert (
        next(r for r in report["ledger"] if r["id"] == "OPERATION_CONFLICT")["status"] == "failed"
    )


def test_disabling_protection_still_requires_review_and_layout_storage_is_separate(
    env: Environment,
):
    docs = pack()
    docs[0]["protected"] = True
    publish(env, draft(docs))
    document = next(
        d for d in env.service.resources(env.operator)["resources"] if d["apiName"] == "Device"
    )
    before = env.service.resources(env.operator)
    document["protected"] = False
    cs = env.service.create_changeset(
        env.operator,
        {"base_version": 1, "summary": "取消保护", "operations": [replace_op(document)]},
    )
    report = env.service.validate(env.operator, cs["id"], 1)
    assert_error(
        "STATE_TRANSITION_INVALID",
        lambda: env.service.merge(env.reviewer, cs["id"], {"digest": report["digest"]}),
    )
    assert env.service.resources(env.operator) == before
    with env.service.store.transaction() as db:
        db.execute("INSERT INTO layouts VALUES ('test', 'test-actor', 'typeGraph', '{}', 1)")
    assert env.service.resources(env.operator) == before


@pytest.mark.parametrize("corruption", ["unknown-field", "property-version"])
def test_schema_checks_untouched_dependencies_in_complete_candidate(env: Environment, corruption):
    publish(env, draft(pack()))
    with env.service.store.transaction() as db:
        row = db.execute(
            "SELECT rid, document_json FROM resources WHERE kind='objectType' LIMIT 1"
        ).fetchone()
        document = json.loads(row["document_json"])
        if corruption == "unknown-field":
            document["unknownField"] = "模拟不兼容的既有依赖"
        else:
            document["properties"][0]["version"] = 7
        db.execute(
            "UPDATE resources SET document_json=? WHERE rid=?", (json.dumps(document), row["rid"])
        )
    cs = env.service.create_changeset(env.operator, draft([object_doc("NewResource")], base=1))
    report = env.service.validate(env.operator, cs["id"], 1)
    assert not report["valid"]
    rule_id = "OBJECT_FIELDS" if corruption == "unknown-field" else "PROPERTY_VERSION_PARENT"
    assert next(r for r in report["ledger"] if r["id"] == rule_id)["status"] == "failed"
