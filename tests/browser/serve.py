"""用临时空档案运行浏览器检查，避免写入开发者的工作区。"""

import sys
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from dev import run  # noqa: E402
from server.local.workspace import prepare_workspace  # noqa: E402

if __name__ == "__main__":
    with TemporaryDirectory() as directory:
        root = Path(directory)
        profiles = {"asset-binding", "ports-desktop", "ports-compact"}
        for profile in sorted(profiles):
            prepare_workspace(root, profile, profiles | {"workspace"})
        sys.exit(run(data_root=root, allow=profiles))
