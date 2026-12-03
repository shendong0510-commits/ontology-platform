"""验证内核在临时档案中的行为。"""

from copy import deepcopy

import pytest

from server.kernel import AuthContext, DomainError, OntologyService
from server.kernel.access.scopes import SCOPE_RULES, scope_findings
from server.kernel.binding.binding_checks import BINDING_RULES, BindingInspector
from server.kernel.governance.merging import FAULT_POINTS
from server.kernel.ontology.models import RESOURCE_MODELS, Binding
from server.kernel.storage.values import compatible
from tests.fixtures.bindings import consumer_scope, library_bindings, object_map
from tests.fixtures.catalog import change_source, library_catalog, load_assets
from tests.fixtures.definitions import common, draft, link_doc, object_doc


def inspection_fixture():
    definitions, bindings = library_bindings()
    shelf = object_doc("Shelf")
    link = link_doc("LoanShelves", "LoanRecord", "Shelf", "shelves", "loans")
    link["sourceToTarget"]["cardinality"] = "MANY"
    association = {
        **common("binding", "BindLoanShelves"),
        "bindingKind": "link",
        "target": "LoanShelves",
        "enabled": True,
        "readMode": "virtual",
        "mode": "associationTable",
        "assetId": "shelf_loan_links",
        "sourceColumn": "loan_id",
        "targetColumn": "shelf_id",
        "expectedSchemaVersion": 1,
    }
    definitions.extend([shelf, link])
    bindings.extend([object_map("Shelf", "shelves", {"id": "id", "name": "name"}), association])
    catalog = library_catalog()
    catalog["tables"] = {
        t["assetId"]: {**t, "schemaHash": "test-schema", "dataHash": "test-data"}
        for t in catalog["tables"]
    }
    return definitions, bindings, catalog


