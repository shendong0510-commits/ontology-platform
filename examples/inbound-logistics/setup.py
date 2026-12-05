"""Build a writable inbound workspace from the public model and a private copy of the rows."""

import argparse
import json
import shutil
import sys
import tempfile
from pathlib import Path
from typing import Any

import duckdb

EXAMPLE = Path(__file__).resolve().parent
PLATFORM = EXAMPLE.parents[1]
sys.path.insert(0, str(PLATFORM))

from server.kernel import AuthContext, DomainError, OntologyService  # noqa: E402
from server.kernel.functions.trusted_discovery import discover, use_content  # noqa: E402
from server.kernel.ontology.yaml_codec import dumps, loads  # noqa: E402
from server.local.workspace import prepare_workspace  # noqa: E402


def build_warehouse(destination: Path, source: Path | None, tables: set[str]) -> None:
    example_sql = (EXAMPLE / "warehouse.sql").read_text("utf-8")
    with duckdb.connect(str(destination)) as db:
        if source is None:
            db.execute(example_sql)
            return

        # Materialize one read-only snapshot. Views, connection settings and unrelated tables
        # from the supplied database must not become dependencies of the test workspace.
        literal = str(source.resolve(strict=True)).replace("'", "''")
        db.execute(f"ATTACH '{literal}' AS supplied (READ_ONLY)")
        db.execute("BEGIN TRANSACTION")
        db.execute("CREATE SCHEMA inbound")
        supplied = {
            name
            for (name,) in db.execute(
                "SELECT table_name FROM information_schema.tables "
                "WHERE table_catalog='supplied' AND table_schema='inbound'"
            ).fetchall()
        }
        missing = {"dwd_quality_disposition", "dwd_replenishment_commitment"} - supplied
        if missing:
            # Use the public schema for tables introduced after this snapshot, without its rows.
            with duckdb.connect() as template:
                template.execute(example_sql)
                for (ddl,) in template.execute(
                    "SELECT sql FROM duckdb_tables() "
                    "WHERE schema_name='inbound' AND table_name IN ?",
                    [list(missing)],
                ).fetchall():
                    db.execute(ddl)
        for table in sorted(tables):
            schema, name = table.split(".")
            if schema != "inbound" or not name.isidentifier():
                raise ValueError(f"示例中出现了无效的表名 {table}")
            if name not in missing:
                db.execute(
                    f'CREATE TABLE inbound."{name}" AS SELECT * FROM supplied.inbound."{name}"'
                )
        # Older copies of the example predate the optional material alias.
        db.execute("ALTER TABLE inbound.dim_material ADD COLUMN IF NOT EXISTS common_name VARCHAR")
        db.execute("COMMIT")


def publish_example(profiles: Path, profile: str, warehouse: Path, model: dict[str, Any]) -> None:
    catalog = discover([EXAMPLE])
    if catalog[1]:
        raise ValueError(f"示例函数登记失败 {catalog[1]}")
    manager = prepare_workspace(profiles, profile, set())
    with use_content(catalog):
        service = OntologyService(manager.open(profile))
        operator = service.open_local_session("example-install")["operator"]
        ctx = AuthContext(operator.secret, "example-install")
        try:
            source = service.register_source(
                ctx, {"displayName": "入厂物流运营示例数仓", "path": str(warehouse)}
            )
            assets = {
                asset["displayName"]: asset
                for asset in service.assets(ctx)
                if asset.get("sourceId") == source["sourceId"]
            }
            for binding in model["bindings"]:
                # The template uses schema.table. The platform issues fresh asset IDs per source.
                if binding.get("assetId"):
                    asset = assets[binding["assetId"]]
                    binding.update(
                        assetId=asset["assetId"], expectedSchemaVersion=asset["schemaVersion"]
                    )

            draft = service.import_yaml(ctx, {"base_version": 0, "yaml": dumps(model)})["changeSet"]
            check = service.check_publication(ctx, draft["id"])
            if not check["valid"]:
                raise ValueError(f"示例发布检查失败 {check['errors']}")
            service.publish(
                ctx,
                draft["id"],
                {
                    "revision": check["revision"],
                    "digest": check["digest"],
                    "acknowledgedWarnings": [w["ruleId"] for w in check["warnings"]],
                    "comment": "从公开示例初始化独立档案",
                },
            )
            positions = json.loads((EXAMPLE / "type-graph.json").read_text("utf-8"))
            service.layout(
                ctx,
                "typeGraph",
                {
                    "viewKind": "typeGraph",
                    "layoutVersion": 0,
                    "positions": {
                        obj["rid"]: positions[obj["apiName"]]
                        for obj in model["ontology"]["objectTypes"]
                    },
                },
            )
        finally:
            service.close_local_session(ctx)


def create_workspace(workspace: Path, profile: str, source: Path | None) -> None:
    root = workspace.expanduser().resolve()
    if root.is_relative_to(PLATFORM) or any((p / ".git").exists() for p in (root, *root.parents)):
        raise ValueError("请选择代码仓库外的新目录。")
    if root.exists():
        raise ValueError(f"目录已存在，请使用新的测试目录：{root}")
    model = loads((EXAMPLE / "ontology.yaml").read_text("utf-8"))
    tables = {b["assetId"] for b in model["bindings"] if b.get("assetId")}
    root.mkdir(parents=True, exist_ok=False)
    warehouse = root / "warehouse.duckdb"
    try:
        # Source registration stores an absolute path. The warehouse already has its final
        # location while the not-yet-published profile stays under a temporary directory.
        with tempfile.TemporaryDirectory(dir=root, prefix=".setup-") as scratch:
            profiles = Path(scratch) / "profiles"
            build_warehouse(warehouse, source, tables)
            publish_example(profiles, profile, warehouse, model)
            shutil.copyfile(
                EXAMPLE / "agent-examples.json", profiles / profile / "agent-examples.json"
            )
            profiles.rename(root / "profiles")
    except BaseException:
        warehouse.unlink(missing_ok=True)
        Path(str(warehouse) + ".wal").unlink(missing_ok=True)
        if not any(root.iterdir()):
            root.rmdir()
        raise
    print(f"档案 {profile}\n档案目录 {root / 'profiles'}\n数仓 {warehouse}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="在仓库外创建独立的入厂物流示例。")
    parser.add_argument("workspace", type=Path, help="尚未创建的外部目录")
    parser.add_argument("--profile", default="inbound-demo", help="新档案名称")
    parser.add_argument("--warehouse", type=Path, help="可选的本机模拟数仓，按本体挂接复制业务表")
    args = parser.parse_args()
    try:
        create_workspace(args.workspace, args.profile, args.warehouse)
    except (DomainError, ValueError, OSError, duckdb.Error, KeyError) as exc:
        parser.exit(1, f"{exc}\n")
