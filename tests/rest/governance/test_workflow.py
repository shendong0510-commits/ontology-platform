"""验证HTTP 接口在临时档案中的行为。"""

from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from threading import Barrier

import httpx

from server.kernel import AuthContext, OntologyService
from server.kernel.storage.normalization import normalize
from tests.fixtures.definitions import draft, object_doc, pack
from tests.fixtures.http_host import error, success


def test_http_modeling_restart_idempotency_and_views(live):
    profile = live.archive()
    documents = pack("library")
    body = {**draft(documents), "actorId": "forged", "reviewerId": "forged", "source": "mcp"}
    cs = success(
        profile.req("POST", "/changesets", json=body, headers={"Idempotency-Key": "create-once"}),
        201,
    )
    again = success(
        profile.req("POST", "/changesets", json=body, headers={"Idempotency-Key": "create-once"}),
        201,
    )
    assert cs == again and cs["source"] == "human" and cs["actorId"] != "forged"
    error(
        profile.req(
            "POST",
            "/changesets",
            json={**body, "summary": "different"},
            headers={"Idempotency-Key": "create-once"},
        ),
        409,
        "IDEMPOTENCY_CONFLICT",
    )
    documents[0]["description"] = "示意图书说明，第一版"
    cs = success(
        profile.req("PUT", f"/changesets/{cs['id']}", json={**draft(documents), "revision": 1})
    )
    assert cs["revision"] == 2
    assert success(profile.req("GET", "/changesets"))["total"] == 1
    assert success(profile.req("GET", f"/changesets/{cs['id']}")) == cs
    diff = success(profile.req("GET", f"/changesets/{cs['id']}/diff"))
    assert set(diff["affectedResourceRids"]) == {d["rid"] for d in documents}
    proposal, report = profile.approve(cs)
    assert success(profile.req("GET", f"/validations/{report['id']}")) == report
    error(
        profile.req("PUT", f"/changesets/{cs['id']}", json={**draft(documents), "revision": 2}),
        409,
        "STATE_TRANSITION_INVALID",
    )
    withdrawn = success(
        profile.req("POST", f"/changesets/{cs['id']}/withdraw", json={"base_version": 0})
    )
    assert withdrawn["digest"] is None
    error(
        profile.req(
            "POST",
            f"/proposals/{proposal['id']}/merge",
            role="reviewer",
            json={"base_version": 0, "digest": report["digest"]},
        ),
        409,
        "STATE_TRANSITION_INVALID",
    )
    cs = success(
        profile.req("PUT", f"/changesets/{cs['id']}", json={**draft(documents), "revision": 2})
    )
    proposal, report = profile.approve(cs)
    submit_body = {"base_version": 0, "revision": cs["revision"], "digest": report["digest"]}
    # The first submit already happened; a different call cannot fabricate another proposal.
    error(
        profile.req("POST", f"/changesets/{cs['id']}/submit", json=submit_body),
        409,
        "STATE_TRANSITION_INVALID",
    )
    assert success(profile.req("GET", "/proposals"))["total"] == 2
    detail = success(profile.req("GET", f"/proposals/{proposal['id']}"))
    assert detail["status"] == "approved" and detail["reviews"][0]["reviewerId"] != "forged"
    merge_body = {"base_version": 0, "digest": report["digest"]}
    response = profile.req(
        "POST",
        f"/proposals/{proposal['id']}/merge",
        role="reviewer",
        json=merge_body,
        headers={"Idempotency-Key": "merge-once"},
    )
    commit = success(response)
    assert commit["ontologyVersion"] == 1 and commit["parentVersion"] == 0
    assert response.json()["readContext"]["ontologyVersion"] == 1
    assert (
        success(
            profile.req(
                "POST",
                f"/proposals/{proposal['id']}/merge",
                role="reviewer",
                json=merge_body,
                headers={"Idempotency-Key": "merge-once"},
            )
        )
        == commit
    )
    listing = success(profile.req("GET", "/metadata/resources"))
    assert listing["total"] == 6
    assert listing["items"] == normalize(sorted(documents, key=lambda d: d["rid"]))
    book = success(profile.req("GET", "/metadata/object-types/Book"))
    assert success(profile.req("GET", f"/metadata/resources/{book['rid']}")) == book
    assert success(profile.req("GET", f"/metadata/resources/{book['rid']}?version=1")) == book
    prop = success(profile.req("GET", f"/metadata/resources/{book['properties'][0]['rid']}"))
    assert prop["objectTypeRid"] == book["rid"]
    assert success(profile.req("GET", "/metadata/resources?kind=property"))["total"] == 6
    assert success(profile.req("GET", "/metadata/object-types/Book/links"))["total"] == 2
    graph = success(profile.req("GET", "/metadata/graph"))
    assert len(graph["nodes"]) == 3 and len(graph["edges"]) == 2 and len(graph["groups"]) == 1
    small = success(
        profile.req(
            "GET",
            "/metadata/graph",
            params={"centerRid": book["rid"], "depth": 0, "group": "ReadingCatalog"},
        )
    )
    assert len(small["nodes"]) == 1 and small["edges"] == []
    assert (
        success(profile.req("GET", "/metadata/graph?q=Author"))["nodes"][0]["apiName"] == "Author"
    )
    history = success(profile.req("GET", "/history", role="reviewer"))
    assert history["total"] == 6
    assert all(r["commit"]["ontologyVersion"] == 1 for r in history["items"])
    assert success(profile.req("GET", f"/history?rid={book['rid']}&version=1"))["total"] == 1
    rules = success(profile.req("GET", "/rules"))
    from server.kernel.governance.rules import RuleRegistry

    assert len(rules["items"]) == 50 and rules["total"] == len(RuleRegistry().catalog())
    assert (
        len(success(profile.req("GET", "/rules", params={"cursor": rules["nextCursor"]}))["items"])
        == rules["total"] - 50
    )
    spare = success(
        profile.req("POST", "/changesets", json=draft([object_doc("Unmerged")], 1)), 201
    )
    assert (
        success(profile.req("POST", f"/changesets/{spare['id']}/close", json={"base_version": 1}))[
            "state"
        ]
        == "closed"
    )
    service = OntologyService(live.manager.open("library"))
    full_history = service.history(AuthContext(profile.reviewer))
    assert len(full_history["references"]) == 13
    assert len(full_history["commits"]) == 1
    assert any(e["operation"] == "merged" for e in full_history["audit"])
    live.stop()
    live.assert_no_secrets()
    live.start()
    assert success(profile.req("GET", "/metadata/resources")) == listing
    assert success(profile.req("GET", "/metadata/graph")) == graph
    assert success(profile.req("GET", "/history", role="reviewer")) == history
    assert live.req("GET", "/api/health").json() == {"status": "ok"}
    assert "http://" not in live.req("GET", "/api/docs").text
    assert (
        "/api/v1/profiles/{profileId}/metadata/graph"
        in live.req("GET", "/api/openapi.json").json()["paths"]
    )


