"""在临时档案中验证可信取行的授权、快照、顺序、行动和实际数仓耗时。"""

import json
from dataclasses import replace
from time import perf_counter

import duckdb
import pytest

from server.kernel.functions.function_definitions import compile_release
from server.kernel.functions.trusted_registry import REGISTRY, measure_trusted_digest
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import fingerprint
from tests.fixtures.bindings import consumer_scope, library_bindings
from tests.fixtures.catalog import change_source, library_catalog, load_assets
from tests.fixtures.definitions import common, draft, property_doc, replace_op
from tests.fixtures.http_host import error, success
from tests.fixtures.rows_registration import ALLOCATION
from tests.fixtures.warehouse import create_warehouse, warehouse_models
from tests.mcp_integration.test_protocol import issue
from tests.mcp_integration.test_security import initialize_raw
from tests.rest.actions.test_action_execution import command
from tests.rest.actions.test_function_rule_actions import approve, preview, submit
from tests.rest.binding.test_binding_workflows import consume, recheck
from tests.rest.in_process import profile_host
from tests.rest.ontology.test_link_forms import backing

EARLY = "2026-10-20T12:00:00Z"
LATE = "2026-10-23T12:00:00Z"
PARAMETERS = {
    "record": {"objectType": "LoanRecord", "primaryKey": "LN-R"},
    "asOf": EARLY,
    "through": "2026-10-20",
    "capacity": 80,
}


def registered(monkeypatch, name, reg, *, example=False):
    digest = measure_trusted_digest(reg)
    if example:
        assert reg.pinned_digest == digest
    else:
        reg = replace(reg, pinned_digest=digest)
    monkeypatch.setitem(REGISTRY, (reg.id, reg.version), reg)
    return {
        **common("functionSignature", name),
        "signatureVersion": reg.signature_version,
        "implementationVersion": reg.version,
        "parameters": reg.parameters,
        "returns": reg.returns,
        "implementationState": "trusted",
        "trustedImplementation": {"id": reg.id, "digest": digest},
    }


def small_catalog():
    docs, bindings = library_bindings()
    catalog = library_catalog()
    obj = next(d for d in docs if d["apiName"] == "LoanRecord")
    obj["editsEnabled"] = True
    mapping = next(b["propertyMappings"] for b in bindings if b["target"] == "LoanRecord")
    table = next(t for t in catalog["tables"] if t["assetId"] == "loan_records")
    for field, base in [("day", "date"), ("priority", "integer"), ("closedAt", "timestamp")]:
        prop = property_doc(field, "LoanRecord")
        prop.update(dataType={"base": base, "array": False}, required=field != "closedAt")
        obj["properties"].append(prop)
        column = "closed_at" if field == "closedAt" else field
        table["columns"].append(
            {"name": column, "dataType": prop["dataType"], "nullable": not prop["required"]}
        )
        mapping[field] = column
    common_row = {
        **table["rows"][0],
        "day": "2026-10-20",
        "updated_at": "2026-10-20T10:00:00Z",
        "closed_at": None,
    }
    table["rows"] = [
        {**common_row, "id": key, "priority": priority, "page_count": qty, **change}
        for key, priority, qty, change in [
            ("LN-Z", 10, "10", {}),
            ("LN-A", 10, "30", {}),
            ("LN-R", 5, "70", {}),
            ("LN-N", 15, "40", {"updated_at": "2026-10-22T10:00:00Z"}),
            ("LN-D", 30, "100", {"day": "2026-10-21"}),
            ("LN-S", 30, "100", {"status": "closed"}),
            ("LN-C", 30, "100", {"closed_at": EARLY}),
            ("LN-X", 30, "100", {"branch_id": "BR-B"}),
        ]
    ]
    return docs, bindings, catalog


def call(profile, name="AllocatePages", **params):
    return profile.req(
        "POST",
        f"/functions/{name}/run",
        json={
            "implementationVersion": "1.0.0",
            "parameters": {**PARAMETERS, **params},
        },
    )


