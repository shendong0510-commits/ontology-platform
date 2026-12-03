"""验证HTTP 接口在临时档案中的行为。"""

from server.kernel import AuthContext, OntologyService
from tests.fixtures.definitions import draft, object_doc
from tests.fixtures.http_host import error, success


def submit(profile, cs):
    base = {"base_version": cs["base_version"]}
    report = success(
        profile.req(
            "POST", f"/changesets/{cs['id']}/validate", json={**base, "revision": cs["revision"]}
        )
    )
    assert report["valid"]
    proposal = success(
        profile.req(
            "POST",
            f"/changesets/{cs['id']}/submit",
            json={**base, "revision": cs["revision"], "digest": report["digest"]},
        ),
        201,
    )
    return proposal, report


def approval(cs, report, comment):
    return {
        "base_version": cs["base_version"],
        "digest": report["digest"],
        "decision": "approve",
        "comment": comment,
        "acknowledgedWarnings": [
            rule["id"]
            for rule in report["ledger"]
            if rule["severity"] == "Warning" and rule["status"] == "failed"
        ],
    }


def test_archived_proposal_cannot_review_or_merge_matching_resubmission(live):
    profile = live.archive()
    cs = success(profile.req("POST", "/changesets", json=draft([object_doc("Resubmitted")])), 201)
    old, report = submit(profile, cs)
    current_path = f"/changesets/{cs['id']}"
    old_path = f"/proposals/{old['id']}"
    old_review = success(
        profile.req(
            "POST", old_path + "/reviews", role="reviewer", json=approval(cs, report, "第一轮批准")
        )
    )
    withdrawn = success(profile.req("POST", current_path + "/withdraw", json={"base_version": 0}))
    assert withdrawn["state"] == "draft" and withdrawn["activeProposal"] is None
    current, current_report = submit(profile, withdrawn)
    new_path = f"/proposals/{current['id']}"
    assert old["id"] != current["id"]
    assert old["revision"] == current["revision"] and old["digest"] == current["digest"]
    assert report["id"] != current_report["id"]

    approve_new = approval(cs, current_report, "第二轮独立批准")
    error(profile.req("POST", new_path + "/reviews", json=approve_new), 403, "OPERATION_FORBIDDEN")
    error(
        profile.req("POST", old_path + "/reviews", role="reviewer", json=approve_new),
        409,
        "APPROVAL_STALE",
    )
    assert success(profile.req("GET", new_path)) == {**current, "reviews": []}
    assert success(profile.req("GET", current_path))["state"] == "in_review"
    assert success(profile.req("GET", old_path)) == {
        **old,
        "status": "withdrawn",
        "reviews": [old_review],
    }
    assert success(profile.req("GET", f"/validations/{report['id']}")) == report

    new_review = success(
        profile.req("POST", new_path + "/reviews", role="reviewer", json=approve_new)
    )
    merge_body = {"base_version": cs["base_version"], "digest": current_report["digest"]}
    error(
        profile.req("POST", old_path + "/merge", role="reviewer", json=merge_body),
        409,
        "APPROVAL_STALE",
    )
    assert success(profile.req("GET", current_path))["state"] == "approved"
    assert success(profile.req("GET", old_path))["reviews"] == [old_review]
    assert success(profile.req("GET", new_path))["reviews"] == [new_review]
    assert success(profile.req("GET", "/history"))["total"] == 0

    def merge_current():
        return success(
            profile.req(
                "POST",
                new_path + "/merge",
                role="reviewer",
                json=merge_body,
                headers={"Idempotency-Key": "current-proposal-merge"},
            )
        )

    commit = merge_current()
    assert commit["ontologyVersion"] == 1 and merge_current() == commit
    assert success(profile.req("GET", "/history"))["total"] == 1


def test_close_keeps_change_proposal_validation_reviews_and_audit(live):
    profile = live.archive()
    cs = success(profile.req("POST", "/changesets", json=draft([object_doc("Abandoned")])), 201)
    proposal, report = submit(profile, cs)
    cs_path = f"/changesets/{cs['id']}"
    proposal_path = f"/proposals/{proposal['id']}"
    review = success(
        profile.req(
            "POST",
            proposal_path + "/reviews",
            role="reviewer",
            json=approval(cs, report, "原审阅理由保留"),
        )
    )
    closed = success(profile.req("POST", cs_path + "/close", json={"base_version": 0}))
    assert closed["state"] == "closed" and closed["operations"] == cs["operations"]
    assert closed["activeProposal"] is None
    assert success(profile.req("GET", "/changesets?state=closed"))["items"] == [closed]
    detail = {**proposal, "reviews": [review], "status": "closed"}
    assert success(profile.req("GET", proposal_path)) == detail
    assert success(profile.req("GET", "/proposals?status=closed"))["total"] == 1
    assert success(profile.req("GET", f"/validations/{report['id']}")) == report
    assert success(profile.req("GET", "/history"))["total"] == 0
    error(
        profile.req(
            "POST", cs_path + "/validate", json={"base_version": 0, "revision": cs["revision"]}
        ),
        409,
        "STATE_TRANSITION_INVALID",
    )

    error(
        profile.req("DELETE", cs_path, role="reviewer", headers={"Idempotency-Key": "closed"}),
        403,
        "OPERATION_FORBIDDEN",
    )
    for suffix in (
        proposal_path,
        f"{proposal_path}/reviews/{review['id']}",
        "/history",
        "/audit",
    ):
        assert profile.req("DELETE", suffix, role="reviewer").status_code in {404, 405}
    assert success(profile.req("GET", cs_path)) == closed
    assert success(profile.req("GET", proposal_path)) == detail
    # 审计从临时档案直接读取。
    service = OntologyService(live.manager.open(profile.name))
    events = service.history(AuthContext(profile.reviewer))["audit"]
    assert {"reviewRequested", "approved", "closed"} <= {event["operation"] for event in events}
