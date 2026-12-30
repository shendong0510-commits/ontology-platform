"""送审和发布锁内共同核对移除、生命周期与已有行动写入的约束。"""

from datetime import date
from typing import Protocol

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..access import api as access
from ..ontology import api as ontology


class ActionDataSummary(Protocol):
    async def __call__(
        self, tx: AsyncConnection, ids: set[str], *, edited_types_after: int | None = None
    ) -> dict[str, int]: ...


def _lifecycle(old: Data, live: Data | None, owner: Data, deadlines: list[date]) -> None:
    source = old if "status" in old else owner
    if source["status"] == "trial":
        return
    if live is None:
        if source["status"] == "deprecated":
            deadlines.append(date.fromisoformat(source["deprecation"]["deadline"]))
            return
        raise DomainError("publication_blocked", "正式定义须先停用并到期才能移除。", step="removal")
    if live.get("status") == "trial" and source["status"] == "active":
        raise DomainError("publication_blocked", "正式定义不能退回试用。", step="removal")
    if old.get("apiName") != live.get("apiName") or any(
        end.get("apiName") != live["ends"][side].get("apiName")
        for side, end in old.get("ends", {}).items()
    ):
        raise DomainError("publication_blocked", "正式定义的 API 名不能更改。", step="removal")


def _action_binding_changed(old: Data, live: Data | None) -> bool:
    """只比较已存在的标识。新增字段没有旧值，名称和必填性变化也不改变值的归属。"""
    was_action = old.get("source", {}).get("kind") == "action"
    is_action = (live or {}).get("source", {}).get("kind") == "action"
    return bool(was_action != is_action)


def _key_binding(doc: Data) -> tuple[object, ...] | None:
    source = doc.get("source", {})
    if source.get("kind") != "table":
        return None
    main = source.get("main", {})
    for prop in doc.get("properties", []):
        if prop["stableId"] == doc.get("primaryKey"):
            col = prop.get("source", {})
            if col.get("kind") == "column" and main.get("tableId"):
                return main["tableId"], main.get("tableUuid"), ontology.column_identity(col)
    return None


def rebound_types(before: ontology.DefinitionGraph, after: ontology.DefinitionGraph) -> list[str]:
    """同一主键只换物理来源时对照旧写入。按列身份识别原列改名。"""
    changed = []
    for key, old in before.documents.items():
        new = after.documents.get(key)
        if old["kind"] != "objectType" or not new or old == new:
            continue
        prior, target = _key_binding(old), _key_binding(new)
        if prior and target and prior != target:
            changed.append(key)
    return sorted(changed)


def _object_shape(old: Data, new: Data) -> None:
    if _action_binding_changed(old, new):
        raise DomainError("publication_blocked", "数仓与行动供数不能直接互换。", step="actions")
    previous = {p["stableId"]: p for p in old.get("properties", [])}
    props = {p["stableId"]: p for p in new.get("properties", [])}
    primary = old.get("primaryKey")
    if primary != new.get("primaryKey") or any(
        previous[k].get("baseType") != props[k].get("baseType")
        for k in previous.keys() & props.keys()
    ):
        raise DomainError("publication_blocked", "更换主键或属性类型请新建定义。", step="actions")


async def check_structure(
    conn: AsyncConnection,
    before: ontology.DefinitionGraph,
    after: ontology.DefinitionGraph,
    action_data: ActionDataSummary | None = None,
) -> None:
    """只核对会改变已有写入归属的稳定标识。在发布锁内重读，不沿用送审时的数据概况。"""
    history: set[str] = set()
    deadlines: list[date] = []
    for doc in after.documents.values():
        for item in (doc, *doc.get("properties", [])):
            if not ontology.valid_replacement(item, after):
                raise DomainError(
                    "publication_blocked", "请重新选择可用的同类替代项。", step="dependencies"
                )
        if (
            doc["kind"] == "linkType"
            and doc["status"] != "deprecated"
            and any(
                after.documents.get(doc[end], {}).get("status") == "deprecated"
                for end in ("from", "to")
            )
        ):
            raise DomainError(
                "publication_blocked", "链接的一端已停用，请一同停用链接。", step="dependencies"
            )
    for key, old in before.documents.items():
        new = after.documents.get(key, {})
        if old == new:
            continue
        _lifecycle(old, new or None, old, deadlines)
        if old["kind"] == "actionType" and not new:
            history.add(key)
        if old["kind"] == "objectType":
            if new:
                _object_shape(old, new)
            else:
                history.add(key)
        props = {p["stableId"]: p for p in new.get("properties", [])}
        for part in old.get("properties", []):
            live = props.get(part["stableId"])
            _lifecycle(part, live, old, deadlines)
            if live is None or _action_binding_changed(part, live):
                history.add(part["stableId"])
    if deadlines:
        zone = await access.business_timezone(conn) or "UTC"
        today = await conn.scalar(
            text("SELECT (clock_timestamp() AT TIME ZONE :zone)::date"), {"zone": zone}
        )
        if max(deadlines) >= today:
            raise DomainError(
                "publication_blocked", "停用期限尚未结束，请在到期日之后移除。", step="removal"
            )
    if history and (not action_data or await action_data(conn, history)):
        raise DomainError(
            "publication_blocked", "请保留已有行动写入的定义、属性和对象键。", step="actions"
        )
