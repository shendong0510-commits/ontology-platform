"""验证MCP 接口在临时档案中的行为。"""

import subprocess

from server.kernel.functions.trusted_registry import WORKER
from tests.fixtures.bindings import consumer_scope
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import draft
from tests.rest.actions.test_function_rule_actions import library_documents
from tests.rest.in_process import profile_host

from .test_protocol import issue
from .test_security import initialize_raw


def test_consumer_projects_branch_page_in_one_worker(tmp_path, monkeypatch, registered_bundles):
    docs = library_documents("LibraryBranch", "LoanRecord", "BranchLoans", "BranchOpenLoanBundles")
    scope = consumer_scope(docs)
    scope["operations"].append("functions:run")
    scope["functionSignatures"] = ["BranchOpenLoanBundles"]
    with profile_host(tmp_path) as host:
        profile = host.archive()
        load_assets(host.manager.open(profile.name))
        profile.publish(draft([scope, *docs]))
        grant = issue(profile, "consumer", scope["operations"], scope)
        headers = initialize_raw(host, profile, grant)

        def call(tool, arguments):
            response = host.req(
                "POST",
                "/mcp/consume",
                token=grant["token"],
                headers=headers,
                json={
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {"name": tool, "arguments": arguments},
                },
            )
            result = response.json()["result"]
            assert not result["isError"]
            return result["structuredContent"]["data"]

        launches = 0
        popen = subprocess.Popen

        def count_worker(args, *pos, **kwargs):
            nonlocal launches
            if str(WORKER) in args:
                launches += 1
            return popen(args, *pos, **kwargs)

        with monkeypatch.context() as watch:
            watch.setattr(subprocess, "Popen", count_worker)
            rows = call("search_objects", {"objectType": "LibraryBranch"})["items"]
        assert launches == 1
        expected = {"BR-A": 10, "BR-B": 20}
        assert {r["primaryKey"]: r["properties"]["openLoanBundles"] for r in rows} == expected
        for row in rows:
            proof = row["derived"]["openLoanBundles"]
            assert proof["value"] == expected[row["primaryKey"]]
            assert proof["inputs"]["parameters"]["branch"]["primaryKey"] == row["primaryKey"]
            assert proof["implementation"]["implementationVersion"] == "1.0.0"
            assert proof["computedAt"] and proof["relationReads"][0]["objects"]

        # A deterministic expired calculation budget exercises the normal transport and reader.
        monkeypatch.setattr("server.kernel.functions.derived_reader.TIMEOUT_SECONDS", 0)
        detail = call("get_object", {"objectType": "LibraryBranch", "primaryKey": "BR-A"})
        neighbors = call(
            "traverse_link",
            {
                "object": {"objectType": "LoanRecord", "primaryKey": "LN-100"},
                "side": "branch",
            },
        )
        partial = call("search_objects", {"objectType": "LibraryBranch"})
        assert partial["total"] == 2 and len(neighbors["items"]) == 1
        for row in [detail, *neighbors["items"], *partial["items"]]:
            assert "openLoanBundles" not in row["properties"] and row["properties"]["name"]
            failure = row["derived"]["openLoanBundles"]
            assert failure["status"] == "error" and failure["error"]["code"] == "FUNCTION_TIMEOUT"
