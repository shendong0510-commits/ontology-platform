"""验证HTTP 接口在临时档案中的行为。"""

from copy import deepcopy

import pytest

from server.kernel import AuthContext
from server.kernel.binding.binding_checks import BindingInspector
from server.kernel.objects.object_edits import ObjectEditService
from server.kernel.ontology.models import Binding
from tests.fixtures.bindings import consumer_scope, typed_catalog
from tests.fixtures.catalog import change_source, load_assets
from tests.fixtures.definitions import draft, replace_op
from tests.fixtures.http_host import error, success
from tests.fixtures.source_drift import create_source, source_models
from tests.mcp_integration.test_protocol import issue
from tests.mcp_integration.test_security import initialize_raw
from tests.rest.binding.test_binding_workflows import consume
from tests.rest.functions.test_derived_properties import fixture
from tests.rest.in_process import profile_host
from tests.rest.objects.test_interface_queries import implements, interface, slot
from tests.rest.objects.test_object_property_edits import patch


def test_consumer_source_times_for_registered_and_mixed_assets(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        _, _, catalog = typed_catalog()
        extra = column_source("local_names", "name", "label", 1)
        add_source(catalog, extra, "string", [("s1", "本地名称")])
        catalog["tables"] = catalog["tables"][-1:]
        load_assets(host.manager.open(profile.name), catalog)
        path = tmp_path / "独立来源.duckdb"
        create_source(path)
        success(
            profile.req("POST", "/sources", json={"displayName": "借阅来源", "path": str(path)}),
            201,
        )
        docs = source_models(success(profile.req("GET", "/assets"))["items"])
        bindings = {d["target"]: d for d in docs if d["kind"] == "binding"}
        bindings["DriftLibraryBranch"]["columnSources"] = [extra]
        order_asset = bindings["DriftOrder"]["assetId"]
        declared = "2026-10-21T05:00:00Z"
        success(
            profile.req(
                "PUT",
                f"/assets/{order_asset}/semantics",
                json={
                    "layer": "DWD",
                    "grain": "每笔订单一行",
                    "stateModel": "current",
                    "candidateKeys": ["id"],
                    "businessTime": "",
                    "owner": "借阅",
                    "sourceUpdatedAt": declared,
                    "ontologyReady": {"confirmed": False, "evidence": ""},
                },
            )
        )
        scope = consumer_scope(docs)
        profile.publish(draft([*docs, scope]))
        grant = issue(profile, "consumer", scope["operations"], scope)
        direct = success(consume(profile, grant, "GET", "/objects/DriftOrder/o1"))["readContext"]
        assert direct["asOf"] == declared and direct["asOfBasis"] == "source_declared"
        [observation] = direct["sourceObservations"]
        assert observation["asOf"] == observation["sourceUpdatedAt"] == declared
        assert "assetId" not in observation and observation["observedAt"]
        mixed = success(consume(profile, grant, "GET", "/objects/DriftLibraryBranch/s1"))
        context = mixed["readContext"]
        assert context["asOf"] is None and context["asOfBasis"] == "per_source"
        sources = {s["sourceRef"]: s for s in context["sourceObservations"]}
        props = mixed["provenance"]["propertySources"]
        local = sources[props["name"]["sourceRef"]]
        assert (
            local["asOf"] == catalog["asOf"] and local["sourceUpdatedAt"] == "2026-10-19T09:00:00Z"
        )
        external = sources[props["id"]["sourceRef"]]
        assert external["asOf"] is None and external["sourceUpdatedAt"] is None


def column_source(asset, field, column, priority):
    return {
        "assetId": asset,
        "expectedSchemaVersion": 1,
        "keyColumn": "ref",
        "propertyMappings": {field: column},
        "priority": priority,
        "missingRow": "skip",
        "nullValue": "fallback",
    }


def add_source(catalog, source, dtype, values):
    column = next(iter(source["propertyMappings"].values()))
    catalog["tables"].append(
        {
            **catalog["tables"][0],
            "assetId": source["assetId"],
            "updatedAt": "2026-10-19T09:00:00Z",
            "columns": [
                {"name": "ref", "dataType": {"base": "string", "array": False}, "nullable": False},
                {"name": column, "dataType": {"base": dtype, "array": False}, "nullable": True},
            ],
            "rows": [{"ref": key, column: value} for key, value in values],
        }
    )


def shared_key_fixture():
    obj, binding, catalog = typed_catalog()
    table = catalog["tables"][0]
    label = {
        **table,
        "assetId": "labels",
        "columns": [
            {**table["columns"][0], "name": "record_no"},
            {**table["columns"][1], "name": "caption"},
            {**table["columns"][-1], "name": "note"},
        ],
        "rows": [
            {"record_no": 2, "caption": "two", "note": None},
            {"record_no": 4, "caption": "four", "note": "extra"},
        ],
    }
    catalog["tables"].append(label)
    for name in ("name", "optional"):
        del binding["propertyMappings"][name]
    binding.update(
        sourceMode="sharedPrimaryKey",
        columnSources=[
            {
                "assetId": "labels",
                "expectedSchemaVersion": 1,
                "keyColumn": "record_no",
                "propertyMappings": {"name": "caption", "optional": "note"},
            }
        ],
    )
    binding["title"]["column"] = "caption"
    return obj, binding, catalog


@pytest.mark.parametrize("mode", ["virtual", "materialized"])
def test_shared_key_reads_and_evidence(tmp_path, mode):
    obj, binding, catalog = shared_key_fixture()
    binding["readMode"] = mode
    with profile_host(tmp_path) as host:
        profile = host.archive()
        store = host.manager.open(profile.name)
        load_assets(store, catalog)
        scope = consumer_scope([obj])
        profile.publish(draft([obj, binding, scope]))
        if mode == "materialized":
            success(profile.req("POST", "/read-models/SampleRecord/build", json={}))
        base = "/objects/SampleRecord/"
        page = success(
            profile.req(
                "POST", base + "search", json={"sort": [{"property": "id", "direction": "asc"}]}
            )
        )
        assert [r["primaryKey"] for r in page["items"]] == [1, 2, 3, 4]
        only_first, common, _, only_second = page["items"]
        assert only_first["title"] == 1 and only_first["properties"]["name"] is None
        assert only_first["provenance"]["propertySources"]["name"] == {"kind": "noSourceValue"}
        assert common["title"] == "two" and common["properties"]["optional"] is None
        sources = common["provenance"]["propertySources"]
        assert (
            sources["optional"]["assetId"] == "labels" and sources["optional"]["column"] == "note"
        )
        assert sources["units"]["assetId"] == "sample_records"
        assert only_second["properties"]["units"] is None
        sources = only_second["provenance"]["propertySources"]
        assert sources["id"]["assetId"] == "labels" and sources["id"]["column"] == "record_no"
        assert sources["units"] == {"kind": "noSourceValue"}
        filtered = success(
            profile.req(
                "POST",
                base + "search",
                json={
                    "filter": {"property": "optional", "op": "eq", "value": "extra"},
                    "select": ["id"],
                },
            )
        )
        assert [r["primaryKey"] for r in filtered["items"]] == [4]
        grant = issue(profile, "consumer", scope["operations"], scope)
        restricted = success(consume(profile, grant, "GET", base + "4", params={"select": "name"}))
        assert set(restricted["provenance"]["propertySources"]["name"]) == {"kind", "sourceRef"}
        mcp = host.req(
            "POST",
            "/mcp/consume",
            token=grant["token"],
            headers=initialize_raw(host, profile, grant),
            json={
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "get_object",
                    "arguments": {"objectType": "SampleRecord", "primaryKey": "4"},
                },
            },
        ).json()["result"]["structuredContent"]["data"]
        assert mcp["properties"]["name"] == restricted["properties"]["name"]
        assert mcp["provenance"]["propertySources"]["units"] == {"kind": "noSourceValue"}
        if mode == "materialized":
            change_source(store, "labels", "delete-row", row=1)
            success(profile.req("POST", "/read-models/SampleRecord/refresh", json={}))
            assert success(profile.req("POST", base + "search", json={}))["total"] == 3


