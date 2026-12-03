"""验证HTTP 接口在临时档案中的行为。"""

import hashlib
from copy import deepcopy

from server.kernel.storage.normalization import canonical_json
from tests.fixtures.bindings import object_map
from tests.fixtures.definitions import common, draft, object_doc, replace_op
from tests.fixtures.http_host import error, success
from tests.rest.binding.test_binding_workflows import prepare
from tests.rest.in_process import profile_host


def test_candidate_dependents_follow_unsaved_references_and_ignore_matching_text(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        book, shelf = object_doc("Book"), object_doc("Shelf")
        # A matching description is ordinary text, not a relationship.
        shelf["description"] = "Book"
        group = {
            **common("typeGroup", "Reading"),
            "members": ["Shelf"],
            "color": "#607d8b",
            "displayOrder": 0,
        }
        profile.publish(draft([book, shelf, group]))
        base = {
            "base_version": 1,
            "summary": "更新分组",
            "operations": [replace_op({**group, "members": ["Book"]})],
        }
        cs = success(profile.req("POST", "/changesets", json=base), 201)
        path = f"/changesets/{cs['id']}/preview/dependents/"

        def users(rid):
            return success(profile.req("GET", path + rid + "?revision=1"))["resources"]

        assert [r["rid"] for r in users(book["rid"])] == [group["rid"]]
        assert users(shelf["rid"]) == []
        error(profile.req("GET", path + book["rid"] + "?revision=2"), 409, "RESOURCE_CONFLICT")


def persistent_state(store):
    with store.read() as db:
        tables = [
            row[0]
            for row in db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        ]
        return {
            table: canonical_json(
                sorted(
                    [list(row) for row in db.execute('SELECT * FROM "' + table + '"')],
                    key=canonical_json,
                )
            )
            for table in tables
        }


def test_candidate_preview_reads_unmerged_mapping_without_writes(live):
    profile, store, _, bindings, _, token, _ = prepare(live)
    saved = deepcopy(next(b for b in bindings if b["target"] == "BookItem"))
    profile.publish(
        {
            "base_version": 2,
            "summary": "物化当前版",
            "operations": [replace_op({**saved, "readMode": "materialized"})],
        }
    )
    success(profile.req("POST", "/read-models/BookItem/build", json={}))
    saved["version"] = 2
    changed = {
        **saved,
        "readMode": "materialized",
        "propertyMappings": {**saved["propertyMappings"], "name": "code"},
        "title": {"property": "name", "column": "code"},
    }
    cs = success(
        profile.req(
            "POST",
            "/changesets",
            json={
                "base_version": 3,
                "summary": "用书目编号试读标题",
                "operations": [replace_op(changed)],
            },
        ),
        201,
    )
    root = f"/changesets/{cs['id']}/preview"
    formal = success(profile.req("POST", "/objects/BookItem/search", json={"pageSize": 1}))
    source_hash = hashlib.sha256(store.assets_path.read_bytes()).hexdigest()
    before = persistent_state(store)
    overview = success(profile.req("GET", root + "?revision=1"))
    assert overview["validation"]["valid"], overview["validation"]["ledger"]
    query = {"pageSize": 1, "select": ["id", "name", "code"]}
    first = success(
        profile.req("POST", root + "/objects/BookItem/search", json={"revision": 1, "query": query})
    )
    assert first["items"][0]["title"] == first["items"][0]["properties"]["code"]
    assert first["items"][0]["title"] != formal["items"][0]["title"]
    assert first["readContext"]["candidatePreview"]["changeSetId"] == cs["id"]
    assert "readModels" not in first["readContext"]
    assert "candidate=" in first["items"][0]["objectRef"]["href"]
    second = success(
        profile.req(
            "POST",
            root + "/objects/BookItem/search",
            json={"revision": 1, "query": {**query, "cursor": first["nextCursor"]}},
        )
    )
    assert first["items"][0]["primaryKey"] != second["items"][0]["primaryKey"]
    key = str(first["items"][0]["primaryKey"])
    detail = success(
        profile.req("POST", root + "/objects/BookItem/read", json={"revision": 1, "key": key})
    )
    assert detail["title"] == first["items"][0]["title"]
    related = success(
        profile.req(
            "POST", root + "/objects/BookItem/links/loans", json={"revision": 1, "key": key}
        )
    )
    assert related["items"]
    neighbors = success(
        profile.req("POST", root + "/objects/BookItem/neighbors", json={"revision": 1, "key": key})
    )
    assert len(neighbors["nodes"]) > 1
    assert all("candidate=" in node["objectRef"]["href"] for node in neighbors["nodes"])
    summary = success(
        profile.req(
            "POST",
            root + "/objects/BookItem/aggregate",
            json={"revision": 1, "query": {"metrics": [{"op": "count"}]}},
        )
    )
    assert summary["matchedCount"] == first["total"]
    error(
        profile.req(
            "POST",
            root + "/objects/BookItem/search",
            json={"revision": 1, "query": {"pageSize": 1, "cursor": formal["nextCursor"]}},
        ),
        422,
        "CURSOR_INVALID",
    )
    error(profile.req("GET", root + "?revision=1", role="reviewer"), 403, "OPERATION_FORBIDDEN")
    assert persistent_state(store) == before
    assert hashlib.sha256(store.assets_path.read_bytes()).hexdigest() == source_hash
    error(
        profile.req(
            "POST", "/objects/BookItem/search", json={**query, "cursor": first["nextCursor"]}
        ),
        422,
        "CURSOR_INVALID",
    )
    unchanged = success(profile.req("POST", "/objects/BookItem/search", json={"pageSize": 1}))
    assert unchanged["items"][0]["title"] == formal["items"][0]["title"]
    assert unchanged["readContext"]["readModels"] == formal["readContext"]["readModels"]
    updated = success(
        profile.req(
            "PUT",
            f"/changesets/{cs['id']}",
            json={
                "base_version": 3,
                "revision": 1,
                "summary": "修订试读映射",
                "operations": [replace_op(changed)],
            },
        )
    )
    assert updated["revision"] == 2
    error(
        profile.req(
            "POST", root + "/objects/BookItem/search", json={"revision": 1, "query": query}
        ),
        409,
        "RESOURCE_CONFLICT",
    )
    error(
        profile.req(
            "POST",
            root + "/objects/BookItem/search",
            json={"revision": 2, "query": {**query, "cursor": first["nextCursor"]}},
        ),
        409,
        "CURSOR_STALE",
    )


def test_candidate_new_type_and_invalid_candidate_keep_formal_state(live):
    profile, store, _, _, _, token, _ = prepare(live)
    obj = object_doc("CandidateLibraryBranch")
    binding = object_map("CandidateLibraryBranch", "branches", {"id": "id", "name": "name"})
    cs = success(profile.req("POST", "/changesets", json=draft([obj, binding], 2)), 201)
    root = f"/changesets/{cs['id']}/preview"
    before = persistent_state(store)
    page = success(
        profile.req(
            "POST",
            root + "/objects/CandidateLibraryBranch/search",
            json={"revision": 1, "query": {"pageSize": 1}},
        )
    )
    assert page["items"] and page["items"][0]["objectType"] == "CandidateLibraryBranch"
    assert persistent_state(store) == before
    error(
        profile.host.req(
            "POST",
            "/api/v1/profiles/" + profile.name + root + "/objects/CandidateLibraryBranch/search",
            token=token["token"],
            json={"revision": 1},
        ),
        403,
        "OPERATION_FORBIDDEN",
    )
    error(
        profile.req("POST", "/objects/CandidateLibraryBranch/search", json={}),
        404,
        "RESOURCE_NOT_FOUND",
    )
    wrong = draft(
        [
            obj,
            {
                **binding,
                "propertyMappings": {"id": "id", "name": "missing"},
                "title": {"property": "name", "column": "missing"},
            },
        ],
        2,
    )
    broken = success(profile.req("PUT", f"/changesets/{cs['id']}", json={**wrong, "revision": 1}))
    broken_root = f"/changesets/{broken['id']}/preview"
    before = persistent_state(store)
    overview = success(profile.req("GET", broken_root + "?revision=2"))
    assert not overview["validation"]["valid"]
    error(
        profile.req(
            "POST", broken_root + "/objects/CandidateLibraryBranch/search", json={"revision": 2}
        ),
        409,
        "BINDING_INVALID",
    )
    assert persistent_state(store) == before
    current = object_doc("UnrelatedType")
    profile.publish(draft([current], 2))
    error(profile.req("GET", root + "?revision=2"), 409, "CANDIDATE_BASE_STALE")
