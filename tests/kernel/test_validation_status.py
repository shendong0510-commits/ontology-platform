"""验证临时档案中的接口契约。"""

import itertools
import os
import subprocess
import sys
from copy import deepcopy

import pytest

from server.assist.context import prepare_context
from server.assist.contracts import ModelJobRequest
from server.assist.jobs import create_job, get_job
from server.kernel import AuthContext, DomainError, OntologyService
from server.kernel.access.identity import EntryPoint
from server.kernel.governance.check_context import populate_binding_context
from server.kernel.governance.impact import impact_scope
from server.kernel.governance.merging import FAULT_POINTS
from server.kernel.governance.rules import STATUS_RULES, CheckContext, RuleRegistry
from server.kernel.ontology.candidate import Candidate
from server.kernel.ontology.status_consistency import status_findings, status_suggestions
from server.kernel.storage.normalization import canonical_json
from tests.fixtures.bindings import foreign_map, library_bindings
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import common, create_op, draft, link_doc, object_doc, replace_op

from .conftest import approve, publish

STATES = ("experimental", "active", "deprecated")


def setup(env):
    definitions, bindings = library_bindings()
    load_assets(env.service.store)
    publish(env, draft(definitions + bindings))
    return {d["apiName"]: d for d in definitions + bindings}


def changes(env, operations):
    return env.service.create_changeset(
        env.operator,
        {
            "base_version": 1,
            "summary": "测试资料",
            "operations": operations,
            "observations": [],
        },
    )


def make_branch_name_optional(docs):
    branch = deepcopy(docs["LibraryBranch"])
    next(p for p in branch["properties"] if p["apiName"] == "name")["required"] = False
    return replace_op(branch)


def ledger(report, rule):
    return next(r for r in report["ledger"] if r["id"] == rule)


def delete(doc):
    op = replace_op(doc)
    op.pop("value")
    op["op"] = "deleteResource"
    return op


@pytest.mark.parametrize("left,right,status", tuple(itertools.product(STATES, repeat=3)))
def test_every_endpoint_status_combination(left, right, status):
    a, b = object_doc("Alpha"), object_doc("Beta")
    link = link_doc("AlphaBeta", "Alpha", "Beta", "beta", "alphas")
    a["status"], b["status"], link["status"] = left, right, status
    docs = {d["rid"]: d for d in (a, b, link)}
    expected = (
        status == "deprecated"
        if "deprecated" in (left, right)
        else (status == "experimental" if "experimental" in (left, right) else True)
    )
    result = status_findings(docs)["LINK_OBJECT_STATUS"]
    assert bool(result) == (not expected)
    assert bool(status_suggestions(docs)) == (not expected)
    for finding in result:
        assert all(name in finding["message"] for name in ("Alpha", "Beta", "AlphaBeta"))
        assert finding["suggestedStatus"] in finding["message"]


@pytest.mark.parametrize("owner_status,prop_status", tuple(itertools.product(STATES, repeat=2)))
def test_every_object_property_status_combination(owner_status, prop_status):
    obj = object_doc("Alpha")
    obj["status"] = owner_status
    obj["properties"][0]["status"] = prop_status
    findings = status_findings({obj["rid"]: obj})["OBJECT_PROPERTY_STATUS"]
    assert bool(findings) == (owner_status == "experimental" and prop_status == "active")


@pytest.mark.parametrize("prop_status,link_status", tuple(itertools.product(STATES, repeat=2)))
@pytest.mark.parametrize("enabled", [True, False])
def test_every_fk_status_combination(prop_status, link_status, enabled):
    definitions, bindings = library_bindings()
    docs = {d["apiName"]: d for d in definitions + bindings}
    for name in ("LibraryBranch", "LoanRecord"):
        docs[name]["status"] = "active"
    prop = next(p for p in docs["LoanRecord"]["properties"] if p["apiName"] == "branchId")
    prop["status"] = prop_status
    docs["BranchLoans"]["status"] = link_status
    docs["BindBranchLoans"]["enabled"] = enabled
    findings = status_findings({d["rid"]: d for d in docs.values()})["LINK_FOREIGN_KEY_STATUS"]
    expected = (prop_status == "experimental" and link_status == "active") or (
        prop_status == "deprecated" and link_status != "deprecated"
    )
    assert bool(findings) == expected


