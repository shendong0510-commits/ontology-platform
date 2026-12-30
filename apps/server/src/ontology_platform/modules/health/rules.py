"""检查编号、版本和严重程度来自同一份规则目录。"""

import json
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID

from ...infra.idempotency import Data
from .evidence import Observation

RULES: dict[str, Data] = json.loads(
    (Path(__file__).parents[2] / "generated/checks.json").read_text(encoding="utf-8")
)["x-checks"]


@dataclass(frozen=True)
class Location:
    """按稳定编号找到属性，按字段路径打开对应的编辑位置。"""

    definition: UUID
    target: UUID
    pointer: str

    @classmethod
    def of(cls, document: Data, pointer: str, prop: Data | None = None) -> Location:
        ident = UUID(document["stableId"])
        return cls(ident, UUID(prop["stableId"]) if prop else ident, pointer)

    def problem(self, code: str, **evidence: object) -> Observation:
        return Observation(
            code, self.definition, self.target, self.pointer, RULES[code]["severity"], evidence
        )
