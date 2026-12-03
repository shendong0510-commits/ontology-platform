"""解析中间对象承载的链接，检查两端方向，并展开读取所依赖的类型。"""

from collections.abc import Iterable
from typing import Any

from server.kernel.ontology.candidate import finding

type Doc = dict[str, Any]


def legs(link: Doc) -> tuple[str, str]:
    backing = link["objectBacking"]
    return backing["sourceLink"], backing["targetLink"]


def middle_is_source(leg: Doc, middle: str) -> bool:
    return bool(leg["source"] == middle)


def backing_findings(docs: Iterable[Doc]) -> list[Doc]:
    by_name = {doc["apiName"]: doc for doc in docs}
    findings = []
    for name, link in by_name.items():
        backing = link.get("objectBacking")
        if not backing:
            continue
        middle = backing["objectType"]
        if (
            middle in (link["source"], link["target"])
            or backing["sourceLink"] == backing["targetLink"]
        ):
            findings.append(
                finding(link["rid"], "/objectBacking", "中间类型须独立，两条链接须不同")
            )
        if link.get("editsEnabled"):
            findings.append(finding(link["rid"], "/editsEnabled", "请修改中间对象"))
        for end in ("source", "target"):
            field = end + "Link"
            leg = by_name.get(backing[field])
            if not leg or leg["kind"] != "linkType":
                continue
            forward = middle_is_source(leg, middle)
            start, target, direction, reverse = (
                ("source", "target", "sourceToTarget", "targetToSource")
                if forward
                else ("target", "source", "targetToSource", "sourceToTarget")
            )
            if (
                leg[start] != middle
                or leg[target] != link[end]
                or leg[direction]["cardinality"] != "ONE"
                or leg[reverse]["cardinality"] != "MANY"
            ):
                findings.append(
                    finding(
                        link["rid"],
                        "/objectBacking/" + field,
                        "链接须从中间对象以多对一指向对应端点",
                    )
                )
        pending = list(legs(link))
        seen = set()
        while pending:
            item = pending.pop()
            if item == name:
                findings.append(finding(link["rid"], "/objectBacking", "中间对象链接不能循环引用"))
                break
            if item not in seen and (dependency := by_name.get(item, {})).get("objectBacking"):
                seen.add(item)
                pending.extend(legs(dependency))
    return findings


def expand_backings(
    by_name: dict[str, Doc], objects: dict[str, Doc], links: dict[str, Doc]
) -> None:
    pending = list(links.values())
    while pending:
        link = pending.pop()
        if backing := link.get("objectBacking"):
            middle = backing["objectType"]
            objects[middle] = by_name[middle]
            for name in legs(link):
                leg = by_name[name]
                if leg["rid"] not in links:
                    links[leg["rid"]] = leg
                    pending.append(leg)


def concrete_legs(link: Doc, by_name: dict[str, Doc]) -> list[str]:
    pending = [link]
    seen: set[str] = set()
    physical = []
    while pending:
        current = pending.pop()
        name = current["apiName"]
        if name in seen:
            continue
        seen.add(name)
        if current.get("objectBacking"):
            pending.extend(by_name[leg] for leg in legs(current))
        else:
            physical.append(name)
    return physical
