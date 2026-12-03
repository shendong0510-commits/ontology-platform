"""逐资源比较两个版本和草稿，把改动单对齐到当前本体。"""

from copy import deepcopy
from typing import Any

from pydantic import ValidationError

from server.kernel.access.identity import AuthContext
from server.kernel.ontology.candidate import Candidate, semantic
from server.kernel.ontology.models import RESOURCE_MODELS, object_properties, parse_draft
from server.kernel.ontology.shared_properties import INHERITED_FIELDS
from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import fingerprint
from server.kernel.storage.profile_store import current_documents, head_version
from server.kernel.storage.records import ACTIVE_PROPOSAL_STATES, _load, _save

from .validation import ValidationService


def inherited_fields(prop: dict[str, Any], documents: dict[str, dict[str, Any]]) -> tuple[str, ...]:
    source = next(
        (
            doc
            for doc in documents.values()
            if doc["kind"] == "sharedPropertyType"
            and doc["apiName"] == prop.get("sharedPropertyType")
        ),
        None,
    )
    if source is None:
        return ()
    fields = tuple(INHERITED_FIELDS) + (
        ("valueType",) if source.get("valueType") is not None else ()
    )
    return tuple(key for key in fields if prop.get(key) == source.get(key))


def content(
    document: dict[str, Any] | None, documents: dict[str, dict[str, Any]] | None = None
) -> dict[str, Any] | None:
    if document is None:
        return None
    result = semantic(document)
    if documents is not None:
        for prop in object_properties(result):
            for key in inherited_fields(prop, documents):
                prop[key] = {"$inherits": prop["sharedPropertyType"]}
    return result


def operation_resource(operation: dict[str, Any]) -> str:
    if operation["op"] == "createResource":
        return str(operation["value"]["rid"])
    return str(operation.get("objectTypeRid", operation.get("targetRid")))


def comparison(
    baseline: dict[str, dict[str, Any]],
    current: dict[str, dict[str, Any]],
    candidate: Candidate,
) -> list[dict[str, Any]]:
    direct = {operation_resource(op) for op in candidate.operations}
    changed = direct | {
        rid
        for rid in baseline.keys() | current.keys()
        if content(baseline.get(rid), baseline) != content(current.get(rid), current)
    }
    rows = []
    for rid in sorted(changed):
        base, live = baseline.get(rid), current.get(rid)
        # Shared-property projections are recalculated on the new baseline. They
        # are not independent user edits to carry over as full resource writes.
        mine = candidate.documents.get(rid) if rid in direct else base
        old, now = content(base, baseline), content(live, current)
        proposed = content(mine, candidate.documents if rid in direct else baseline)
        if old == now == proposed:
            continue
        decision = (
            "current"
            if proposed == old
            else "candidate"
            if now == old
            else "identical"
            if proposed == now
            else "conflict"
        )
        label = mine or live or base
        assert label is not None
        rows.append(
            {
                "resourceRid": rid,
                "kind": label["kind"],
                "apiName": label["apiName"],
                "displayName": label["displayName"],
                "decision": decision,
                "base": base,
                "current": live,
                "candidate": mine,
            }
        )
    return rows