@pytest.mark.parametrize(
    "change",
    [
        {"path": ALLOCATION.inputs["queue"]["path"] * 3},
        {"start": {"parameter": "missing"}},
        {"fields": ["missing"]},
        {"maxRows": 0},
        {"sort": [{"property": "priority", "direction": "sideways"}]},
        {
            "filters": [
                {"property": "day", "op": "lte", "value": {"op": "parameter", "name": "asOf"}}
            ]
        },
    ],
)
def test_row_contract_is_checked_before_execution(change, monkeypatch):
    docs, _, _ = small_catalog()
    fn = registered(monkeypatch, "BadQueue", ALLOCATION)
    rows = {**ALLOCATION.inputs["queue"], **change}
    fn["trustedImplementation"]["inputs"] = {"queue": rows}
    with pytest.raises(DomainError):
        compile_release(fn, {d["rid"]: d for d in docs})
    expression = {
        **fn,
        "implementationState": "expression",
        "expression": ALLOCATION.inputs["queue"],
    }
    del expression["trustedImplementation"]
    with pytest.raises(DomainError, match="不支持的表达式操作符"):
        compile_release(expression, {d["rid"]: d for d in docs})


def test_registered_four_hop_read_records_path_and_deduplicates_rows(tmp_path, monkeypatch):
    docs, bindings, catalog = small_catalog()
    path = ALLOCATION.inputs["queue"]["path"] * 2
    queue = {**ALLOCATION.inputs["queue"], "path": path}
    registration = replace(ALLOCATION, inputs={**ALLOCATION.inputs, "queue": queue})
    fn = registered(monkeypatch, "FourHopRead", registration)
    with profile_host(tmp_path) as host:
        profile = host.archive()
        load_assets(host.manager.open(profile.name), catalog)
        profile.publish(draft([*docs, *bindings, fn]))
        result = success(call(profile, "FourHopRead"))
        assert result["result"] == "40"
        assert result["relationReads"][0]["path"] == path
        assert result["relationReads"][0]["rowCount"] == 3


def test_trusted_rows_compare_compatibility_forms(tmp_path, monkeypatch):
    docs, bindings, catalog = small_catalog()
    loan = next(table for table in catalog["tables"] if table["assetId"] == "loan_records")
    loan["rows"][0]["status"] = "ｏｐｅｎ"
    fn = registered(monkeypatch, "AllocatePages", ALLOCATION)
    with profile_host(tmp_path) as host:
        profile = host.archive()
        load_assets(host.manager.open(profile.name), catalog)
        profile.publish(draft([*docs, *bindings, fn]))
        row = success(profile.req("GET", "/objects/LoanRecord/LN-Z"))
        assert row["properties"]["status"] == "ｏｐｅｎ"
        computed = success(call(profile))
        assert computed["relationReads"][0]["rowCount"] == 3
        assert computed["result"] == "40"


