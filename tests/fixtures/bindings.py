"""提供独立档案的测试数据。"""

from typing import Any

from tests.fixtures.definitions import common, link_doc, object_doc, property_doc


def library_bindings() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    specs = {
        "LibraryBranch": {
            "id": "id",
            "name": "name",
            "code": "code",
            "updatedAt": "updated_at",
            "contactRole": "contact_role",
        },
        "BookItem": {
            "id": "id",
            "name": "name",
            "code": "code",
            "updatedAt": "updated_at",
            "unit": "unit",
            "category": "category",
            "aliasesText": "aliases_text",
        },
        "LoanRecord": {
            "id": "id",
            "name": "name",
            "code": "code",
            "updatedAt": "updated_at",
            "branchId": "branch_id",
            "bookId": "book_id",
            "pagesRead": "page_count",
            "status": "status",
        },
    }
    definitions, bindings = [], []
    for name, mapping in specs.items():
        obj = object_doc(name)
        obj["properties"] = [property_doc(p, name) for p in mapping]
        for prop in obj["properties"]:
            if prop["apiName"] == "updatedAt":
                prop["dataType"]["base"] = "timestamp"
            elif prop["apiName"] == "pagesRead":
                prop["dataType"]["base"] = "decimal"
            elif prop["apiName"] in {"contactRole", "aliasesText"}:
                prop["required"] = False
                if prop["apiName"] == "aliasesText":
                    prop["dataType"]["array"] = True
        definitions.append(obj)
        asset = {
            "LibraryBranch": "branches",
            "BookItem": "books",
            "LoanRecord": "loan_records",
        }[name]
        bindings.append(object_map(name, asset, mapping))
    branch = link_doc("BranchLoans", "LibraryBranch", "LoanRecord", "loans", "branch")
    branch["sourceToTarget"]["cardinality"] = "MANY"
    branch["targetToSource"]["cardinality"] = "ONE"
    book = link_doc("LoanBook", "LoanRecord", "BookItem", "book", "loans")
    definitions.extend([branch, book])
    bindings.extend(
        [
            foreign_map("BranchLoans", "LoanRecord", "branchId"),
            foreign_map("LoanBook", "LoanRecord", "bookId"),
        ]
    )
    return definitions, bindings


def object_map(
    name: str, asset: str, mapping: dict[str, str], *, key: str = "id", title: str = "name"
) -> dict[str, Any]:
    return {
        **common("binding", "Bind" + name),
        "bindingKind": "object",
        "target": name,
        "assetId": asset,
        "propertyMappings": mapping,
        "primaryKey": {"property": key, "column": mapping[key]},
        "title": {"property": title, "column": mapping[title]},
        "readMode": "virtual",
        "enabled": True,
        "expectedSchemaVersion": 1,
    }


def foreign_map(name: str, object_type: str, prop: str) -> dict[str, Any]:
    return {
        **common("binding", "Bind" + name),
        "bindingKind": "link",
        "target": name,
        "readMode": "virtual",
        "enabled": True,
        "mode": "foreignKey",
        "foreignKey": {"objectType": object_type, "property": prop},
    }


def consumer_scope(
    definitions: list[dict[str, Any]], *, name: str = "LibraryRead"
) -> dict[str, Any]:
    objects = [d for d in definitions if d["kind"] == "objectType"]
    return {
        **common("scope", name),
        "objectTypes": [d["apiName"] for d in objects],
        "linkTypes": [d["apiName"] for d in definitions if d["kind"] == "linkType"],
        "actionTypes": [],
        "interfaceTypes": [],
        "functionSignatures": [],
        "properties": {d["apiName"]: [p["apiName"] for p in d["properties"]] for d in objects},
        "operations": ["metadata:read", "instances:read"],
        "versionPolicy": "explicit",
    }


def typed_catalog() -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    obj = object_doc("SampleRecord")
    types = {
        "id": ("integer", False),
        "name": ("string", False),
        "flag": ("boolean", False),
        "units": ("integer", False),
        "score": ("double", False),
        "amount": ("decimal", False),
        "day": ("date", False),
        "at": ("timestamp", False),
        "tags": ("string", True),
        "numbers": ("decimal", True),
        "optional": ("string", False),
    }
    obj["properties"] = [property_doc(name, obj["apiName"]) for name in types]
    for prop in obj["properties"]:
        base, array = types[prop["apiName"]]
        prop["dataType"] = {"base": base, "array": array}
        prop["required"] = prop["apiName"] != "optional"
    rows = [
        {
            "id": 3,
            "name": "同名",
            "flag": True,
            "units": 10,
            "score": 2.5,
            "amount": "100",
            "day": "2026-10-21",
            "at": "2026-10-21T01:00:00.000Z",
            "tags": ["a", "b"],
            "numbers": ["1.00", "2"],
            "optional": None,
        },
        {
            "id": 1,
            "name": "同名",
            "flag": False,
            "units": 2,
            "score": 1.5,
            "amount": "20",
            "day": "2026-10-20",
            "at": "2026-10-21T01:00:00Z",
            "tags": ["b", "a"],
            "numbers": ["2", "1"],
            "optional": "z",
        },
        {
            "id": 2,
            "name": "同名",
            "flag": False,
            "units": 2,
            "score": -1.0,
            "amount": "20.0",
            "day": "2026-10-19",
            "at": "2026-10-21T01:00:00.001Z",
            "tags": [],
            "numbers": ["1", "2.0"],
            "optional": "a",
        },
    ]
    table = {
        "assetId": "sample_records",
        "displayName": "示意类型矩阵",
        "description": "测试资料",
        "schemaVersion": 1,
        "dataVersion": 1,
        "updatedAt": "2026-10-21T01:00:00Z",
        "columns": [
            {
                "name": name,
                "dataType": {"base": base, "array": array},
                "nullable": name == "optional",
            }
            for name, (base, array) in types.items()
        ],
        "rows": rows,
    }
    catalog = {
        "formatVersion": "1.0",
        "catalogId": "query-fixture",
        "notice": "测试资料",
        "asOf": "2026-10-21T01:00:00Z",
        "tables": [table],
    }
    return obj, object_map(obj["apiName"], "sample_records", {p: p for p in types}), catalog
