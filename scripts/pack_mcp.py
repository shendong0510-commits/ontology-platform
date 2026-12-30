"""将工具的 JSON Schema 收进单个文档。只解析仓库内登记的引用。"""

import json
from pathlib import Path
from typing import Any
from urllib.parse import urldefrag, urljoin

import yaml
from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[1]
CONTRACTS = ROOT / "contracts"
OPENAPI = "https://ontology.invalid/rest/openapi.yaml"


def sources() -> dict[str, Any]:
    """用稳定的 $id 建索引，REST 公共结构从源契约取。"""
    docs = {OPENAPI: yaml.safe_load((CONTRACTS / "rest/openapi.yaml").read_text(encoding="utf-8"))}
    for path in (CONTRACTS / "schemas").rglob("*.json"):
        schema = json.loads(path.read_text(encoding="utf-8"))
        name = schema["$id"]
        if name in docs:
            raise ValueError(f"重复的 Schema 标识 {name}")
        docs[name] = schema
    return docs


def bundle(path: Path, docs: dict[str, Any]) -> dict[str, Any]:
    """先为外部目标留位置再遍历子节点，递归引用保留为包内指针。"""
    root = json.loads(path.read_text(encoding="utf-8"))
    base = root.get("$id", f"https://ontology.invalid/mcp/{path.parent.name}/{path.name}")
    documents = {**docs, base: root}
    refs = {base: "#"}
    definitions = {}

    def resolve(uri: str) -> tuple[str, Any]:
        target, fragment = urldefrag(uri)
        if target not in documents or (fragment and not fragment.startswith("/")):
            raise ValueError(f"{path} 引用未登记的 Schema {uri}")
        node = documents[target]
        for part in fragment.split("/")[1:]:
            node = node[part.replace("~1", "/").replace("~0", "~")]
        return target, node

    def reference(uri: str) -> str:
        target, fragment = urldefrag(uri)
        if target == base:
            return "#" + fragment
        if uri in refs:
            return refs[uri]
        target, node = resolve(uri)
        key = f"ref{len(refs)}"
        refs[uri] = f"#/$defs/{key}"
        definitions[key] = visit(node, target)
        return refs[uri]

    def visit(value: Any, origin: str) -> Any:
        if isinstance(value, list):
            return [visit(item, origin) for item in value]
        if not isinstance(value, dict):
            return value
        result = {}
        for key, item in sorted(value.items()):
            if key == "$ref":
                result[key] = reference(urljoin(origin, item))
            elif key == "required" and isinstance(item, list):
                result[key] = sorted(item)
            elif key != "$id":
                result[key] = visit(item, origin)
        return result

    # 完整复用 REST 入参时将必填项和字段直接列在工具根节点，便于客户端发现。
    if set(root) == {"$ref"}:
        origin, node = resolve(urljoin(base, root["$ref"]))
        schema = visit(node, origin)
    else:
        schema = visit(root, base)
    if definitions:
        existing = schema.setdefault("$defs", {})
        if existing.keys() & definitions.keys():
            raise ValueError(f"{path} 的本地定义与打包名称冲突")
        existing.update(definitions)
    Draft202012Validator.check_schema(schema)
    return schema


def pack(folder: Path, write: bool) -> None:
    """比较完整文件集合，改过、漏掉和多出的工具都要报告。"""
    docs = sources()
    target = folder / "dist"
    expected = {}
    for tool in sorted(folder.iterdir()):
        if not tool.is_dir() or tool == target:
            continue
        pair = {name: bundle(tool / f"{name}.json", docs) for name in ("input", "output")}
        expected[target / f"{tool.name}.json"] = (
            json.dumps(pair, sort_keys=True, ensure_ascii=False, separators=(",", ":")) + "\n"
        )
    if write:
        target.mkdir(exist_ok=True)
        for path, value in expected.items():
            path.write_text(value, encoding="utf-8", newline="\n")
    actual = {p: p.read_text(encoding="utf-8") for p in target.glob("*.json")}
    for path in actual.keys() | expected.keys():
        if actual.get(path) != expected.get(path):
            raise SystemExit(f"MCP 契约打包结果不一致，请用 --generate 更新并检查 {path}")


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--generate", action="store_true", help="按照源契约重新打包")
    pack(CONTRACTS / "mcp", parser.parse_args().generate)
