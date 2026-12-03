"""图书档案中的表达式、可信函数和行动定义。"""

from copy import deepcopy

from .bindings import library_bindings, object_map
from .definitions import common, object_doc, property_doc
from .trusted import BRANCH_BUNDLES


def library_documents(*names):
    definitions, bindings = library_bindings()
    branch, _, loan = definitions[:3]
    loan["editsEnabled"] = True
    branch["properties"].append(
        {
            **property_doc("openLoanBundles", "LibraryBranch"),
            "required": False,
            "dataType": {"base": "integer", "array": False},
            "derived": {
                "function": "BranchOpenLoanBundles",
                "implementationVersion": "1.0.0",
                "inputs": {"branch": {"object": True}},
            },
        }
    )
    alert = object_doc("ReadingAlert")
    alert["editsEnabled"] = True
    alert["properties"] += [
        property_doc(k, "ReadingAlert") for k in ("code", "status", "pageCount")
    ]
    alert["properties"][-1]["dataType"]["base"] = "decimal"
    note = object_doc("WorkNote")
    note["properties"].append(
        {
            **property_doc("plannedPages", "WorkNote"),
            "dataType": {"base": "integer", "array": False},
        }
    )
    bindings += [
        object_map(
            "ReadingAlert",
            "reading_alerts",
            {
                "id": "id",
                "name": "name",
                "code": "code",
                "status": "status",
                "pageCount": "page_count",
            },
        ),
        object_map(
            "WorkNote", "work_notes", {"id": "id", "name": "name", "plannedPages": "planned_pages"}
        ),
    ]
    parameters = [
        {
            "apiName": "alert",
            "required": True,
            "dataType": {"base": "objectRef", "array": False, "objectType": "ReadingAlert"},
        },
        {"apiName": "threshold", "required": True, "dataType": {"base": "decimal", "array": False}},
    ]
    fn = {
        **common("functionSignature", "PagesExceedLimit"),
        "signatureVersion": "1.0.0",
        "implementationVersion": "1.0.0",
        "implementationState": "expression",
        "parameters": parameters,
        "returns": {"base": "boolean", "array": False},
        "expression": {
            "op": "gt",
            "args": [
                {"op": "property", "name": "pageCount"},
                {"op": "parameter", "name": "threshold"},
            ],
        },
    }
    args = deepcopy(parameters)
    args[1]["defaultValue"] = {"literal": "80"}
    action = {
        **common("actionType", "ReviewReadingAlert"),
        "parameters": args,
        "rules": [
            {
                "kind": "function",
                "function": fn["apiName"],
                "implementationVersion": "1.0.0",
                "arguments": {"alert": "alert", "threshold": "threshold"},
                "targetParameter": "alert",
                "property": "status",
                "booleanValues": {"onTrue": "escalated", "onFalse": "monitoring"},
            }
        ],
        "submissionCriteria": {
            "all": [
                {
                    "op": "eq",
                    "left": {"objectProperty": {"parameter": "alert", "property": "status"}},
                    "right": {"literal": "open"},
                    "failureMessage": "请选择待处理的提醒",
                }
            ]
        },
    }
    reg = BRANCH_BUNDLES
    trusted = {
        **common("functionSignature", "BranchOpenLoanBundles"),
        "parameters": reg.parameters,
        "returns": reg.returns,
        "signatureVersion": reg.signature_version,
        "implementationState": "trusted",
        "implementationVersion": reg.version,
        "trustedImplementation": {"id": reg.id, "digest": reg.pinned_digest},
    }
    return [
        d
        for d in [*definitions, alert, note, fn, action, trusted, *bindings]
        if d.get("target" if d["kind"] == "binding" else "apiName") in names
    ]