def test_order_allocation_scope_and_mcp_evidence(tmp_path, monkeypatch):
    docs, bindings, catalog = small_catalog()
    fn = registered(monkeypatch, "AllocatePages", ALLOCATION, example=True)
    queue = ALLOCATION.inputs["queue"]
    tiny = registered(
        monkeypatch,
        "SmallQueue",
        replace(
            ALLOCATION,
            id="library.small",
            inputs={**ALLOCATION.inputs, "queue": {**queue, "maxRows": 2}},
        ),
    )
    scopes = []
    for i, restricted in enumerate(
        (None, "status", "priority", "pagesRead", "LibraryBranch", "BranchLoans")
    ):
        scope = consumer_scope(docs, name=f"ReadingScope{i}")
        scope.update(functionSignatures=["AllocatePages"])
        scope["operations"].append("functions:run")
        if restricted == "LibraryBranch":
            scope["objectTypes"].remove(restricted)
            del scope["properties"][restricted]
            scope["linkTypes"] = []
        elif restricted == "BranchLoans":
            scope["linkTypes"].remove(restricted)
        elif restricted:
            scope["properties"]["LoanRecord"].remove(restricted)
        scopes.append(scope)
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        load_assets(store, catalog)
        profile.publish(draft([*docs, *bindings, fn, tiny, *scopes]))
        early = success(call(profile))
        ev = early["relationReads"][0]
        assert early["result"] == "40" and ev["rowCount"] == 3
        assert ev["primaryKeyDigest"] == fingerprint(["LN-A", "LN-Z", "LN-R"])
        assert ev["filters"][1]["value"] == "2026-10-20T12:00:00.000Z"
        assert ev["objectTypes"] == ["LoanRecord", "LibraryBranch", "LoanRecord"]
        assert success(call(profile))["relationReads"] == [ev]
        assert success(call(profile, asOf=LATE))["result"] == "0"
        empty = success(call(profile, asOf="2026-10-01T00:00:00Z"))
        assert empty["result"] == "0" and empty["relationReads"][0]["rowCount"] == 0
        error(call(profile, "SmallQueue"), 422, "FUNCTION_ROW_LIMIT_EXCEEDED")
        body = {"implementationVersion": "1.0.0", "parameters": PARAMETERS}
        for i, scope in enumerate(scopes):
            grant = issue(profile, "consumer", scope["operations"], scope)
            response = consume(profile, grant, "POST", "/functions/AllocatePages/run", json=body)
            if i:
                error(response, 403, "OPERATION_FORBIDDEN")
                continue
            rest = success(response)
            rpc = host.req(
                "POST",
                "/mcp/consume",
                token=grant["token"],
                headers=initialize_raw(host, profile, grant),
                json={
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "run_function",
                        "arguments": {"apiName": "AllocatePages", **body},
                    },
                },
            ).json()["result"]
            assert json.loads(rpc["content"][0]["text"]) == rpc["structuredContent"]
            assert rpc["structuredContent"]["data"]["relationReads"] == rest["relationReads"]
            assert rest["result"] == early["result"] and "assetId" not in str(rest["relationReads"])
        change_source(store, "loan_records", "set-value", column="page_count", row=0, value="15")
        error(call(profile), 409, "BINDING_STALE")
        for binding in bindings:
            recheck(profile, binding)
        changed = success(call(profile))["relationReads"][0]
        assert changed["primaryKeyDigest"] == ev["primaryKeyDigest"]
        assert changed["rowsDigest"] != ev["rowsDigest"]
        assert changed["readVersion"]["sourceVersion"] != ev["readVersion"]["sourceVersion"]


