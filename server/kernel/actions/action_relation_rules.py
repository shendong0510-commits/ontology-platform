"""将行动里的关系规则转换为对象编辑命令。"""

from __future__ import annotations

import sqlite3
from typing import TYPE_CHECKING, Any, Literal

from server.kernel.ontology.models import StrictModel
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import canonical_json

from .action_inputs import Doc, Docs, Name, TypeName, invalid

if TYPE_CHECKING:
    from server.kernel.access.identity import Principal
    from server.kernel.objects.object_edits import ObjectIdentity, _Relation
    from server.kernel.objects.object_reader import ObjectReader
    from server.kernel.objects.relation_edits import (
        EditAssociation,
        RestoreAssociation,
        SetForeignKey,
    )
    from server.kernel.service import OntologyService


RELATION_RULES = frozenset({"addLink", "removeLink", "setForeignKey"})


class _AssociationRule(StrictModel):
    kind: Literal["addLink", "removeLink"]
    linkType: TypeName
    sourceParameter: Name
    targetParameter: Name


class _ForeignKeyRule(StrictModel):
    kind: Literal["setForeignKey"]
    linkType: TypeName
    ownerParameter: Name
    targetParameter: Name | None


def relation_shape(rule: Doc) -> None:
    if rule["kind"] == "setForeignKey":
        _ForeignKeyRule.model_validate(rule)
    else:
        _AssociationRule.model_validate(rule)


def validate_relation_rule(rule: Doc, path: str, params: Docs, by_name: Docs) -> None:
    link = by_name.get(rule["linkType"])
    if not link or link["kind"] != "linkType":
        invalid("ACTION_REFERENCE_INVALID", path + "/linkType", "链接类型不存在")
    if link.get("objectBacking"):
        invalid("OBJECT_BACKED_READ_ONLY", path + "/linkType", "请修改中间对象")
    forward, reverse = (link[d]["cardinality"] for d in ("sourceToTarget", "targetToSource"))
    fields = [("sourceParameter", link["source"]), ("targetParameter", link["target"])]
    if rule["kind"] == "setForeignKey":
        if forward == reverse == "MANY":
            invalid("ACTION_RULE_INVALID", path + "/linkType", "外键须指向单个对象")
        owner, other = ("source", "target") if forward == "ONE" else ("target", "source")
        if forward == reverse == "ONE":
            binding = next(
                (
                    d
                    for d in by_name.values()
                    if d["kind"] == "binding" and d["target"] == link["apiName"] and d["enabled"]
                ),
                None,
            )
            owner_type = (
                binding["foreignKey"]["objectType"]
                if binding and binding.get("foreignKey")
                else params.get(rule["ownerParameter"], {}).get("dataType", {}).get("objectType")
            )
            if owner_type == link["target"]:
                owner, other = "target", "source"
        fields = [("ownerParameter", link[owner]), ("targetParameter", link[other])]
    elif (forward, reverse) != ("MANY", "MANY"):
        invalid("ACTION_RULE_INVALID", path + "/linkType", "增删链接规则需要 M:N 链接类型")
    for field, type_name in fields:
        nullable = rule["kind"] == "setForeignKey" and field == "targetParameter"
        if nullable and rule[field] is None:
            continue
        param = params.get(rule[field], {})
        dt = param.get("dataType", {})
        if dt.get("base") != "objectRef" or dt.get("objectType") != type_name:
            invalid("ACTION_REFERENCE_INVALID", path + "/" + field, f"须引用 {type_name} 对象参数")
        if rule["kind"] == "removeLink" and not param["required"]:
            invalid("ACTION_RULE_INVALID", path + "/" + field, "此端点需要必填对象参数")


def _target(rule: Doc, values: Doc) -> Doc:
    ref = values.get(rule["targetParameter"])
    keys = {"linkType": rule["linkType"], "targetKey": ref["primaryKey"] if ref else None}
    if rule["kind"] == "setForeignKey":
        keys["ownerKey"] = values[rule["ownerParameter"]]["primaryKey"]
    else:
        keys["sourceKey"] = values[rule["sourceParameter"]]["primaryKey"]
    return keys


def _pair(relation: _Relation, left: str | int | None, right: str | int | None) -> Doc | None:
    if left is None or right is None:
        return None
    return {
        "source": {"objectType": relation.link["source"], "primaryKey": left},
        "target": {"objectType": relation.link["target"], "primaryKey": right},
    }


def _observed(relation: _Relation) -> Doc | None:
    pairs = relation.read.pairs(relation.link, relation.binding)
    for left, right in pairs:
        if (relation.owner_end == "source" or right == relation.target_key) and (
            relation.owner_end == "target" or left == relation.source_key
        ):
            return _pair(relation, left, right)
    return None


