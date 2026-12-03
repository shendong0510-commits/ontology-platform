"""验证内核在临时档案中的行为。"""

import json
import sqlite3
from copy import deepcopy

import pytest

from server.kernel import AuthContext, DomainError, EntryPoint, OntologyService, ProfileManager
from server.kernel.access.identity import ROLE_OPERATIONS
from server.kernel.governance.rules import Limits, RuleRegistry
from server.kernel.service import FAULT_POINTS
from server.kernel.storage.normalization import normalize
from server.kernel.storage.profile_store import insert_contract
from tests.fixtures.definitions import draft, object_doc, pack, property_doc, replace_op

from .conftest import Environment, approve, publish


def assert_error(code, action, status=None):
    with pytest.raises(DomainError) as caught:
        action()
    assert caught.value.code == code
    if status is not None:
        assert caught.value.status == status
    return caught.value


@pytest.mark.parametrize("domain", ["equipment", "library"])
def test_three_objects_two_links_restart_and_real_history(env: Environment, domain: str):
    service = env.service
    assert service.resources(env.operator) == {"ontologyVersion": 0, "resources": []}
    documents = normalize(pack(domain))
    commit = publish(env, draft(documents))
    assert commit["ontologyVersion"] == 1
    assert commit["parentVersion"] == 0
    reopened = OntologyService(
        ProfileManager(env.manager.root, {"empty"}, clock=env.clock).open("empty")
    )
    assert reopened.resources(env.operator) == service.resources(env.operator)
    assert sorted(reopened.resources(env.operator)["resources"], key=lambda x: x["rid"]) == sorted(
        documents, key=lambda x: x["rid"]
    )
    history = reopened.history(env.reviewer)
    assert len(history["versions"]) == 6
    assert len(history["references"]) == 13  # 6 primary/title + 4 link ends + 3 group members.
    assert len(history["commits"]) == len(history["reviews"]) == len(history["proposals"]) == 1
    assert history["proposals"][0]["status"] == "merged"
    assert [e["operation"] for e in history["audit"]][-5:] == [
        "draftCreated",
        "validated",
        "reviewRequested",
        "approved",
        "merged",
    ]
    with reopened.store.read() as db:
        assert db.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        assert db.execute("SELECT count(*) FROM rid_registry").fetchone()[0] == 12
    assert reopened.store.assets_path.is_file()
    with sqlite3.connect(reopened.store.assets_path) as db:
        assert db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall() == []


def test_approval_locks_content_withdraw_and_edit_revoke_old_approval(env: Environment):
    cs = env.service.create_changeset(env.operator, draft(pack()))
    old = approve(env, cs)
    assert_error(
        "STATE_TRANSITION_INVALID",
        lambda: env.service.edit_changeset(
            env.operator, cs["id"], {**draft(pack()), "revision": 1}
        ),
        409,
    )
    withdrawn = env.service.withdraw(env.operator, cs["id"])
    assert withdrawn["state"] == "draft" and withdrawn["digest"] is None
    assert env.service.history(env.reviewer)["proposals"][0]["status"] == "withdrawn"
    assert_error(
        "STATE_TRANSITION_INVALID",
        lambda: env.service.merge(env.reviewer, cs["id"], {"digest": old["digest"]}),
    )
    docs = pack()
    docs[0]["description"] = "修改后的说明"
    edited = env.service.edit_changeset(env.operator, cs["id"], {**draft(docs), "revision": 1})
    assert edited["revision"] == 2 and edited["validationRun"] is None
    current = approve(env, edited)
    assert current["digest"] != old["digest"]
    assert_error(
        "APPROVAL_REQUIRED",
        lambda: env.service.merge(env.reviewer, cs["id"], {"digest": old["digest"]}),
        409,
    )
    assert (
        env.service.merge(env.reviewer, cs["id"], {"digest": current["digest"]})["ontologyVersion"]
        == 1
    )
    assert len(env.service.history(env.reviewer)["reviews"]) == 2