@pytest.mark.parametrize("rule", [r.id for r in STATUS_RULES])
@pytest.mark.parametrize("negative", [False, True])
def test_registered_status_rules_positive_and_counterexample(rule, negative):
    a, b = object_doc("Alpha"), object_doc("Beta")
    link = link_doc("AlphaBeta", "Alpha", "Beta", "beta", "alphas")
    binding = foreign_map("AlphaBeta", "Alpha", "name")
    if rule == "LINK_OBJECT_STATUS":
        link["status"] = "active" if negative else "experimental"
    elif rule == "OBJECT_PROPERTY_STATUS":
        a["properties"][1]["status"] = "active" if negative else "experimental"
    else:
        a["status"] = b["status"] = "active"
        link["status"] = "active" if negative else "experimental"
    check = CheckContext(Candidate({}, [create_op(d) for d in (a, b, link, binding)]), "cs", 0, 0)
    result = next(r for r in RuleRegistry().evaluate(check) if r["id"] == rule)
    assert result["status"] == ("failed" if negative else "passed")
    assert result["severity"] == "Error"


@pytest.mark.parametrize(
    "left,right,prop_status,link_status", tuple(itertools.product(STATES, repeat=4))
)
def test_cascade_suggestions_jointly_resolve_status_conflicts(
    left, right, prop_status, link_status
):
    a, b = object_doc("Alpha"), object_doc("Beta")
    link = link_doc("AlphaBeta", "Alpha", "Beta", "beta", "alphas")
    binding = foreign_map("AlphaBeta", "Alpha", "name")
    a["status"], b["status"], a["properties"][1]["status"], link["status"] = (
        left,
        right,
        prop_status,
        link_status,
    )
    docs = {d["rid"]: d for d in (a, b, link, binding)}
    before = deepcopy(docs)
    suggestions = status_suggestions(docs)
    assert docs == before
    for suggestion in suggestions:
        doc = docs[suggestion["resourceRid"]]
        entity = (
            doc
            if suggestion["path"] == "/status"
            else next(p for p in doc["properties"] if p["rid"] == suggestion["entityRid"])
        )
        entity["status"] = suggestion["targetStatus"]
        assert suggestion["ruleIds"] and suggestion["reasons"]
    assert not any(status_findings(docs).values())


def test_scope_is_one_hop_and_uses_candidate_and_baseline():
    definitions, bindings = library_bindings()
    base = {d["rid"]: d for d in definitions + bindings}
    branch = deepcopy(definitions[0])
    branch["displayName"] = "changed"
    scope = impact_scope(Candidate(base, [replace_op(branch)]))
    names = {base[r]["apiName"] for r in scope.bindings}
    assert names == {"BindLibraryBranch", "BindBranchLoans"}
    assert "LoanBook" not in {base[r]["apiName"] for r in scope.resources}
    created = Candidate({}, [create_op(d) for d in definitions + bindings])
    assert impact_scope(created).bindings == {b["rid"] for b in bindings}
    removed = Candidate(base, [delete(d) for d in definitions + bindings])
    assert impact_scope(removed).bindings == {b["rid"] for b in bindings}
    assert not removed.documents
    prop = deepcopy(branch["properties"][0])
    op = {
        "opId": "property",
        "op": "replaceProperty",
        "objectTypeRid": branch["rid"],
        "targetRid": prop["rid"],
        "expectedResourceVersion": 1,
        "value": prop,
        "rationale": "示意",
        "sourceRefs": [{"sourceId": "manual", "locator": "UI"}],
    }
    assert impact_scope(Candidate(base, [op])).bindings == scope.bindings
    deleted = impact_scope(Candidate(base, [delete(definitions[0])]))
    assert deleted.bindings == scope.bindings
    group = {
        **common("typeGroup", "SharedGroup"),
        "members": ["LibraryBranch", "BookItem"],
        "color": "#607d8b",
        "displayOrder": 1,
    }
    base[group["rid"]] = group
    grouped = impact_scope(Candidate(base, [replace_op(branch)]))
    assert group["rid"] in grouped.resources
    assert grouped.bindings == scope.bindings


