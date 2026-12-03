"""有界解析和输出本体包 YAML，拒绝含重复字段的输入。"""

import json
import math
import re
from typing import Any

import yaml
from yaml.nodes import MappingNode, Node, ScalarNode, SequenceNode
from yaml.tokens import (
    AliasToken,
    AnchorToken,
    BlockEndToken,
    BlockMappingStartToken,
    BlockSequenceStartToken,
    DocumentStartToken,
    FlowMappingEndToken,
    FlowMappingStartToken,
    FlowSequenceEndToken,
    FlowSequenceStartToken,
    TagToken,
)

from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import MAX_BYTES, MAX_DEPTH, normalize

NUMBER = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?\Z")


def _scalar(node: ScalarNode) -> Any:
    value = node.value
    if node.style is not None:
        return value
    if value in {"true", "True", "TRUE", "false", "False", "FALSE"}:
        return value.lower() == "true"
    if value in {"", "~", "null", "Null", "NULL"}:
        return None
    if value.lower() in {"yes", "no", "on", "off"}:
        raise DomainError("YAML_DIALECT_INVALID", "易混字符串 yes/no/on/off 必须加引号")
    if value.lower() in {
        "nan",
        ".nan",
        "inf",
        ".inf",
        "+.inf",
        "-.inf",
        "infinity",
        "+infinity",
        "-infinity",
    }:
        raise DomainError("YAML_NON_FINITE", "不允许非有限数值")
    if NUMBER.fullmatch(value):
        number = float(value) if any(c in value for c in ".eE") else int(value)
        if isinstance(number, float) and not math.isfinite(number):
            raise DomainError("YAML_NON_FINITE", "不允许非有限数值")
        return number
    if re.match(r"[+-]?(?:[0-9]|\.[0-9])", value):
        raise DomainError(
            "YAML_NUMERIC_SYNTAX", "数字只接受 JSON 语法；日期、时间及易混代码须加引号"
        )
    return value


def _construct(node: Node, depth: int = 0) -> Any:
    if depth > MAX_DEPTH:
        raise DomainError("CAPACITY_LIMIT", "YAML 嵌套超过 40 层")
    if isinstance(node, ScalarNode):
        return _scalar(node)
    if isinstance(node, SequenceNode):
        return [_construct(child, depth + 1) for child in node.value]
    if isinstance(node, MappingNode):
        result = {}
        for key_node, value_node in node.value:
            key = normalize(_construct(key_node, depth + 1))
            if not isinstance(key, str):
                raise DomainError("YAML_KEY_INVALID", "YAML 字典键必须为字符串")
            if key == "<<":
                raise DomainError("YAML_UNSAFE", "不允许 merge key")
            if key in result:
                raise DomainError("YAML_DUPLICATE_KEY", "YAML 字典键重复")
            result[key] = _construct(value_node, depth + 1)
        return result
    raise DomainError("YAML_INVALID", "不支持此 YAML 节点")


def loads(text: str, *, metadata_aliases: bool = True) -> dict[str, Any]:
    try:
        encoded = text.encode("utf-8")
    except UnicodeError as exc:
        raise DomainError("YAML_INVALID", "YAML 必须为有效 UTF-8 文本") from exc
    if len(encoded) > MAX_BYTES:
        raise DomainError("CAPACITY_LIMIT", "YAML 超过 2 MB")
    depth = documents = 0
    try:
        for token in yaml.scan(text):
            if isinstance(token, (AnchorToken, AliasToken, TagToken)):
                raise DomainError("YAML_UNSAFE", "不允许 YAML 锚点、别名或标签")
            if isinstance(token, DocumentStartToken):
                documents += 1
                if documents > 1:
                    raise DomainError("YAML_MULTIPLE_DOCUMENTS", "只接受一份 YAML 文档")
            if isinstance(
                token,
                (
                    BlockMappingStartToken,
                    BlockSequenceStartToken,
                    FlowMappingStartToken,
                    FlowSequenceStartToken,
                ),
            ):
                depth += 1
                if depth > MAX_DEPTH:
                    raise DomainError("CAPACITY_LIMIT", "YAML 嵌套超过 40 层")
            elif isinstance(token, (BlockEndToken, FlowMappingEndToken, FlowSequenceEndToken)):
                depth -= 1
        # BaseLoader supplies an inert syntax tree; scalar semantics are implemented above.
        nodes = list(yaml.compose_all(text, Loader=yaml.BaseLoader))
        if len(nodes) != 1 or nodes[0] is None:
            raise DomainError("YAML_MULTIPLE_DOCUMENTS", "只接受一份非空 YAML 文档")
        result = normalize(_construct(nodes[0]), metadata_aliases=metadata_aliases)
        if not isinstance(result, dict):
            raise DomainError("SCHEMA_INVALID", "YAML 根节点必须为对象")
        if len(json.dumps(result, ensure_ascii=False).encode("utf-8")) > MAX_BYTES:
            raise DomainError("CAPACITY_LIMIT", "解析后的 YAML 超过 2 MB")
        return result
    except (yaml.YAMLError, ValueError, RecursionError) as exc:
        raise DomainError("YAML_INVALID", "YAML 语法无效；请检查格式") from exc


class StableDumper(yaml.SafeDumper):
    def ignore_aliases(self, data: Any) -> bool:
        return True


def _string(dumper: StableDumper, value: str) -> ScalarNode:
    return dumper.represent_scalar("tag:yaml.org,2002:str", value, style='"')


StableDumper.add_representer(str, _string)


def dumps(value: dict[str, Any]) -> str:
    return yaml.dump(
        value,
        Dumper=StableDumper,
        allow_unicode=True,
        sort_keys=True,
        default_flow_style=False,
        width=100,
        line_break="\n",
    )
