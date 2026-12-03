"""验证内核在临时档案中的行为。"""

from copy import deepcopy

import pytest

from server.kernel.governance.rules import (
    ENABLED_RULES,
    MODEL_RULES,
    STAGES,
    CheckContext,
    RuleRegistry,
)
from server.kernel.objects.object_edits import ObjectEditService
from server.kernel.ontology.candidate import Candidate
from tests.fixtures.bindings import library_bindings, typed_catalog
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import create_op, draft, object_doc, pack, property_doc, replace_op
from tests.rest.actions.test_action_requests import action_definition
from tests.rest.functions.test_expression_functions import quantity_function
from tests.rest.objects.test_interface_queries import implements, interface, slot
from tests.rest.objects.test_object_property_edits import patch
from tests.rest.ontology.test_shared_properties import attach, shared_code
from tests.rest.ontology.test_value_types import pin, value_type

from .conftest import publish


def scenario(rule, negative):
    docs = pack()
    base = {}
    operations = None
    if rule in {
        "ACTION_PARAMETER_CONTRACT",
        "ACTION_DEFAULT_REFERENCE",
        "ACTION_RULE_CONTRACT",
        "SUBMISSION_CRITERIA_VALID",
    }:
        action = action_definition()
        docs = [typed_catalog()[0], action]
        if negative:
            if rule == "ACTION_PARAMETER_CONTRACT":
                action["parameters"][1]["apiName"] = action["parameters"][0]["apiName"]
            elif rule == "ACTION_DEFAULT_REFERENCE":
                action["parameters"][1]["defaultValue"] = {"literal": "bad"}
            elif rule == "ACTION_RULE_CONTRACT":
                action["rules"][0]["kind"] = "unsupportedRule"
            else:
                action["submissionCriteria"]["all"][0]["op"] = "unknown"
    if rule == "FUNCTION_VERSION_VALID":
        function = quantity_function()
        docs = [*library_bindings()[0], function]
        if negative:
            function["implementationVersion"] = "latest"
    if rule == "INTERFACE_COMPATIBLE":
        obj = object_doc("NamedRecord")
        contract = interface("NamedSubject", [slot("caption")])
        obj["implements"] = [implements("NamedSubject", {} if negative else {"caption": "name"})]
        docs = [contract, obj]
    if rule == "SPT_COMPATIBLE":
        obj, shared = object_doc("TaggedRecord"), shared_code()
        prop = obj["properties"][1]
        prop.update(attach(prop, shared))
        if negative:
            prop["description"] = "本地覆盖了共享属性的说明"
        docs = [shared, obj]
    if rule == "VALUE_VERSION_VALID":
        obj = object_doc("CodedRecord")
        contract = value_type("BusinessCode", "string", {})
        obj["properties"][1]["valueType"] = pin(contract, "9.0.0" if negative else "1.0.0")
        docs = [contract, obj]
    if rule == "CAPACITY_LIMIT" and negative:
        docs = [object_doc(f"Volume{i}") for i in range(201)]
    elif rule == "SAFE_INTEGER" and negative:
        docs[-1]["displayOrder"] = 2**53
    elif rule == "OBJECT_FIELDS" and negative:
        docs[0]["sql"] = "SELECT anything"
    elif rule == "REQUIRED_BOOLEAN" and negative:
        docs[0]["properties"][0]["required"] = "true"
    elif rule == "OPERATION_CONFLICT" and negative:
        operations = [create_op(d) for d in docs] + [create_op(docs[0], "duplicate")]
    elif rule == "PROPERTY_VERSION_PARENT" and negative:
        docs[0]["properties"][1]["version"] = 2
    elif rule == "EVIDENCE_RESOLVE" and negative:
        operations = [create_op(d) for d in docs]
        operations[0]["sourceRefs"] = [{"sourceId": "unregistered", "locator": "line:1"}]
    elif rule == "NAME_FORMAT" and negative:
        docs[0]["apiName"] = "Bad-Name"
    elif rule == "NAME_RESERVED" and negative:
        docs[-1]["apiName"] = "ObJeCt"
    elif rule == "NAME_UNIQUE" and negative:
        docs[-1]["apiName"] = docs[0]["apiName"]
    elif rule == "RID_IMMUTABLE" and negative:
        docs[0]["properties"][1]["rid"] = docs[0]["properties"][0]["rid"]
    elif rule == "KEY_REQUIRED" and negative:
        docs[0]["properties"][0]["required"] = False
    elif rule == "TITLE_REQUIRED" and negative:
        docs[0]["titleProperty"] = "missing"
    elif rule == "TYPE_SUPPORTED" and negative:
        prop = property_doc("location", "Device")
        prop["dataType"]["base"] = "geography"
        docs[0]["properties"].append(prop)
    elif rule == "REFERENCE_RESOLVE" and negative:
        docs[3]["target"] = "Missing"
    elif rule == "LINK_SIDE_UNIQUE" and negative:
        docs[4]["sourceToTarget"]["apiName"] = docs[3]["sourceToTarget"]["apiName"]
    elif rule == "GROUP_MEMBERS_UNIQUE" and negative:
        docs[-1]["members"].append(docs[-1]["members"][0])
    elif rule == "PROPERTY_DOC_MISSING" and negative:
        docs[0]["properties"][0]["description"] = ""
    elif rule == "DOC_MISSING" and negative:
        docs[0]["description"] = ""
    elif rule == "ISOLATED_TYPE" and negative:
        docs = [d for d in docs if d["kind"] != "linkType"]
    elif rule == "DEPRECATED_DEPENDENT" and negative:
        docs[0]["status"] = "deprecated"
        for doc in docs:
            if doc["kind"] == "linkType" and docs[0]["apiName"] in {doc["source"], doc["target"]}:
                doc["status"] = "deprecated"
    if rule in {"ACTIVE_BREAKING", "RESOURCE_VERSION"}:
        if rule == "ACTIVE_BREAKING":
            docs[0]["status"] = "active"
        base = {d["rid"]: deepcopy(d) for d in docs}
        docs[0]["description"] = "修改了说明，身份与契约不变"
        if rule == "ACTIVE_BREAKING" and negative:
            docs[0]["primaryKey"] = docs[0]["titleProperty"]
        operations = [
            replace_op(docs[0], expected=2 if rule == "RESOURCE_VERSION" and negative else 1)
        ]
    if operations is None:
        operations = [create_op(d) for d in docs]
    ctx = CheckContext(Candidate(base, operations), "test-cs", 0, 0, review_satisfied=True)
    if rule == "APPROVAL_REQUIRED" and negative:
        ctx.review_satisfied = False
    if rule == "CONCURRENCY_BASE" and negative:
        ctx.head = 1
    return ctx


