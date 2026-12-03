"""验证HTTP 接口在临时档案中的行为。"""

from copy import deepcopy

from server.kernel.functions.trusted_registry import REGISTRY
from server.kernel.ontology.package import migration_projection, validate_package
from server.kernel.ontology.yaml_codec import dumps, loads
from tests.fixtures.bindings import library_bindings
from tests.fixtures.catalog import load_assets
from tests.fixtures.definitions import common, draft, object_doc, property_doc, replace_op
from tests.fixtures.http_host import error, success
from tests.fixtures.trusted import BRANCH_BUNDLES
from tests.rest.in_process import profile_host
from tests.rest.objects.test_interface_queries import implements, interface, slot
from tests.rest.ontology.test_shared_properties import attach, code, shared_code
from tests.rest.ontology.test_value_types import merge, pin, value_type
from tests.rest.ontology.test_yaml import package


def test_exact_history_and_target_dependencies_across_profiles(
    tmp_path, monkeypatch, registered_bundles
):
    definitions, bindings = library_bindings()
    branch = next(d for d in definitions if d["apiName"] == "LibraryBranch")
    value = value_type("ExternalCode", "string", {"maxLength": 100})
    shared = {**shared_code(), "valueType": pin(value)}
    code(branch).update(attach(code(branch), shared), valueType=pin(value))
    subject = interface("CodedSubject", [attach(slot("identifier"), shared)])
    subject["properties"][0]["valueType"] = pin(value)
    branch["implements"] = [implements("CodedSubject", {"identifier": "code"})]
    branch["properties"].append(
        {
            **property_doc("packCount", "LibraryBranch"),
            "required": False,
            "dataType": {"base": "integer", "array": False},
        }
    )
    reg = BRANCH_BUNDLES
    function = {
        **common("functionSignature", "CalculatePacks"),
        "signatureVersion": reg.signature_version,
        "parameters": reg.parameters,
        "returns": reg.returns,
        "implementationState": "trusted",
        "implementationVersion": reg.version,
        "trustedImplementation": {"id": reg.id, "digest": reg.pinned_digest},
    }
    action = {
        **common("actionType", "RecordPackCount"),
        "parameters": reg.parameters,
        "rules": [
            {
                "kind": "function",
                "function": "CalculatePacks",
                "implementationVersion": reg.version,
                "arguments": {"branch": "branch"},
                "targetParameter": "branch",
                "property": "packCount",
            }
        ],
        "submissionCriteria": {"all": []},
    }
    with profile_host(tmp_path) as host:
        src = host.archive()
        dst = host.archive("copy")
        load_assets(host.manager.open(src.name))
        src.publish(draft([*definitions, *bindings, value, shared, subject, function, action]))
        updated = {
            **function,
            "implementationState": "expression",
            "implementationVersion": "2.0.0",
            "expression": {"op": "literal", "base": "integer", "value": 7},
        }
        del updated["trustedImplementation"]
        src.publish(
            {
                "summary": "发布新契约",
                "base_version": 1,
                "operations": [
                    replace_op(
                        {**value, "valueVersion": "2.0.0", "constraints": {"maxLength": 200}}
                    ),
                    replace_op(updated),
                ],
            }
        )
        exported = success(src.req("GET", "/exports"))
        raw, original = validate_package(loads(exported["yaml"]))
        assert set(exported["manifest"]["contractHashes"][function["rid"]]) == {
            "implementation:1.0.0",
            "implementation:2.0.0",
        }
        assert raw["contracts"]["functionSignatures"][0]["trustedImplementation"]["id"] == reg.id
        assert all(secret not in exported["yaml"] for secret in host.secrets)
        payload = {"base_version": 0, "yaml": exported["yaml"]}
        preview_path = "/imports/preview"
        unbound = success(dst.req("POST", preview_path, json=payload))
        assert not unbound["validation"]["valid"]
        assert any(
            item["code"] == "ASSET_REFERENCE_VALID"
            for item in unbound["migrationIssues"]["missingDependencies"]
        )
        load_assets(host.manager.open(dst.name))
        with monkeypatch.context() as patch:
            patch.delitem(REGISTRY, (reg.id, reg.version))
            unsupported = success(dst.req("POST", preview_path, json=payload))
            assert not unsupported["validation"]["valid"]
            (issue,) = unsupported["migrationIssues"]["unsupportedImplementations"]
            assert (issue["resourceRid"], issue["implementationVersion"], issue["code"]) == (
                function["rid"],
                reg.version,
                "FUNCTION_IMPLEMENTATION_UNAVAILABLE",
            )
        for key, mutate, expected in (
            ("functionSignatures", lambda rows: rows.clear(), "IMPORT_CONTRACT_MISSING"),
            ("valueTypes", lambda rows: rows[0].update(constraints={}), "IMPORT_CONTRACT_CONFLICT"),
        ):
            edited = deepcopy(raw)
            mutate(edited["contracts"][key])
            failure = error(
                dst.req("POST", preview_path, json={**payload, "yaml": dumps(edited)}),
                409,
                expected,
            )
            assert failure["details"][0]["releaseKey"].endswith(":1.0.0")
        assert success(dst.req("GET", "/changesets"))["total"] == 0
        preview = success(dst.req("POST", preview_path, json=payload))
        assert preview["validation"]["valid"] and not any(preview["migrationIssues"].values())
        cs = success(
            dst.req("POST", "/imports", json={**payload, "previewHash": preview["previewHash"]}),
            201,
        )["changeSet"]
        assert (
            cs["state"] == "draft" and success(dst.req("GET", "/metadata/resources"))["total"] == 0
        )
        success(merge(dst, *dst.approve(cs)))
        run = {
            "implementationVersion": reg.version,
            "parameters": {"branch": {"objectType": "LibraryBranch", "primaryKey": "BR-A"}},
        }
        results = [
            success(profile.req("POST", "/functions/CalculatePacks/run", json=run))["result"]
            for profile in (src, dst)
        ]
        assert results[0] == results[1] and isinstance(results[1], int)
        returned = success(dst.req("GET", "/exports"))
        _, migrated = validate_package(loads(returned["yaml"]))
        assert migration_projection(original) == migration_projection(migrated)
        assert returned["manifest"]["contractHashes"] == exported["manifest"]["contractHashes"]
        assert success(
            src.req(
                "POST",
                preview_path,
                json={
                    "base_version": 2,
                    "yaml": returned["yaml"],
                },
            )
        )["noOp"]


def test_legacy_package_identifies_target_api_name_collision(tmp_path):
    with profile_host(tmp_path) as host:
        dst = host.archive()
        dst.publish(draft([object_doc("Warehouse")]))
        body = {"base_version": 1, "yaml": dumps(package([object_doc("Warehouse", salt="other")]))}
        result = success(dst.req("POST", "/imports/preview", json=body))
        assert not result["validation"]["valid"]
        (duplicate,) = result["migrationIssues"]["conflicts"]
        assert duplicate["code"] == "NAME_UNIQUE" and duplicate["path"] == "/apiName"
        assert len(duplicate["relatedRids"]) == 2 and duplicate["apiName"] == "Warehouse"
