"""校验并保存行动使用的内部对象和关系编辑批次。"""

import sqlite3
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal

from pydantic import Field

from server.kernel.access.identity import AuthContext, Principal
from server.kernel.base import ServiceBase
from server.kernel.binding.binding_checks import foreign_key_end, target_binding
from server.kernel.binding.source_reader import RegisteredSourceReader
from server.kernel.ontology.models import StrictModel
from server.kernel.ontology.value_types import ValueContractError
from server.kernel.storage.clock import timestamp
from server.kernel.storage.edit_storage import (
    LIFECYCLE_EDIT_FORMAT,
    RELATION_EDIT_FORMAT,
    edit_storage_format,
    ensure_edit_storage,
    key_contract,
    patch_before_batch,
    primary_key_property,
    revert_associations,
    track_relation_touches,
)
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import (
    MAX_BYTES,
    canonical_json,
    fingerprint,
    identifier_property,
    normalize,
    normalize_identifier,
)
from server.kernel.storage.profile_store import current_documents, head_version
from server.kernel.storage.token_records import token_hash
from server.kernel.storage.values import typed_value

from .object_reader import ObjectReader, ObjectView
from .relation_edits import (
    AssociationTarget,
    EditAssociation,
    ForeignKeyTarget,
    RestoreAssociation,
    SetForeignKey,
    relation_contract,
)


class _EditTarget(StrictModel):
    objectType: str = Field(min_length=1, max_length=100)
    primaryKey: str | int
    expectedVersion: str = Field(pattern=r"^[0-9a-f]{64}$")


class PropertyPatch(_EditTarget):
    properties: dict[str, Any] = Field(min_length=1)


class RestorePropertyBatch(_EditTarget):
    operation: Literal["restorePropertyBatch"] = "restorePropertyBatch"
    batchId: int = Field(gt=0)


class CreateObject(_EditTarget):
    operation: Literal["create"] = "create"
    properties: dict[str, Any] = Field(default_factory=dict)


class DeleteObject(_EditTarget):
    operation: Literal["delete"] = "delete"


ObjectKey = str | int
ObjectIdentity = tuple[str, ObjectKey]
ObjectCommand = (
    PropertyPatch
    | RestorePropertyBatch
    | CreateObject
    | DeleteObject
    | SetForeignKey
    | EditAssociation
    | RestoreAssociation
)


def edit_request(edits: Sequence[ObjectCommand]) -> list[dict[str, Any]]:
    request: list[dict[str, Any]] = normalize(
        [edit.model_dump() for edit in edits], metadata_aliases=False
    )
    if len(canonical_json(request, metadata_aliases=False).encode("utf-8")) > MAX_BYTES:
        raise DomainError("CAPACITY_LIMIT", "编辑请求超过 2 MB")
    return request


@dataclass
class _ObjectWrite:
    definition: dict[str, Any]
    values: dict[str, Any]
    foreign_keys: dict[str, dict[str, Any]]
    state: str
    generation: int

    def check_required(self) -> None:
        if self.state != "created":
            return
        missing = [
            prop["apiName"]
            for prop in self.definition["properties"]
            if prop["required"]
            and not prop.get("derived")
            and prop["apiName"] != self.definition["primaryKey"]
            and prop["rid"] not in self.values
        ]
        if missing:
            raise DomainError("OBJECT_EDIT_REQUIRED", "新对象缺少必需属性：" + "、".join(missing))


@dataclass
class _PreparedBatch:
    readers: dict[tuple[str, str | None], ObjectReader]
    writes: dict[ObjectIdentity, _ObjectWrite]
    associations: dict[tuple[str, str, str, str], tuple[int, int, bool]]
    reversions: dict[tuple[str, str, str, str], int]
    touched_endpoints: set[ObjectIdentity]
    has_relations: bool