@pytest.mark.parametrize("exit_path", ["edit", "close"])
def test_stale_merge_commits_refusal_and_has_legal_exit(env: Environment, exit_path: str):
    first = env.service.create_changeset(env.operator, draft([object_doc("First")]))
    other = env.service.create_changeset(env.operator, draft([object_doc("Other")]))
    first_report = approve(env, first)
    other_report = approve(env, other)
    env.service.merge(env.reviewer, other["id"], {"digest": other_report["digest"]})
    assert_error(
        "CHANGESET_STALE",
        lambda: env.service.merge(env.reviewer, first["id"], {"digest": first_report["digest"]}),
        409,
    )
    assert env.service.changeset(env.operator, first["id"])["state"] == "stale"
    assert any(p["status"] == "stale" for p in env.service.history(env.reviewer)["proposals"])
    assert_error(
        "STATE_TRANSITION_INVALID", lambda: env.service.validate(env.operator, first["id"], 1)
    )
    if exit_path == "close":
        assert env.service.close(env.operator, first["id"])["state"] == "closed"
    else:
        env.service.withdraw(env.operator, first["id"])
        edited = env.service.edit_changeset(
            env.operator, first["id"], {**draft([object_doc("First")], base=1), "revision": 1}
        )
        report = approve(env, edited)
        assert (
            env.service.merge(env.reviewer, first["id"], {"digest": report["digest"]})[
                "ontologyVersion"
            ]
            == 2
        )


@pytest.mark.parametrize("state", ["draft", "invalid", "validated", "in_review"])
def test_head_changed_discovered_on_validate_submit_review(env: Environment, state: str):
    docs = [object_doc("Pending")]
    if state == "invalid":
        docs[0]["primaryKey"] = "missing"
    cs = env.service.create_changeset(env.operator, draft(docs))
    report = None
    if state != "draft":
        report = env.service.validate(env.operator, cs["id"], 1)
    if state == "in_review":
        env.service.submit(env.operator, cs["id"], {"revision": 1, "digest": report["digest"]})
    publish(env, draft([object_doc("NewHead")]))
    if state == "validated":

        def action():
            return env.service.submit(
                env.operator, cs["id"], {"revision": 1, "digest": report["digest"]}
            )
    elif state == "in_review":

        def action():
            return env.service.review(
                env.reviewer, cs["id"], {"decision": "approve", "digest": report["digest"]}
            )
    else:

        def action():
            return env.service.validate(env.operator, cs["id"], 1)

    assert_error("CHANGESET_STALE", action, 409)
    assert env.service.changeset(env.operator, cs["id"])["state"] == "stale"


def database_snapshot(env: Environment):
    with env.service.store.read() as db:
        tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")]
        return {
            t: [tuple(r) for r in db.execute(f'SELECT * FROM "{t}" ORDER BY rowid')] for t in tables
        }


@pytest.mark.parametrize("point", FAULT_POINTS)
@pytest.mark.parametrize("existing", [False, True])
def test_merge_atomic_rollback_at_each_fault_point(env: Environment, point: str, existing: bool):
    if existing:
        publish(env, draft(pack()))
        doc = env.service.resources(env.operator)["resources"][0]
        doc["description"] = "修改后"
        body = {"base_version": 1, "summary": "修改已有文档", "operations": [replace_op(doc)]}
    else:
        body = draft(pack())
    cs = env.service.create_changeset(env.operator, body)
    report = approve(env, cs)
    before = database_snapshot(env)

    def inject(observed):
        if observed == point:
            raise RuntimeError("受控注入: " + point)

    failing = OntologyService(env.service.store, fault_injector=inject)
    with pytest.raises(RuntimeError, match="受控注入"):
        failing.merge(env.reviewer, cs["id"], {"digest": report["digest"]})
    assert database_snapshot(env) == before
    assert env.service.changeset(env.operator, cs["id"])["state"] == "approved"
    assert env.service.merge(env.reviewer, cs["id"], {"digest": report["digest"]})[
        "ontologyVersion"
    ] == (2 if existing else 1)


