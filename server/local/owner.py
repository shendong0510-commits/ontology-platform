"""通过本机命令创建档案、重发引导凭据和维护白名单。"""

import os
import re
import sys
from pathlib import Path
from urllib.parse import quote

from server.kernel import DomainError, ProfileManager

from .ports import resolve_ports
from .runtime import load_manager, save_allowlist


def prepare_profiles(
    root: Path | None,
    profile: str | None,
    allow: set[str],
    bootstrap_env: str = "ONTOLOGY_BOOTSTRAP_TOKEN",
    *,
    login_url: str | None = None,
    reissue: bool = False,
) -> ProfileManager:
    if login_url is None:
        login_url = f"http://127.0.0.1:{resolve_ports().backend}"
    if not re.fullmatch(r"[A-Z][A-Z0-9_]{0,63}", bootstrap_env):
        raise DomainError("TOKEN_DELIVERY_INVALID", "引导凭据环境变量名无效")
    manager = load_manager(root, allow | ({profile} if profile else set()))
    provided = os.environ.pop(bootstrap_env, None)
    if profile is not None and (reissue or not manager.profile_path(profile).exists()):
        # Local-owner input only; this option is never accepted from network requests.
        if provided is None and not sys.stdout.isatty():
            raise DomainError(
                "TOKEN_DELIVERY_REQUIRED",
                "新档案需要安全引导凭据：请在交互终端运行，"
                "或通过 --bootstrap-env 指定的环境变量传入 64–128 位随机凭据",
            )
        bootstrap = (
            manager.reissue_bootstrap(profile, bootstrap_secret=provided)
            if reissue
            else manager.create_profile(profile, bootstrap_secret=provided)
        )
        if provided is None:
            print(
                "一次性登录链接（10 分钟有效，仅本次交互终端显示）：\n"
                + login_url
                + "/p/"
                + quote(profile)
                + "/home#bootstrap="
                + bootstrap,
                flush=True,
            )
        else:
            print("引导凭据由本机所有者通过环境变量持有，未写入日志。", flush=True)
    if profile is not None or allow:
        save_allowlist(manager)
    return manager