def test_unrelated_health_skipped_mixed_and_deleted_data_still_block(env):
    docs = setup(env)
    change_source(env.service.store, "books", "duplicate-key", column="id")
    unrelated = changes(env, [create_op(object_doc("OtherDomain"))])
    report = env.service.validate(env.operator, unrelated["id"], 1)
    assert report["valid"]
    pk = ledger(report, "PRIMARY_KEY_UNIQUE")
    assert pk["status"] == "skipped" and "未受本次改动影响" in pk["reason"]
    assert all(r["status"] == "skipped" for r in pk["resourceResults"])
    assert report["unaffectedDataHealth"]["endpoint"] == "/diagnostics"
    for operation in (replace_op(docs["BindBookItem"]), delete(docs["BindBookItem"])):
        mixed = changes(env, [create_op(object_doc("Other" + operation["op"])), operation])
        result = env.service.validate(env.operator, mixed["id"], 1)
        assert not result["valid"] and ledger(result, "PRIMARY_KEY_UNIQUE")["status"] == "failed"
        assert docs["BindBookItem"]["rid"] in result["impactScope"]["bindingRids"]


@pytest.mark.parametrize(
    "asset,stale", [("books", False), ("branches", True), ("loan_records", True)]
)
def test_approval_depends_on_link_endpoints_only_and_survives_restart(env, asset, stale):
    docs = setup(env)
    cs = changes(env, [make_branch_name_optional(docs)])
    report = approve(env, cs)
    change_source(env.service.store, asset, "set-value", column="name", value="changed")
    restarted = OntologyService(env.service.store)
    if stale:
        with pytest.raises(DomainError) as changed:
            restarted.merge(env.reviewer, cs["id"], {"digest": report["digest"]})
        assert changed.value.code == "APPROVAL_STALE"
        assert restarted.resources(env.operator)["ontologyVersion"] == 1
    else:
        assert (
            restarted.merge(env.reviewer, cs["id"], {"digest": report["digest"]})["ontologyVersion"]
            == 2
        )


def test_dependencies_are_stable_across_processes(env):
    docs = setup(env)
    cs = changes(env, [replace_op(docs["BranchLoans"])])
    report = env.service.validate(env.operator, cs["id"], 1)
    program = """
import sys
from pathlib import Path
from server.kernel import ProfileManager, OntologyService
from server.kernel.storage.records import _load
service = OntologyService(ProfileManager(Path(sys.argv[1]), {'empty'}).open('empty'))
with service.store.read() as db:
    check = service._check_context(db, _load(db, 'changesets', sys.argv[2]))
    print(check.candidate.dependency_hash)
"""
    output = subprocess.check_output(
        [sys.executable, "-B", "-c", program, str(env.manager.root), cs["id"]],
        env={**os.environ, "PYTHONUTF8": "1"},
        encoding="utf-8",
    )
    assert output.strip() == report["dependencyHash"]


@pytest.mark.parametrize("point", FAULT_POINTS)
def test_scoped_merge_fault_has_no_half_commit(env, point):
    docs = setup(env)
    cs = changes(env, [make_branch_name_optional(docs)])
    report = approve(env, cs)
    with env.service.store.read() as db:
        tables = (
            "resources",
            "resource_versions",
            "reference_index",
            "ontology_commits",
            "binding_checks",
            "reviews",
            "audit_events",
        )
        before = {t: [tuple(r) for r in db.execute(f"SELECT * FROM {t}")] for t in tables}

    def fail(current):
        if current == point:
            raise RuntimeError("validation rollback")

    service = OntologyService(env.service.store, fault_injector=fail)
    with pytest.raises(RuntimeError, match="validation rollback"):
        service.merge(env.reviewer, cs["id"], {"digest": report["digest"]})
    with env.service.store.read() as db:
        assert before == {t: [tuple(r) for r in db.execute(f"SELECT * FROM {t}")] for t in tables}
    assert service.changeset(env.operator, cs["id"])["state"] == "approved"


def test_multiple_drafts_retain_base_version_gate(env):
    docs = setup(env)
    first = changes(env, [create_op(object_doc("DomainOne"))])
    second = changes(env, [replace_op(docs["LibraryBranch"])])
    a, b = approve(env, first), approve(env, second)
    env.service.merge(env.reviewer, first["id"], {"digest": a["digest"]})
    with pytest.raises(DomainError) as stale:
        env.service.merge(env.reviewer, second["id"], {"digest": b["digest"]})
    assert stale.value.code == "CHANGESET_STALE"