def test_fake_identity_and_source_cannot_grant_capabilities(env: Environment):
    cs = env.service.create_changeset(
        env.operator, {**draft(pack()), "actorId": "fake", "reviewerId": "fake", "source": "llm"}
    )
    assert cs["actorId"] == env.service.whoami(env.operator)["actor_id"]
    assert cs["source"] == "human"
    report = env.service.validate(env.operator, cs["id"], 1)
    env.service.submit(env.operator, cs["id"], {"revision": 1, "digest": report["digest"]})
    assert_error(
        "OPERATION_FORBIDDEN",
        lambda: env.service.review(
            env.operator,
            cs["id"],
            {"decision": "approve", "digest": report["digest"], "reviewerId": "a-reviewer"},
        ),
        403,
    )
    review = env.service.review(
        env.reviewer,
        cs["id"],
        {
            "decision": "approve",
            "digest": report["digest"],
            "reviewerId": "fake",
            "actorId": "fake",
            "source": "mcp",
        },
    )
    assert review["reviewerId"] == env.service.whoami(env.reviewer)["actor_id"]


@pytest.mark.parametrize("entry", [EntryPoint.MCP, EntryPoint.LLM])
def test_machine_channels_cannot_approve_or_merge_even_with_reviewer_token(env: Environment, entry):
    machine = OntologyService(env.service.store, entry=entry)
    grant = env.service.issue_token(
        env.operator, role="modelerMcp", operations=set(ROLE_OPERATIONS["modelerMcp"]), origin=entry
    )
    ctx = AuthContext(grant.secret)
    cs = machine.create_changeset(ctx, {**draft(pack()), "source": "human"})
    assert cs["source"] == entry.value
    for credential in (ctx, env.reviewer):
        assert_error(
            "OPERATION_FORBIDDEN",
            lambda credential=credential: machine.review(
                credential, cs["id"], {"decision": "approve"}
            ),
            403,
        )
        assert_error(
            "OPERATION_FORBIDDEN",
            lambda credential=credential: machine.merge(credential, cs["id"], {}),
            403,
        )
    report = machine.validate(ctx, cs["id"], 1)
    machine.submit(ctx, cs["id"], {"revision": 1, "digest": report["digest"]})
    env.service.review(
        env.reviewer,
        cs["id"],
        {"decision": "reject", "comment": "补来源", "digest": report["digest"]},
    )
    edited = env.service.edit_changeset(env.operator, cs["id"], {**draft(pack()), "revision": 1})
    assert edited["source"] == entry.value
    assert edited["sourceChain"] == [entry.value, "human"]
    approved = approve(env, edited)
    assert (
        env.service.merge(env.reviewer, cs["id"], {"digest": approved["digest"]})["ontologyVersion"]
        == 1
    )


def test_missing_revoked_expired_tokens_and_one_time_bootstrap(env: Environment):
    for token in (None, "wrong", env.bootstrap):
        assert_error(
            "TOKEN_INVALID", lambda token=token: env.service.resources(AuthContext(token)), 401
        )
    assert_error("TOKEN_INVALID", lambda: env.service.exchange_bootstrap(env.bootstrap), 401)
    grant = env.service.issue_token(
        env.operator, role="operator", operations={"models:read"}, ttl_seconds=2
    )
    ctx = AuthContext(grant.secret)
    assert env.service.resources(ctx)["ontologyVersion"] == 0
    env.clock.advance(2)
    assert_error("TOKEN_INVALID", lambda: env.service.resources(ctx), 401)
    grant = env.service.issue_token(env.operator, role="operator", operations={"models:read"})
    env.service.revoke_token(env.operator, grant.id)
    assert_error("TOKEN_INVALID", lambda: env.service.resources(AuthContext(grant.secret)), 401)
    assert_error(
        "OPERATION_FORBIDDEN",
        lambda: env.service.issue_token(
            env.operator, role="reviewer", operations={"models:approve"}
        ),
        403,
    )
    assert_error(
        "OPERATION_FORBIDDEN",
        lambda: env.service.issue_token(
            env.operator, role="operator", operations={"models:approve"}
        ),
        403,
    )
    assert_error(
        "OPERATION_FORBIDDEN",
        lambda: env.service.issue_token(
            env.operator, role="modelerMcp", operations={"tokens:manage"}
        ),
        403,
    )


