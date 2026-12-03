"""记录行动预览所用的名称、输入、条件和依赖。"""

from server.kernel.ontology.value_labels import code_text, property_value_labels
from server.kernel.storage.normalization import canonical_json, comparison_key

from .action_inputs import Doc, Docs

_COMPARISON_LABELS = {
    "eq": "等于",
    "ne": "不等于",
    "lt": "小于",
    "lte": "小于或等于",
    "gt": "大于",
    "gte": "大于或等于",
}
_CONTEXT_LABELS = {
    "role": "提出人的角色",
    "actorId": "提出人的身份标识",
    "asOf": "数据观察时点",
    "submittedAt": "提交时间",
}


def action_review_snapshot(
    action: Doc, documents: Docs, values: Doc, fields: dict[str, set[str]]
) -> Doc:
    definitions = {p["apiName"]: p for p in action["parameters"]}
    parameters = {name: p.get("displayName") or name for name, p in definitions.items()}
    object_params = {
        p["apiName"]: p["dataType"]["objectType"]
        for p in action["parameters"]
        if p["apiName"] in fields
    }
    # A type can occur in more than one parameter. Capture only the union of referenced fields.
    projected: dict[str, set[str]] = {}
    for param, type_name in object_params.items():
        if values[param] is not None or fields[param]:
            projected.setdefault(type_name, set()).update(fields[param])
    object_types = {
        obj["apiName"]: obj
        for obj in documents.values()
        if obj["kind"] == "objectType" and obj["apiName"] in projected
    }
    objects = {
        obj["apiName"]: {
            "displayName": obj["displayName"],
            "properties": {
                p["apiName"]: p["displayName"]
                for p in obj["properties"]
                if p["apiName"] in projected[obj["apiName"]]
            },
        }
        for obj in object_types.values()
    }
    value_types = {doc["apiName"]: doc for doc in documents.values() if doc["kind"] == "valueType"}

    def operand_labels(operand: Doc) -> dict[str, str]:
        if "parameter" in operand:
            names: dict[str, str] = definitions[operand["parameter"]].get("valueLabels") or {}
            return names
        if ref := operand.get("objectProperty"):
            obj = object_types[object_params[ref["parameter"]]]
            prop = next(p for p in obj["properties"] if p["apiName"] == ref["property"])
            return property_value_labels(prop, value_types)
        return {}

    def label(operand: Doc, other: Doc) -> str:
        if "parameter" in operand:
            return str(parameters[operand["parameter"]])
        if "context" in operand:
            return _CONTEXT_LABELS[operand["context"]]
        if "literal" in operand:
            value = operand["literal"]
            if value is not None and (names := operand_labels(other)):
                code = code_text(value)
                if display := names.get(comparison_key(code)):
                    return f"{display}（{code}）"
            return canonical_json(value, metadata_aliases=False, text_values=True)
        ref = operand["objectProperty"]
        param = ref["parameter"]
        prop = objects[object_params[param]]["properties"][ref["property"]]
        return f"{parameters[param]}的{prop}"

    criteria = [
        {
            "index": i,
            "description": (
                f"{label(c['left'], c['right'])}{_COMPARISON_LABELS[c['op']]}"
                f"{label(c['right'], c['left'])}"
            ),
            "failureMessage": c["failureMessage"],
        }
        for i, c in enumerate(action["submissionCriteria"]["all"])
    ]
    return {
        "displayName": action["displayName"],
        "description": action["description"],
        "parameters": parameters,
        "objectTypes": objects,
        "criteria": criteria,
    }