@pytest.mark.parametrize("rule", sorted(BINDING_RULES))
@pytest.mark.parametrize("negative", [False, True], ids=["positive", "counterexample"])
def test_binding_rule_positive_and_counterexample(rule, negative):
    definitions, bindings, catalog = inspection_fixture()
    selected = next(b for b in bindings if b["target"] == "LibraryBranch")
    if rule in {"LINK_REFERENCE_COVERAGE", "PAIR_UNIQUE"}:
        selected = next(
            b
            for b in bindings
            if b["target"] == ("LoanBook" if rule == "LINK_REFERENCE_COVERAGE" else "LoanShelves")
        )
    if rule == "ONE_TO_ONE_UNIQUENESS":
        loan_book = next(d for d in definitions if d["apiName"] == "LoanBook")
        loan_book["targetToSource"]["cardinality"] = "ONE"
        selected = next(b for b in bindings if b["target"] == "LoanBook")
        if negative:
            catalog["tables"]["loan_records"]["rows"][1]["book_id"] = "BK-001"
    if rule == "BINDING_READ_MODE":
        selected = next(b for b in bindings if b["target"] == "LoanShelves")
        selected["readMode"] = "materialized"
        for endpoint in ("LoanRecord", "Shelf"):
            binding = next(b for b in bindings if b["target"] == endpoint)
            binding["readMode"] = "virtual" if negative and endpoint == "Shelf" else "materialized"
    if rule in {"COLUMN_SOURCE_POLICY", "COLUMN_SOURCE_ROW_REQUIRED"}:
        asset = "branch_labels"
        labels = deepcopy(catalog["tables"]["branches"])
        labels["assetId"] = asset
        catalog["tables"][asset] = labels
        source = {
            "assetId": asset,
            "expectedSchemaVersion": labels["schemaVersion"],
            "keyColumn": "id",
            "propertyMappings": {"name": "name"},
            "priority": 1,
            "missingRow": "error",
            "nullValue": "fallback",
        }
        selected["columnSources"] = [source]
        if negative and rule == "COLUMN_SOURCE_POLICY":
            source["assetId"] = selected["assetId"]
        if negative and rule == "COLUMN_SOURCE_ROW_REQUIRED":
            labels["rows"].pop()
    if rule == "VALUE_CONSTRAINT_VIOLATION":
        definition = next(doc for doc in definitions if doc["apiName"] == "LibraryBranch")
        prop = next(prop for prop in definition["properties"] if prop["apiName"] == "code")
        prop["valueType"] = {"apiName": "LibraryBranchCode", "version": "1.0.0"}
        definitions.append(
            {
                **common("valueType", "LibraryBranchCode"),
                "baseType": "string",
                "valueVersion": "1.0.0",
                "constraints": {"pattern": r"^BR-[A-Z]+$"},
            }
        )
        if negative:
            catalog["tables"]["branches"]["rows"][0]["code"] = "BAD-1"
    if negative:
        table = catalog["tables"]["branches"]
        if rule == "BIND_TARGET_EXISTS":
            selected["target"] = "MissingType"
        elif rule == "BINDING_UNIQUE":
            bindings.append({**deepcopy(selected), **common("binding", "DuplicateLibraryBranch")})
        elif rule == "ASSOCIATION_SCHEMA_VERSION":
            selected.pop("expectedSchemaVersion")
        elif rule == "ASSET_REFERENCE_VALID":
            selected["propertyMappings"]["id"] = "not_a_column"
        elif rule == "MAPPING_TYPE_COMPATIBLE":
            table["columns"][0]["dataType"]["base"] = "integer"
        elif rule == "PRIMARY_KEY_NON_NULL":
            table["rows"][0]["id"] = None
        elif rule == "PRIMARY_KEY_UNIQUE":
            table["rows"].append(deepcopy(table["rows"][0]))
        elif rule == "REQUIRED_MAPPING_COMPLETE":
            selected["propertyMappings"].pop("name")
        elif rule == "REQUIRED_VALUE_COMPLETE":
            table["rows"][0]["name"] = None
        elif rule == "LINK_REFERENCE_COVERAGE":
            catalog["tables"]["loan_records"]["rows"][0]["book_id"] = "missing"
        elif rule == "PAIR_UNIQUE":
            rows = catalog["tables"]["shelf_loan_links"]["rows"]
            rows.append(deepcopy(rows[0]))
        elif rule == "TITLE_VALUE_COVERAGE":
            table["rows"][0]["name"] = ""
        elif rule == "OPTIONAL_MAPPING_COVERAGE":
            selected["propertyMappings"].pop("contactRole")
        elif rule == "ASSET_FRESHNESS":
            table["updatedAt"] = "2026-10-18T01:00:00Z"
    documents = {d["rid"]: d for d in definitions + bindings}
    report = BindingInspector(documents, catalog).inspect(selected)
    findings = [f for f in report["findings"] if f["ruleId"] == rule]
    assert bool(findings) == negative, report
    for item in findings:
        assert item["resourceRid"] == selected["rid"] and item["path"].startswith("/")
        assert item["severity"] == BINDING_RULES[rule]


@pytest.mark.parametrize("rule", sorted(SCOPE_RULES))
@pytest.mark.parametrize("negative", [False, True], ids=["positive", "counterexample"])
def test_scope_rule_positive_and_counterexample(rule, negative):
    definitions, _ = library_bindings()
    scope = consumer_scope(definitions)
    if negative:
        if rule == "SCOPE_LINK":
            scope["objectTypes"].remove("LibraryBranch")
        elif rule == "SCOPE_PROPERTIES":
            scope["properties"]["LibraryBranch"].append("missing")
        elif rule == "SCOPE_RETURN_FIELDS":
            scope["properties"]["LibraryBranch"].remove("id")
        else:
            scope["operations"].append("assets:read")
    docs = {d["rid"]: d for d in definitions + [scope]}
    assert bool(scope_findings(rule, docs)) == negative