def test_rotation_reentry_and_no_secret_in_database(env: Environment):
    grants = [env.service.rotate_token(env.operator), env.service.rotate_token(env.reviewer)]
    for old, grant in zip((env.operator, env.reviewer), grants, strict=True):
        assert_error("TOKEN_INVALID", lambda old=old: env.service.whoami(old), 401)
        reopened = OntologyService(env.manager.open("empty"))
        assert reopened.whoami(AuthContext(grant.secret))["actor_id"] == grant.actor_id
    with env.service.store.read() as db:
        dump = "\n".join(db.iterdump())
        for grant in grants:
            assert grant.secret not in dump and grant.secret not in repr(grant)
        for old in (env.operator, env.reviewer):
            assert old.token not in dump and old.token not in repr(old)
        assert env.bootstrap not in dump
        assert all(len(r[0]) == 64 for r in db.execute("SELECT token_hash FROM tokens"))


def test_profiles_and_tokens_are_isolated_with_whitelist_and_no_traversal(env: Environment):
    bootstrap = env.manager.create_profile("library")
    other = OntologyService(env.manager.open("library"))
    other_tokens = other.exchange_bootstrap(bootstrap)
    other_ctx = AuthContext(other_tokens["operator"].secret)
    publish(env, draft(pack()))
    assert_error("TOKEN_INVALID", lambda: other.resources(env.operator), 401)
    assert_error("TOKEN_INVALID", lambda: env.service.resources(other_ctx), 401)
    assert other.resources(other_ctx)["resources"] == []
    for name in ("../escape", "C:\\escape", "a/b", "..", "con", "Empty", "a.", "a "):
        assert_error("PROFILE_INVALID", lambda name=name: env.manager.open(name))
    assert_error("PROFILE_NOT_FOUND", lambda: env.manager.open("not-allowed"), 404)
    assert_error("PROFILE_EXISTS", lambda: env.manager.create_profile("empty"), 409)


def test_old_profile_format_is_explicitly_rejected(env: Environment):
    with sqlite3.connect(env.service.store.ontology_path) as db:
        db.execute("UPDATE profile_meta SET value='old' WHERE key='formatVersion'")
    assert_error("PROFILE_FORMAT_UNSUPPORTED", lambda: env.manager.open("empty"), 409)