class _RelationReads:
    def __init__(
        self, service: OntologyService, db: sqlite3.Connection, actor: Principal, documents: Docs
    ) -> None:
        from server.kernel.objects.object_edits import ObjectEditService

        self.editor = ObjectEditService(service.store, entry=service.entry, initialize_schema=False)
        self.db, self.actor, self.documents = db, actor, documents
        self.readers: dict[tuple[str, str | None], ObjectReader] = {}

    def read(self, command: Doc, *, contract: str | None = None) -> _Relation:
        relation = self.editor._relation(self.db, self.actor, self.documents, self.readers, command)
        if contract is not None and relation.contract != contract:
            raise DomainError("ACTION_UNDO_TARGET_CHANGED", "执行时的链接契约已改变", 409)
        return relation

    def verify(self, snapshots: list[ObjectReader] | None = None) -> None:
        for reader in self.readers.values():
            reader.verify_snapshot()
        if snapshots is not None:
            snapshots.extend(self.readers.values())


def relation_changes(
    service: OntologyService,
    db: sqlite3.Connection,
    actor: Principal,
    documents: Docs,
    action: Doc,
    values: Doc,
    snapshots: list[ObjectReader],
    skipped: list[Doc],
) -> list[Doc]:
    reads = _RelationReads(service, db, actor, documents)
    changes = []
    for i, rule in enumerate(action["rules"]):
        kind = rule["kind"]
        if kind not in RELATION_RULES:
            continue
        missing = [
            name
            for key, name in rule.items()
            if key.endswith("Parameter") and name is not None and values[name] is None
        ]
        if missing and kind in {"setForeignKey", "addLink"}:
            skipped.append(
                {"index": i, "kind": kind, "parameters": missing, "reason": "可选对象为空"}
            )
            continue
        target = _target(rule, values)
        rel = reads.read(target)
        change = {
            "kind": kind,
            "linkType": rule["linkType"],
            "before": _observed(rel),
            "after": None if kind == "removeLink" else _pair(rel, rel.source_key, rel.target_key),
            "command": {**target, "operation": kind, "expectedVersion": rel.version()},
            "contract": rel.contract,
        }
        if kind == "setForeignKey":
            change["owner"] = values[rule["ownerParameter"]]
        changes.append(change)
    reads.verify(snapshots)
    return changes


def relation_command(change: Doc) -> EditAssociation | SetForeignKey:
    from server.kernel.objects.relation_edits import EditAssociation, SetForeignKey

    if change["kind"] == "setForeignKey":
        return SetForeignKey.model_validate(change["command"])
    return EditAssociation.model_validate(change["command"])


def relation_compensation(
    service: OntologyService,
    db: sqlite3.Connection,
    actor: Principal,
    documents: Docs,
    execution: Doc,
) -> tuple[set[ObjectIdentity], list[RestoreAssociation]]:
    from server.kernel.objects.relation_edits import RestoreAssociation

    reads = _RelationReads(service, db, actor, documents)
    owners: set[ObjectIdentity] = set()
    commands = []
    for change in execution["changes"]:
        if change.get("kind") not in RELATION_RULES:
            continue
        cmd = change["command"]
        rel = reads.read(cmd, contract=change["contract"])
        if change["kind"] == "setForeignKey":
            owners.add((change["owner"]["objectType"], cmd["ownerKey"]))
        else:
            commands.append(
                RestoreAssociation(
                    linkType=cmd["linkType"],
                    sourceKey=cmd["sourceKey"],
                    targetKey=cmd["targetKey"],
                    expectedVersion=rel.version(),
                    batchId=execution["batchId"],
                )
            )
    reads.verify()
    return owners, commands


def relation_observations(
    service: OntologyService,
    db: sqlite3.Connection,
    actor: Principal,
    documents: Docs,
    changes: list[Doc],
) -> list[Doc | None]:
    reads = _RelationReads(service, db, actor, documents)
    pairs = [_observed(reads.read(c["command"], contract=c["contract"])) for c in changes]
    reads.verify()
    return pairs


def touch_restored_foreign_keys(
    db: sqlite3.Connection,
    documents: Docs,
    batch_id: int,
    changes: list[Doc],
    before: list[Any],
    after: list[Any],
) -> None:
    # Restoring an inherited FK may uncover a newer source value than the original preview.
    type_rids = {d["apiName"]: d["rid"] for d in documents.values() if d["kind"] == "objectType"}
    endpoints = set()
    for change, old, new in zip(changes, before, after, strict=True):
        if change.get("kind") != "setForeignKey":
            continue
        for pair in (old, new):
            if pair is not None:
                for ref in (pair["source"], pair["target"]):
                    endpoints.add(
                        (type_rids[ref["objectType"]], canonical_json(ref["primaryKey"]), batch_id)
                    )
    if endpoints:
        db.executemany(
            "INSERT INTO object_relation_touches VALUES (?,?,?) ON CONFLICT DO NOTHING", endpoints
        )