def replay_operations(
    rows: list[dict[str, Any]],
    resolutions: list[dict[str, Any]],
    original: list[dict[str, Any]],
    current_documents: dict[str, dict[str, Any]],
    candidate_documents: dict[str, dict[str, Any]],
) -> list[dict[str, Any]]:
    conflicts = {row["resourceRid"] for row in rows if row["decision"] == "conflict"}
    choices = {item["resourceRid"]: item for item in resolutions}
    if len(choices) != len(resolutions) or choices.keys() != conflicts:
        raise DomainError(
            "REBASE_RESOLUTION_REQUIRED", "请逐项解决当前计划的全部冲突，不添加无关选择", 409
        )
    for row in rows:
        choice = choices.get(row["resourceRid"])
        if choice and choice["choice"] == "custom" and choice["value"] is not None:
            try:
                choice["value"] = (
                    RESOURCE_MODELS[row["kind"]].model_validate(choice["value"]).model_dump()
                )
            except ValidationError as exc:
                raise DomainError(
                    "SCHEMA_INVALID",
                    "自定义资源不符合当前种类结构",
                    422,
                    [
                        {
                            "resourceRid": row["resourceRid"],
                            "path": "/" + "/".join(map(str, item["loc"])),
                            "message": item["msg"],
                        }
                        for item in exc.errors(include_input=False, include_url=False)
                    ],
                ) from exc
    result = []
    targets = deepcopy(current_documents)
    for row in rows:
        choice = choices.get(row["resourceRid"])
        decision = choice["choice"] if choice else row["decision"]
        selected = (
            choice["value"]
            if choice is not None and decision == "custom"
            else row["candidate"]
            if decision == "candidate"
            else row["current"]
        )
        if selected is None:
            targets.pop(row["resourceRid"], None)
        else:
            targets[row["resourceRid"]] = selected
    shared = {
        doc["apiName"]: doc for doc in targets.values() if doc["kind"] == "sharedPropertyType"
    }
    for row in rows:
        rid, current = row["resourceRid"], row["current"]
        choice = choices.get(rid)
        decision = choice["choice"] if choice else row["decision"]
        if decision in {"current", "identical"}:
            continue
        selected = deepcopy(
            choice["value"] if choice is not None and decision == "custom" else row["candidate"]
        )
        if selected is not None and (
            selected.get("rid") != rid or selected.get("kind") != row["kind"]
        ):
            raise DomainError("RID_IMMUTABLE", "解决冲突不得改变资源 RID 或种类")
        if selected is not None:
            for prop in object_properties(selected):
                inherited = inherited_fields(prop, candidate_documents)
                if decision == "custom":
                    inherited = tuple(
                        set(inherited) | set(inherited_fields(prop, current_documents))
                    )
                source = shared.get(prop.get("sharedPropertyType"))
                if source is not None:
                    for key in inherited:
                        # A nullable central valueType does not erase a local fixed version.
                        if key != "valueType" or source.get(key) is not None:
                            prop[key] = deepcopy(source[key])
        if content(selected) == content(current):
            continue
        origins = [op for op in original if operation_resource(op) == rid]
        if (
            row["decision"] == "candidate"
            and selected is not None
            and current is not None
            and origins
            and all("Property" in op["op"] for op in origins)
        ):
            # The parent has no independent mainline change. Keep each property's
            # evidence and rationale instead of squeezing several operations into one.
            properties = {prop["rid"]: prop for prop in object_properties(selected)}
            for origin in origins:
                replay = deepcopy(origin)
                replay["expectedResourceVersion"] = current["version"]
                if "value" in replay:
                    replay["value"] = deepcopy(properties[replay["value"]["rid"]])
                    replay["value"]["version"] = current["version"]
                result.append(replay)
            continue
        source_refs = {
            (ref["sourceId"], ref["locator"]): ref for op in origins for ref in op["sourceRefs"]
        }
        if len(source_refs) > 50:
            raise DomainError(
                "REBASE_EVIDENCE_LIMIT",
                "整份资源选择汇总的来源依据超过 50 条，请先拆分该资源的属性改动再对齐",
                422,
                [{"resourceRid": rid, "sourceRefCount": len(source_refs), "limit": 50}],
            )
        operation = {
            "opId": "rebase-" + rid,
            "rationale": "三方对齐当前生效版；保留原提案的来源依据",
            "sourceRefs": list(source_refs.values()),
            "resourceKind": row["kind"],
        }
        if current is not None:
            operation.update(targetRid=rid, expectedResourceVersion=current["version"])
        if selected is None:
            operation["op"] = "deleteResource"
        else:
            # Versions belong to the candidate calculator, never to a conflict choice.
            selected["version"] = current["version"] if current else 1
            for prop in object_properties(selected):
                prop["version"] = selected["version"]
            operation.update(op="replaceResource" if current else "createResource", value=selected)
        result.append(operation)
    return result