def test_rule_version_and_dependency_changes_invalidate_approval(env: Environment):
    cs = env.service.create_changeset(env.operator, draft(pack()))
    report = approve(env, cs)
    changed = OntologyService(env.service.store, registry=RuleRegistry(revision="revised-rules"))
    assert_error(
        "APPROVAL_STALE",
        lambda: changed.merge(env.reviewer, cs["id"], {"digest": report["digest"]}),
        409,
    )
    assert env.service.changeset(env.operator, cs["id"])["state"] == "invalid"
    assert env.service.changeset(env.operator, cs["id"])["digest"] is None
    assert env.service.history(env.reviewer)["proposals"][0]["status"] == "withdrawn"
    edited = env.service.edit_changeset(env.operator, cs["id"], {**draft(pack()), "revision": 1})
    report = approve(env, edited)
    env.service.merge(env.reviewer, cs["id"], {"digest": report["digest"]})
    doc = env.service.resources(env.operator)["resources"][0]
    doc["description"] = "新说明"
    cs = env.service.create_changeset(
        env.operator, {"base_version": 1, "summary": "测试依赖", "operations": [replace_op(doc)]}
    )
    report = approve(env, cs)
    # Simulates corrupted/out-of-band dependencies, not a service write API.
    with env.service.store.transaction() as db:
        row = db.execute(
            "SELECT rid, document_json FROM resources WHERE rid != ? LIMIT 1", (doc["rid"],)
        ).fetchone()
        damaged = json.loads(row["document_json"])
        damaged["description"] = "漂移"
        db.execute(
            "UPDATE resources SET document_json=? WHERE rid=?", (json.dumps(damaged), row["rid"])
        )
    assert_error(
        "APPROVAL_STALE",
        lambda: env.service.merge(env.reviewer, cs["id"], {"digest": report["digest"]}),
        409,
    )
    assert env.service.changeset(env.operator, cs["id"])["state"] == "invalid"


def test_merge_invalid_rechecks_deterministic_rules(env: Environment):
    cs = env.service.create_changeset(env.operator, draft(pack()))
    report = approve(env, cs)
    # A changed capacity config has its own rules fingerprint and cannot reuse approval.
    strict = OntologyService(
        env.service.store, registry=RuleRegistry(limits=Limits(object_types=2))
    )
    assert_error(
        "APPROVAL_STALE",
        lambda: strict.merge(env.reviewer, cs["id"], {"digest": report["digest"]}),
        409,
    )
    assert strict.changeset(env.operator, cs["id"])["state"] == "invalid"
    assert strict.resources(env.operator)["ontologyVersion"] == 0
    history = strict.history(env.reviewer)
    assert len(history["commits"]) == len(history["versions"]) == 0


def test_rejected_edit_new_proposal_close_terminal_and_warning_ack(env: Environment):
    doc = object_doc("Alone")
    doc["description"] = ""
    cs = env.service.create_changeset(env.operator, draft([doc]))
    report = env.service.validate(env.operator, cs["id"], 1)
    env.service.submit(env.operator, cs["id"], {"revision": 1, "digest": report["digest"]})
    assert_error(
        "WARNING_ACK_REQUIRED",
        lambda: env.service.review(
            env.reviewer, cs["id"], {"decision": "approve", "digest": report["digest"]}
        ),
    )
    assert_error(
        "SCHEMA_INVALID",
        lambda: env.service.review(
            env.reviewer, cs["id"], {"decision": "reject", "digest": report["digest"]}
        ),
    )
    env.service.review(
        env.reviewer,
        cs["id"],
        {"decision": "reject", "comment": "补充说明", "digest": report["digest"]},
    )
    cs = env.service.edit_changeset(env.operator, cs["id"], {**draft([doc]), "revision": 1})
    approve(env, cs)
    env.service.close(env.operator, cs["id"])
    assert sorted(p["status"] for p in env.service.history(env.reviewer)["proposals"]) == [
        "closed",
        "rejected",
    ]
    assert_error("STATE_TRANSITION_INVALID", lambda: env.service.close(env.operator, cs["id"]))


