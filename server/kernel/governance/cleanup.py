"""从已发布定义和引用索引生成可审阅的清理建议。"""

import sqlite3
from collections import defaultdict
from typing import Any

from server.kernel.access.identity import AuthContext
from server.kernel.functions.function_definitions import function_releases
from server.kernel.functions.trusted_registry import get_trusted_digest
from server.kernel.ontology.models import object_properties
from server.kernel.ontology.status_consistency import allowed_link_statuses
from server.kernel.storage.clock import timestamp
from server.kernel.storage.errors import DomainError
from server.kernel.storage.profile_store import current_documents, head_version

from .changes import ChangeService

type Doc = dict[str, Any]

REASONS = {
    "deprecated": "定义已弃用",
    "noDefinitionUsers": "当前本体中没有其他定义引用此资源或其属性",
    "disabledBinding": "挂接已停用，且没有其他定义引用",
    "noRunnableVersion": "当前及保留的精确版本均没有可用实现",
}
USAGE_BASED_KINDS = {"valueType", "sharedPropertyType", "interfaceType", "objectType"}


def _has_implementation(doc: Doc) -> bool:
    for release in function_releases(doc):
        if release["implementationState"] == "expression":
            return True
        if release["implementationState"] == "trusted":
            ref = release["trustedImplementation"]
            if get_trusted_digest(ref["id"], release["implementationVersion"]) == ref["digest"]:
                return True
    return False


def _suggestions(
    db: sqlite3.Connection, documents: dict[str, Doc], now: str, *, include_retained: bool
) -> list[Doc]:
    owners = {prop["rid"]: rid for rid, doc in documents.items() for prop in object_properties(doc)}
    object_status = {
        d["apiName"]: d["status"] for d in documents.values() if d["kind"] == "objectType"
    }
    users: dict[str, set[str]] = defaultdict(set)
    for source, path, target in db.execute(
        "SELECT source_rid, path, target_rid FROM reference_index"
    ):
        owner = owners.get(target, target)
        if source != owner:
            users[owner].add(source)
        elif path.startswith("/properties/") and "/derived/inputs/" in path:
            # A derived field consumes an input on its own object. The index stores
            # the enclosing document as the source, as it does for primary/title keys.
            users[owner].add(path.split("/", 3)[2])
    live_scopes = {
        row[0]
        for row in db.execute(
            "SELECT DISTINCT s.scope_rid FROM token_scopes s JOIN tokens t ON t.id=s.token_id "
            "WHERE t.revoked_at IS NULL AND t.expires_at>?",
            (now,),
        )
    }
    results = []
    for rid, doc in sorted(documents.items(), key=lambda pair: (pair[1]["apiName"], pair[0])):
        reasons = []
        if doc["status"] == "deprecated":
            reasons.append("deprecated")
        if doc["kind"] in USAGE_BASED_KINDS and not users[rid]:
            reasons.append("noDefinitionUsers")
        if doc["kind"] == "binding" and not doc["enabled"] and not users[rid]:
            reasons.append("disabledBinding")
        if doc["kind"] == "functionSignature" and not _has_implementation(doc):
            reasons.append("noRunnableVersion")
        if not reasons:
            continue

        protections = []
        if users[rid]:
            protections.append("有其他本体定义引用，请先处理使用方")
        if doc["protected"] or any(p["protected"] for p in object_properties(doc)):
            protections.append("资源或所含属性带有保护标记")
        if rid in live_scopes:
            protections.append("仍有有效消费凭据绑定此范围")
        if doc["kind"] == "binding" and doc["enabled"]:
            protections.append("挂接仍在为对象或链接提供读取来源")
        if doc["kind"] == "typeGroup" and doc["members"]:
            protections.append("分组中仍有对象类型")
        if doc["status"] == "deprecated" and doc["kind"] in {"functionSignature", "valueType"}:
            protections.append("已发布的精确契约及历史版本须保留")
        if doc["kind"] == "linkType" and "deprecated" not in allowed_link_statuses(
            object_status[doc["source"]], object_status[doc["target"]]
        ):
            protections.append("按当前两端对象状态，此链接须保持实验状态")
        if doc["status"] == "deprecated" and any(
            p["status"] == "active" for p in object_properties(doc)
        ):
            protections.append("删除对象会同时删除 active 属性，请先处理属性状态")
        action = (
            "keep" if protections else "delete" if doc["status"] == "deprecated" else "deprecate"
        )
        if action == "keep" and not include_retained:
            continue
        results.append(
            {
                **{
                    key: doc[key]
                    for key in ("rid", "kind", "apiName", "displayName", "version", "status")
                },
                "reasons": [{"code": code, "message": REASONS[code]} for code in reasons],
                "suggestedAction": action,
                "impact": {
                    "definitionUserCount": len(users[rid]),
                    "definitionUserRids": sorted(users[rid]),
                    "retainReasons": protections,
                    "description": {
                        "keep": "；".join(protections),
                        "deprecate": "合并后定义标为弃用，仍保留资源及历史版本",
                        "delete": "合并后当前目录移除此定义，保留历史版本",
                    }[action],
                },
            }
        )
    return results


def cleanup_suggestions(
    service: ChangeService, ctx: AuthContext, *, include_retained: bool = False
) -> list[Doc]:
    with service.store.read() as db:
        service._auth(db, ctx, "models:read")
        return _suggestions(
            db, current_documents(db), timestamp(service.clock), include_retained=include_retained
        )


def stage_cleanup(service: ChangeService, ctx: AuthContext, request: Doc) -> Doc:
    with service.store.transaction() as db:
        principal = service._auth(db, ctx, "models:propose")
        service._auth(db, ctx, "models:read")
        if principal.source in {"mcp", "llm"}:
            raise DomainError("OPERATION_FORBIDDEN", "清理暂存需要人工建模凭据", 403)
        base = head_version(db)
        if base != request["base_version"]:
            raise DomainError(
                "CHANGESET_STALE",
                "本体版本已更新，请刷新清理建议",
                409,
                [{"baseVersion": request["base_version"], "currentVersion": base}],
            )
        documents = current_documents(db)
        suggestions = {
            item["rid"]: item
            for item in _suggestions(db, documents, timestamp(service.clock), include_retained=True)
        }
        operations = []
        selected: set[str] = set()
        for item in request["items"]:
            rid = item["rid"]
            if rid in selected:
                raise DomainError("SCHEMA_INVALID", "同一资源只能选择一次")
            selected.add(rid)
            suggestion = suggestions.get(rid)
            if (
                suggestion is None
                or suggestion["suggestedAction"] == "keep"
                or item["action"] != suggestion["suggestedAction"]
            ):
                raise DomainError(
                    "CLEANUP_SELECTION_INVALID",
                    "所选操作与当前建议不符，请刷新后重新选择",
                    409,
                    [{"rid": rid, "suggestedAction": suggestion and suggestion["suggestedAction"]}],
                )
            doc = documents[rid]
            op = {
                "opId": rid,
                "resourceKind": doc["kind"],
                "targetRid": rid,
                "expectedResourceVersion": doc["version"],
                "rationale": "；".join(r["message"] for r in suggestion["reasons"]),
                "sourceRefs": [{"sourceId": "manual", "locator": "UI"}],
            }
            if item["action"] == "deprecate":
                op.update(op="replaceResource", value={**doc, "status": "deprecated"})
            else:
                op["op"] = "deleteResource"
            operations.append(op)
        return service.create_changeset(
            ctx,
            {
                "base_version": base,
                "summary": request["summary"],
                "operations": operations,
            },
        )
