import pytest

from server.kernel import AuthContext
from server.kernel.objects.object_edits import CreateObject, ObjectEditService
from tests.fixtures.http_host import error, success
from tests.fixtures.knowledge import CUTOFF, EARLY, LATE, prepare_timed_library
from tests.rest.in_process import profile_host


@pytest.mark.parametrize("materialized", [False, True], ids=["live", "published-index"])
def test_historical_reads_apply_before_projection_grouping_and_paging(tmp_path, materialized):
    with profile_host(tmp_path) as host:
        p, store, _ = prepare_timed_library(host, materialized=materialized)
        path = "/objects/LoanRecord"

        def search(**query):
            return p.req(
                "POST",
                path + "/search",
                json={"sort": [{"property": "id", "direction": "asc"}], **query},
            )

        at = success(search(knownAt=CUTOFF, select=["id"]))
        assert [item["primaryKey"] for item in at["items"]] == ["LN-100", "LN-101"]
        assert at["readContext"]["knownAt"] == CUTOFF
        assert "knownAtUnapplied" not in at["readContext"]
        current = success(search())
        assert current["total"] == 4 and "knownAt" not in current["readContext"]
        assert success(search(knownAt=LATE))["total"] == 3
        grouped = success(
            p.req(
                "POST",
                path + "/aggregate",
                json={
                    "knownAt": CUTOFF,
                    "groupBy": ["branchId"],
                    "metrics": [{"op": "count"}],
                },
            )
        )
        assert grouped["matchedCount"] == 2
        assert grouped["groups"] == [{"key": ["BR-A"], "values": [2], "objectCount": 2}]
        assert (
            success(p.req("GET", path + "/LN-101", params={"knownAt": CUTOFF}))["primaryKey"]
            == "LN-101"
        )
        for key in ("LN-200", "LN-999"):
            denied = error(
                p.req("GET", path + "/" + key, params={"knownAt": CUTOFF}),
                404,
                "OBJECT_NOT_KNOWN_AT",
            )
            assert denied["message"] == "该对象在指定时点尚未入库"
        error(
            p.req("GET", path + "/LN-absent", params={"knownAt": CUTOFF}), 404, "OBJECT_NOT_FOUND"
        )
        cursor = success(search(knownAt=CUTOFF, pageSize=1))["nextCursor"]
        next_page = success(search(knownAt="2026-10-21T11:27:00+08:00", pageSize=1, cursor=cursor))
        assert [row["primaryKey"] for row in next_page["items"]] == ["LN-101"]
        for changed in ({}, {"knownAt": LATE}):
            error(search(**changed, cursor=cursor, pageSize=1), 422, "CURSOR_INVALID")
        for invalid in ("2026-10-21T03:27:00", "no-date", "2026-10-21T03:27:00+02:90"):
            error(search(knownAt=invalid), 422, "SCHEMA_INVALID")

        ctx = AuthContext(p.operator)
        editor = ObjectEditService(store)
        editor.apply_edits(
            ctx,
            [
                CreateObject(
                    objectType="ManualRecord",
                    primaryKey="NEW",
                    properties={"name": "New"},
                    expectedVersion=editor.version(ctx, "ManualRecord", "NEW", expect_absent=True),
                )
            ],
            idempotency_key="create-undated",
        )
        assert success(p.req("POST", "/objects/ManualRecord/search", json={}))["total"] == 1
        assert (
            success(p.req("POST", "/objects/ManualRecord/search", json={"knownAt": LATE}))["total"]
            == 0
        )


def test_related_predicate_and_traversal_only_consider_visible_targets(tmp_path):
    with profile_host(tmp_path) as host:
        p, _, _ = prepare_timed_library(host)
        branches = "/objects/LibraryBranch"
        related = {
            "side": "loans",
            "quantifier": "any",
            "filter": {"property": "id", "op": "eq", "value": "LN-200"},
        }

        def find(at, quantifier):
            return success(
                p.req(
                    "POST",
                    branches + "/search",
                    json={
                        "knownAt": at,
                        "filter": {"related": {**related, "quantifier": quantifier}},
                    },
                )
            )

        assert find(CUTOFF, "any")["total"] == 0
        assert find(CUTOFF, "none")["total"] == 2
        later = find(LATE, "any")
        assert [item["primaryKey"] for item in later["items"]] == ["BR-B"]
        assert later["readContext"]["knownAtUnapplied"] == ["LibraryBranch"]
        early = success(p.req("GET", branches + "/BR-B/links/loans", params={"knownAt": EARLY}))
        assert early["total"] == 0 and "knownAtUnapplied" not in early["readContext"]
        reverse = success(
            p.req("GET", "/objects/LoanRecord/LN-200/links/branch", params={"knownAt": EARLY})
        )
        assert [item["primaryKey"] for item in reverse["items"]] == ["BR-B"]
        assert reverse["readContext"]["knownAtUnapplied"] == ["LibraryBranch"]
