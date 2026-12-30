"""启动本机平台库。已有密码与数据卷配对使用，重复启动不改写。"""

import argparse
import json
import secrets
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LOCAL = ROOT / "deploy" / "local"


def configure_cursor(directory: Path, env: Path) -> None:
    """为新增的游标签名单独生成密钥，保留已有凭据和部署方指定的路径。"""
    if not (directory / "cursor.json").exists():
        with (directory / "cursor.json").open("x", encoding="utf-8") as file:
            json.dump({"current": secrets.token_hex(32)}, file)
    if not any(
        line.strip().startswith("OP_CURSOR_KEY_FILE=")
        for line in env.read_text(encoding="utf-8").splitlines()
    ):
        with env.open("a", encoding="utf-8") as file:
            file.write("\nOP_CURSOR_KEY_FILE=deploy/local/.secrets/cursor.json\n")


def main() -> None:
    """初始化本机配置并等待数据库就绪，架构升级由迁移命令单独执行。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wsl", metavar="DISTRO", help="使用指定 WSL 发行版中的 Docker")
    args = parser.parse_args()
    if args.wsl:
        command = ["wsl.exe", "--distribution", args.wsl, "--exec", "docker"]
    elif docker := shutil.which("docker"):
        command = [docker]
    else:
        raise SystemExit("未找到 docker，请先安装 Docker 和 Compose 并启动容器服务。")
    directory = LOCAL / ".secrets"
    directory.mkdir(mode=0o700, exist_ok=True)
    for role in ("postgres", "op_migrator", "op_service", "op_doris"):
        path = directory / role
        if not path.exists():
            with path.open("x", encoding="ascii") as file:
                file.write(secrets.token_hex(32))
            # 宿主机用目录权限隔离，容器只挂载单个文件供 postgres 用户读取。
            path.chmod(0o644)
    env = ROOT / ".env"
    if not env.exists():
        with env.open("xb") as file:
            file.write((ROOT / ".env.example").read_bytes())
    configure_cursor(directory, env)
    subprocess.run(
        [*command, "compose", "--profile", "core", "up", "-d", "--wait"],
        cwd=LOCAL,
        check=True,
    )


if __name__ == "__main__":
    main()
