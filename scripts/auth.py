"""在已运行的本机 core 上准备身份库，只启动 auth 组的 Keycloak。"""

import argparse
import secrets
import shutil
import subprocess
from pathlib import Path

import psycopg

LOCAL = Path(__file__).resolve().parents[1] / "deploy/local"
SECRETS = LOCAL / ".secrets"
POSTGRES = "host=127.0.0.1 port=55432 connect_timeout=5"
CREDENTIALS = ("op_keycloak", "op-web", "op-agent", "op-app", "dev-admin", "dev-a", "dev-b")


def prepare_credentials(*, new: bool) -> None:
    """仅在首次建账号前生成密钥，防止丢失的文件被新密码静默替代。"""
    for name in CREDENTIALS:
        path = SECRETS / name
        if new and not path.exists():
            with path.open("x", encoding="ascii") as output:
                output.write(secrets.token_hex(32))
            # 沿用 core 的私有目录权限，只把指定文件挂给容器里的非特权用户。
            path.chmod(0o644)
        if not path.is_file() or not path.read_bytes().strip():
            raise SystemExit(f"请恢复与本机实例配套的密钥文件 .secrets/{name}")


def prepare_database(admin: psycopg.Connection) -> None:
    """连接使用自动提交。建角色与设密在同一事务，建库可在中断后单独续做。"""
    owner = admin.execute(
        "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = 'keycloak'"
    ).fetchone()
    if owner and owner[0] != "op_keycloak":
        raise SystemExit("keycloak 库已有其他所有者，停止初始化。")
    role = admin.execute(
        """SELECT rolcanlogin AND NOT (rolsuper OR rolcreatedb OR rolcreaterole
                  OR rolreplication OR rolbypassrls
                  OR has_database_privilege(oid, 'ontology', 'CONNECT'))
           FROM pg_roles WHERE rolname = 'op_keycloak'"""
    ).fetchone()
    if role and not role[0]:
        raise SystemExit("已有 op_keycloak 账号权限与本机身份服务不符，停止初始化。")

    prepare_credentials(new=role is None)
    password = (SECRETS / "op_keycloak").read_bytes().strip()
    if role is None:
        with admin.transaction():
            admin.execute("CREATE ROLE op_keycloak LOGIN")
            # libpq 在客户端加密口令，SQL 文本中不出现明文。
            admin.pgconn.change_password(b"op_keycloak", password)
    else:
        # 重跑时先确认本地凭据与原账号匹配，不重置密码。
        with psycopg.connect(
            POSTGRES,
            dbname="keycloak" if owner else "postgres",
            user="op_keycloak",
            password=password.decode("ascii"),
        ):
            pass
    if not owner:
        admin.execute("CREATE DATABASE keycloak OWNER op_keycloak")
    admin.execute("REVOKE ALL ON DATABASE keycloak FROM PUBLIC")


def main() -> None:
    """核对宿主机端口对应的 core 实例，再准备库并等待身份服务就绪。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wsl", metavar="DISTRO", help="使用指定 WSL 发行版中的 Docker")
    args = parser.parse_args()
    if args.wsl:
        docker = ["wsl.exe", "--distribution", args.wsl, "--exec", "docker"]
    elif executable := shutil.which("docker"):
        docker = [executable]
    else:
        raise SystemExit("未找到 Docker，请先按本机启动说明启动 core。")

    compose = [*docker, "compose", "--profile", "core", "--profile", "auth"]
    identify = "SELECT system_identifier FROM pg_control_system()"
    instance = subprocess.check_output(
        [*compose, "exec", "-T", "postgres", "psql", "-XAt", "-U", "postgres", "-c", identify],
        cwd=LOCAL,
    )
    with psycopg.connect(
        POSTGRES,
        dbname="postgres",
        user="postgres",
        autocommit=True,
        password=(SECRETS / "postgres").read_text(encoding="ascii").strip(),
    ) as admin:
        if admin.execute(identify).fetchone() != (int(instance),):
            raise SystemExit("本机 55432 端口与选定的 core 实例不一致。")
        prepare_database(admin)
    subprocess.run([*compose, "up", "-d", "--no-deps", "--wait", "keycloak"], cwd=LOCAL, check=True)


if __name__ == "__main__":
    main()
