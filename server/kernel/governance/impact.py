"""从候选定义和挂接检查结果计算校验及发布的影响范围。"""

from dataclasses import dataclass
from typing import Any

from server.kernel.binding.binding_checks import BindingInspector
from server.kernel.ontology.candidate import Candidate, references
from server.kernel.ontology.definition_comparison import same_data_definition

type Documents = dict[str, dict[str, Any]]


@dataclass(frozen=True)
class ImpactScope:
    direct: frozenset[str]
    resources: frozenset[str]
    bindings: frozenset[str]


def data_impact_scope(candidate: Candidate, scope: ImpactScope) -> ImpactScope:
    structural = set(candidate.touched)
    for rid in candidate.touched:
        before, after = candidate.base.get(rid), candidate.documents.get(rid)
        # A release changes only the family head. An object data check is needed
        # when its effective exact reference changes, not to publish an unused version.
        if (after or before or {}).get("kind") == "valueType":
            structural.remove(rid)
            continue
        # Keep explicit rechecks and creates/deletes in the original data scope.
        if (
            before is not None
            and after is not None
            and before != after
            and same_data_definition(before, after)
        ):
            structural.remove(rid)
    return scope if structural == candidate.touched else impact_scope(candidate, structural)


def impact_scope(candidate: Candidate, selected: set[str] | None = None) -> ImpactScope:
    direct = set(candidate.touched if selected is None else selected)
    inherited = candidate.inherited_changes if selected is None else set()
    return definition_scope((candidate.base, candidate.documents), direct, inherited)


def definition_scope(
    snapshots: tuple[Documents, ...], selected: set[str], inherited: set[str]
) -> ImpactScope:
    direct = set(selected)
    # Embedded properties belong to their object for both mutation and read-only review.
    for documents in snapshots:
        for rid, doc in documents.items():
            if doc["kind"] == "objectType" and any(p["rid"] in direct for p in doc["properties"]):
                direct.add(rid)
    affected = set(direct)
    for documents in snapshots:
        refs = references(documents)
        effective_targets = set(direct)
        interfaces = {
            rid for rid in direct if documents.get(rid, {}).get("kind") == "interfaceType"
        }
        if interfaces:
            # Only inheritance propagates an interface change to further implementers.
            frontier = interfaces
            while frontier:
                children = {
                    ref["sourceRid"]
                    for ref in refs
                    if ref["path"].startswith("/extends/") and ref["targetRid"] in frontier
                } - effective_targets
                effective_targets.update(children)
                frontier = children
        affected.update(effective_targets)
        affected.update(ref["sourceRid"] for ref in refs if ref["targetRid"] in effective_targets)
        affected.update(_implementation_dependencies(documents, refs, effective_targets, direct))
        # Links read endpoint mappings directly even though those runtime references
        # are not part of the persisted type-definition reference index.
        inspector = BindingInspector(documents, {"tables": {}})
        affected.update(
            rid
            for rid, binding in inspector.bindings.items()
            if direct.intersection(inspector.dependency_documents(binding).keys() - {rid})
        )
    bindings: set[str] = set()
    for documents in snapshots:
        by_name = {d["apiName"]: rid for rid, d in documents.items()}
        bindings.update(
            rid
            for rid, doc in documents.items()
            if doc["kind"] == "binding"
            and (rid in affected or by_name.get(doc["target"]) in affected)
        )
    return ImpactScope(frozenset(direct - inherited), frozenset(affected), frozenset(bindings))


def _implementation_dependencies(
    documents: dict[str, dict[str, Any]],
    refs: list[dict[str, Any]],
    effective_targets: set[str],
    direct: set[str],
) -> set[str]:
    # Descendants can carry concrete mappings to either orientation of a link.
    affected_implementations = {
        (ref["sourceRid"], ref["path"])
        for ref in refs
        if ref["kind"] == "interfaceType"
        and ref["path"].startswith("/implements/")
        and (ref["targetRid"] in effective_targets or ref["sourceRid"] in direct)
    }
    related = set()
    endpoints: set[str] = set()
    for ref in refs:
        if ref["kind"] != "linkType" or "/linkMapping/" not in ref["path"]:
            continue
        prefix = ref["path"].split("/linkMapping/", 1)[0]
        if (ref["sourceRid"], prefix) not in affected_implementations:
            continue
        link = documents.get(ref["targetRid"])
        if link is not None:
            related.add(link["rid"])
            endpoints.update((link["source"], link["target"]))
    return related | {
        rid
        for rid, doc in documents.items()
        if doc["kind"] == "objectType" and doc["apiName"] in endpoints
    }
