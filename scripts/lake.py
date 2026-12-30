"""在已有 core 实例上启动本机湖环境。初始化可重复运行，不覆盖已有口令和仓库。"""

import argparse
import hashlib
import json
import re
import secrets
import shutil
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path
from typing import Any

import psycopg

LOCAL = Path(__file__).resolve().parents[1] / "deploy/local"
SECRETS = LOCAL / ".secrets"
POSTGRES = "host=127.0.0.1 port=55432 connect_timeout=5"
BUCKET = "ontology-lake"
WAREHOUSE = "ontology"
ACCESS_KEY = "op-lake"


def jdbc_driver() -> Path:
    """首次取固定版本，后续离线复用。内容不符时不让两个节点加载不同的驱动。"""
    digest, name = (LOCAL / "postgresql-jdbc.sha256").read_text(encoding="ascii").split()
    if not re.fullmatch(r"postgresql-\d+\.\d+\.\d+\.jar", name):
        raise SystemExit("请核对 PostgreSQL JDBC 驱动文件名。")
    path = LOCAL / ".drivers" / name
    if path.exists():
        if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise SystemExit(f"{name} 校验失败，请移走本机缓存后重试。")
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(f"https://jdbc.postgresql.org/download/{name}", timeout=30) as reply:
        content = reply.read(8 * 1024 * 1024)
    if hashlib.sha256(content).hexdigest() != digest:
        raise SystemExit(f"{name} 校验失败，未安装。")
    with tempfile.TemporaryDirectory(dir=path.parent) as staging:
        candidate = Path(staging) / name
        candidate.write_bytes(content)
        candidate.chmod(0o644)
        candidate.replace(path)
    return path


def action_catalog_sql(catalog: str, database: str, driver: Path) -> str:
    """只让读取服务看见行动的两张只读投影。平台业务表和测试写入账号不参与联查。"""
    if not all(re.fullmatch(r"[a-z][a-z0-9_]*", v) for v in (catalog, database)) or not re.fullmatch(
        r"postgresql-\d+\.\d+\.\d+\.jar", driver.name
    ):
        raise ValueError("无效的目录、库或驱动名称")
    return f"""CREATE CATALOG IF NOT EXISTS `{catalog}` PROPERTIES (
        'type'='jdbc', 'user'='op_doris', 'password'='{secret("op_doris")}',
        'jdbc_url'='jdbc:postgresql://postgres:5432/{database}?currentSchema=action_data&readOnly=true&connectTimeout=5&socketTimeout=30',
        'driver_url'='{driver.name}', 'driver_class'='org.postgresql.Driver',
        'only_specified_database'='true','include_database_list'='action_data',
        'connection_pool_max_size'='8'
    );
    REFRESH CATALOG `{catalog}`;
    GRANT SELECT_PRIV ON `{catalog}`.`action_data`.`property_edit_v` TO 'op_reader';
    GRANT SELECT_PRIV ON `{catalog}`.`action_data`.`created_object_v` TO 'op_reader';
    """


def secret(name: str, *, create: bool = False) -> str:
    path = SECRETS / name
    if create and not path.exists():
        value = secrets.token_hex(32)
        if name == "lake-s3":
            identity = {
                "name": "lake",
                "credentials": [{"accessKey": ACCESS_KEY, "secretKey": value}],
                "actions": ["Admin", "Read", "Write", "List", "Tagging"],
            }
            value = json.dumps({"identities": [identity]})
        with path.open("x", encoding="ascii") as output:
            output.write(value)
        path.chmod(0o644)
    if not path.is_file():
        raise SystemExit(f"请恢复与本机实例配套的 .secrets/{name}")
    value = path.read_text(encoding="ascii").strip()
    if name == "lake-s3":
        value = json.loads(value)["identities"][0]["credentials"][0]["secretKey"]
    if not re.fullmatch(r"[a-f0-9]{64}", value):
        raise SystemExit(f"请检查 .secrets/{name} 的格式")
    return value


def password_hash(name: str) -> str:
    """按 Doris 的 MySQL 协议生成两轮 SHA-1 校验值，管理 SQL 中不传明文口令。"""
    first = hashlib.sha1(secret(name).encode("ascii")).digest()
    return "*" + hashlib.sha1(first).hexdigest().upper()


