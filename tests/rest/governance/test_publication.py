"""验证发布检查、独立审阅、摘要确认和提交的原子性。"""

from concurrent.futures import ThreadPoolExecutor

import pytest

from server.kernel import AuthContext, DomainError, OntologyService
from tests.fixtures.bindings import library_bindings
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import draft, object_doc
from tests.fixtures.http_host import error, success
from tests.rest.in_process import profile_host


def check(profile, cs):
    return success(
        profile.req("POST", f"/changesets/{cs['id']}/check", json={"revision": cs["revision"]})
    )


def confirmation(report):
    return {
        "revision": report["revision"],
        "digest": report["digest"],
        "acknowledgedWarnings": [w["ruleId"] for w in report["warnings"]],
        "comment": "已核对定义和影响",
    }


def test_direct_publish_binds_checked_input_and_serializes_replays(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        book = object_doc("Book")
        book["description"] = ""
        cs = success(profile.req("POST", "/changesets", json=draft([book])), 201)
        path = f"/changesets/{cs['id']}/publish"
        with store.read() as db:
            initial = db.execute("SELECT count(*) FROM audit_events").fetchone()[0]
        report = check(profile, cs)
        assert report["valid"] and report["diff"] and report["impact"]
        assert [warning["ruleId"] for warning in report["warnings"]] == ["DOC_MISSING"]
        with store.read() as db:
            assert db.execute("SELECT count(*) FROM validation_runs").fetchone()[0] == 0
            assert db.execute("SELECT count(*) FROM audit_events").fetchone()[0] == initial
        data = confirmation(report)
        key = {"Idempotency-Key": "publish"}
        error(profile.req("POST", path, json=data), 422, "IDEMPOTENCY_KEY_REQUIRED")
        for change, code in [
            ({"revision": 2}, "RESOURCE_CONFLICT"),
            ({"digest": "old"}, "PUBLISH_DIGEST_MISMATCH"),
            ({"acknowledgedWarnings": []}, "WARNING_ACK_REQUIRED"),
        ]:
            error(profile.req("POST", path, headers=key, json={**data, **change}), 409, code)
        error(
            profile.req("POST", path, headers=key, json=data, role="reviewer"),
            403,
            "OPERATION_FORBIDDEN",
        )
        ctx = AuthContext(profile.operator)

        def fail(point):
            if point == "after_history":
                raise RuntimeError("中断提交")

        with pytest.raises(RuntimeError, match="中断提交"):
            OntologyService(store, fault_injector=fail).publish(ctx, cs["id"], data)
        with store.read() as db:
            for table in ("ontology_commits", "reviews", "validation_runs", "resource_versions"):
                assert db.execute("SELECT count(*) FROM " + table).fetchone()[0] == 0
        with ThreadPoolExecutor(max_workers=2) as pool:
            replies = list(
                pool.map(
                    lambda _: success(profile.req("POST", path, headers=key, json=data)), range(2)
                )
            )
        assert replies[0] == replies[1] and replies[0]["ontologyVersion"] == 1
        assert replies[0]["publication"] == {
            "policy": "direct",
            "publisherId": cs["actorId"],
            "comment": data["comment"],
            "acknowledgedWarnings": sorted(data["acknowledgedWarnings"]),
        }
        history = success(profile.req("GET", "/history"))
        assert history["items"][0]["commit"]["publication"] == replies[0]["publication"]
        with store.read() as db:
            assert db.execute("SELECT count(*) FROM reviews").fetchone()[0] == 0
            assert (
                db.execute(
                    "SELECT count(*) FROM audit_events WHERE operation='publishedDirect'"
                ).fetchone()[0]
                == 1
            )
        restarted = OntologyService(host.manager.open(profile.name))
        assert restarted.changeset(ctx, cs["id"])["mergedVersion"] == 1


def test_policy_and_validation_refusals(live):
    profile = live.archive()
    assert success(profile.req("GET", "/settings")) == {"publishPolicy": "direct"}

    def change(name):
        return success(profile.req("POST", "/changesets", json=draft([object_doc(name)])), 201)

    cs, stale = change("Branch"), change("Shelf")
    saved = check(profile, stale)
    invalid = object_doc("BadBook")
    invalid["titleProperty"] = "missing"
    bad = success(profile.req("POST", "/changesets", json=draft([invalid])), 201)
    report = check(profile, bad)
    assert not report["valid"] and report["errors"]
    key = {"Idempotency-Key": "confirm"}
    error(
        profile.req(
            "POST", f"/changesets/{bad['id']}/publish", headers=key, json=confirmation(report)
        ),
        422,
        "VALIDATION_FAILED",
    )
    error(
        profile.req("PUT", "/settings", role="reviewer", json={"publishPolicy": "reviewed"}),
        403,
        "OPERATION_FORBIDDEN",
    )
    success(profile.req("PUT", "/settings", json={"publishPolicy": "reviewed"}))
    live.stop()
    live.start()
    assert success(profile.req("GET", "/settings"))["publishPolicy"] == "reviewed"
    data = confirmation(check(profile, cs))
    error(
        profile.req("POST", f"/changesets/{cs['id']}/publish", headers=key, json=data),
        409,
        "REVIEW_REQUIRED",
    )
    proposal, checked = profile.approve(cs, comment="同意新增分馆")
    commit = success(
        profile.req(
            "POST",
            f"/proposals/{proposal['id']}/merge",
            role="reviewer",
            json={"base_version": 0, "digest": checked["digest"]},
        )
    )
    assert commit["publication"]["policy"] == "reviewed"
    assert commit["publication"]["comment"] == "同意新增分馆"
    assert (
        success(profile.req("GET", "/history"))["items"][0]["commit"]["publication"]
        == (commit["publication"])
    )
    # 模拟两种旧存档，在读取时补上已存档的审阅说明。
    store = live.manager.open(profile.name)
    for json_path in ("$.publication.comment", "$.publication"):
        with store.transaction() as db:
            db.execute(
                "UPDATE ontology_commits SET document_json=json_remove(document_json,?)",
                (json_path,),
            )
        history = success(profile.req("GET", "/history"))
        assert history["items"][0]["commit"]["publication"] == commit["publication"]
        with store.read() as db:
            stored = db.execute(
                "SELECT json_extract(document_json,?) FROM ontology_commits", (json_path,)
            ).fetchone()
            assert stored[0] is None
    success(profile.req("PUT", "/settings", json={"publishPolicy": "direct"}))
    error(
        profile.req(
            "POST", f"/changesets/{stale['id']}/publish", headers=key, json=confirmation(saved)
        ),
        409,
        "BASE_VERSION_STALE",
    )


@pytest.mark.parametrize(
    "prior,expected",
    [
        ("empty", "direct"),
        ("draft", "direct"),
        ("submitted", "reviewed"),
        ("merged", "reviewed"),
        ("deletedAfterReview", "reviewed"),
    ],
)
def test_legacy_policy_and_scoped_operator_permissions(tmp_path, prior, expected):
    from server.kernel.access.identity import OPERATOR_MANAGEMENT, ROLE_OPERATIONS
    from server.kernel.storage.normalization import canonical_json

    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        service = OntologyService(store)
        ctx = AuthContext(profile.operator)
        if prior != "empty":
            cs = success(profile.req("POST", "/changesets", json=draft([object_doc("Book")])), 201)
            if prior in {"submitted", "deletedAfterReview", "merged"}:
                proposal, report = profile.approve(cs)
                if prior == "merged":
                    success(
                        profile.req(
                            "POST",
                            f"/proposals/{proposal['id']}/merge",
                            role="reviewer",
                            json={"base_version": 0, "digest": report["digest"]},
                        )
                    )
                elif prior == "deletedAfterReview":
                    # 清理过的旧档案仍留有不可删的送审审计。
                    with store.transaction() as db:
                        db.execute("DELETE FROM reviews")
                        db.execute("DELETE FROM proposals")
        limited = service.issue_token(
            ctx, role="operator", operations={"models:propose", "models:validate"}
        )
        with store.transaction() as db:
            db.execute("DELETE FROM profile_meta WHERE key='publishPolicy'")
            db.execute(
                "UPDATE tokens SET operations_json=? WHERE id=?",
                (
                    canonical_json(sorted(ROLE_OPERATIONS["operator"] - OPERATOR_MANAGEMENT)),
                    service.whoami(ctx)["token_id"],
                ),
            )
        restarted = OntologyService(host.manager.open(profile.name))
        assert restarted.publish_settings(ctx)["publishPolicy"] == expected
        restarted.set_publish_policy(ctx, "direct")
        for perm in OPERATOR_MANAGEMENT:
            with pytest.raises(DomainError, match="获授"):
                restarted.authorize(AuthContext(limited.secret), perm)


def test_direct_commit_rechecks_external_source_before_committing(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        load_assets(store)
        docs, mappings = library_bindings()
        cs = success(profile.req("POST", "/changesets", json=draft([*docs, *mappings])), 201)
        checked = confirmation(check(profile, cs))
        ctx = AuthContext(profile.operator)

        def touch_source(point):
            if point == "before_commit":
                change_source(store, "loan_records", "set-value", column="name", value="新借阅记录")

        with pytest.raises(DomainError) as failure:
            OntologyService(store, fault_injector=touch_source).publish(ctx, cs["id"], checked)
        assert failure.value.code == "PUBLISH_DIGEST_MISMATCH"
        with store.read() as db:
            assert db.execute("SELECT count(*) FROM ontology_commits").fetchone()[0] == 0
            assert db.execute("SELECT count(*) FROM validation_runs").fetchone()[0] == 0
        checked_again = confirmation(check(profile, cs))
        assert checked_again["digest"] != checked["digest"]
        committed = success(
            profile.req(
                "POST",
                f"/changesets/{cs['id']}/publish",
                headers={"Idempotency-Key": "recheck"},
                json=checked_again,
            )
        )
        assert committed["ontologyVersion"] == 1