def test_http_concurrent_merge_one_commit_and_stale_exit(live):
    profile = live.archive()
    pending = []
    for name in ("First", "Second"):
        cs = success(profile.req("POST", "/changesets", json=draft([object_doc(name)])), 201)
        proposal, report = profile.approve(cs)
        pending.append((cs, proposal, report))
    barrier = Barrier(2)

    def merge(item):
        cs, proposal, report = item
        with httpx.Client(base_url=f"http://127.0.0.1:{live.port}", trust_env=False) as client:
            barrier.wait(timeout=10)
            return client.post(
                f"/api/v1/profiles/library/proposals/{proposal['id']}/merge",
                headers={"Authorization": "Bearer " + profile.reviewer},
                json={"base_version": 0, "digest": report["digest"]},
            )

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(merge, pending))
    assert sorted(r.status_code for r in results) == [200, 409]
    loser = next(pending[i] for i, response in enumerate(results) if response.status_code == 409)
    error(next(r for r in results if r.status_code == 409), 409, "CHANGESET_STALE")
    cs = success(profile.req("GET", f"/changesets/{loser[0]['id']}"))
    assert cs["state"] == "stale"
    success(profile.req("POST", f"/changesets/{cs['id']}/withdraw", json={"base_version": 0}))
    documents = [deepcopy(cs["operations"][0]["value"])]
    edited = success(
        profile.req(
            "PUT",
            f"/changesets/{cs['id']}",
            json={**draft(documents, 1), "revision": cs["revision"]},
        )
    )
    proposal, report = profile.approve(edited)
    assert (
        success(
            profile.req(
                "POST",
                f"/proposals/{proposal['id']}/merge",
                role="reviewer",
                json={"base_version": 1, "digest": report["digest"]},
            )
        )["ontologyVersion"]
        == 2
    )
    assert success(profile.req("GET", "/history"))["total"] == 2


def test_http_validation_failure_persisted_and_rejection(live):
    profile = live.archive()
    document = object_doc("Invalid")
    document["primaryKey"] = "missing"
    cs = success(profile.req("POST", "/changesets", json=draft([document])), 201)
    failure = error(
        profile.req(
            "POST", f"/changesets/{cs['id']}/validate", json={"base_version": 0, "revision": 1}
        ),
        422,
        "VALIDATION_FAILED",
    )
    report = success(profile.req("GET", "/validations/" + failure["details"][0]["validationRun"]))
    assert not report["valid"]
    assert success(profile.req("GET", f"/changesets/{cs['id']}"))["state"] == "invalid"
    document["primaryKey"] = "id"
    cs = success(
        profile.req("PUT", f"/changesets/{cs['id']}", json={**draft([document]), "revision": 1})
    )
    report = success(
        profile.req(
            "POST", f"/changesets/{cs['id']}/validate", json={"base_version": 0, "revision": 2}
        )
    )
    submit = {"base_version": 0, "revision": 2, "digest": report["digest"]}
    proposal = success(
        profile.req(
            "POST",
            f"/changesets/{cs['id']}/submit",
            json=submit,
            headers={"Idempotency-Key": "submit"},
        ),
        201,
    )
    assert (
        success(
            profile.req(
                "POST",
                f"/changesets/{cs['id']}/submit",
                json=submit,
                headers={"Idempotency-Key": "submit"},
            ),
            201,
        )
        == proposal
    )
    success(
        profile.req(
            "POST",
            f"/proposals/{proposal['id']}/reviews",
            role="reviewer",
            json={
                "base_version": 0,
                "digest": report["digest"],
                "decision": "reject",
                "comment": "需要补充依据",
            },
        )
    )
    assert success(profile.req("GET", f"/changesets/{cs['id']}"))["state"] == "rejected"