@dataclass(frozen=True)
class _Relation:
    read: ObjectReader
    link: dict[str, Any]
    binding: dict[str, Any]
    source: ObjectView
    target: ObjectView
    source_key: ObjectKey | None
    target_key: ObjectKey | None
    contract: str
    owner_end: Literal["source", "target"] | None

    def touched_endpoints(self) -> set[ObjectIdentity]:
        left, right = self.source.definition["rid"], self.target.definition["rid"]
        endpoints = {
            (rid, key)
            for rid, key in ((left, self.source_key), (right, self.target_key))
            if key is not None
        }
        if self.owner_end is not None:
            for old_left, old_right in self.read.pairs(self.link, self.binding):
                if self.owner_end == "source" and old_left == self.source_key:
                    endpoints.add((right, old_right))
                elif self.owner_end == "target" and old_right == self.target_key:
                    endpoints.add((left, old_left))
        return endpoints

    def version(self) -> str:
        left, right = self.source_key, self.target_key
        relation_head: int | str
        if self.owner_end is None:
            assert left is not None and right is not None
            edit = self.read.association_edits(self.link, self.binding).get((left, right))
            relation_head = edit.batch_id if edit else 0
        else:
            own_index = 0 if self.owner_end == "source" else 1
            owner = left if own_index == 0 else right
            other = self.target if own_index == 0 else self.source
            previous = next(
                (
                    pair[1 - own_index]
                    for pair in self.read.pairs(self.link, self.binding)
                    if pair[own_index] == owner
                ),
                None,
            )
            relation_head = self.read.object_version(other, previous) if previous is not None else 0
        return fingerprint(
            {
                "profile": self.read.context["profileId"],
                "link": self.link,
                "binding": self.binding,
                "sourceSnapshot": self.read.snapshot.version,
                "sourceVersion": self.read.object_version(self.source, left)
                if left is not None
                else None,
                "targetVersion": self.read.object_version(self.target, right)
                if right is not None
                else None,
                "sourceKey": left,
                "targetKey": right,
                "relationHead": relation_head,
            }
        )