@pytest.mark.parametrize(
    "source,target,valid",
    [
        (("integer", False), ("double", False), True),
        (("double", False), ("integer", False), False),
        (("decimal", False), ("double", False), False),
        (("string", False), ("decimal", False), False),
        (("string", False), ("date", False), False),
        (("string", False), ("timestamp", False), False),
        (("string", False), ("string", True), False),
        (("string", True), ("string", True), True),
    ],
)
def test_mapping_compatibility(source, target, valid):
    assert (
        compatible({"base": source[0], "array": source[1]}, {"base": target[0], "array": target[1]})
        == valid
    )


def publish(service, operator, reviewer, body):
    cs = service.create_changeset(operator, body)
    report = service.validate(operator, cs["id"], 1)
    assert report["valid"], report
    service.submit(operator, cs["id"], {"revision": 1, "digest": report["digest"]})
    service.review(
        reviewer,
        cs["id"],
        {
            "decision": "approve",
            "digest": report["digest"],
            "acknowledgedWarnings": [
                r["id"]
                for r in report["ledger"]
                if r["status"] == "failed" and r["severity"] == "Warning"
            ],
        },
    )
    return service.merge(reviewer, cs["id"], {"digest": report["digest"]})


def test_renamed_domain_and_read_snapshot_change(env):
    definitions, bindings = library_bindings()
    types = {"LibraryBranch": "Publisher", "BookItem": "Edition", "LoanRecord": "Publication"}
    fields = {
        "id": "catalogKey",
        "name": "label",
        "branchId": "publisherRef",
        "bookId": "editionRef",
        "pagesRead": "pageCount",
    }
    for doc in definitions:
        if doc["kind"] == "objectType":
            doc["apiName"] = types[doc["apiName"]]
            doc["primaryKey"], doc["titleProperty"] = "catalogKey", "label"
            for prop in doc["properties"]:
                prop["apiName"] = fields.get(prop["apiName"], prop["apiName"])
        else:
            doc["source"], doc["target"] = types[doc["source"]], types[doc["target"]]
    for binding in bindings:
        if binding["bindingKind"] == "object":
            binding["target"] = types[binding["target"]]
            binding["propertyMappings"] = {
                fields.get(k, k): v for k, v in binding["propertyMappings"].items()
            }
            binding["primaryKey"]["property"], binding["title"]["property"] = "catalogKey", "label"
        else:
            binding["foreignKey"]["objectType"] = types[binding["foreignKey"]["objectType"]]
            binding["foreignKey"]["property"] = fields[binding["foreignKey"]["property"]]
    publish(env.service, env.operator, env.reviewer, draft(definitions))
    with pytest.raises(DomainError) as unbound:
        env.service.instances(env.operator, "Publication")
    assert unbound.value.code == "OBJECT_TYPE_UNBOUND"
    load_assets(env.service.store)
    scope = consumer_scope(definitions)
    publish(env.service, env.operator, env.reviewer, draft(bindings + [scope], 1))
    grant = env.service.issue_token(
        env.operator, role="consumer", operations={"instances:read"}, scope_rid=scope["rid"]
    )
    ctx = AuthContext(grant.secret)
    assert env.service.instances(ctx, "Publication")["items"][0]["properties"]["pageCount"] == "100"
    assert (
        env.service.instances(ctx, "Publication", key="LN-100", side="branch")["items"][0][
            "objectType"
        ]
        == "Publisher"
    )

    def change_unrelated_source(point):
        if point == "after_instance_read":
            change_source(
                env.service.store, "branches", "set-value", column="name", value="其他来源更新"
            )

    reader = OntologyService(env.service.store, fault_injector=change_unrelated_source)
    page = reader.instances(ctx, "Publication", {"pageSize": 1})
    assert page["total"] == 2 and page["nextCursor"]

    def change_own_source(point):
        if point == "after_instance_read":
            change_source(
                env.service.store,
                "loan_records",
                "set-value",
                column="name",
                value="读取期间更新",
            )

    with env.service.store.read() as db:
        cursors_before = db.execute("SELECT count(*) FROM api_cursors").fetchone()[0]
    reader = OntologyService(env.service.store, fault_injector=change_own_source)
    with pytest.raises(DomainError) as changed:
        reader.instances(ctx, "Publication", {"pageSize": 1})
    assert changed.value.code == "READ_CONTEXT_STALE"
    with env.service.store.read() as db:
        assert db.execute("SELECT count(*) FROM api_cursors").fetchone()[0] == cursors_before
        assert not db.execute(
            "SELECT name FROM sqlite_master WHERE name IN ('objects','instances','Publication')"
        ).fetchall()
        assert (
            db.execute("SELECT count(*) FROM resources WHERE kind='objectType'").fetchone()[0] == 3
        )


