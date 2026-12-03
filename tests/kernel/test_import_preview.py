"""验证内核在临时档案中的行为。"""

from copy import deepcopy

import pytest

from server.kernel import AuthContext, DomainError
from server.kernel.ontology.yaml_codec import dumps, loads
from server.kernel.storage.normalization import MAX_BYTES
from tests.rest.ontology.test_yaml import BAD_YAML, package

from .conftest import approve


def database(service):
    with service.store.read() as db:
        return "\n".join(db.iterdump())


def test_import_preview_rolls_back_every_table_and_matches_real_draft(env):
    service, ctx = env.service, env.operator
    body = {"base_version": 0, "yaml": dumps(package())}
    before, evidence = database(service), deepcopy(service.evidence_registry)
    preview = service.preview_import_yaml(ctx, body)
    assert database(service) == before and service.evidence_registry == evidence
    assert preview["persisted"] is False and preview["changeSet"] is None
    assert preview["counts"] == {"added": 6, "modified": 0, "deleted": 0, "unchanged": 0}
    assert preview["validation"]["valid"]
    assert any(rule["status"] == "skipped" for rule in preview["validation"]["ledger"])
    imported = service.import_yaml(ctx, {**body, "previewHash": preview["previewHash"]})
    cs = imported["changeSet"]
    assert cs["source"] == "import" and cs["state"] == "draft"
    assert cs["operations"] == preview["operations"]
    assert imported["candidateSummary"] == preview["candidateSummary"]
    report = service.validate(ctx, cs["id"], cs["revision"])
    assert report["candidateHash"] == preview["validation"]["candidateHash"]
    assert report["diff"] == preview["diff"]


@pytest.mark.parametrize("_name,text,code", BAD_YAML, ids=[row[0] for row in BAD_YAML])
def test_import_preview_rejection_leaves_no_draft_or_evidence(env, _name, text, code):
    before = database(env.service)
    with pytest.raises(DomainError) as caught:
        env.service.preview_import_yaml(env.operator, {"base_version": 0, "yaml": text})
    assert caught.value.code == code
    assert database(env.service) == before
    if code in {"YAML_DUPLICATE_KEY", "YAML_INVALID"}:
        assert caught.value.details[0]["line"] >= 1


def test_import_preview_sizes_baseline_and_confirmation_binding(env):
    service, ctx = env.service, env.operator
    before = database(service)
    with pytest.raises(DomainError, match="2 MB"):
        service.preview_import_yaml(ctx, {"base_version": 0, "yaml": "x: " + "a" * MAX_BYTES})
    assert database(service) == before
    body = {"base_version": 0, "yaml": dumps(package())}
    preview = service.preview_import_yaml(ctx, body)
    changed = loads(body["yaml"])
    changed["ontology"]["objectTypes"][0]["description"] = "变化的示意说明"
    with pytest.raises(DomainError) as caught:
        service.import_yaml(
            ctx, {**body, "yaml": dumps(changed), "previewHash": preview["previewHash"]}
        )
    assert caught.value.code == "IMPORT_PREVIEW_STALE" and database(service) == before
    cs = service.import_yaml(ctx, body)["changeSet"]
    report = approve(env, cs)
    service.merge(env.reviewer, cs["id"], {"digest": report["digest"]})
    current = database(service)
    with pytest.raises(DomainError) as caught:
        service.import_yaml(ctx, {**body, "previewHash": preview["previewHash"]})
    assert caught.value.code == "IMPORT_PREVIEW_STALE" and database(service) == current
    exported = service.export_yaml(ctx)
    content = loads(exported["yaml"])
    content.pop("manifest")
    content["ontology"]["objectTypes"][0]["description"] = "覆盖尝试"
    before = database(service)
    with pytest.raises(DomainError) as caught:
        service.preview_import_yaml(ctx, {"base_version": 1, "yaml": dumps(content)})
    assert caught.value.code == "IMPORT_BASE_REQUIRED" and database(service) == before


def test_import_preview_added_modified_deleted_unchanged_noop_and_failed_ledger(env):
    service, ctx = env.service, env.operator
    cs = service.import_yaml(ctx, {"base_version": 0, "yaml": dumps(package())})["changeSet"]
    report = approve(env, cs)
    service.merge(env.reviewer, cs["id"], {"digest": report["digest"]})
    exported = service.export_yaml(ctx)
    before = database(service)
    noop = service.preview_import_yaml(ctx, {"base_version": 1, "yaml": exported["yaml"]})
    assert noop["noOp"] and noop["counts"]["unchanged"] == 6
    assert database(service) == before
    content = loads(exported["yaml"])
    content["ontology"]["objectTypes"][0]["description"] = ""
    content["ontology"]["objectTypes"][0]["primaryKey"] = "missing"
    content["ontology"]["linkTypes"] = []
    preview = service.preview_import_yaml(ctx, {"base_version": 1, "yaml": dumps(content)})
    assert preview["counts"] == {"added": 0, "modified": 1, "deleted": 2, "unchanged": 3}
    assert not preview["validation"]["valid"]
    assert any(
        r["severity"] == "Error" and r["status"] == "failed"
        for r in preview["validation"]["ledger"]
    )
    assert database(service) == before
    assert any(d["path"] == "/primaryKey" for d in preview["diff"])


def test_import_preview_requires_each_real_capability_and_rolls_back(env):
    for missing in ("models:propose", "models:validate", "models:read"):
        operations = {"models:propose", "models:validate", "models:read"} - {missing}
        token = env.service.issue_token(env.operator, role="operator", operations=operations)
        before = database(env.service)
        with pytest.raises(DomainError) as caught:
            env.service.preview_import_yaml(
                AuthContext(token.secret),
                {
                    "base_version": 0,
                    "yaml": dumps(package()),
                },
            )
        assert caught.value.code == "OPERATION_FORBIDDEN"
        assert database(env.service) == before
