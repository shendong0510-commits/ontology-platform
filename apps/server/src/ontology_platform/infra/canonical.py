"""摘要与验签使用同一份规范化 JSON 字节。"""

import hashlib
import json


def encode(value: object) -> bytes:
    """调用方提供符合契约的 JSON 值，数组顺序保留。"""
    return json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
    ).encode()


def digest(value: object) -> str:
    return hashlib.sha256(encode(value)).hexdigest()
