"""根据当前对象、关系和授权快照计算行动预览。"""

import sqlite3
from typing import Any
from uuid import uuid4

from server.kernel.access.identity import Principal
from server.kernel.binding.source_reader import RegisteredSourceReader
from server.kernel.objects.object_edits import ObjectEditService, edit_request
from server.kernel.objects.object_reader import ObjectReader
from server.kernel.service import OntologyService
from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import fingerprint
from server.kernel.storage.profile_store import current_documents

from .action_commands import action_commands
from .action_definitions import (
    action_assignments,
    action_object_fields,
    action_value,
    action_visible,
    bind_action_parameters,
    evaluate_submission_criteria,
)
from .action_function_rules import evaluate_function_rule
from .action_inputs import Doc
from .action_relation_rules import relation_changes
from .action_snapshot import action_review_snapshot

PROPERTY_RULE_VERSION = "modify-object.v1"
EDIT_RULE_VERSION = "object-link-rules.v1"


def criteria_changed(criteria: list[Doc]) -> DomainError:
    return DomainError(
        "ACTION_CRITERIA_CHANGED",
        "提交时未满足行动提交条件",
        409,
        details=[criterion for criterion in criteria if not criterion["passed"]],
    )


def object_state(read: ObjectReader, key: str | int, row: Doc) -> Doc:
    obj = read.object_type(read.name)
    fields = read.selected_fields(obj, None)
    return {
        "generation": read.generation(obj, key),
        "properties": {k: v for k, v in row.items() if k in fields},
    }