def prepare_database(admin: psycopg.Connection) -> None:
    owner = admin.execute(
        "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = 'lakekeeper'"
    ).fetchone()
    if owner and owner[0] != "op_lakekeeper":
        raise SystemExit("lakekeeper 库已由其他角色持有。")
    role = admin.execute(
        """SELECT rolcanlogin AND NOT (rolsuper OR rolcreatedb OR rolcreaterole
                 OR rolreplication OR rolbypassrls OR has_database_privilege(oid,'ontology','CONNECT'))
           FROM pg_roles WHERE rolname = 'op_lakekeeper'"""
    ).fetchone()
    if role and not role[0]:
        raise SystemExit("已有 op_lakekeeper 权限与本机目录服务不符。")
    for name in (
        "lake-s3",
        "lake-encryption",
        "lake-reader",
        "lake-writer",
        "op_lakekeeper",
        "doris-root",
        "doris-admin",
    ):
        secret(name, create=role is None)
    password = secret("op_lakekeeper")
    if role is None:
        with admin.transaction():
            admin.execute("CREATE ROLE op_lakekeeper LOGIN")
            admin.pgconn.change_password(b"op_lakekeeper", password.encode("ascii"))
    else:
        with psycopg.connect(
            POSTGRES,
            dbname="lakekeeper" if owner else "postgres",
            user="op_lakekeeper",
            password=password,
        ):
            pass
    if not owner:
        admin.execute("CREATE DATABASE lakekeeper OWNER op_lakekeeper")
    admin.execute("REVOKE ALL ON DATABASE lakekeeper FROM PUBLIC")


