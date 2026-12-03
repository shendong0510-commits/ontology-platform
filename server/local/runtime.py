"""定位本机档案根目录，读写档案白名单并初始化管理器。"""

import json
from pathlib import Path

from server.kernel import DomainError, ProfileManager

ROOT = Path(__file__).resolve().parents[2]


def load_manager(root: Path | None = None, allow: set[str] | None = None) -> ProfileManager:
    directory = (root or ROOT / "data/profiles").resolve()
    catalog = directory / "profile-catalog.json"
    if catalog.is_symlink() or catalog.resolve().parent != directory:
        raise DomainError("PROFILE_INVALID", "档案白名单不允许重定向")
    allowed = set(allow or ())
    if catalog.is_file():
        try:
            values = json.loads(catalog.read_text(encoding="utf-8"))
            if not isinstance(values, list) or not all(isinstance(v, str) for v in values):
                raise ValueError
            allowed.update(values)
        except (ValueError, OSError) as exc:
            raise DomainError("PROFILE_INVALID", "本机档案白名单无法读取") from exc
    return ProfileManager(directory, allowed)


def save_allowlist(manager: ProfileManager) -> None:
    manager.root.mkdir(parents=True, exist_ok=True)
    catalog = manager.root / "profile-catalog.json"
    if catalog.is_symlink():
        raise DomainError("PROFILE_INVALID", "档案白名单不允许重定向")
    temporary = manager.root / "profile-catalog.tmp"
    if (
        temporary.is_symlink()
        or temporary.resolve().parent != manager.root
        or catalog.resolve().parent != manager.root
    ):
        raise DomainError("PROFILE_INVALID", "白名单文件必须位于指定档案根目录")
    temporary.write_text(json.dumps(sorted(manager.allowed_profiles)) + "\n", encoding="utf-8")
    temporary.replace(catalog)