def test_shared_key_contract_and_source_order():
    obj, binding, catalog = shared_key_fixture()
    tables = {t["assetId"]: {**t, "schemaHash": "", "dataHash": ""} for t in catalog["tables"]}

    def inspect(doc):
        inspector = BindingInspector({d["rid"]: d for d in (obj, doc)}, {"tables": tables})
        return inspector, inspector.inspect(doc)

    original, report = inspect(binding)
    assert report["valid"]
    swapped = deepcopy(binding)
    first, other = binding, binding["columnSources"][0]
    swapped.update(
        assetId=other["assetId"],
        primaryKey={"property": "id", "column": "record_no"},
        propertyMappings={"id": "record_no", **other["propertyMappings"]},
        columnSources=[
            {
                "assetId": first["assetId"],
                "expectedSchemaVersion": 1,
                "keyColumn": "id",
                "propertyMappings": first["propertyMappings"],
            }
        ],
    )
    reversed_sources, report = inspect(swapped)
    assert report["valid"] and original.projected == reversed_sources.projected
    assert original.origins == reversed_sources.origins
    with pytest.raises(ValueError, match="优先级"):
        Binding.model_validate(
            {
                **binding,
                "columnSources": [
                    {**other, "priority": 1, "missingRow": "skip", "nullValue": "keep"}
                ],
            }
        )
    for mapping, rule in [
        (
            {**other, "propertyMappings": {"units": "record_no", **other["propertyMappings"]}},
            "COLUMN_SOURCE_POLICY",
        ),
        ({**other, "keyColumn": "caption"}, "MAPPING_TYPE_COMPATIBLE"),
        ({**other, "assetId": binding["assetId"]}, "COLUMN_SOURCE_POLICY"),
    ]:
        _, report = inspect({**binding, "columnSources": [mapping]})
        assert rule in {f["ruleId"] for f in report["findings"]}
    tables["labels"]["rows"].append({"record_no": 2, "caption": None, "note": None})
    tables["labels"]["rows"].append({"record_no": None, "caption": "null key", "note": None})
    _, report = inspect(binding)
    assert {"REQUIRED_VALUE_COMPLETE", "PRIMARY_KEY_UNIQUE", "PRIMARY_KEY_NON_NULL"} <= {
        f["ruleId"] for f in report["findings"]
    }