class Lake:
    def __init__(self, docker: list[str]) -> None:
        self.compose = [*docker, "compose", "--profile", "core", "--profile", "lake"]

    def run(self, *args: str, data: str | None = None) -> bytes:
        return subprocess.check_output(
            [*self.compose, *args],
            cwd=LOCAL,
            input=data.encode() if data else None,
            # mysql 报错时会回显初始化语句，禁止把带密钥的输入写入终端。
            stderr=subprocess.PIPE if data else None,
        )

    def start(self, service: str) -> None:
        self.run("up", "-d", "--no-deps", "--wait", service)

    def prepare(self) -> None:
        identify = "SELECT system_identifier FROM pg_control_system()"
        instance = self.run(
            "exec", "-T", "postgres", "psql", "-XAt", "-U", "postgres", "-c", identify
        )
        with psycopg.connect(
            POSTGRES,
            user="postgres",
            dbname="postgres",
            autocommit=True,
            password=secret("postgres"),
        ) as admin:
            if admin.execute(identify).fetchone() != (int(instance),):
                raise SystemExit("本机 55432 端口与选定的 core 实例不一致。")
            prepare_database(admin)

    def storage(self) -> None:
        self.start("seaweedfs")
        # S3 网关和目录只在容器网络开放。签名参数只从标准输入读取。
        url = f"http://127.0.0.1:8333/{BUCKET}/.probe-{secrets.token_hex(8)}"
        config = f'user = "{ACCESS_KEY}:{secret("lake-s3")}"\n'
        curl = (
            "exec",
            "-T",
            "seaweedfs",
            "curl",
            "-fsS",
            "--aws-sigv4",
            "aws:amz:us-east-1:s3",
            "--config",
            "-",
        )
        self.run(
            *curl,
            "--retry",
            "8",
            "--retry-delay",
            "1",
            "--retry-all-errors",
            "-d",
            "ok",
            "-X",
            "PUT",
            url,
            data=config,
        )
        self.run(*curl, "-X", "DELETE", url, data=config)

    def management(self, path: str, payload: dict[str, Any] | None = None) -> Any:
        args = ["exec", "-T", "seaweedfs", "curl", "-fsS", "--max-time", "45"]
        if payload:
            args += ["-H", "Content-Type: application/json", "--data-binary", "@-"]
        result = self.run(
            *args,
            f"http://lakekeeper:8181/management/v1/{path}",
            data=json.dumps(payload) if payload else None,
        )
        return json.loads(result) if result else None

    def warehouse(self) -> None:
        self.run("run", "--rm", "--no-deps", "lakekeeper", "migrate")
        self.start("lakekeeper")
        if not self.management("info")["bootstrapped"]:
            self.management("bootstrap", {"accept-terms-of-use": True})
        for existing in self.management("warehouse")["warehouses"]:
            if existing["name"] == WAREHOUSE:
                if existing["storage-profile"].get("bucket") != BUCKET:
                    raise SystemExit("已有仓库指向不同的桶。")
                return
        self.management(
            "warehouse",
            {
                "warehouse-name": WAREHOUSE,
                "default-format-version": 2,
                "storage-profile": {
                    "type": "s3",
                    "bucket": BUCKET,
                    "region": "us-east-1",
                    "endpoint": "http://seaweedfs:8333",
                    "path-style-access": True,
                    "flavor": "s3-compat",
                    "sts-enabled": False,
                },
                "storage-credential": {
                    "type": "s3",
                    "credential-type": "access-key",
                    "access-key-id": ACCESS_KEY,
                    "secret-access-key": secret("lake-s3"),
                },
            },
        )

    def doris(self) -> None:
        driver = jdbc_driver()
        self.start("doris-fe")
        mysql = (
            "exec",
            "-T",
            "doris-fe",
            "mysql",
            "-h127.0.0.1",
            "-P9030",
            "-uroot",
            "-N",
            "--batch",
        )
        grants = self.run(*mysql, data="SHOW ALL GRANTS;")
        if b"'admin'@'%'\tADMIN\tNo\t" in grants:
            self.run(
                *mysql,
                data=f"SET PASSWORD FOR 'admin' = '{password_hash('doris-admin')}';",
            )
        self.start("doris-be")
        self.run(
            *mysql,
            data=f"""CREATE CATALOG IF NOT EXISTS lake PROPERTIES (
                'type'='iceberg', 'iceberg.catalog.type'='rest',
                'iceberg.rest.uri'='http://lakekeeper:8181/catalog', 'warehouse'='{WAREHOUSE}',
                's3.access_key'='{ACCESS_KEY}', 's3.secret_key'='{secret("lake-s3")}',
                's3.endpoint'='http://seaweedfs:8333', 's3.region'='us-east-1',
                'use_path_style'='true'
            );
            SHOW DATABASES FROM lake;
            CREATE USER IF NOT EXISTS 'op_reader' IDENTIFIED BY PASSWORD '{password_hash("lake-reader")}';
            GRANT SELECT_PRIV ON lake.*.* TO 'op_reader';
            CREATE USER IF NOT EXISTS 'op_writer' IDENTIFIED BY PASSWORD '{password_hash("lake-writer")}';
            GRANT SELECT_PRIV, CREATE_PRIV, LOAD_PRIV, DROP_PRIV, ALTER_PRIV ON lake.*.* TO 'op_writer';
            """,
        )
        with psycopg.connect(
            POSTGRES, dbname="ontology", user="op_doris", password=secret("op_doris")
        ) as reader:
            views = reader.execute("""
                SELECT table_name FROM information_schema.views
                WHERE table_schema='action_data'
            """).fetchall()
        if not {("created_object_v",), ("property_edit_v",)}.issubset(views):
            print("尚未部署行动投影。完成平台库迁移后重跑本脚本启用行动联查。")
            return
        self.run(*mysql, data=action_catalog_sql("platform_pg", "ontology", driver))
        schemas = self.run(*mysql, data="SHOW DATABASES FROM platform_pg;")
        if b"action_data" not in schemas.splitlines():
            raise SystemExit("请核对 platform_pg 的行动投影和连接。")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--wsl", metavar="DISTRO", help="使用指定 WSL 发行版中的 Docker"
    )
    args = parser.parse_args()
    if args.wsl:
        docker = ["wsl.exe", "--distribution", args.wsl, "--exec", "docker"]
    elif executable := shutil.which("docker"):
        docker = [executable]
    else:
        raise SystemExit("未找到 Docker，请先启动 core。")
    lake = Lake(docker)
    start = time.monotonic()
    for step in (lake.prepare, lake.storage, lake.warehouse, lake.doris):
        step()
        print(
            f"{step.__name__} 完成，累计 {time.monotonic() - start:.1f} 秒", flush=True
        )


if __name__ == "__main__":
    main()
