"""检查内核导入方向和保留的领域交叉引用。"""

import ast
from collections.abc import Iterator
from importlib.util import resolve_name
from pathlib import Path

KERNEL = "server.kernel"
OUTER_PACKAGES = {"agent", "api", "mcp", "assist", "exchange", "local", "app", "cli"}

EXCEPTIONS = {
    ("access.scopes", "actions.action_definitions"): "范围核对行动编辑目标及可见性。",
    ("access.scopes", "functions.function_definitions"): "范围核对已发布函数签名和精确版本。",
    ("access.scopes", "functions.trusted_registry"): "范围检查可信实现声明的属性和关系读取。",
    ("access.scopes", "objects.interface_query"): "范围与实际查询共用接口实现类型展开规则。",
    ("binding.index_sync", "objects.object_export"): "索引后台线程同时恢复中断的对象库导出。",
    ("binding.source_query", "objects.query_dsl"): "生成下推 SQL 前按同一查询规则校验条件。",
    ("objects.object_reader", "functions.derived_reader"): "派生属性复用对象读取快照。",
    ("objects.result_export", "functions.derived_properties"): "导出在读取前确定派生字段的依赖。",
    ("objects.result_export", "functions.function_definitions"): "导出按精确函数版本验证投影。",
    ("objects.result_export", "functions.function_runtime"): "导出在同一个快照运行投影函数。",
    ("ontology.candidate", "actions.action_definitions"): "候选定义核对行动参数、规则及目标引用。",
    ("ontology.candidate", "functions.derived_properties"): "候选定义展开派生属性依赖。",
    ("ontology.candidate", "functions.function_definitions"): "候选编译函数版本与精确引用。",
    ("ontology.package", "functions.function_definitions"): "交换包校验函数版本的完整闭包与契约。",
}


def imported_modules(tree: ast.Module, package: str, modules: set[str]) -> Iterator[str]:
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            yield from (alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            origin = resolve_name("." * node.level + (node.module or ""), package)
            for alias in node.names:
                submodule = f"{origin}.{alias.name}"
                yield submodule if submodule in modules else origin


def test_kernel_package_dependencies() -> None:
    root = Path(__file__).resolve().parents[2]
    files = {
        ".".join(path.relative_to(root).with_suffix("").parts).removesuffix(".__init__"): path
        for path in (root / "server").rglob("*.py")
    }
    modules = set(files)
    packages = {
        path.name
        for path in (root / "server" / "kernel").iterdir()
        if (path / "__init__.py").is_file()
    }
    graph: dict[str, set[str]] = {name: set() for name in packages}
    forbidden = set()
    exceptions_seen = set()
    for module, path in files.items():
        if module != KERNEL and not module.startswith(KERNEL + "."):
            continue
        package = module if path.name == "__init__.py" else module.rsplit(".", 1)[0]
        source = module.removeprefix(KERNEL + ".").split(".")[0]
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for target in imported_modules(tree, package, modules):
            if not target.startswith("server."):
                continue
            if target.split(".")[1] in OUTER_PACKAGES:
                forbidden.add((module, target))
            if target != KERNEL and not target.startswith(KERNEL + "."):
                continue
            destination = target.removeprefix(KERNEL + ".").split(".")[0]
            if source == "storage" and destination != source:
                forbidden.add((module, target))
            if source not in packages or destination not in packages or source == destination:
                continue
            edge = (module.removeprefix(KERNEL + "."), target.removeprefix(KERNEL + "."))
            if edge in EXCEPTIONS:
                exceptions_seen.add(edge)
                continue
            graph[source].add(destination)

    assert not forbidden, sorted(forbidden)
    assert not EXCEPTIONS.keys() - exceptions_seen, "删除已不适用的导入例外"
    while graph:
        leaves = {name for name, dependencies in graph.items() if not dependencies}
        assert leaves, f"内核子包循环依赖：{graph}"
        graph = {
            name: dependencies - leaves
            for name, dependencies in graph.items()
            if name not in leaves
        }
