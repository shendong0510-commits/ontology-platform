"""Create a separate, writable benchmark profile using the published example's model."""

import argparse
import subprocess
import sys
import tempfile
from pathlib import Path

import duckdb

HERE = Path(__file__).resolve().parent
EXAMPLE = HERE.parent / "inbound-logistics"


def prepare(workspace: Path) -> None:
    if workspace.exists():
        raise ValueError("评测目录必须是尚未创建的目录")
    with tempfile.TemporaryDirectory() as temp:
        seed = Path(temp) / "evaluation.duckdb"
        with duckdb.connect(str(seed)) as db:
            db.execute((EXAMPLE / "warehouse.sql").read_text("utf-8"))
            db.execute((HERE / "fixtures.sql").read_text("utf-8"))
        subprocess.run(
            [
                sys.executable,
                "-B",
                str(EXAMPLE / "setup.py"),
                str(workspace),
                "--profile",
                "inbound-eval",
                "--warehouse",
                str(seed),
            ],
            check=True,
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workspace", type=Path)
    prepare(parser.parse_args().workspace.resolve())
