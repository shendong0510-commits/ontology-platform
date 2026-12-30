"""冻结审批依据，逐任务比较正文。有效内容与影响域由本体模块给出。"""

from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..ontology import api as ontology
from .changes import DraftContext


@dataclass(frozen=True)
class ItemEvidence:
    """对应本次完整检查的一项。仅实际改变其他定义有效内容的可复用项带影响域。"""

    content_id: UUID | None
    dependencies: frozenset[UUID]
    affected_domains: frozenset[UUID]
    input_domains: frozenset[UUID] = frozenset()


@dataclass(frozen=True)
class ReviewInputs:
    """在锁单后重建当前输入，不能以客户端清单或上一次运行的清单代替。"""

    manifest: Data
    items: Mapping[UUID, ItemEvidence]
    merge_pending: bool


type PrepareReview = Callable[
    [AsyncConnection, DraftContext, tuple[ontology.ReviewSource, ...]], Awaitable[ReviewInputs]
]


@dataclass(frozen=True)
class FrozenItem:
    """比较以不可变内容的摘要为准。重复保存相同正文可以得到不同内容编号。"""

    stable_id: UUID
    kind: str
    domain_id: UUID
    content_id: UUID | None
    body_digest: str | None
    base_digest: str | None
    effective_digest: str | None
    dependencies: frozenset[UUID]
    read_domains: frozenset[UUID]
    automatic: bool

    @property
    def difference(self) -> str:
        """送审时相对基线的直接差异，不随工作区或后续发布变化。"""
        if self.content_id is None:
            return "removed"
        if self.base_digest is None:
            return "created"
        return "unchanged" if self.body_digest == self.base_digest else "changed"


type Items = dict[UUID, FrozenItem]
type TaskKey = tuple[UUID, UUID]


def freeze(
    sources: tuple[ontology.ReviewSource, ...],
    inputs: ReviewInputs,
) -> tuple[Items, set[TaskKey]]:
    """责任域取并集。同一域兼具多个责任只派一次，纯引用不新增任务。"""
    if not sources:
        raise DomainError("state_conflict", "请先保存要送审的定义。")
    if inputs.items.keys() != {s.stable_id for s in sources}:
        raise DomainError("state_conflict", "送审项与检查范围不一致，请重新检查。")
    definitions = inputs.manifest.get("definitions")
    if not isinstance(definitions, dict):
        raise DomainError("state_conflict", "检查清单缺少定义摘要，请重新检查。")
    items: Items = {}
    tasks: set[TaskKey] = set()
    for source in sources:
        key = source.stable_id
        evidence = inputs.items[key]
        if evidence.affected_domains and source.kind not in {
            "interface",
            "valueType",
            "sharedProperty",
        }:
            raise DomainError("state_conflict", "请按可复用定义的有效变化重新核对影响域。")
        # 有效摘要只取已经过健康检查指纹核对的清单。正文编号另与库内草稿逐项核对。
        effective = definitions.get(str(key))
        if evidence.content_id != source.content_id or (
            source.content_id is not None and (not isinstance(effective, str) or not effective)
        ):
            raise DomainError("state_conflict", "定义已更改，请重新检查。")
        direct = source.endpoints.union([source.domain_id])
        items[key] = FrozenItem(
            key,
            source.kind,
            source.domain_id,
            source.content_id,
            source.body_digest,
            source.base_digest,
            effective,
            source.references | evidence.dependencies,
            direct | source.via_domains | evidence.input_domains,
            source.automatic,
        )
        tasks.update((key, domain) for domain in direct | evidence.affected_domains)
    return items, tasks


def changes_since(before: Items, after: Items) -> dict[UUID, list[str]]:
    """逐项比较前后两版。用于重审时传入全量项，用于展示时仅比较双方可见的项。"""

    def automatic(items: Items) -> set[tuple[UUID, str | None]]:
        return {(k, v.body_digest) for k, v in items.items() if v.automatic}

    def new_types(items: Items) -> dict[UUID, str | None]:
        return {
            k: v.body_digest
            for k, v in items.items()
            if v.kind == "objectType" and v.difference == "created"
        }

    old, new = new_types(before), new_types(after)
    new_type_changes = {k for k in old.keys() | new.keys() if old.get(k) != new.get(k)}
    automatic_changed = automatic(before) != automatic(after)
    changed = before.keys() ^ after.keys()
    changed.update(
        key
        for key in before.keys() & after.keys()
        if before[key].body_digest != after[key].body_digest
        or before[key].kind != after[key].kind
        or before[key].domain_id != after[key].domain_id
    )
    differences: dict[UUID, list[str]] = {}
    for key, item in after.items():
        previous = before.get(key)
        if previous is None:
            differences[key] = ["added"]
            continue
        flags: list[str] = []
        if key in changed:
            flags.append("body")
        if item.effective_digest != previous.effective_digest:
            flags.append("effective")
        refs = item.dependencies | previous.dependencies
        if not new_type_changes.isdisjoint(refs):
            flags.append("newType")
        elif not changed.isdisjoint(refs) or previous.dependencies != item.dependencies:
            flags.append("dependencies")
        if automatic_changed:
            flags.append("automaticLinks")
        differences[key] = flags
    return differences


def unchanged_items(before: Items, after: Items) -> set[UUID]:
    """普通依赖或有效内容变化只提示。具体任务还要再核责任域与原处理人。"""
    return {
        key
        for key, flags in changes_since(before, after).items()
        if {"added", "body", "newType", "automaticLinks"}.isdisjoint(flags)
    }
