"""验证HTTP 接口在临时档案中的行为。"""

import pytest

from server.kernel import AuthContext, DomainError
from server.kernel.functions.function_expression import compile_expression
from server.kernel.objects.object_edits import ObjectEditService
from tests.fixtures.bindings import consumer_scope, foreign_map, object_map
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import common, draft, link_doc, object_doc, property_doc, replace_op
from tests.fixtures.http_host import error, success
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.in_process import profile_host
from tests.rest.objects.test_object_property_edits import patch

HOP = {"linkType": "BookItemDeliveries", "side": "deliveries", "targetType": "Delivery"}
REF = {"objectType": "BookItem", "primaryKey": "BK-1"}
PARAMS = {"implementationVersion": "1.0.0", "parameters": {"book": REF}}
RUN = "/functions/CalculateReading/run"
CUTOFF = "2026-10-21T10:00:00Z"
ETA = "2026-10-21T12:00:00Z"


def alert_fixture():
    book = {"id": "BK-1", "name": "支架", "demand": "120", "stock": "20", "cutoff": CUTOFF}
    shelf = {"id": "D-1", "name": "在途书架", "book": "BK-1", "quantity": "80", "eta": ETA}
    definitions, bindings, tables = [], [], []
    for name, asset, types, rows in [
        (
            "BookItem",
            "books",
            {"demand": "decimal", "stock": "decimal", "cutoff": "timestamp"},
            [book, {**book, "id": "BK-2"}],
        ),
        (
            "Delivery",
            "deliveries",
            {"book": "string", "quantity": "decimal", "eta": "timestamp"},
            [shelf],
        ),
    ]:
        obj = object_doc(name)
        obj["editsEnabled"] = True
        for prop, base in types.items():
            definition = property_doc(prop, name)
            definition["dataType"]["base"] = base
            obj["properties"].append(definition)
        definitions.append(obj)
        bindings.append(object_map(name, asset, {k: k for k in rows[0]}))
        tables.append(
            {
                "assetId": asset,
                "displayName": name,
                "description": "缺口计算用例",
                "schemaVersion": 1,
                "dataVersion": 1,
                "updatedAt": CUTOFF,
                "rows": rows,
                "columns": [
                    {"name": p["apiName"], "dataType": p["dataType"], "nullable": False}
                    for p in obj["properties"]
                ],
            }
        )
    link = link_doc("BookItemDeliveries", "BookItem", "Delivery", "deliveries", "bookRecord")
    link["sourceToTarget"]["cardinality"] = "MANY"
    link["targetToSource"]["cardinality"] = "ONE"
    definitions.append(link)
    bindings.append(foreign_map("BookItemDeliveries", "Delivery", "book"))
    catalog = {
        "formatVersion": "1.0",
        "catalogId": "alert",
        "notice": "测试资料",
        "asOf": CUTOFF,
        "tables": tables,
    }
    return definitions, bindings, catalog


def alert_function():
    eligible = {
        "op": "relationAggregate",
        "path": [HOP],
        "filter": {"property": "eta", "op": "lte", "value": {"op": "property", "name": "cutoff"}},
    }
    inbound = {
        "op": "if",
        "args": [
            {
                "op": "gt",
                "args": [
                    {**eligible, "metric": {"op": "count"}},
                    {"op": "literal", "base": "integer", "value": 0},
                ],
            },
            {**eligible, "metric": {"op": "sum", "property": "quantity"}},
            {"op": "literal", "base": "decimal", "value": "0"},
        ],
    }
    return {
        **common("functionSignature", "CalculateReading"),
        "signatureVersion": "1.0.0",
        "implementationVersion": "1.0.0",
        "implementationState": "expression",
        "parameters": [
            {
                "apiName": "book",
                "required": True,
                "dataType": {"base": "objectRef", "array": False, "objectType": "BookItem"},
            }
        ],
        "returns": {"base": "decimal", "array": False},
        "expression": {
            "op": "sub",
            "args": [
                {
                    "op": "sub",
                    "args": [
                        {"op": "property", "name": "demand"},
                        {"op": "property", "name": "stock"},
                    ],
                },
                inbound,
            ],
        },
    }