def preview_action(
    service: OntologyService,
    db: sqlite3.Connection,
    actor: Principal,
    name: str,
    supplied: dict[str, Any],
    *,
    snapshots: list[ObjectReader] | None = None,
    include_definition_snapshot: bool = True,
    bound_submission: Doc | None = None,
    require_criteria: bool = False,
) -> dict[str, Any]:
    if "instances:read" not in actor.operations:
        raise DomainError("OPERATION_FORBIDDEN", "预览目标需要对象读取权限", 403)
    documents = current_documents(db)
    action = next(
        (d for d in documents.values() if d["kind"] == "actionType" and d["apiName"] == name), None
    )
    if action is None or not action_visible(action, actor.scope):
        raise DomainError("ACTION_TYPE_NOT_FOUND", "行动类型不存在", 404)
    supplied = dict(supplied)
    timed = any(
        expr.get("context") in ("submittedAt", "actorId")
        for rule in action["rules"]
        for expr in rule.get("set", {}).values()
    ) or any(
        cond[side].get("context") == "submittedAt"
        for cond in action["submissionCriteria"]["all"]
        for side in ("left", "right")
    )
    generated = {
        r["targetParameter"]: r["generatedPrimaryKey"]["prefix"]
        for r in action["rules"]
        if r.get("generatedPrimaryKey")
    }
    submission: Doc = {}
    if timed or generated:
        submission = bound_submission or {
            "actorId": actor.actor_id,
            "submittedAt": timestamp(service.clock)[:23] + "Z",
        }
    param_types = {p["apiName"]: p["dataType"] for p in action["parameters"]}
    for target, prefix in generated.items():
        if bound_submission is None:
            if target in supplied:
                raise DomainError("ACTION_PARAMETER_INVALID", "平台生成的主键不可传入")
            supplied[target] = {
                "objectType": param_types[target]["objectType"],
                "primaryKey": prefix + uuid4().hex,
            }
    values = bind_action_parameters(action, supplied, documents)
    fields = action_object_fields(action)
    fields_by_type: dict[str, set[str]] = {}
    for param in action["parameters"]:
        if param["apiName"] in fields:
            fields_by_type.setdefault(param["dataType"]["objectType"], set()).update(
                fields[param["apiName"]]
            )
    new_refs = (
        values[r["targetParameter"]] for r in action["rules"] if r["kind"] == "createObject"
    )
    creating = {(ref["objectType"], ref["primaryKey"]) for ref in new_refs}
    readers: dict[str, ObjectReader] = {}
    criteria_readers: dict[str, ObjectReader] = {}
    rows: dict[str, dict[str, Any]] = {}
    refs = []
    for param in action["parameters"]:
        key, data_type = param["apiName"], param["dataType"]
        if data_type["base"] != "objectRef" or values.get(key) is None:
            continue
        name, pk = data_type["objectType"], values[key]["primaryKey"]
        if name not in readers:
            readers[name] = ObjectReader(
                db,
                actor,
                documents,
                RegisteredSourceReader(service.store),
                clock=service.clock,
                profile_id=service.store.profile_id,
                name=name,
                projection=[],
            )
        read = readers[name]
        row: Doc
        if (name, pk) in creating:
            obj = ObjectEditService._target(read, pk, expect_absent=True).definition
            row = {}
        else:
            obj, row = read.one(name, str(pk))
            if read.derived.fields[name].keys() & fields.get(key, set()):
                if name not in criteria_readers:
                    criteria_readers[name] = ObjectReader(
                        db,
                        actor,
                        documents,
                        RegisteredSourceReader(service.store),
                        clock=service.clock,
                        profile_id=service.store.profile_id,
                        name=name,
                        projection=sorted(fields_by_type[name]),
                    )
                criteria_read = criteria_readers[name]
                _, source_row = criteria_read.one(name, str(pk))
                row = criteria_read.derived.logical_row(name, source_row)
        read.selected_fields(obj, list(fields.get(key, ())))
        rows[key] = row
        view = read.view(name)
        refs.append(
            {
                "parameter": key,
                "objectType": name,
                "primaryKey": pk,
                "objectVersion": read.object_version(view, pk),
                "sourceState": read.output_state(view),
                "asOf": read.context["asOf"],
                "observedAt": read.context["observedAt"],
            }
        )

    as_ofs = {ref["asOf"] for ref in refs}
    as_of = as_ofs.pop() if len(as_ofs) == 1 else None
    criteria = evaluate_submission_criteria(
        action, values, rows, actor, as_of, documents, submission
    )
    submittable = all(c["passed"] for c in criteria)
    if require_criteria and not submittable:
        raise criteria_changed(criteria)
    changes: list[Doc] = []
    assigned = set()
    assignments = action_assignments(action, values, rows, submission, documents)
    snapshot_reads = list(criteria_readers.values())
    function = None
    rule = action["rules"][0]
    if rule["kind"] == "function":
        function_read, assignment, function = evaluate_function_rule(
            service, db, actor, rule, values, documents
        )
        snapshot_reads.append(function_read)
        assignments.append(assignment)
    for target, prop, value in assignments:
        ref = values[target]
        read = readers[ref["objectType"]]
        if not read.object_type(read.name).get("editsEnabled"):
            raise DomainError("OBJECT_EDITS_DISABLED", "目标对象类型尚未启用编辑", 409)
        if prop in read.foreign_key_fields(read.name):
            raise DomainError("OBJECT_EDIT_LINK_FIELD_UNSUPPORTED", "外键属性需经受控链接编辑")
        identity = (read.name, ref["primaryKey"], prop)
        if identity in assigned:
            raise DomainError("ACTION_ASSIGNMENT_CONFLICT", "多个规则给同一对象的同一属性赋值")
        assigned.add(identity)
        changes.append(
            {
                "targetParameter": target,
                "objectType": read.name,
                "primaryKey": ref["primaryKey"],
                "property": prop,
                "before": rows[target].get(prop),
                "after": value,
            }
        )
    for rule in action["rules"]:
        kind = rule["kind"]
        if kind not in {"createObject", "deleteObject"}:
            continue
        target = rule["targetParameter"]
        ref = values[target]
        read = readers[ref["objectType"]]
        change = {"kind": kind, "targetParameter": target, **ref, "before": None, "after": None}
        if kind == "createObject":
            change["set"] = {
                name: action_value(expr, values, rows, submission)
                for name, expr in rule.get("set", {}).items()
            }
        else:
            change["before"] = object_state(read, ref["primaryKey"], rows[target])
        changes.append(change)
    skipped: list[Doc] = []
    changes.extend(
        relation_changes(service, db, actor, documents, action, values, snapshot_reads, skipped)
    )
    editor = ObjectEditService(service.store, entry=service.entry, initialize_schema=False)
    batch = editor.prepare(
        db,
        actor,
        documents,
        edit_request(action_commands(refs, changes)),
        readers={(name, None): reader for name, reader in readers.items()},
    )
    snapshot_reads.extend(batch.readers.values())
    for change in changes:
        if change.get("kind") != "createObject":
            continue
        name, pk = change["objectType"], change["primaryKey"]
        write = batch.writes[name, pk]
        obj = write.definition
        fields_visible = readers[name].selected_fields(obj, None)
        props = {
            p["apiName"]: write.values.get(p["rid"])
            for p in obj["properties"]
            if p["apiName"] in fields_visible and not p.get("derived")
        }
        if obj["primaryKey"] in fields_visible:
            props[obj["primaryKey"]] = pk
        change["after"] = {"generation": write.generation, "properties": props}
    for read in snapshot_reads:
        read.verify_snapshot()
    if snapshots is not None:
        snapshots.extend(dict.fromkeys([*readers.values(), *snapshot_reads]))

    version = PROPERTY_RULE_VERSION
    if function is not None:
        version = function["implementation"]["implementationVersion"]
    elif any(r["kind"] != "modifyObject" for r in action["rules"]):
        version = EDIT_RULE_VERSION
    copied = [
        {
            "parameter": ref["parameter"],
            "property": ref["property"],
            "value": rows.get(ref["parameter"], {}).get(ref["property"]),
        }
        for r in action["rules"]
        for expr in r.get("set", {}).values()
        if (ref := expr.get("objectProperty"))
    ]
    evidence = {
        **({"propertyInputs": copied} if copied else {}),
        "actionType": action["apiName"],
        "actionRid": action["rid"],
        "definitionVersion": action["version"],
        "implementationVersion": version,
        "parameters": values,
        **({"submissionContext": submission} if submission else {}),
        **({"skippedRules": skipped} if skipped else {}),
        "criteria": criteria,
        "submittable": submittable,
        "changes": changes,
        **({"function": function} if function is not None else {}),
    }
    binding: Doc = {
        "definitionHash": fingerprint(action),
        "tokenId": actor.token_id,
        "actorId": actor.actor_id,
        **(
            {
                "derivedCriteria": {
                    name: read.context["dependencyFingerprint"]
                    for name, read in criteria_readers.items()
                }
            }
            if criteria_readers
            else {}
        ),
        "objects": [
            {k: ref[k] for k in ("parameter", "objectType", "primaryKey", "objectVersion")}
            for ref in refs
        ],
    }
    plan_digest = fingerprint({**evidence, **binding}, metadata_aliases=False)
    digest = plan_digest
    if submission:
        # The supplied digest keeps the stable inputs and source versions. The separate full
        # fingerprint verifies the stored plan and uses the encoding of existing approvals.
        clock_sensitive = {"submissionContext", "criteria", "submittable", "changes"}
        stable = {key: value for key, value in evidence.items() if key not in clock_sensitive}
        digest = fingerprint({**stable, **binding}, metadata_aliases=False)
    result = {**evidence, "objects": refs, "digest": digest, "planDigest": plan_digest}
    # 供历史回收定位批准引用的索引。此附加记录不参与已有的行动批准摘要。
    versions = sorted(
        {
            model["version"]
            for rd in [*readers.values(), *snapshot_reads]
            for model in rd.context.get("readModels", [])
        }
    )
    if versions:
        result["indexVersions"] = versions
    # Review labels are server-owned presentation evidence, outside the plan fingerprint.
    if include_definition_snapshot and "metadata:read" in actor.operations:
        result["definitionSnapshot"] = action_review_snapshot(action, documents, values, fields)
    return result
