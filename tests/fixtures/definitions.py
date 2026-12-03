"""提供独立测试档案的定义和数据。"""

from typing import Any
from uuid import NAMESPACE_URL, uuid5

NOTICE = "测试资料"
AS_OF = "2026-10-20T00:00:00Z"


def rid(kind: str, label: str) -> str:
    return f"ri.ontology.{kind}.{uuid5(NAMESPACE_URL, 'ontology-fixture/' + label)}"


def common(kind: str, name: str, *, salt: str = "") -> dict[str, Any]:
    return {
        "kind": kind,
        "rid": rid(kind, salt + name),
        "apiName": name,
        "displayName": name + "（示意）",
        "description": NOTICE,
        "aliases": [],
        "status": "experimental",
        "owner": "local-owner",
        "protected": False,
        "version": 1,
    }


def property_doc(name: str, parent: str, *, salt: str = "") -> dict[str, Any]:
    return {
        **common("property", name, salt=salt + parent + "/"),
        "dataType": {"base": "string", "array": False},
        "required": True,
        "visibility": "normal",
        "sharedPropertyType": None,
        "valueType": None,
    }


def object_doc(
    name: str, key: str = "id", title: str = "name", *, salt: str = ""
) -> dict[str, Any]:
    return {
        **common("objectType", name, salt=salt),
        "primaryKey": key,
        "titleProperty": title,
        "properties": [property_doc(key, name, salt=salt), property_doc(title, name, salt=salt)],
        "implements": [],
        "capabilities": {},
    }


def link_doc(
    name: str, source: str, target: str, forward: str, reverse: str, *, salt: str = ""
) -> dict[str, Any]:
    return {
        **common("linkType", name, salt=salt),
        "source": source,
        "target": target,
        "sourceToTarget": {"apiName": forward, "displayName": "目标（示意）", "cardinality": "ONE"},
        "targetToSource": {
            "apiName": reverse,
            "displayName": "来源（示意）",
            "cardinality": "MANY",
        },
    }


def pack(domain: str = "equipment", *, salt: str = "") -> list[dict[str, Any]]:
    if domain == "equipment":
        objects = [
            object_doc("Device", "assetTag", "label", salt=salt),
            object_doc("Facility", "siteCode", "siteName", salt=salt),
            object_doc("Technician", "staffCode", "fullName", salt=salt),
        ]
        links = [
            link_doc("DeviceFacility", "Device", "Facility", "site", "devices", salt=salt),
            link_doc(
                "DeviceTechnician", "Device", "Technician", "technician", "devices", salt=salt
            ),
        ]
        group = {
            **common("typeGroup", "EquipmentCatalog", salt=salt),
            "members": ["Device", "Facility", "Technician"],
            "color": "#607d8b",
            "displayOrder": 1,
        }
    elif domain == "library":
        objects = [
            object_doc("Book", "accession", "bookTitle", salt=salt),
            object_doc("Author", "penCode", "penName", salt=salt),
            object_doc("Branch", "branchNumber", "branchLabel", salt=salt),
        ]
        links = [
            link_doc("BookAuthor", "Book", "Author", "author", "works", salt=salt),
            link_doc("BookBranch", "Book", "Branch", "branch", "holdings", salt=salt),
        ]
        group = {
            **common("typeGroup", "ReadingCatalog", salt=salt),
            "members": ["Book", "Author", "Branch"],
            "color": "#607d8b",
            "displayOrder": 1,
        }
    else:
        raise ValueError("未知测试夹具")
    return objects + links + [group]


def create_op(document: dict[str, Any], op_id: str | None = None) -> dict[str, Any]:
    return {
        "opId": op_id or document["rid"],
        "op": "createResource",
        "resourceKind": document["kind"],
        "rationale": "登记示意定义",
        "sourceRefs": [{"sourceId": "manual", "locator": "UI"}],
        "value": document,
    }


def replace_op(document: dict[str, Any], *, expected: int | None = None) -> dict[str, Any]:
    return {
        **create_op(document),
        "op": "replaceResource",
        "targetRid": document["rid"],
        "expectedResourceVersion": expected if expected is not None else document["version"],
    }


def draft(documents: list[dict[str, Any]], base: int = 0) -> dict[str, Any]:
    return {
        "base_version": base,
        "summary": NOTICE,
        "operations": [create_op(d) for d in documents],
        "observations": [],
    }
