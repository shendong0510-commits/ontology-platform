"""按当前可见目录核对上次引用的定义，避免把同名的新定义当作原件。"""

from collections import defaultdict

from ...infra.context import RequestContext
from ...infra.idempotency import Data
from .catalog import Catalog
from .projection import Directory, select

_DISPLAY = {
    "name",
    "description",
    "aliases",
    "group",
    "labels",
    "visibility",
    "version",
    "icon",
    "color",
}


def meaning(item: Data) -> Data:
    """只比较可见的业务语义。推荐是展示优先级，停用会改变使用资格。"""
    fields = {k: v for k, v in item.items() if k not in _DISPLAY}
    if fields.get("status") == "recommended":
        fields["status"] = "active"
    return fields


def compare(before: Directory, now: Directory, ref: Data) -> Data:
    key = before.index.get((ref["kind"], ref["id"]))
    if key is None or key not in now.keys or before.items[key]["version"] != ref["version"]:
        return {"access": "denied"}
    old, current = before.items[key], now.items[key]
    same = current["version"] == ref["version"] or meaning(old) == meaning(current)
    result: Data = {
        "access": "allowed",
        "status": "unchanged" if same else "changed",
        "current": {"version": current["version"]},
    }
    replacement = now.published.docs[key].get("deprecation", {}).get("replacedBy")
    if current["status"] == "deprecated" and replacement in now.keys:
        result["replacement"] = select(now.items[replacement], "kind", "id", "version")
    return result


async def review_definitions(catalog: Catalog, ctx: RequestContext, refs: list[Data]) -> list[Data]:
    """同一发布只投影一次，旧目录仅在服务内部用于确定身份和比较。"""
    results: list[Data] = [{"access": "denied"} for _ in refs]
    groups: dict[int, list[int]] = defaultdict(list)
    for i, ref in enumerate(refs):
        value = ref["version"]
        if (
            len(value) <= 19
            and value.isascii()
            and value.isdecimal()
            and 0 < int(value) <= ctx.release
        ):
            groups[int(value)].append(i)
    async with catalog.engine.connect() as conn:
        current = await catalog.published(conn, ctx.release)
        now = current.project(ctx)
        for version, indices in groups.items():
            before = (
                now
                if version == ctx.release
                else (await catalog.published(conn, version)).project(ctx, current)
            )
            for i in indices:
                results[i] = compare(before, now, refs[i])
    return results