def test_typed_rows_range_and_empty_path(tmp_path, monkeypatch):
    docs, bindings, catalog = small_catalog()
    package = tmp_path / "times.py"
    package.write_text(
        "from datetime import date, datetime\nfrom decimal import Decimal\n"
        "def run(inputs):\n"
        "    data = [r['properties'] for r in inputs['rows']]\n"
        "    assert all(type(p['day']) is date and type(p['updatedAt']) is datetime\n"
        "               and isinstance(p['pagesRead'], Decimal) for p in data)\n"
        "    times = [p['updatedAt'] for p in data]\n"
        "    return [min(times), max(times)] if times else []\n",
        encoding="utf-8",
    )
    queue = ALLOCATION.inputs["queue"]

    def variant(name, start, path, params):
        return registered(
            monkeypatch,
            name,
            replace(
                ALLOCATION,
                id="library." + name,
                package=package,
                parameters=params,
                returns={"base": "timestamp", "array": True},
                inputs={"rows": {**queue, "start": start, "path": path, "filters": [], "sort": []}},
            ),
        )

    # 覆盖单对象、独立类型的全集，以及没有对象参数的函数。
    own = variant("CurrentTimes", {"parameter": "record"}, [], ALLOCATION.parameters[:1])
    whole = variant("AllTimes", {"objectType": "LoanRecord"}, [], [])
    branch = {
        "apiName": "branch",
        "required": True,
        "dataType": {
            "base": "objectRef",
            "objectType": "LibraryBranch",
            "array": False,
        },
    }
    other = variant("OtherTimes", {"objectType": "LoanRecord"}, [], [branch])
    linked = variant("BranchTimes", {"parameter": "branch"}, queue["path"][1:], [branch])
    branches = next(t for t in catalog["tables"] if t["assetId"] == "branches")["rows"]
    branches.append({**branches[0], "id": "BR-EMPTY"})
    with profile_host(tmp_path) as host:
        profile = host.archive()
        load_assets(host.manager.open(profile.name), catalog)
        profile.publish(draft([*docs, *bindings, own, whole, other, linked]))

        def times(name, **params):
            return success(
                profile.req(
                    "POST",
                    f"/functions/{name}/run",
                    json={
                        "implementationVersion": "1.0.0",
                        "parameters": params,
                    },
                )
            )

        only = times("CurrentTimes", record=PARAMETERS["record"])
        assert only["result"] == ["2026-10-20T10:00:00.000Z"] * 2
        all_times = times("AllTimes")
        assert "objectRef" not in all_times
        assert all_times["result"] == ["2026-10-20T10:00:00.000Z", "2026-10-22T10:00:00.000Z"]
        empty = {"objectType": "LibraryBranch", "primaryKey": "BR-EMPTY"}
        assert times("OtherTimes", branch=empty)["result"] == all_times["result"]
        assert times("BranchTimes", branch=empty)["result"] == []


def test_row_action_rechecks_and_derived_binding_is_refused(tmp_path, monkeypatch):
    docs, bindings, catalog = small_catalog()
    fn = registered(monkeypatch, "AllocatePages", ALLOCATION, example=True)
    action = {
        **common("actionType", "ApplyAllocation"),
        "parameters": fn["parameters"],
        "rules": [
            {
                "kind": "function",
                "function": fn["apiName"],
                "implementationVersion": "1.0.0",
                "arguments": {p["apiName"]: p["apiName"] for p in fn["parameters"]},
                "targetParameter": "record",
                "property": "pagesRead",
            }
        ],
        "submissionCriteria": {"all": []},
    }
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        load_assets(store, catalog)
        profile.publish(draft([*docs, *bindings, fn, action]))
        before = preview(profile, "ApplyAllocation", **PARAMETERS)
        assert before["function"]["relationReads"][0]["rowCount"] == 3
        change_source(store, "loan_records", "set-value", column="page_count", row=0, value="15")
        for binding in bindings:
            recheck(profile, binding)
        error(submit(profile, before), 409, "ACTION_PREVIEW_STALE")
        plan = preview(profile, "ApplyAllocation", **PARAMETERS)
        assert plan["digest"] != before["digest"]
        done = success(command(profile, approve(profile, plan), "execute", "allocate"))
        assert done["execution"]["function"] == plan["function"]

        obj = next(d for d in docs if d["apiName"] == "LoanRecord")
        prop = {
            **property_doc("awarded", "LoanRecord"),
            "dataType": fn["returns"],
            "derived": {
                "function": fn["apiName"],
                "implementationVersion": "1.0.0",
                "inputs": {
                    "record": {"object": True},
                    "capacity": {"literal": 80},
                    "asOf": {"literal": EARLY},
                    "through": {"literal": "2026-10-20"},
                },
            },
        }
        cs = success(
            profile.req(
                "POST",
                "/changesets",
                json={
                    "base_version": 1,
                    "summary": "计算分配量",
                    "operations": [replace_op({**obj, "properties": [*obj["properties"], prop]})],
                },
            ),
            201,
        )
        checked = success(
            profile.req("POST", f"/changesets/{cs['id']}/check", json={"revision": 1})
        )
        assert not checked["valid"] and "FUNCTION_ROWS_DERIVED_UNSUPPORTED" in str(
            checked["errors"]
        )