class RebaseService(ValidationService):
    def _rebase_plan(self, db: Any, cs: dict[str, Any]) -> dict[str, Any]:
        if cs["state"] in {"merged", "closed"}:
            raise DomainError("STATE_TRANSITION_INVALID", "已结束的改动单不能对齐", 409)
        baseline = self._baseline(db, cs["base_version"])
        current = current_documents(db)
        candidate = self._candidate(db, cs)
        errors = (
            candidate.schema_errors
            + candidate.conflicts
            + candidate.missing_targets
            + candidate.resource_version_errors()
        )
        if errors:
            raise DomainError(
                "REBASE_INVALID_DRAFT", "原候选结构需先修复，无法建立三方比较", 422, errors
            )
        rows = comparison(baseline, current, candidate)
        head = head_version(db)
        pending = cs["state"] in {"in_review", "approved"}
        if cs["activeProposal"]:
            pending |= (
                _load(db, "proposals", cs["activeProposal"])["status"] in ACTIVE_PROPOSAL_STATES
            )
        plan = {
            "changeSetId": cs["id"],
            "revision": cs["revision"],
            "baseVersion": cs["base_version"],
            "currentVersion": head,
            "requiresWithdrawal": pending,
            "resources": rows,
            "conflictCount": sum(row["decision"] == "conflict" for row in rows),
        }
        plan["planHash"] = fingerprint(
            {
                "plan": plan,
                "operations": cs["operations"],
                "rules": self.registry.version,
            }
        )
        return plan

    def rebase_plan(self, ctx: AuthContext, identity: str) -> dict[str, Any]:
        with self.store.read() as db:
            self._auth(db, ctx, "models:read")
            return self._rebase_plan(db, _load(db, "changesets", identity))

    def rebase_changeset(
        self, ctx: AuthContext, identity: str, request: dict[str, Any]
    ) -> dict[str, Any]:
        with self.store.transaction() as db:
            principal = self._auth(db, ctx, "models:propose")
            self._auth(db, ctx, "models:validate")
            cs = _load(db, "changesets", identity)
            self._revision(cs, request["revision"])
            plan = self._rebase_plan(db, cs)
            if (
                request["base_version"] != cs["base_version"]
                or request["targetVersion"] != plan["currentVersion"]
                or request["planHash"] != plan["planHash"]
            ):
                raise DomainError(
                    "REBASE_PLAN_STALE", "主线或草稿已变化，请更新三方比较后再选择", 409
                )
            if plan["requiresWithdrawal"]:
                raise DomainError(
                    "STATE_TRANSITION_INVALID", "请先撤回送审或已批准的提案再对齐", 409
                )
            old_candidate = self._candidate(db, cs)
            operations = replay_operations(
                plan["resources"],
                request["resolutions"],
                cs["operations"],
                current_documents(db),
                old_candidate.documents,
            )
            payload = parse_draft(
                {
                    "base_version": plan["currentVersion"],
                    "summary": cs["summary"],
                    "observations": cs["observations"],
                    "operations": operations,
                }
            )
            self._check_machine_scope(principal, payload)
            old_base, old_revision = cs["base_version"], cs["revision"]
            cs.update(payload)
            cs.update(
                state="draft",
                revision=old_revision + 1,
                activeProposal=None,
                updatedAt=timestamp(self.clock),
            )
            cs["sourceChain"] = list(dict.fromkeys([*cs["sourceChain"], principal.source]))
            self._clear_validation(cs)
            self._reserve_identities(db, cs, principal)
            _save(db, "changesets", cs)
            report = self.validate(ctx, identity, cs["revision"])
            self._audit(
                db,
                ctx,
                principal,
                "rebased",
                identity,
                digest=plan["planHash"],
                version=plan["currentVersion"],
            )
            return {
                "changeSet": _load(db, "changesets", identity),
                "validation": report,
                "rebase": {
                    "fromVersion": old_base,
                    "toVersion": plan["currentVersion"],
                    "previousRevision": old_revision,
                    "resolvedCount": len(request["resolutions"]),
                },
            }
