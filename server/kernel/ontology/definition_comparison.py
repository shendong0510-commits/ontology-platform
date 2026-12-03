"""比对本体定义的有效数据契约，供挂接和治理判断重建范围。"""

from typing import Any

from .candidate import semantic
from .models import interface_properties, object_properties

DISPLAY_ONLY_KINDS = frozenset(
    {
        "objectType",
        "linkType",
        "sharedPropertyType",
        "interfaceType",
        "functionSignature",
        "actionType",
    }
)


def same_data_definition(before: dict[str, Any], after: dict[str, Any]) -> bool:
    kind = before.get("kind")
    if kind not in DISPLAY_ONLY_KINDS or after.get("kind") != kind:
        return False

    def without_display_fields(document: dict[str, Any]) -> dict[str, Any]:
        value = semantic(document)
        slots = interface_properties(value) if kind == "interfaceType" else object_properties(value)
        for entity in (value, *slots, *value.get("linkConstraints", [])):
            for field in ("displayName", "description", "aliases"):
                entity.pop(field, None)
        if kind == "linkType":
            for side in ("sourceToTarget", "targetToSource"):
                value[side].pop("displayName", None)
        if kind == "objectType":
            value.pop("icon", None)
            value.pop("color", None)
        return value

    return without_display_fields(before) == without_display_fields(after)