def test_properties_are_embedded_versioned_and_diffed_by_rid(env: Environment):
    publish(env, draft(pack()))
    original = next(
        d for d in env.service.resources(env.operator)["resources"] if d["apiName"] == "Device"
    )
    prop = property_doc("serial", "Device")
    common = {
        "opId": "add",
        "rationale": "增加序列号",
        "sourceRefs": [{"sourceId": "manual", "locator": "UI"}],
        "objectTypeRid": original["rid"],
        "expectedResourceVersion": 1,
    }
    cs = env.service.create_changeset(
        env.operator,
        {
            "base_version": 1,
            "summary": "增加属性",
            "operations": [{**common, "op": "createProperty", "value": prop}],
        },
    )
    report = approve(env, cs)
    assert any(prop["rid"] in item["path"] for item in report["diff"])
    env.service.merge(env.reviewer, cs["id"], {"digest": report["digest"]})
    doc = next(
        d for d in env.service.resources(env.operator)["resources"] if d["rid"] == original["rid"]
    )
    assert doc["version"] == 2 and all(p["version"] == 2 for p in doc["properties"])
    reordered = deepcopy(doc)
    reordered["properties"].reverse()
    commit = publish(
        env, {"base_version": 2, "summary": "调序", "operations": [replace_op(reordered)]}
    )
    assert commit["ontologyVersion"] == 3
    assert len(env.service.history(env.reviewer)["versions"]) == 8
    report = env.service.validation(env.reviewer, commit["validationRun"])
    property_paths = [
        item["path"] for item in report["diff"] if item["path"].startswith("/properties")
    ]
    assert "/properties/$order" in property_paths
    assert not any(p.endswith("/0") or p.endswith("/1") for p in property_paths)
    assert not any(item["before"] is None or item["after"] is None for item in report["diff"])


@pytest.mark.parametrize(
    "kind",
    [
        "property",
        "unknown",
    ],
)
def test_unopened_kinds_cannot_become_effective(env: Environment, kind: str):
    assert_error(
        "RESOURCE_KIND_DISABLED",
        lambda: env.service.create_changeset(
            env.operator, draft([{**object_doc("Unsupported"), "kind": kind}])
        ),
    )
    assert env.service.resources(env.operator)["resources"] == []


def test_over_operation_limit_and_unknown_fields_are_rejected(env: Environment):
    body = draft([object_doc("Limit")])
    body["operations"] *= 501
    assert_error("CAPACITY_LIMIT", lambda: env.service.create_changeset(env.operator, body))
    assert_error(
        "SCHEMA_INVALID",
        lambda: env.service.create_changeset(env.operator, {**draft(pack()), "forceMerge": True}),
    )


def test_exact_contract_storage_is_insert_only_even_before_resources_are_enabled(env: Environment):
    with env.service.store.transaction() as db:
        insert_contract(db, "test-contract", "1.0.0", {"valueVersion": "1.0.0", "minimum": 0})
        insert_contract(db, "test-contract", "1.0.0", {"minimum": 0, "valueVersion": "1.0.0"})
        assert_error(
            "CONTRACT_IMMUTABLE_CONFLICT",
            lambda: insert_contract(db, "test-contract", "1.0.0", {"minimum": 1}),
            409,
        )
        for sql in (
            "UPDATE contract_versions SET contract_json='{}'",
            "DELETE FROM contract_versions",
        ):
            with pytest.raises(sqlite3.IntegrityError, match="immutable"):
                db.execute(sql)


def test_cancelled_and_deleted_ids_cannot_be_reused(env: Environment):
    doc = object_doc("Cancelled")
    cs = env.service.create_changeset(env.operator, draft([doc]))
    env.service.close(env.operator, cs["id"])
    cs = env.service.create_changeset(env.operator, draft([doc]))
    report = env.service.validate(env.operator, cs["id"], 1)
    assert not report["valid"]
    assert any(r["id"] == "RID_IMMUTABLE" and r["status"] == "failed" for r in report["ledger"])
    doc = object_doc("Disposable")
    publish(env, draft([doc]))
    op = {k: v for k, v in replace_op(doc).items() if k != "value"}
    op["op"] = "deleteResource"
    publish(env, {"base_version": 1, "summary": "删除", "operations": [op]})
    assert env.service.resources(env.operator)["resources"] == []
    history = env.service.history(env.reviewer)
    assert [v["deleted"] for v in history["versions"]] == [0, 1]
    assert history["versions"][1]["version"] == 2
    cs = env.service.create_changeset(env.operator, draft([doc], base=2))
    assert not env.service.validate(env.operator, cs["id"], 1)["valid"]
