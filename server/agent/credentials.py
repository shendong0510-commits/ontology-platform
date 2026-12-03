"""Encrypt provider credentials with a key held by the platform OS account."""

import os
from pathlib import Path
from tempfile import NamedTemporaryFile

from cryptography.fernet import Fernet, InvalidToken

from server.kernel import DomainError


def _key_path() -> Path:
    if path := os.getenv("ONTOLOGY_AGENT_KEY_FILE"):
        candidate = Path(path)
        if not candidate.is_absolute():
            raise DomainError("AGENT_MODEL_KEY_STORE", "问答加密密钥文件需要使用绝对路径", 503)
        return candidate
    config = os.getenv("LOCALAPPDATA" if os.name == "nt" else "XDG_CONFIG_HOME")
    return (Path(config) if config else Path.home() / ".config") / "ontology-platform/agent.key"


def _cipher(*, create: bool = False) -> Fernet:
    path = _key_path()
    try:
        if create and not path.exists():
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
                staged = Path(tmp.name)
                tmp.write(Fernet.generate_key())
            try:
                # A second platform process must see the complete key or win creation itself.
                try:
                    os.link(staged, path)
                except FileExistsError:
                    pass
            finally:
                staged.unlink()
        return Fernet(path.read_bytes())
    except (OSError, ValueError) as exc:
        raise DomainError("AGENT_MODEL_KEY_STORE", "无法读取本机问答密钥文件", 503) from exc


def seal(secret: str) -> str:
    return _cipher(create=True).encrypt(secret.encode("ascii")).decode("ascii")


def unseal(value: str) -> str:
    try:
        return _cipher().decrypt(value.encode("ascii")).decode("ascii")
    except InvalidToken as exc:
        raise DomainError("AGENT_MODEL_KEY_STORE", "无法解密已保存的密钥，请重新配置", 503) from exc
