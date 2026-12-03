"""提供独立档案的测试数据。"""

from typing import Any

from tests.fixtures.bindings import library_bindings, object_map
from tests.fixtures.definitions import common, link_doc, object_doc, property_doc


def examples() -> dict[str, Any]:
    definitions, bindings = library_bindings()
    shelf = object_doc("Shelf")
    relation = link_doc("LoanShelves", "LoanRecord", "Shelf", "shelves", "loans")
    relation["sourceToTarget"]["cardinality"] = "MANY"
    relation["targetToSource"]["cardinality"] = "MANY"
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
    return {
        "definitions": definitions,
        "bindings": bindings,
        "associationDefinitions": definitions + [shelf, relation],
        "associationBindings": bindings
        + [object_map("Shelf", "shelves", {"id": "id", "name": "name"}), association],
    }


def dense() -> tuple[dict[str, Any], dict[str, Any]]:
    obj = object_doc("InspectionRecord")
    obj["displayName"] = "馆藏书目修复与编目过程记录" * 3
    obj["properties"] += [property_doc(f"field{i:03}", "InspectionRecord") for i in range(198)]
    for prop in obj["properties"][2:]:
        prop["required"] = False
    columns = [
        {"name": p["apiName"], "dataType": p["dataType"], "nullable": not p["required"]}
        for p in obj["properties"]
    ]
    catalog = {
        "formatVersion": "1.0",
        "catalogId": "wide-inspection",
        "notice": "测试资料",
        "asOf": "2026-10-21T01:00:00Z",
        "tables": [
            {
                "assetId": "inspection_records",
                "displayName": "馆藏书目修复登记资料表" * 3,
                "description": "测试资料",
                "schemaVersion": 1,
                "dataVersion": 1,
                "updatedAt": "2026-10-21T01:00:00Z",
                "columns": columns,
                "rows": [
                    {p["apiName"]: f"{p['apiName']}-{i}" for p in obj["properties"]}
                    for i in range(205)
                ],
            }
        ],
    }
    return obj, catalog