@pytest.mark.parametrize("missing", [None, "rules:read", "assets:read"])
def test_review_facts_are_real_readonly_and_permission_aware(env, missing):
    docs = setup(env)
    change_source(env.service.store, "books", "duplicate-key", column="id")
    operations = {
        "jobs:manage",
        "models:read",
        "models:propose",
        "models:validate",
        "rules:read",
        "assets:read",
    }
    operations.discard(missing)
    grant = env.service.issue_token(env.operator, role="operator", operations=operations)
    ctx = AuthContext(grant.secret)
    with env.service.store.read() as db:
        before = [tuple(r) for r in db.execute("SELECT * FROM binding_checks")]
        alerts = [tuple(r) for r in db.execute("SELECT * FROM drift_alerts")]
    request = ModelJobRequest(
        taskType="reviewOntology", inputRefs=[], selectedResourceRids=[docs["BookItem"]["rid"]]
    )
    prompt, *_ = prepare_context(env.service, ctx, request)
    facts = prompt["data"]["inputFacts"]
    pk = next(r for r in facts["ruleResults"] if r["id"] == "PRIMARY_KEY_UNIQUE")
    assert pk["status"] == ("skipped" if missing else "failed")
    if missing:
        assert missing in pk["skipReason"]
    else:
        assert pk["findingCount"] >= 1
        assert facts["assetCatalogVersion"] >= 1
    assert all(r["skipReason"] for r in facts["ruleResults"] if r["status"] == "skipped")
    assert "M-001" not in canonical_json(facts) and "findings" not in canonical_json(facts)
    with env.service.store.read() as db:
        assert before == [tuple(r) for r in db.execute("SELECT * FROM binding_checks")]
        assert alerts == [tuple(r) for r in db.execute("SELECT * FROM drift_alerts")]
    job, _, model_prompt = create_job(env.service, ctx, request.model_dump())
    assert get_job(env.service, ctx, job["id"])["inputFacts"] == model_prompt["data"]["inputFacts"]


def test_model_unselected_disabled_and_unreadable_checks_are_skipped(env):
    docs = setup(env)
    binding = deepcopy(docs["BindBookItem"])
    binding["enabled"] = False
    link_binding = deepcopy(docs["BindLoanBook"])
    link_binding["enabled"] = False
    publish(
        env,
        {
            "base_version": 1,
            "summary": "示意",
            "operations": [replace_op(binding), replace_op(link_binding)],
            "observations": [],
        },
    )
    for selected in ([docs["LibraryBranch"]["rid"]], [binding["rid"]]):
        prompt, *_ = prepare_context(
            env.service,
            env.operator,
            ModelJobRequest(taskType="reviewOntology", inputRefs=[], selectedResourceRids=selected),
        )
        pk = next(
            r
            for r in prompt["data"]["inputFacts"]["ruleResults"]
            if r["id"] == "PRIMARY_KEY_UNIQUE"
        )
        if selected == [binding["rid"]]:
            assert pk["status"] == "skipped" and pk["skipReason"]
            assert "挂接未启用" in pk["skipReason"]
            item = next(r for r in pk["resourceResults"] if r["resourceRid"] == binding["rid"])
            assert item["skipReason"] == "挂接未启用"
        else:
            assert all(
                r["status"] == "skipped"
                for r in pk["resourceResults"]
                if r["resourceRid"] == binding["rid"]
            )


def test_context_without_asset_reports_never_fakes_pass():
    check = CheckContext(Candidate({}, []), "empty", 0, 0)
    result = next(r for r in RuleRegistry().evaluate(check) if r["id"] == "PRIMARY_KEY_UNIQUE")
    assert result["status"] == "skipped" and result["reason"]
    populate_binding_context(check, {"tables": {}})
    assert check.candidate.external_dependencies == {}


@pytest.mark.parametrize("failure", ["missing", "unreadable"])
def test_review_unreadable_asset_never_passes(env, monkeypatch, failure):
    docs = setup(env)
    from server.kernel.binding import assets

    original = assets.read_catalog

    def read(db, **kwargs):
        if failure == "unreadable":
            raise OSError("controlled asset unavailable")
        catalog = original(db, **kwargs)
        catalog["tables"].pop("books", None)
        return catalog

    monkeypatch.setattr(assets, "read_catalog", read)
    prompt, *_ = prepare_context(
        env.service,
        env.operator,
        ModelJobRequest(
            taskType="reviewOntology", inputRefs=[], selectedResourceRids=[docs["BookItem"]["rid"]]
        ),
    )
    pk = next(
        r for r in prompt["data"]["inputFacts"]["ruleResults"] if r["id"] == "PRIMARY_KEY_UNIQUE"
    )
    assert pk["status"] == "skipped" and "资产不可读" in pk["skipReason"]


