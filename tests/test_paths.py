import json
import socket
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

from server.local.processes import ROOT, npm_command


def test_chinese_space_files_sqlite_and_subprocess(tmp_path: Path) -> None:
    folder = tmp_path / "中文 路径"
    folder.mkdir()
    payload = {"名称": "含 空格的名称", "备注": "UTF-8 往返"}
    file = folder / "中文 文件.yaml"
    file.write_text(yaml.safe_dump(payload, allow_unicode=True), encoding="utf-8")
    assert yaml.safe_load(file.read_text(encoding="utf-8")) == payload
    db = folder / "中文 数据.sqlite"
    with sqlite3.connect(db) as connection:
        connection.execute("CREATE TABLE sample (value TEXT)")
        connection.execute("INSERT INTO sample VALUES (?)", (payload["名称"],))
    child = subprocess.run(
        [
            sys.executable,
            "-c",
            """
import json, sqlite3, sys
from pathlib import Path
with sqlite3.connect(Path(sys.argv[1]).as_uri() + '?mode=ro', uri=True) as db:
    value = db.execute('SELECT value FROM sample').fetchone()[0]
print(json.dumps({'value': value, 'args': sys.argv[2:], 'cwd': str(Path.cwd())}))
""",
            str(db),
            "中文 空格",
            '引号"与空格 value',
        ],
        cwd=ROOT,
        capture_output=True,
        encoding="utf-8",
        check=True,
    )
    observed = json.loads(child.stdout)
    assert observed == {
        "value": payload["名称"],
        "args": ["中文 空格", '引号"与空格 value'],
        "cwd": str(ROOT),
    }
    missing = folder / "不存在 数据.sqlite"
    with pytest.raises(sqlite3.OperationalError):
        sqlite3.connect(missing.as_uri() + "?mode=ro", uri=True)
    assert not missing.exists()
    with sqlite3.connect(db) as first, sqlite3.connect(db, timeout=0.1) as second:
        first.execute("BEGIN IMMEDIATE")
        first.execute("INSERT INTO sample VALUES ('rollback')")
        with pytest.raises(sqlite3.OperationalError, match="locked"):
            second.execute("INSERT INTO sample VALUES ('locked')")
        first.rollback()
        assert first.execute("SELECT count(*) FROM sample").fetchone()[0] == 1


def test_npm_cmd_under_real_path() -> None:
    result = subprocess.run(
        npm_command(["--prefix", str(ROOT / "web"), "pkg", "get", "name"]),
        cwd=ROOT,
        capture_output=True,
        encoding="utf-8",
        check=True,
        timeout=30,
    )
    assert json.loads(result.stdout) == "@ontology-platform/web"


def test_backend_outbound_sentinel_is_active() -> None:
    with pytest.raises(AssertionError, match="禁止外调"):
        socket.create_connection(("192.0.2.1", 443), timeout=0.1)