def test_calculated_alert_scope_and_yaml(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        docs, bindings, catalog = alert_fixture()
        function = alert_function()
        scope = consumer_scope(docs)
        scope.update(functionSignatures=[function["apiName"]])
        scope["operations"].append("functions:run")
        store = host.manager.open(profile.name)
        load_assets(store, catalog)
        profile.publish(draft([*docs, *bindings, function, scope]))
        grant = success(
            profile.req(
                "POST",
                "/tokens",
                json={
                    "role": "consumer",
                    "scopeRid": scope["rid"],
                    "operations": scope["operations"],
                },
            ),
            201,
        )

        def run():
            return success(consume(profile, grant, "POST", RUN, json=PARAMS))

        late = run()
        assert late["result"] == "100"
        assert late["inputs"]["properties"] == {"demand": "120", "stock": "20", "cutoff": CUTOFF}
        [basis] = late["relationReads"]
        assert basis["matchedCount"] == 0 and basis["relatedCount"] == 1
        assert basis["objects"] == [
            {
                "objectRef": {"objectType": "Delivery", "primaryKey": "D-1"},
                "matched": False,
                "properties": {"eta": ETA},
            }
        ]
        assert "bindingVersions" not in late["readContext"]
        assert "bindingRid" not in basis["sourceState"]
        error(
            profile.req(
                "POST",
                RUN,
                json={
                    **PARAMS,
                    "parameters": {
                        "book": {**REF, "primaryKey": "BK-2"},
                    },
                },
            ),
            422,
            "FUNCTION_EMPTY_SET",
        )

        editor, ctx = ObjectEditService(store), AuthContext(profile.operator)
        editor.apply_patches(
            ctx,
            [patch(editor, ctx, "Delivery", "D-1", {"eta": CUTOFF})],
            idempotency_key="bring-delivery-forward",
        )
        early = run()
        assert early["result"] == "20"
        assert early["relationReads"][1]["objects"][0]["properties"]["quantity"] == "80"
        assert (
            early["readContext"]["dependencyFingerprint"]
            != late["readContext"]["dependencyFingerprint"]
        )

        bundle = success(profile.req("GET", "/exports"))["yaml"]
        copy = host.archive("copy")
        load_assets(host.manager.open(copy.name), catalog)
        imported = success(
            copy.req("POST", "/imports", json={"base_version": 0, "yaml": bundle}), 201
        )
        proposal, validation = copy.approve(imported["changeSet"])
        success(
            copy.req(
                "POST",
                f"/proposals/{proposal['id']}/merge",
                role="reviewer",
                json={"base_version": 0, "digest": validation["digest"]},
            )
        )
        restored = success(copy.req("POST", RUN, json=PARAMS))
        assert restored["implementation"] == late["implementation"] and restored["result"] == "100"

        scope["linkTypes"] = []
        profile.publish(
            {"base_version": 1, "summary": "收窄可见关系", "operations": [replace_op(scope)]}
        )
        error(consume(profile, grant, "POST", RUN, json=PARAMS), 403, "OPERATION_FORBIDDEN")


def test_cycle_and_cumulative_read_budget(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        docs, bindings, catalog = alert_fixture()
        rows = catalog["tables"][1]["rows"]
        rows[:] = [{**rows[0], "id": f"D-{i}", "eta": CUTOFF} for i in range(101)]
        load_assets(host.manager.open(profile.name), catalog)
        cycle = {
            **alert_function(),
            **common("functionSignature", "ReadCycle"),
            "returns": {"base": "integer", "array": False},
            "expression": {
                "op": "relationAggregate",
                "metric": {"op": "count"},
                "path": [
                    HOP,
                    {
                        "linkType": "BookItemDeliveries",
                        "side": "bookRecord",
                        "targetType": "BookItem",
                    },
                ],
            },
        }
        profile.publish(draft([*docs, *bindings, alert_function(), cycle]))
        error(profile.req("POST", RUN, json=PARAMS), 422, "FUNCTION_BUDGET_EXCEEDED")
        error(
            profile.req("POST", "/functions/ReadCycle/run", json=PARAMS),
            422,
            "FUNCTION_RELATION_CYCLE",
        )


def test_invalid_metric_and_filter_rejected_at_compile():
    docs, _, _ = alert_fixture()
    aggregate = {"op": "relationAggregate", "path": [HOP]}
    for fields, code in [
        ({"metric": {"op": "sum", "property": ""}}, "FUNCTION_EXPRESSION_INVALID"),
        ({"metric": {"op": "avg", "property": "eta"}}, "FUNCTION_TYPE_MISMATCH"),
        (
            {
                "metric": {"op": "count"},
                "filter": {
                    "property": "eta",
                    "op": "lte",
                    "value": {"op": "literal", "base": "integer", "value": 1},
                },
            },
            "FUNCTION_TYPE_MISMATCH",
        ),
    ]:
        with pytest.raises(DomainError) as exc:
            compile_expression(
                {**aggregate, **fields},
                {},
                {},
                documents={doc["rid"]: doc for doc in docs},
                root_type="BookItem",
            )
        assert exc.value.code == code
