"""核验结构化结果的登记版本、列契约、对象有效性及 MCP 消费范围。"""

from copy import deepcopy
from dataclasses import replace

import pytest

from server.kernel import AuthContext, DomainError, OntologyService
from server.kernel.actions.action_function_rules import validate_function_rule
from server.kernel.functions.derived_properties import derived_findings
from server.kernel.functions.function_definitions import compile_release, function_references
from server.kernel.functions.trusted_registry import REGISTRY, measure_trusted_digest
from server.kernel.objects.object_edits import DeleteObject, ObjectEditService
from server.kernel.ontology.models import FunctionRelease
from tests.fixtures.bindings import consumer_scope, library_bindings
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import common, draft
from tests.fixtures.http_host import error, success
from tests.fixtures.trusted import BRANCH_BUNDLES
from tests.mcp_integration.test_protocol import issue
from tests.mcp_integration.test_security import initialize_raw
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.in_process import profile_host


def field(name, base, **more):
    return dict(
        apiName=name,
        displayName="列" + name,
        description="结果列含义",
        required=False,
        dataType={"base": base, "array": False, **more},
    )


def test_struct_return_round_trip_and_denials(tmp_path, monkeypatch):
    target = field("related", "objectRef", objectType="BookItem")
    fields = [target, field("notes", "string", array=True)]
    target["required"] = True
    returns = {"base": "struct", "array": True, "fields": fields}
    package = tmp_path / "columns.py"
    package.write_text(
        "def run(inputs):\n"
        "    mode = inputs['mode']\n"
        "    row = {'notes': None, 'related': {'primaryKey': 'BK-001', 'objectType': 'BookItem'}}\n"
        "    if mode == 'null': row['related'] = None\n"
        "    if mode == 'extra': row['unused'] = ''\n"
        "    if mode == 'missing': del row['notes']\n"
        "    if mode == 'wrong': row['notes'] = [False]\n"
        "    if mode == 'unknown': row['related']['primaryKey'] = 'missing'\n"
        "    if mode == 'wide': row['notes'] = ['列' * 26000]\n"
        "    if mode == 'oversize': row['notes'] = ['列' * 400000]\n"
        "    if mode == 'single': return row\n"
        "    return [row] * (201 if mode == 'many' else 1)\n",
        encoding="utf-8",
    )
    docs, bindings = library_bindings()
    book = next(d for d in docs if d["apiName"] == "BookItem")
    book["editsEnabled"] = True
    docs_by_id = {d["rid"]: d for d in docs}
    reg = replace(
        BRANCH_BUNDLES,
        id="local.struct",
        package=package,
        returns=returns,
        parameters=[
            *BRANCH_BUNDLES.parameters,
            dict(apiName="mode", required=True, dataType={"base": "string", "array": False}),
        ],
        inputs={"mode": {"op": "parameter", "name": "mode"}},
    )
    functions = []
    for name, arr in (("ColumnList", True), ("ColumnRecord", False)):
        impl = replace(reg, id="local." + name.lower(), returns={**returns, "array": arr})
        impl = replace(impl, pinned_digest=measure_trusted_digest(impl))
        monkeypatch.setitem(REGISTRY, (impl.id, impl.version), impl)
        functions.append(
            {
                **common("functionSignature", name),
                "parameters": impl.parameters,
                "returns": impl.returns,
                "signatureVersion": impl.signature_version,
                "implementationVersion": impl.version,
                "implementationState": "trusted",
                "trustedImplementation": {"id": impl.id, "digest": impl.pinned_digest},
            }
        )
    fn = functions[0]
    assert any(
        path.startswith("/returns/fields/0") and name == "BookItem"
        for path, _, name, _ in function_references(fn)
    )
    with pytest.raises(DomainError, match="结构化"):
        compile_release({**fn, "implementationState": "expression"}, docs_by_id)
    with pytest.raises(DomainError, match="结构化"):
        validate_function_rule(
            {},
            {"function": fn["apiName"], "implementationVersion": "1.0.0"},
            {fn["apiName"]: fn},
            "/rules/0",
        )
    binding_prop = deepcopy(book)
    binding_prop["properties"][-1]["derived"] = {
        "function": fn["apiName"],
        "implementationVersion": "1.0.0",
        "inputs": {},
    }
    derived = {**docs_by_id, book["rid"]: binding_prop, fn["rid"]: fn}
    assert any("FUNCTION_STRUCT_UNSUPPORTED" in msg for _, _, msg in derived_findings(derived))
    bad = {**fn, "returns": {**returns, "fields": [target] * 33}}
    with pytest.raises(ValueError):
        FunctionRelease.model_validate(
            {k: v for k, v in bad.items() if k in FunctionRelease.model_fields}
        )
    scopes = []
    for name, allowed in (("AllColumns", docs), ("PartialColumns", [docs[0]])):
        scope = consumer_scope(allowed, name=name)
        scope["functionSignatures"] = [fn["apiName"]]
        scope["operations"].append("functions:run")
        scopes.append(scope)
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        load_assets(store)
        profile.publish(draft([*docs, *bindings, *functions, *scopes]))
        payload = {
            "implementationVersion": "1.0.0",
            "parameters": {
                "branch": {"objectType": "LibraryBranch", "primaryKey": "BR-A"},
                "mode": "ok",
            },
        }
        path = "/functions/ColumnList/run"

        def run(mode, route=path):
            return profile.req(
                "POST",
                route,
                json={**payload, "parameters": {**payload["parameters"], "mode": mode}},
            )

        assert list(success(run("ok"))["result"][0]) == ["related", "notes"]
        assert success(run("single", "/functions/ColumnRecord/run"))["result"]["notes"] is None
        assert len(success(run("wide"))["result"][0]["notes"][0]) == 26000
        for mode, code in (
            ("oversize", "FUNCTION_BUDGET_EXCEEDED"),
            ("many", "FUNCTION_ROW_LIMIT_EXCEEDED"),
            ("extra", "FUNCTION_RESULT_FIELDS"),
            ("missing", "FUNCTION_RESULT_FIELDS"),
            ("null", "FUNCTION_TYPE_MISMATCH"),
            ("wrong", "FUNCTION_TYPE_MISMATCH"),
        ):
            error(run(mode), 422, code)
        error(run("unknown"), 409, "FUNCTION_REFERENCE_INVALID")
        permit, deny = [issue(profile, "consumer", s["operations"], s) for s in scopes]
        error(consume(profile, deny, "POST", path, json=payload), 403, "OPERATION_FORBIDDEN")
        rpc = host.req(
            "POST",
            "/mcp/consume",
            token=permit["token"],
            headers=initialize_raw(host, profile, permit),
            json={
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "run_function",
                    "arguments": {"apiName": "ColumnList", **payload},
                },
            },
        ).json()["result"]["structuredContent"]["data"]
        assert rpc["returns"] == returns and rpc["result"] == success(run("ok"))["result"]
        yaml = success(profile.req("GET", "/exports"))["yaml"]
        assert "结果列含义" in yaml
        editor, ctx = ObjectEditService(store), AuthContext(profile.operator)
        key = rpc["result"][0]["related"]["primaryKey"]
        editor.apply_edits(
            ctx,
            [
                DeleteObject(
                    objectType="BookItem",
                    primaryKey=key,
                    expectedVersion=editor.version(ctx, "BookItem", key),
                )
            ],
            idempotency_key="tombstone",
        )
        with pytest.raises(DomainError) as failure:
            OntologyService(store).run_function(ctx, "ColumnList", payload)
        assert failure.value.code == "FUNCTION_REFERENCE_INVALID"
        error(run("ok"), 409, "FUNCTION_REFERENCE_INVALID")
