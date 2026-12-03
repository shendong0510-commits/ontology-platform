"""提供不依赖现有前端构建的本机测试页面与启动器副本。"""

import json
import os
import shutil
import subprocess
import sys
from contextlib import ExitStack
from pathlib import Path

import pytest

from tests.fixtures.http_host import ROOT


def write_static_web(root: Path) -> None:
    dist = root / "web" / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text(
        "<!doctype html><title>Ontology Platform</title>", encoding="utf-8"
    )


@pytest.fixture
def static_web_root(tmp_path):
    root = tmp_path / "frontend"
    write_static_web(root)
    return root


@pytest.fixture(scope="session")
def static_launcher(tmp_path_factory):
    root = tmp_path_factory.mktemp("中文 启动器")
    shutil.copy2(ROOT / "dev.py", root / "dev.py")
    for path in (".npmrc", "package.json"):
        shutil.copy2(ROOT / path, root / path)
    (root / "scripts").mkdir()
    shutil.copy2(ROOT / "scripts" / "ports.mjs", root / "scripts" / "ports.mjs")
    shutil.copytree(ROOT / "server", root / "server", ignore=shutil.ignore_patterns("__pycache__"))
    shutil.copytree(
        ROOT / "web", root / "web", ignore=shutil.ignore_patterns("dist", "node_modules")
    )
    package_path = root / "web" / "package.json"
    package = json.loads(package_path.read_text(encoding="utf-8"))
    # Runner 不会在目录联接指向的 node_modules 中编译 Vite 配置。
    package["scripts"]["dev"] += " --configLoader runner"
    package_path.write_text(json.dumps(package), encoding="utf-8")
    write_static_web(root)
    with ExitStack() as cleanup:
        for target, link in (
            (Path(sys.prefix), root / ".venv"),
            (ROOT / "node_modules", root / "node_modules"),
        ):
            if os.name == "nt":
                subprocess.run(
                    [
                        "node",
                        "-e",
                        "require('node:fs').symlinkSync("
                        "process.argv[1], process.argv[2], 'junction')",
                        str(target),
                        str(link),
                    ],
                    check=True,
                    timeout=15,
                )
                cleanup.callback(link.rmdir)
            else:
                link.symlink_to(target, target_is_directory=True)
                cleanup.callback(link.unlink)
        yield root