def test_binding_modes_reject_mixed_shapes():
    _, bindings = library_bindings()
    for field, value in [
        ("sql", "select * from t"),
        ("mode", "associationTable"),
        ("readMode", "index"),
        ("expectedSchemaVersion", None),
    ]:
        with pytest.raises(ValueError):
            Binding.model_validate({**bindings[0], field: value})
    assert RESOURCE_MODELS["binding"] is Binding


def test_late_asset_change_rolls_back_publication_and_invalidates_approval(env):
    definitions, bindings = library_bindings()
    load_assets(env.service.store)
    cs = env.service.create_changeset(env.operator, draft(definitions + bindings))
    report = env.service.validate(env.operator, cs["id"], 1)
    assert report["valid"]
    env.service.submit(env.operator, cs["id"], {"revision": 1, "digest": report["digest"]})
    env.service.review(
        env.reviewer,
        cs["id"],
        {
            "decision": "approve",
            "digest": report["digest"],
            "acknowledgedWarnings": [
                r["id"]
                for r in report["ledger"]
                if r["severity"] == "Warning" and r["status"] == "failed"
            ],
        },
    )

    def change(point):
        if point == "before_commit":
            change_source(
                env.service.store, "branches", "set-value", column="name", value="提交前变化"
            )

    service = OntologyService(env.service.store, fault_injector=change)
    with pytest.raises(DomainError) as stale:
        service.merge(env.reviewer, cs["id"], {"digest": report["digest"]})
    assert stale.value.code == "APPROVAL_STALE"
    assert env.service.resources(env.operator)["ontologyVersion"] == 0
    assert env.service.changeset(env.operator, cs["id"])["state"] == "invalid"
    with env.service.store.read() as db:
        for table in [
            "resources",
            "resource_versions",
            "reference_index",
            "ontology_commits",
            "binding_checks",
        ]:
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == 0
        assert db.execute("SELECT count(*) FROM reviews").fetchone()[0] == 1


@pytest.mark.parametrize("point", FAULT_POINTS)
def test_binding_scope_commit_fault_is_atomic(env, point):
    definitions, bindings = library_bindings()
    load_assets(env.service.store)
    cs = env.service.create_changeset(
        env.operator, draft(definitions + bindings + [consumer_scope(definitions)])
    )
    report = env.service.validate(env.operator, cs["id"], 1)
    assert report["valid"]
    env.service.submit(env.operator, cs["id"], {"revision": 1, "digest": report["digest"]})
    env.service.review(
        env.reviewer,
        cs["id"],
        {
            "decision": "approve",
            "digest": report["digest"],
            "acknowledgedWarnings": [
                r["id"]
                for r in report["ledger"]
                if r["severity"] == "Warning" and r["status"] == "failed"
            ],
        },
    )

    def fail(current):
        if current == point:
            raise RuntimeError("controlled rollback")

    service = OntologyService(env.service.store, fault_injector=fail)
    with pytest.raises(RuntimeError, match="controlled rollback"):
        service.merge(env.reviewer, cs["id"], {"digest": report["digest"]})
    with env.service.store.read() as db:
        for table in [
            "resources",
            "resource_versions",
            "reference_index",
            "ontology_commits",
            "binding_checks",
        ]:
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == 0
    assert env.service.changeset(env.operator, cs["id"])["state"] == "approved"
