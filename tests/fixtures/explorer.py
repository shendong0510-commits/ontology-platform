"""提供独立档案的测试数据。"""

from typing import Any

from tests.fixtures.bindings import consumer_scope, foreign_map, object_map
from tests.fixtures.definitions import common, link_doc, object_doc, property_doc

SPECIAL_KEY = '书目/一?#% &+"中'


def example() -> dict[str, Any]:
    names = {
        "CatalogBook": "共用书目",
        "BranchPartner": "合作分馆",
        "ReadingRoom": "阅览室",
        "Location": "馆藏地点",
        "LoanRequest": "跨域分馆间借阅申请跟踪明细",
        "Invoice": "借阅凭单",
        "Agreement": "借阅协议",
        "DormantRecord": "停用归档记录",
        "Job": "编目记录",
        "Station": "编目台",
        "Inspection": "馆藏书目修复情况与编目记录明细" * 3,
        "EmptyRecord": "空表示意记录",
    }
    objects = {name: {**object_doc(name), "displayName": label} for name, label in names.items()}
    objects["CatalogBook"]["aliases"] = ["书目", "馆藏编号"]

    def prop(owner: str, name: str, base: str, label: str, *, array: bool = False) -> None:
        value = property_doc(name, owner)
        value.update(displayName=label, required=False, dataType={"base": base, "array": array})
        objects[owner]["properties"].append(value)

    for obj in objects.values():
        obj["properties"][0]["displayName"] = "标识"
        obj["properties"][1]["displayName"] = "名称"
    objects["LoanRequest"]["properties"][0]["dataType"]["base"] = "integer"
    for name, base, label in (
        ("quantity", "decimal", "需求数量"),
        ("sequence", "integer", "优先顺序"),
        ("approved", "boolean", "已确认"),
        ("dueDate", "date", "需求日期"),
        ("requiredAt", "timestamp", "需求时点"),
        ("note", "string", "说明"),
        ("catalogbookId", "string", "书目标识"),
        ("branchpartnerId", "string", "分馆标识"),
    ):
        prop("LoanRequest", name, base, label)
    prop("LoanRequest", "labels", "string", "标签", array=True)
    prop("Job", "catalogbookId", "string", "书目标识")
    prop("Job", "readingroomId", "string", "阅览室标识")
    for i in range(198):
        prop("Inspection", f"field{i:03}", "string", f"跨部门检验追溯属性 {i:03}")
    relations = [
        link_doc("RequestCatalogBook", "LoanRequest", "CatalogBook", "catalogbook", "requests"),
        link_doc(
            "RequestBranchPartner", "LoanRequest", "BranchPartner", "branchpartner", "requests"
        ),
        link_doc("JobCatalogBook", "Job", "CatalogBook", "catalogbook", "jobs"),
        link_doc("JobReadingRoom", "Job", "ReadingRoom", "readingroom", "jobs"),
    ]
    for relation, forward, reverse in zip(
        relations,
        ("所需书目", "出借分馆", "阅读书目", "阅览室"),
        ("借阅需求", "借阅需求", "编目记录", "编目记录"),
        strict=True,
    ):
        relation["displayName"] = forward + "关联"
        relation["sourceToTarget"]["displayName"] = forward
        relation["targetToSource"]["displayName"] = reverse
    groups = [
        {
            **common("typeGroup", "Shared"),
            "displayName": "共用资源域",
            "members": ["CatalogBook", "BranchPartner", "ReadingRoom", "Location"],
            "color": "#607d8b",
            "displayOrder": 1,
        },
        {
            **common("typeGroup", "Circulation"),
            "displayName": "借阅协同域",
            "members": ["LoanRequest", "Invoice", "Agreement", "DormantRecord"],
            "color": "#607d8b",
            "displayOrder": 2,
        },
        {
            **common("typeGroup", "Collections"),
            "displayName": "馆藏维护",
            "members": ["CatalogBook", "Job", "Station", "Inspection", "EmptyRecord"],
            "color": "#607d8b",
            "displayOrder": 3,
        },
    ]
    catalogbook_keys = [SPECIAL_KEY, "C+2", "普通书目三"]
    rows: dict[str, list[dict[str, Any]]] = {
        "CatalogBook": [
            {"id": key, "name": f"馆藏书目 {i + 1}"} for i, key in enumerate(catalogbook_keys)
        ],
        "BranchPartner": [{"id": "分馆&一", "name": "跨域合作分馆（示意）"}],
        "ReadingRoom": [{"id": "F-1", "name": "阅览室一（示意）"}],
        "LoanRequest": [
            {
                "id": i,
                "name": f"借阅需求 {i:04}"
                + (" · 长中文名称用于验证截断与完整提示" * 3 if i == 1 else ""),
                "quantity": str(i * 3),
                "sequence": 501 - i,
                "approved": i % 2 == 0,
                "dueDate": "2026-10-21",
                "requiredAt": "2026-10-21T01:00:00Z",
                "note": None if i % 2 else "待协同",
                "catalogbookId": catalogbook_keys[(i - 1) % 3],
                "branchpartnerId": "分馆&一",
                "labels": ["示意", "紧急" if i % 2 else "常规"],
            }
            for i in range(1, 501)
        ],
        "Job": [
            {
                "id": "工作记录/一?中#%",
                "name": "跨域编目记录（示意）",
                "catalogbookId": SPECIAL_KEY,
                "readingroomId": "F-1",
            }
        ],
        "Inspection": [
            {
                p["apiName"]: (
                    "IN-1"
                    if p["apiName"] == "id"
                    else "图书修复记录（示意）"
                    if p["apiName"] == "name"
                    else None
                    if p["apiName"] == "field001"
                    else "检验追溯信息" * 8
                )
                for p in objects["Inspection"]["properties"]
            }
        ],
        "EmptyRecord": [],
        "DormantRecord": [{"id": "D-1", "name": "归档记录（示意）"}],
    }
    tables = []
    bindings = []
    for name, records in rows.items():
        mappings = {p["apiName"]: p["apiName"].lower() for p in objects[name]["properties"]}
        asset_id = name.lower() + "_examples"
        tables.append(
            {
                "assetId": asset_id,
                "displayName": names[name] + "资产（示意）",
                "description": "测试资料",
                "schemaVersion": 1,
                "dataVersion": 1,
                "updatedAt": "2026-10-21T01:00:00Z",
                "columns": [
                    {
                        "name": mappings[p["apiName"]],
                        "dataType": p["dataType"],
                        "nullable": not p["required"],
                    }
                    for p in objects[name]["properties"]
                ],
                "rows": [{mappings[k]: v for k, v in record.items()} for record in records],
            }
        )
        binding = object_map(name, asset_id, mappings)
        if name == "DormantRecord":
            binding["enabled"] = False
        bindings.append(binding)
    bindings += [
        foreign_map("RequestCatalogBook", "LoanRequest", "catalogbookId"),
        foreign_map("RequestBranchPartner", "LoanRequest", "branchpartnerId"),
        foreign_map("JobCatalogBook", "Job", "catalogbookId"),
        foreign_map("JobReadingRoom", "Job", "readingroomId"),
    ]
    definitions = list(objects.values()) + relations + groups
    scope = consumer_scope(
        [objects[n] for n in ("LoanRequest", "CatalogBook", "BranchPartner")] + relations[:2],
        name="ProcurementRead",
    )
    scope["displayName"] = "借阅与共用资源只读范围（示意）"
    return {
        "definitions": definitions,
        "bindings": bindings,
        "scope": scope,
        "catalog": {
            "formatVersion": "1.0",
            "catalogId": "multiple-domains",
            "notice": "测试资料",
            "asOf": "2026-10-21T01:00:00Z",
            "tables": tables,
        },
    }