class ObjectEditService(ServiceBase):
    """Apply object edits through an internal, authenticated transaction."""

    def _editor(
        self, db: sqlite3.Connection, ctx: AuthContext, operation: str = "actions:propose"
    ) -> Principal:
        principal = self._auth(db, ctx, operation)
        if (
            principal.role != "operator"
            or principal.source != "human"
            or "instances:read" not in principal.operations
        ):
            raise DomainError("OPERATION_FORBIDDEN", "对象编辑底座要求当前人类操作者身份", 403)
        return principal

    def _reader(
        self,
        db: sqlite3.Connection,
        principal: Principal,
        documents: dict[str, dict[str, Any]],
        name: str,
        side: str | None = None,
    ) -> ObjectReader:
        return ObjectReader(
            db,
            principal,
            documents,
            RegisteredSourceReader(self.store),
            clock=self.clock,
            profile_id=self.store.profile_id,
            name=name,
            relation_side=side,
            projection=[],
        )

    @staticmethod
    def _check_key(definition: dict[str, Any], key: ObjectKey) -> None:
        try:
            typed_value(key, primary_key_property(definition)["dataType"], nullable=False)
        except ValueError as exc:
            raise DomainError("OBJECT_EDIT_KEY_INVALID", "主键不符合对象类型") from exc
        if key == "":
            raise DomainError("OBJECT_EDIT_KEY_INVALID", "主键不能为空字符串")

    @classmethod
    def _target(
        cls, read: ObjectReader, key: ObjectKey, *, expect_absent: bool = False
    ) -> ObjectView:
        cls._check_key(read.object_type(read.name), key)
        view = read.view(read.name)
        exists = read.row_for_key(view, key) is not None
        if expect_absent and exists:
            raise DomainError("OBJECT_ALREADY_EXISTS", "同主键对象已存在", 409)
        if not expect_absent and not exists:
            raise DomainError("OBJECT_NOT_FOUND", "对象不存在", 404)
        return view

    def version(
        self,
        ctx: AuthContext,
        object_type: str,
        primary_key: str | int,
        *,
        expect_absent: bool = False,
    ) -> str:
        primary_key = normalize_identifier(primary_key)
        with self.store.transaction() as db:
            principal = self._editor(db, ctx)
            read = self._reader(db, principal, current_documents(db), object_type)
            view = self._target(read, primary_key, expect_absent=expect_absent)
            read.verify_snapshot()
            return read.object_version(view, primary_key)

    @staticmethod
    def _check_property_value(read: ObjectReader, prop: dict[str, Any], value: Any) -> None:
        try:
            read.inspector.value_contracts.check(value, prop)
        except ValueContractError as exc:
            raise DomainError(
                "OBJECT_EDIT_VALUE_INVALID", f"属性 {prop['apiName']}：{exc}"
            ) from exc
        except (ValueError, TypeError, OverflowError) as exc:
            raise DomainError(
                "OBJECT_EDIT_VALUE_INVALID", f"属性 {prop['apiName']} 的值不符合定义"
            ) from exc

    @classmethod
    def _property_values(
        cls,
        read: ObjectReader,
        obj: dict[str, Any],
        values: dict[str, Any],
    ) -> dict[str, Any]:
        fields = {p["apiName"]: p for p in obj["properties"]}
        foreign_keys = read.foreign_key_fields(read.name)
        result: dict[str, Any] = {}
        for name, value in values.items():
            prop = fields.get(name)
            if prop is None or name == obj["primaryKey"]:
                raise DomainError("OBJECT_EDIT_FIELD_INVALID", "属性不存在或为不可编辑的主键")
            if prop.get("derived"):
                raise DomainError("DERIVED_READ_ONLY", "派生属性在读取时计算，不可手工赋值")
            if name in foreign_keys:
                raise DomainError("OBJECT_EDIT_LINK_FIELD_UNSUPPORTED", "外键属性需经受控链接编辑")
            if identifier_property(name):
                value = normalize_identifier(value)
            cls._check_property_value(read, prop, value)
            result[prop["rid"]] = value
        return result

    @staticmethod
    def _object_write(read: ObjectReader, view: ObjectView, key: ObjectKey) -> _ObjectWrite:
        obj = view.definition
        patch = read.object_patches(obj).get(key)
        return (
            _ObjectWrite(
                obj, dict(patch.values), dict(patch.foreign_keys), patch.state, patch.generation
            )
            if patch
            else _ObjectWrite(obj, {}, {}, "source", 0)
        )

    def _prepare_edit(
        self, read: ObjectReader, view: ObjectView, item: dict[str, Any]
    ) -> _ObjectWrite:
        key = item["primaryKey"]
        write = self._object_write(read, view, key)
        operation = item.get("operation", "patch")
        if operation == "restorePropertyBatch":
            head = read.object_patches(view.definition).get(key)
            if head is None or head.batch_id != item["batchId"]:
                raise DomainError("ACTION_UNDO_LATER_EDIT", "对象已有后续编辑或主键契约已变化", 409)
            previous = patch_before_batch(
                read.db, view.definition, canonical_json(key, metadata_aliases=False), head.batch_id
            )
            # An absent previous override must follow future source values after compensation.
            write.values = previous.values if previous else {}
            write.foreign_keys = previous.foreign_keys if previous else {}
            write.state = previous.state if previous else "source"
            write.generation = previous.generation if previous else 0
            return write
        if operation == "delete":
            return _ObjectWrite(view.definition, {}, {}, "deleted", write.generation)
        values = self._property_values(read, view.definition, item["properties"])
        if operation == "create":
            self._check_property_value(read, primary_key_property(view.definition), key)
            generation = write.generation
            if edit_storage_format(read.db) in {LIFECYCLE_EDIT_FORMAT, RELATION_EDIT_FORMAT}:
                # Compensation may have restored an older generation. Never reuse an issued one.
                generation = read.db.execute(
                    "SELECT coalesce(max(generation),0) FROM object_property_edits "
                    "WHERE type_rid=? AND key_contract=? AND object_key=?",
                    (view.definition["rid"], key_contract(view.definition), canonical_json(key)),
                ).fetchone()[0]
            return _ObjectWrite(view.definition, values, {}, "created", generation + 1)
        write.values.update(values)
        for field in values:
            write.foreign_keys.pop(field, None)
        return write

    def _relation(
        self,
        db: sqlite3.Connection,
        principal: Principal,
        documents: dict[str, dict[str, Any]],
        readers: dict[tuple[str, str | None], ObjectReader],
        item: dict[str, Any],
    ) -> _Relation:
        link = next(
            (
                d
                for d in documents.values()
                if d["kind"] == "linkType" and d["apiName"] == item["linkType"]
            ),
            None,
        )
        if link is None:
            raise DomainError("RESOURCE_NOT_FOUND", "链接类型不存在", 404)
        if link.get("objectBacking"):
            raise DomainError("OBJECT_BACKED_READ_ONLY", "请修改中间对象", 409)
        binding = target_binding(documents, link["apiName"], "link")
        if binding is None:
            raise DomainError("LINK_TYPE_UNBOUND", "链接类型尚未挂接数据", 409)
        is_foreign = "ownerKey" in item
        mode = "foreignKey" if is_foreign else "associationTable"
        if binding.get("mode") != mode:
            raise DomainError("LINK_EDIT_MODE_INVALID", "链接基数与编辑方式不匹配", 409)
        end = foreign_key_end(link, binding["foreignKey"]) if is_foreign else None
        if is_foreign and end is None:
            raise DomainError("LINK_EDIT_MODE_INVALID", "请核对外键所在端和链接基数", 409)
        if not is_foreign and not link.get("editsEnabled", False):
            raise DomainError("LINK_EDITS_DISABLED", "链接类型尚未启用编辑", 409)
        name, side = link["source"], link["sourceToTarget"]["apiName"]
        identity = (name, side)
        if identity not in readers:
            readers[identity] = self._reader(db, principal, documents, name, side)
        read = readers[identity]
        if not any(candidate["rid"] == link["rid"] for candidate, _, _ in read.sides(name)):
            raise DomainError("RESOURCE_NOT_FOUND", "链接类型不存在", 404)
        read.binding_health(binding)
        source, target = read.view(name), read.view(link["target"])
        if end == "source":
            left, right = item["ownerKey"], item["targetKey"]
        elif end == "target":
            left, right = item["targetKey"], item["ownerKey"]
        else:
            left, right = item["sourceKey"], item["targetKey"]
        if left is not None:
            self._check_key(source.definition, left)
        if right is not None:
            self._check_key(target.definition, right)
        if end is not None:
            owner = source if end == "source" else target
            read.selected_fields(owner.definition, [binding["foreignKey"]["property"]])
            if not owner.definition.get("editsEnabled", False):
                raise DomainError("OBJECT_EDITS_DISABLED", "持有外键的对象类型尚未启用编辑", 409)
        contract = relation_contract(link, binding, source.definition, target.definition)
        return _Relation(read, link, binding, source, target, left, right, contract, end)

    def relation_version(
        self, ctx: AuthContext, target: ForeignKeyTarget | AssociationTarget
    ) -> str:
        """Read a precondition for a link command, including an eligible missing endpoint."""
        with self.store.transaction() as db:
            relation = self._relation(
                db,
                self._editor(db, ctx),
                current_documents(db),
                {},
                normalize(target.model_dump(), metadata_aliases=False),
            )
            version = relation.version()
            relation.read.verify_snapshot()
            return version

    @staticmethod
    def _effective_generation(
        read: ObjectReader,
        view: ObjectView,
        key: ObjectKey,
        writes: dict[ObjectIdentity, _ObjectWrite],
    ) -> int:
        pending = writes.get((view.definition["apiName"], key))
        if pending is not None and pending.state != "deleted":
            return pending.generation
        if pending is None and read.row_for_key(view, key) is not None:
            return read.generation(view.definition, key)
        raise DomainError("LINK_EDIT_ENDPOINT_MISSING", "链接端点在提交后的对象视图中不存在", 409)

    def _prepare_foreign_key(
        self,
        relation: _Relation,
        writes: dict[ObjectIdentity, _ObjectWrite],
        seen: set[tuple[str, ObjectKey, str]],
    ) -> None:
        owner, other, key, value = (
            (relation.source, relation.target, relation.source_key, relation.target_key)
            if relation.owner_end == "source"
            else (relation.target, relation.source, relation.target_key, relation.source_key)
        )
        assert key is not None
        field = relation.binding["foreignKey"]["property"]
        prop = next(p for p in owner.definition["properties"] if p["apiName"] == field)
        if field == owner.definition["primaryKey"] or (value is None and prop["required"]):
            raise DomainError("OBJECT_EDIT_VALUE_INVALID", "不能修改主键或清空必需外键")
        self._check_property_value(relation.read, prop, value)
        for binding in relation.read.inspector.bindings.values():
            if (
                binding["rid"] != relation.binding["rid"]
                and binding.get("enabled")
                and binding.get("foreignKey") == relation.binding["foreignKey"]
            ):
                raise DomainError(
                    "LINK_EDIT_MODE_INVALID", "外键同时挂接多个链接，不能单独改挂", 409
                )
        name = owner.definition["apiName"]
        identity = (name, key, prop["rid"])
        if identity in seen:
            raise DomainError("LINK_EDIT_DUPLICATE", "同一批次只能修改同一个外键一次")
        seen.add(identity)
        self._effective_generation(relation.read, owner, key, writes)
        target_generation = (
            self._effective_generation(relation.read, other, value, writes)
            if value is not None
            else None
        )
        write = writes.get((name, key))
        if write is None:
            write = self._object_write(relation.read, owner, key)
            writes[(name, key)] = write
        write.values[prop["rid"]] = value
        write.foreign_keys[prop["rid"]] = {
            "contract": relation.contract,
            "targetGeneration": target_generation,
        }

    def _prepare_association(
        self, relation: _Relation, present: bool, writes: dict[ObjectIdentity, _ObjectWrite]
    ) -> tuple[str, str, str, str, int, int, bool]:
        left, right = relation.source_key, relation.target_key
        assert left is not None and right is not None
        exists = (left, right) in relation.read.pairs(relation.link, relation.binding)
        if present:
            source_generation = self._effective_generation(
                relation.read, relation.source, left, writes
            )
            target_generation = self._effective_generation(
                relation.read, relation.target, right, writes
            )
            if exists:
                raise DomainError("LINK_EDIT_ALREADY_EXISTS", "链接已经存在", 409)
        else:
            if not exists:
                raise DomainError("LINK_EDIT_NOT_FOUND", "当前关系中没有该链接", 409)
            source_generation = relation.read.generation(relation.source.definition, left)
            target_generation = relation.read.generation(relation.target.definition, right)
        return (
            relation.link["rid"],
            relation.contract,
            canonical_json(left, metadata_aliases=False),
            canonical_json(right, metadata_aliases=False),
            source_generation,
            target_generation,
            present,
        )

    def prepare(
        self,
        db: sqlite3.Connection,
        principal: Principal,
        documents: dict[str, dict[str, Any]],
        request: list[dict[str, Any]],
        readers: dict[tuple[str, str | None], ObjectReader] | None = None,
    ) -> _PreparedBatch:
        """Build the effective batch in memory against one database transaction."""
        if readers is None:
            readers = {}
        writes: dict[ObjectIdentity, _ObjectWrite] = {}
        relation_items = []
        for item in request:
            if "linkType" in item:
                relation_items.append(item)
                continue
            name, key = item["objectType"], item["primaryKey"]
            if (name, key) in writes:
                raise DomainError("OBJECT_EDIT_DUPLICATE", "同一批次只能提交一次普通对象编辑")
            if (name, None) not in readers:
                readers[(name, None)] = self._reader(db, principal, documents, name)
            read = readers[(name, None)]
            if not read.object_type(name).get("editsEnabled", False):
                raise DomainError("OBJECT_EDITS_DISABLED", "对象类型尚未启用编辑", 409)
            if item.get("operation") == "restorePropertyBatch":
                self._check_key(read.object_type(name), key)
                view = read.view(name)
            else:
                view = self._target(read, key, expect_absent=item.get("operation") == "create")
            if read.object_version(view, key) != item["expectedVersion"]:
                raise DomainError("OBJECT_EDIT_STALE", "对象已变化，请重新读取后编辑", 409)
            writes[(name, key)] = self._prepare_edit(read, view, item)
        foreign_keys: set[tuple[str, ObjectKey, str]] = set()
        associations: dict[tuple[str, str, str, str], tuple[int, int, bool]] = {}
        reversions: dict[tuple[str, str, str, str], int] = {}
        touched_endpoints: set[ObjectIdentity] = set()
        for item in relation_items:
            relation = self._relation(db, principal, documents, readers, item)
            if relation.version() != item["expectedVersion"]:
                raise DomainError("LINK_EDIT_STALE", "端点或关系已变化，请重新读取后编辑", 409)
            touched_endpoints.update(relation.touched_endpoints())
            if relation.owner_end is not None:
                self._prepare_foreign_key(relation, writes, foreign_keys)
            elif item["operation"] == "restoreAssociation":
                left_key, right_key = item["sourceKey"], item["targetKey"]
                head = relation.read.association_edits(relation.link, relation.binding).get(
                    (left_key, right_key)
                )
                if head is None or head.batch_id != item["batchId"]:
                    raise DomainError("ACTION_UNDO_LATER_EDIT", "链接已有后续编辑或契约已变化", 409)
                identity = (
                    relation.link["rid"],
                    relation.contract,
                    canonical_json(left_key),
                    canonical_json(right_key),
                )
                if identity in associations or identity in reversions:
                    raise DomainError("LINK_EDIT_DUPLICATE", "同一批次只能编辑同一键对一次")
                reversions[identity] = head.batch_id
            else:
                link, contract, left, right, source_generation, target_generation, present = (
                    self._prepare_association(relation, item["operation"] == "addLink", writes)
                )
                identity = (link, contract, left, right)
                if identity in associations or identity in reversions:
                    raise DomainError("LINK_EDIT_DUPLICATE", "同一批次只能编辑同一键对一次")
                associations[identity] = (source_generation, target_generation, present)
        for write in writes.values():
            write.check_required()

        return _PreparedBatch(
            readers, writes, associations, reversions, touched_endpoints, bool(relation_items)
        )

    def apply_patches(
        self, ctx: AuthContext, patches: list[PropertyPatch], *, idempotency_key: str
    ) -> dict[str, int]:
        return self.apply_edits(ctx, patches, idempotency_key=idempotency_key)

    def apply_edits(
        self,
        ctx: AuthContext,
        edits: Sequence[ObjectCommand],
        *,
        idempotency_key: str,
        required_operation: Literal[
            "actions:propose", "actions:execute", "actions:undo"
        ] = "actions:propose",
    ) -> dict[str, int]:
        with self.store.transaction() as db:
            principal = self._editor(db, ctx, required_operation)
            if (not edits and required_operation == "actions:propose") or not (
                1 <= len(idempotency_key) <= 200
            ):
                raise DomainError("SCHEMA_INVALID", "需要非空编辑批次及长度在 1–200 的幂等键")
            request = edit_request(edits)
            request_hash = fingerprint(request, metadata_aliases=False)
            key_hash = token_hash(idempotency_key)
            previous = None
            if edit_storage_format(db) is not None:
                previous = db.execute(
                    "SELECT batch_id, request_hash FROM object_edit_batches "
                    "WHERE token_id=? AND key_hash=?",
                    (principal.token_id, key_hash),
                ).fetchone()
            if previous is not None:
                if previous["request_hash"] != request_hash:
                    raise DomainError("IDEMPOTENCY_CONFLICT", "此幂等键已用于另一份编辑请求", 409)
                return {"batchId": previous["batch_id"], "count": len(edits)}

            prepared = self.prepare(db, principal, current_documents(db), request)
            storage_format = ensure_edit_storage(db, relations=prepared.has_relations)
            cursor = db.execute(
                "INSERT INTO object_edit_batches(token_id, actor_id, key_hash, request_hash, "
                "created_at) VALUES (?, ?, ?, ?, ?)",
                (
                    principal.token_id,
                    principal.actor_id,
                    key_hash,
                    request_hash,
                    timestamp(self.clock),
                ),
            )
            batch_id = cursor.lastrowid
            assert batch_id is not None
            if prepared.touched_endpoints:
                track_relation_touches(db)
                db.executemany(
                    "INSERT INTO object_relation_touches VALUES (?,?,?)",
                    (
                        (rid, canonical_json(key), batch_id)
                        for rid, key in prepared.touched_endpoints
                    ),
                )
            for (_, key), write in prepared.writes.items():
                values = (
                    write.definition["rid"],
                    key_contract(write.definition),
                    canonical_json(key, metadata_aliases=False),
                    batch_id,
                    canonical_json(write.values, metadata_aliases=False, preserve_text=True),
                    write.state,
                    write.generation,
                )
                if storage_format == RELATION_EDIT_FORMAT:
                    db.execute(
                        "INSERT INTO object_property_edits "
                        "(type_rid,key_contract,object_key,batch_id,patch_json,"
                        "state,generation,foreign_keys_json) "
                        "VALUES (?,?,?,?,?,?,?,?)",
                        (*values, canonical_json(write.foreign_keys, metadata_aliases=False)),
                    )
                else:
                    db.execute(
                        "INSERT INTO object_property_edits "
                        "(type_rid,key_contract,object_key,batch_id,patch_json,state,generation) "
                        "VALUES (?,?,?,?,?,?,?)",
                        values,
                    )
                if self._fault_injector:
                    self._fault_injector("after_object_patch")
            for identity, effect in prepared.associations.items():
                db.execute(
                    "INSERT INTO object_relation_edits "
                    "(link_rid,link_contract,source_key,target_key,source_generation,"
                    "target_generation,present,batch_id) "
                    "VALUES (?,?,?,?,?,?,?,?)",
                    (*identity, *effect, batch_id),
                )
                if self._fault_injector:
                    self._fault_injector("after_link_edit")
            if prepared.reversions:
                revert_associations(db, prepared.reversions, batch_id)

            self._audit(
                db,
                ctx,
                principal,
                "objectEdits",
                str(batch_id),
                digest=request_hash,
                version=head_version(db),
            )
            for read in prepared.readers.values():
                read.verify_snapshot()
            self._editor(db, ctx, required_operation)
            return {"batchId": batch_id, "count": len(edits)}