def test_warehouse_5200_rows_take_500(tmp_path, monkeypatch):
    path = tmp_path / "benchmark.duckdb"
    create_warehouse(path)
    with duckdb.connect(str(path)) as db:
        db.execute("UPDATE dwd.loans SET loan_title = repeat('a', 160) || loan_id::VARCHAR")
    package = tmp_path / "count.py"
    package.write_text("def run(inputs):\n    return len(inputs['rows'])\n", encoding="utf-8")
    fn = registered(
        monkeypatch,
        "CountPage",
        replace(
            ALLOCATION,
            id="library.count",
            package=package,
            parameters=[],
            returns={"base": "integer", "array": False},
            inputs={
                "rows": {
                    "op": "rows",
                    "start": {"objectType": "WarehouseLoan"},
                    "path": [],
                    "fields": ["name", "quantity"],
                    "filters": [
                        {
                            "property": "id",
                            "op": "lte",
                            "value": {"op": "literal", "base": "integer", "value": 500},
                        }
                    ],
                    "sort": [{"property": "quantity", "direction": "desc"}],
                    "maxRows": 500,
                }
            },
        ),
    )
    with profile_host(tmp_path) as host:
        profile = host.archive()
        source = success(
            profile.req("POST", "/sources", json={"displayName": "借阅", "path": str(path)}), 201
        )
        assets = [
            a
            for a in success(profile.req("GET", "/assets"))["items"]
            if a.get("sourceId") == source["sourceId"]
        ]
        assert max(a["rowCount"] for a in assets) == 5200
        profile.publish(draft([*warehouse_models(assets), fn]))
        durations = []
        for _ in range(5):
            start = perf_counter()
            run = success(
                profile.req(
                    "POST",
                    "/functions/CountPage/run",
                    json={
                        "implementationVersion": "1.0.0",
                        "parameters": {},
                    },
                )
            )
            durations.append(round((perf_counter() - start) * 1000))
            assert run["result"] == run["relationReads"][0]["rowCount"] == 500
        print(f"source=5200 rows=500 rest_ms={durations}")


def test_backed_path_requires_its_physical_links(tmp_path, monkeypatch):
    docs, bindings = library_bindings()
    docs.append(backing())
    package = tmp_path / "count.py"
    package.write_text("def run(inputs):\n    return len(inputs['books'])\n", encoding="utf-8")
    fn = registered(
        monkeypatch,
        "CountBranchBooks",
        replace(
            ALLOCATION,
            id="library.branch-books",
            package=package,
            parameters=[],
            returns={"base": "integer", "array": False},
            inputs={
                "books": {
                    "op": "rows",
                    "start": {"objectType": "LibraryBranch"},
                    "path": [
                        {"linkType": "BranchBooks", "side": "books", "targetType": "BookItem"}
                    ],
                    "fields": ["name"],
                    "maxRows": 5,
                }
            },
        ),
    )
    scope = consumer_scope(docs)
    scope["functionSignatures"] = [fn["apiName"]]
    scope["operations"].append("functions:run")
    scope["linkTypes"].remove("LoanBook")
    with profile_host(tmp_path) as host:
        profile = host.archive()
        load_assets(host.manager.open(profile.name))
        profile.publish(draft([*docs, *bindings, fn, scope]))
        path = "/functions/CountBranchBooks/run"
        body = {"implementationVersion": "1.0.0", "parameters": {}}
        run = success(profile.req("POST", path, json=body))
        assert run["result"] == 2
        assert run["relationReads"][0]["backing"] == {
            "objectTypes": ["LoanRecord"],
            "linkTypes": ["BranchLoans", "LoanBook"],
        }
        grant = issue(profile, "consumer", scope["operations"], scope)
        error(consume(profile, grant, "POST", path, json=body), 403, "OPERATION_FORBIDDEN")