def stored_edit_ledger(env, negative):
    obj, binding, catalog = typed_catalog()
    obj["editsEnabled"] = True
    contract = value_type("ShortText", "string", {"maxLength": 5})
    service = env.service
    load_assets(service.store, catalog)
    publish(env, draft([obj, binding, contract]))
    editor = ObjectEditService(service.store)
    value = "too long" if negative else "short"
    editor.apply_patches(
        env.operator,
        [patch(editor, env.operator, obj["apiName"], 2, {"name": value})],
        idempotency_key="edit-name",
    )
    name = next(prop for prop in obj["properties"] if prop["apiName"] == "name")
    name["valueType"] = pin(contract)
    cs = service.create_changeset(
        env.operator,
        {
            "summary": "对已编辑名称应用短文本契约",
            "base_version": 1,
            "operations": [replace_op(obj)],
        },
    )
    return service.validate(env.operator, cs["id"], cs["revision"])["ledger"]


@pytest.mark.parametrize("rule", [r.id for r in ENABLED_RULES])
@pytest.mark.parametrize("negative", [False, True], ids=["positive", "counterexample"])
def test_every_enabled_rule_has_positive_and_counterexample(rule, negative, request):
    if rule == "VALUE_EDIT_CONTRACT":
        ledger = stored_edit_ledger(request.getfixturevalue("env"), negative)
    else:
        ledger = RuleRegistry().evaluate(scenario(rule, negative))
    result = next(item for item in ledger if item["id"] == rule)
    assert result["status"] == ("failed" if negative else "passed"), result
    assert bool(result["findings"]) == negative
    for item in result["findings"]:
        assert item["ruleId"] == rule and item["path"].startswith("/")
        assert {"severity", "resourceRid", "message", "evidenceRefs", "suggestedFix"} <= item.keys()


def test_ledger_and_registry_match_and_model_checks_are_skipped():
    registry = RuleRegistry()
    ledger = registry.evaluate(scenario("NAME_FORMAT", False))
    assert {r["id"] for r in ledger} == {r["id"] for r in registry.catalog()}
    assert len(ledger) == len({r["id"] for r in ledger})
    assert all(r["status"] == "skipped" for r in ledger if r["id"] in MODEL_RULES)
    assert all(
        r["status"] == "not_implemented"
        for r in ledger
        if not r["enabled"] and r["implementation"] == "deterministic"
    )
    positions = [STAGES.index(r["stage"]) for r in ledger]
    assert positions == sorted(positions)
    ledger = registry.evaluate(scenario("OBJECT_FIELDS", True))
    assert all(
        r["status"] == "skipped" for r in ledger if r["stage"] == "Identity" and r["enabled"]
    )


@pytest.mark.parametrize("mutation", ["rename", "delete", "key", "property-type", "downgrade"])
def test_active_contract_counterexamples(mutation):
    docs = pack()
    docs[0]["status"] = "active"
    base = {d["rid"]: deepcopy(d) for d in docs}
    doc = docs[0]
    if mutation == "rename":
        doc["apiName"] = "Equipment"
        # Keep all references explicit so Reference does not hide Dependency checks.
        for link in docs[3:5]:
            link["source"] = "Equipment"
        docs[-1]["members"][0] = "Equipment"
    elif mutation == "delete":
        docs.remove(doc)
        docs = [d for d in docs if d["kind"] != "linkType"]
        docs[-1]["members"].remove("Device")
    elif mutation == "key":
        doc["primaryKey"] = doc["titleProperty"]
    elif mutation == "property-type":
        doc["properties"][0]["dataType"]["base"] = "integer"
    else:
        doc["status"] = "experimental"
    operations = [replace_op(d) for d in docs]
    for rid in base.keys() - {d["rid"] for d in docs}:
        op = replace_op(base[rid])
        del op["value"]
        op["op"] = "deleteResource"
        operations.append(op)
    ledger = RuleRegistry().evaluate(CheckContext(Candidate(base, operations), "cs", 1, 1))
    assert next(r for r in ledger if r["id"] == "ACTIVE_BREAKING")["status"] == "failed"
