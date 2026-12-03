"""校验本体及可信函数契约中代码值的界面显示名。"""

from collections.abc import Iterable
from typing import Annotated, Any
from unicodedata import normalize as unicode_normalize

from pydantic import AfterValidator, BeforeValidator, Field, TypeAdapter

from server.kernel.storage.normalization import canonical_json, comparison_key


def _normalize_label(value: Any) -> Any:
    return unicode_normalize("NFC", value) if isinstance(value, str) else value


def _normalize_label_keys(value: Any) -> Any:
    if not isinstance(value, dict):
        return value
    result: dict[Any, Any] = {}
    for key, label in value.items():
        key = comparison_key(key)
        if key in result:
            raise ValueError("值标签代码规范化后不可重复")
        result[key] = label
    return result


def _unique_labels(labels: dict[str, str]) -> dict[str, str]:
    if len(set(labels.values())) != len(labels):
        raise ValueError("值标签的显示名称不可重复")
    return labels


ValueLabel = Annotated[str, Field(min_length=1, max_length=50), BeforeValidator(_normalize_label)]
ValueLabels = Annotated[
    dict[str, ValueLabel], BeforeValidator(_normalize_label_keys), AfterValidator(_unique_labels)
]
VALUE_LABELS_SCHEMA = TypeAdapter(ValueLabels | None).json_schema()


def code_text(value: Any) -> str:
    return value if isinstance(value, str) else canonical_json(value, metadata_aliases=False)


def allowed_codes(values: Iterable[Any]) -> set[str]:
    return {comparison_key(code_text(value)) for value in values}


def property_value_labels(
    prop: dict[str, Any], value_types: dict[str, dict[str, Any]]
) -> dict[str, str]:
    reference = prop.get("valueType")
    if reference is None or (doc := value_types.get(reference["apiName"])) is None:
        return {}
    labels = doc.get("valueLabels") or {}
    if not labels:
        return {}
    for release in (doc, *doc.get("releases", [])):
        if release["valueVersion"] == reference["version"]:
            allowed = allowed_codes(release["constraints"].get("allowedValues", []))
            return {code: label for code, label in labels.items() if code in allowed}
    return {}
