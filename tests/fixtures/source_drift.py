"""提供独立档案的测试数据。"""

from pathlib import Path
from typing import Any

import duckdb

from tests.fixtures.bindings import foreign_map, object_map
from tests.fixtures.definitions import common, link_doc, object_doc, property_doc


def create_source(path: Path) -> None:
    if path.exists():
        raise ValueError("示意生成器不覆盖已有数据库")
    with duckdb.connect(str(path)) as db:
        db.execute("CREATE TABLE branches(id VARCHAR, name VARCHAR)")
        db.execute("INSERT INTO branches VALUES ('s1','华东分馆'),('s2','华南分馆')")
        db.execute("CREATE TABLE loans(id VARCHAR, name VARCHAR, branch_id VARCHAR)")
        db.execute("INSERT INTO loans VALUES ('o1','借阅需求一','s1'),('o2','借阅需求二','s2')")
        db.execute("CREATE TABLE alternatives(loan_id VARCHAR, branch_id VARCHAR)")
        db.execute("INSERT INTO alternatives VALUES ('o1','s1'),('o1','s2'),('o2','s2')")


def source_models(assets: list[dict[str, Any]]) -> list[dict[str, Any]]:
    tables = {a["locator"]["table"]: a for a in assets if a.get("sourceId")}
    branch = object_doc("DriftLibraryBranch")
    branch["displayName"] = "供货方"
    order = object_doc("DriftOrder")
    order["displayName"] = "借阅需求"
    order["properties"].append(property_doc("branchId", "DriftOrder"))
    foreign = link_doc("BranchLoans", "DriftOrder", "DriftLibraryBranch", "branch", "loans")
    foreign["displayName"] = "需求供货方"
    many = link_doc(
        "AlternativeLibraryBranchs", "DriftOrder", "DriftLibraryBranch", "alternatives", "demands"
    )
    many["displayName"] = "备选供货方"
    many["sourceToTarget"]["cardinality"] = "MANY"
    return [
        branch,
        order,
        foreign,
        many,
        object_map(
            "DriftLibraryBranch", tables["branches"]["assetId"], {"id": "id", "name": "name"}
        ),
        object_map(
            "DriftOrder",
            tables["loans"]["assetId"],
            {"id": "id", "name": "name", "branchId": "branch_id"},
        ),
        foreign_map("BranchLoans", "DriftOrder", "branchId"),
        {
            **common("binding", "BindAlternatives"),
            "bindingKind": "link",
            "target": "AlternativeLibraryBranchs",
            "enabled": True,
            "readMode": "virtual",
            "mode": "associationTable",
            "assetId": tables["alternatives"]["assetId"],
            "expectedSchemaVersion": 1,
            "sourceColumn": "loan_id",
            "targetColumn": "branch_id",
        },
    ]
