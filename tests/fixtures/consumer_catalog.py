"""提供独立档案的测试数据。"""

from typing import Any

from .bindings import consumer_scope
from .definitions import link_doc, object_doc

VISIBLE_NAMES = [f"CatalogDevice{index:02}" for index in range(61)]
OUTSIDE_NAME = "CatalogPrivate"
VISIBLE_LINK = "CatalogRelation"
OUTSIDE_LINK = "CatalogPrivateRelation"


def consumer_catalog() -> tuple[list[dict[str, Any]], dict[str, Any]]:
    visible = [object_doc(name) for name in VISIBLE_NAMES]
    visible.append(link_doc(VISIBLE_LINK, VISIBLE_NAMES[0], VISIBLE_NAMES[1], "next", "previous"))
    outside = [
        object_doc(OUTSIDE_NAME),
        link_doc(OUTSIDE_LINK, VISIBLE_NAMES[0], OUTSIDE_NAME, "restricted", "related"),
    ]
    scope = consumer_scope(visible, name="CatalogRead")
    for name in VISIBLE_NAMES:
        scope["properties"][name] = ["id"]
    return visible + outside, scope