def test_unrelated_corrupt_asset_content_is_not_read(env):
    docs = setup(env)
    import sqlite3

    with sqlite3.connect(env.service.store.assets_path) as db:
        db.execute("UPDATE asset_rows SET values_json='invalid json' WHERE asset_id='books'")
    cs = changes(env, [replace_op(docs["LibraryBranch"])])
    assert env.service.validate(env.operator, cs["id"], 1)["valid"]


def test_disabling_endpoint_without_dependent_link_still_fails(env):
    docs = setup(env)
    binding = {**docs["BindBookItem"], "enabled": False}
    cs = changes(env, [replace_op(binding)])
    result = env.service.validate(env.operator, cs["id"], 1)
    assert not result["valid"]
    assert ledger(result, "LINK_REFERENCE_COVERAGE")["status"] == "failed"


def test_endpoint_mapping_change_rechecks_direct_link_dependents(env):
    docs = setup(env)
    binding = deepcopy(docs["BindBookItem"])
    binding["propertyMappings"]["id"] = "name"
    binding["primaryKey"]["column"] = "name"
    cs = changes(env, [replace_op(binding)])
    result = env.service.validate(env.operator, cs["id"], 1)
    assert not result["valid"]
    assert ledger(result, "LINK_REFERENCE_COVERAGE")["status"] == "failed"
    assert docs["BindLoanBook"]["rid"] in result["impactScope"]["bindingRids"]
    assert docs["BindBranchLoans"]["rid"] not in result["impactScope"]["bindingRids"]


def test_association_table_has_no_fk_status_rule():
    a, b = object_doc("Alpha"), object_doc("Beta")
    a["status"] = b["status"] = "active"
    link = link_doc("AlphaBeta", "Alpha", "Beta", "beta", "alphas")
    link["status"] = "active"
    link["sourceToTarget"]["cardinality"] = link["targetToSource"]["cardinality"] = "MANY"
    binding = {
        **common("binding", "BindAlphaBeta"),
        "bindingKind": "link",
        "enabled": True,
        "readMode": "virtual",
        "mode": "associationTable",
        "target": "AlphaBeta",
        "assetId": "pairs",
        "sourceColumn": "left_id",
        "targetColumn": "right_id",
        "expectedSchemaVersion": 1,
    }
    docs = {d["rid"]: d for d in (a, b, link, binding)}
    assert status_findings(docs)["LINK_FOREIGN_KEY_STATUS"] == []


def test_mcp_validation_suggestions_and_output_schema(env):
    from server.mcp.contracts import ModelWork
    from server.mcp.tools import invoke

    a, b = object_doc("Alpha"), object_doc("Beta")
    link = link_doc("AlphaBeta", "Alpha", "Beta", "beta", "alphas")
    link["status"] = "active"
    service = OntologyService(env.service.store, entry=EntryPoint.MCP)
    with pytest.raises(DomainError) as error:
        invoke(service, env.operator, "validate_changeset", {"draft": draft([a, b, link])})
    assert error.value.code == "VALIDATION_FAILED"
    assert error.value.details[0]["statusSuggestions"]
    assert error.value.details[0]["persisted"] is False
    link["status"] = "experimental"
    result = invoke(service, env.operator, "validate_changeset", {"draft": draft([a, b, link])})
    assert ModelWork.model_validate(result).validation.impactScope
    assert service.work_items(env.operator, "changesets") == []


@pytest.mark.parametrize("entry", list(EntryPoint))
def test_status_gate_is_shared_across_entrypoints(env, entry):
    a, b = object_doc("Alpha"), object_doc("Beta")
    link = link_doc("AlphaBeta", "Alpha", "Beta", "beta", "alphas")
    link["status"] = "active"
    service = OntologyService(env.service.store, entry=entry)
    cs = service.create_changeset(env.operator, draft([a, b, link]))
    report = service.validate(env.operator, cs["id"], 1)
    assert not report["valid"] and report["statusSuggestions"]
    assert ledger(report, "LINK_OBJECT_STATUS")["status"] == "failed"
