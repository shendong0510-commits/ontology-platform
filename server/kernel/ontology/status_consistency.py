"""检查对象、属性、链接和挂接的状态是否相容，并给出不改数据的联动建议。"""

from copy import deepcopy
from typing import Any

from server.kernel.storage.normalization import normalize, pointer

from .candidate import finding

STATUS_RULE_IDS = ("LINK_OBJECT_STATUS", "LINK_FOREIGN_KEY_STATUS", "OBJECT_PROPERTY_STATUS")


def allowed_link_statuses(left: str, right: str) -> set[str]:
    if "deprecated" in {left, right}:
        return {"deprecated"}
    if "experimental" in {left, right}:
        return {"experimental"}
    return {"experimental", "active", "deprecated"}


def status_findings(documents: dict[str, dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    result: dict[str, list[dict[str, Any]]] = {key: [] for key in STATUS_RULE_IDS}
    names = {d["apiName"]: d for d in documents.values()}

    def issue(
        rule: str, doc: dict[str, Any], path: str, message: str, related: list[str], status: str
    ) -> None:
        result[rule].append(
            {
                **finding(doc["rid"], path, message),
                "relatedResourceRids": related,
                "suggestedStatus": status,
                "suggestedFix": f"将 {doc['apiName']}{path} 联动为 {status} 后重新校验",
            }
        )

    for doc in documents.values():
        if doc["kind"] == "objectType" and doc["status"] == "experimental":
            for prop in doc["properties"]:
                if prop["status"] == "active":
                    issue(
                        "OBJECT_PROPERTY_STATUS",
                        doc,
                        "/properties/" + pointer(prop["rid"]) + "/status",
                        f"对象 {doc['apiName']} 为 experimental，属性 {prop['apiName']} 为 active；"
                        "建议属性联动为 experimental",
                        [doc["rid"], prop["rid"]],
                        "experimental",
                    )
        elif doc["kind"] == "linkType":
            ends = [names.get(doc[end]) for end in ("source", "target")]
            if not all(e and e["kind"] == "objectType" for e in ends):
                continue
            left, right = ends
            assert left is not None and right is not None
            allowed = allowed_link_statuses(left["status"], right["status"])
            if doc["status"] not in allowed:
                status = sorted(allowed)[0]
                issue(
                    "LINK_OBJECT_STATUS",
                    doc,
                    "/status",
                    f"链接 {doc['apiName']} 为 {doc['status']}，端点 {left['apiName']} 为 "
                    f"{left['status']}、{right['apiName']} 为 {right['status']}；"
                    f"建议链接联动为 {status}",
                    [left["rid"], right["rid"]],
                    status,
                )
    for binding in documents.values():
        if binding["kind"] != "binding" or binding.get("mode") != "foreignKey":
            continue
        link = names.get(binding["target"])
        fk = binding["foreignKey"]
        owner = names.get(fk["objectType"])
        if not link or link["kind"] != "linkType" or not owner or owner["kind"] != "objectType":
            continue
        prop = next((p for p in owner["properties"] if p["apiName"] == fk["property"]), None)
        if not prop:
            continue
        conflict = (prop["status"] == "experimental" and link["status"] == "active") or (
            prop["status"] == "deprecated" and link["status"] != "deprecated"
        )
        if conflict:
            issue(
                "LINK_FOREIGN_KEY_STATUS",
                link,
                "/status",
                f"链接 {link['apiName']} 为 {link['status']}，"
                f"外键 {owner['apiName']}.{prop['apiName']} 为 {prop['status']}"
                f"（挂接 {binding['apiName']}）；建议链接联动为 {prop['status']}",
                [owner["rid"], prop["rid"], binding["rid"]],
                prop["status"],
            )
    return result


def status_suggestions(documents: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    work = deepcopy(documents)
    suggestions: dict[tuple[str, str], dict[str, Any]] = {}

    def suggest(
        doc: dict[str, Any],
        path: str,
        target: str,
        rule: str,
        reason: str,
        prop: dict[str, Any] | None = None,
    ) -> None:
        entity = prop or doc
        key = (doc["rid"], path)
        item = suggestions.setdefault(
            key,
            {
                "resourceRid": doc["rid"],
                "entityRid": entity["rid"],
                "apiName": entity["apiName"],
                "path": path,
                "currentStatus": entity["status"],
                "targetStatus": target,
                "ruleIds": [],
                "reasons": [],
            },
        )
        item["targetStatus"] = target
        if rule not in item["ruleIds"]:
            item["ruleIds"].append(rule)
            item["reasons"].append(reason)
        entity["status"] = target

    for doc in work.values():
        if doc["kind"] == "objectType" and doc["status"] == "experimental":
            for prop in doc["properties"]:
                if prop["status"] == "active":
                    suggest(
                        doc,
                        "/properties/" + pointer(prop["rid"]) + "/status",
                        "experimental",
                        "OBJECT_PROPERTY_STATUS",
                        "experimental 对象的属性不得为 active",
                        prop,
                    )
    names = {d["apiName"]: d for d in work.values()}
    for link in work.values():
        if link["kind"] != "linkType":
            continue
        ends = [names.get(link[end]) for end in ("source", "target")]
        if not all(e and e["kind"] == "objectType" for e in ends):
            continue
        left, right = ends
        assert left is not None and right is not None
        allowed = allowed_link_statuses(left["status"], right["status"])
        fks = []
        for binding in work.values():
            if (
                binding["kind"] == "binding"
                and binding.get("mode") == "foreignKey"
                and binding["target"] == link["apiName"]
            ):
                fk = binding["foreignKey"]
                owner = names.get(fk["objectType"])
                if owner and owner["kind"] == "objectType":
                    prop = next(
                        (p for p in owner["properties"] if p["apiName"] == fk["property"]), None
                    )
                    if prop:
                        fks.append((owner, prop))
        feasible = set(allowed)
        for _, prop in fks:
            if prop["status"] == "experimental":
                feasible.discard("active")
            elif prop["status"] == "deprecated":
                feasible &= {"deprecated"}
        # Incompatible endpoint/FK demands have no link-only solution. Keep endpoint
        # states fixed and explicitly propose the necessary FK change as well.
        choices = feasible or allowed
        target = (
            link["status"]
            if link["status"] in feasible
            else ("experimental" if "experimental" in choices else "deprecated")
        )
        for owner, prop in fks:
            if prop["status"] == "deprecated" and target != "deprecated":
                suggest(
                    owner,
                    "/properties/" + pointer(prop["rid"]) + "/status",
                    "experimental",
                    "LINK_FOREIGN_KEY_STATUS",
                    "端点仅允许 experimental 链接，弃用外键也须调整才能一致",
                    prop,
                )
        if target != link["status"]:
            violations = status_findings(work)
            for rule in ("LINK_OBJECT_STATUS", "LINK_FOREIGN_KEY_STATUS"):
                if any(f["resourceRid"] == link["rid"] for f in violations[rule]):
                    suggest(link, "/status", target, rule, "按端点和外键状态的共同允许集合联动")
    result: list[dict[str, Any]] = normalize(
        sorted(suggestions.values(), key=lambda s: (s["resourceRid"], s["path"])),
        metadata_aliases=False,
    )
    return result