def test_shared_key_relation_can_use_another_source(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        docs, bindings, fn, scope, catalog = fixture()
        source = {
            "assetId": "references",
            "expectedSchemaVersion": 1,
            "keyColumn": "ref",
            "propertyMappings": {"book": "book_id"},
        }
        del bindings[1]["propertyMappings"]["book"]
        bindings[1].update(sourceMode="sharedPrimaryKey", columnSources=[source])
        add_source(catalog, source, "string", [("D-2", "BK-2")])
        load_assets(host.manager.open(profile.name), catalog)
        change = success(
            profile.req("POST", "/changesets", json=draft([*docs, *bindings, fn, scope])), 201
        )
        preview = success(
            profile.req(
                "POST",
                f"/changesets/{change['id']}/preview/objects/Delivery/search",
                json={
                    "revision": change["revision"],
                    "query": {"select": ["id", "book"], "pageSize": 20},
                },
            )
        )
        assert {row["primaryKey"] for row in preview["items"]} == {"D-1", "D-2"}
        proposal, report = profile.approve(change)
        success(
            profile.req(
                "POST",
                f"/proposals/{proposal['id']}/merge",
                role="reviewer",
                json={"base_version": change["base_version"], "digest": report["digest"]},
            )
        )
        reverse = success(
            profile.req("GET", "/objects/BookItem/BK-2/links/deliveries", params={"select": "id"})
        )
        assert [row["primaryKey"] for row in reverse["items"]] == ["D-2"]
        forward = success(
            profile.req("GET", "/objects/Delivery/D-2/links/bookRecord", params={"select": "id"})
        )
        assert [row["primaryKey"] for row in forward["items"]] == ["BK-2"]


def test_multisource_governed_reads_and_edits(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        docs, bindings, fn, scope, catalog = fixture()
        low = column_source("forecast", "demand", "quantity", 1)
        high = column_source("confirmed", "demand", "confirmed_qty", 2)
        link = column_source("dispatch", "book", "part", 1)
        bindings[0]["columnSources"] = [high, low]
        bindings[1]["columnSources"] = [link]
        del bindings[1]["propertyMappings"]["book"]  # Foreign key is wholly supplemental.
        add_source(catalog, low, "decimal", [("BK-2", "200"), ("BK-1", "180")])
        add_source(catalog, high, "decimal", [("BK-2", None), ("BK-1", "220"), ("ODD", "1")])
        add_source(catalog, link, "string", [("D-1", "BK-2")])
        store = host.manager.open(profile.name)
        load_assets(store, catalog)
        label = {**slot("requested"), "dataType": {"base": "decimal", "array": False}}
        shared = interface("RequestedBookItem", [label])
        docs[0]["implements"] = [implements(shared["apiName"], {"requested": "demand"})]
        scope["interfaceTypes"] = [shared["apiName"]]
        profile.publish(draft([*docs, *bindings, fn, shared, scope]))
        grant = issue(profile, "consumer", scope["operations"], scope)
        detail = success(consume(profile, grant, "GET", "/objects/BookItem/BK-2"))
        assert detail["properties"]["demand"] == "200"
        assert detail["derived"]["alert"]["value"] == "180"
        assert detail["derived"]["alert"]["relationReads"][0]["relatedCount"] == 1
        ctx = detail["readContext"]
        assert ctx["asOf"] is None and ctx["asOfBasis"] == "per_source"
        sources = detail["provenance"]["propertySources"]
        assert sources["alert"] == {"kind": "derived"}
        assert set(sources["demand"]) == {"kind", "sourceRef"}
        represented = success(
            consume(
                profile,
                grant,
                "POST",
                "/interfaces/RequestedBookItem/search",
                json={"select": ["requested"]},
            )
        )
        alias_row = next(row for row in represented["items"] if row["primaryKey"] == "BK-2")
        alias_origin = alias_row["provenance"]["propertySources"]
        assert alias_row["properties"] == {"requested": "200"}
        assert set(alias_origin) == {"requested"} and alias_origin["requested"]["kind"] == "source"
        assert "assetId" not in alias_origin["requested"]
        observation = next(
            s for s in ctx["sourceObservations"] if s["sourceRef"] == sources["demand"]["sourceRef"]
        )
        assert observation["asOf"] == catalog["asOf"] and "assetId" not in observation
        assert observation["sourceUpdatedAt"] == "2026-10-19T09:00:00Z"
        search = "/objects/BookItem/search"
        page = success(
            profile.req(
                "POST",
                search,
                json={
                    "filter": {"property": "demand", "op": "gte", "value": "200"},
                    "sort": [{"property": "demand", "direction": "desc"}],
                    "select": ["demand"],
                },
            )
        )
        assert page["total"] == 2 and [r["properties"]["demand"] for r in page["items"]] == [
            "220",
            "200",
        ]
        winner = page["items"][0]["provenance"]["propertySources"]
        assert set(winner) == {"demand"} and winner["demand"]["assetId"] == "confirmed"
        assert winner["demand"]["column"] == "confirmed_qty"
        aggregate = success(
            profile.req(
                "POST",
                "/objects/BookItem/aggregate",
                json={
                    "metrics": [{"op": "sum", "property": "demand"}],
                },
            )
        )
        assert aggregate["groups"][0]["values"] == ["420"]

        store_bytes = store.assets_path.read_bytes()
        editor, auth = ObjectEditService(store), AuthContext(profile.operator)
        editor.apply_patches(
            auth,
            [patch(editor, auth, "BookItem", "BK-2", {"demand": "300"})],
            idempotency_key="override-confirmed",
        )
        edited = success(profile.req("GET", "/objects/BookItem/BK-2"))
        assert edited["properties"]["alert"] == "280"
        assert edited["provenance"]["propertySources"]["demand"] == {"kind": "edit"}
        assert store.assets_path.read_bytes() == store_bytes

        current = success(profile.req("GET", "/bindings/BindBookItem"))
        reordered = {**bindings[0], "version": current["version"], "columnSources": [low, high]}
        body = {
            "base_version": 1,
            "summary": "调整来源列示顺序",
            "operations": [replace_op(reordered)],
        }
        profile.publish(body)
        assert (
            success(profile.req("GET", "/objects/BookItem/BK-1"))["properties"]["demand"] == "220"
        )
        assert bindings[0]["rid"] in success(profile.req("GET", "/assets/confirmed"))["usedBy"]


def test_multisource_null_missing_rules_and_stale_approval(tmp_path):
    with profile_host(tmp_path) as host:
        profile = host.archive()
        docs, bindings, fn, scope, catalog = fixture()
        # Optional stock accepts an authoritative null only if the declared policy keeps it.
        stock = next(p for p in docs[0]["properties"] if p["apiName"] == "stock")
        stock["required"] = False
        source = {**column_source("inventory", "stock", "counted", 1), "nullValue": "keep"}
        bindings[0]["columnSources"] = [source]
        add_source(catalog, source, "decimal", [("BK-1", None)])
        store = host.manager.open(profile.name)
        load_assets(store, catalog)
        profile.publish(draft([*docs, *bindings, fn, scope]))
        path = "/objects/BookItem/"
        present = success(profile.req("GET", path + "BK-1", params={"select": "stock"}))
        missing = success(profile.req("GET", path + "BK-2", params={"select": "stock"}))
        assert present["properties"] == {"stock": None} and missing["properties"] == {"stock": "20"}
        assert present["provenance"]["propertySources"]["stock"]["assetId"] == "inventory"
        for changes, rule in [
            ([{**source, "missingRow": "error"}], "COLUMN_SOURCE_ROW_REQUIRED"),
            ([source, {**source, "assetId": "books"}], "COLUMN_SOURCE_POLICY"),
        ]:
            binding = {**bindings[0], "columnSources": changes}
            change = success(
                profile.req(
                    "POST",
                    "/changesets",
                    json={
                        "base_version": 1,
                        "summary": "校验合成策略",
                        "operations": [replace_op(binding)],
                    },
                ),
                201,
            )
            refusal = error(
                profile.req(
                    "POST",
                    f"/changesets/{change['id']}/validate",
                    json={
                        "base_version": 1,
                        "revision": change["revision"],
                    },
                ),
                422,
                "VALIDATION_FAILED",
            )
            assert any(
                r["id"] == rule and r["status"] == "failed" for r in refusal["details"][0]["ledger"]
            )
        binding = deepcopy(bindings[0])
        binding["columnSources"][0]["nullValue"] = "fallback"
        change = success(
            profile.req(
                "POST",
                "/changesets",
                json={
                    "base_version": 1,
                    "summary": "允许空值回退",
                    "operations": [replace_op(binding)],
                },
            ),
            201,
        )
        proposal, report = profile.approve(change)
        change_source(store, "inventory", "set-value", column="counted", value="70")
        response = profile.req(
            "POST",
            f"/proposals/{proposal['id']}/merge",
            role="reviewer",
            json={
                "base_version": 1,
                "digest": report["digest"],
            },
        )
        error(response, 409, "APPROVAL_STALE")
