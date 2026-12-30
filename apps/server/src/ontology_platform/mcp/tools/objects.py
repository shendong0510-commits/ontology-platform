"""按调用方的身份读取候选和对象。"""

from ...modules.query import api as query
from ..server import Endpoint
from . import register_read


def register(endpoint: Endpoint, reader: query.ObjectReader, reviews: query.Reviews) -> None:
    register_read(
        endpoint,
        "lookup_objects",
        "按原话或编码查找可见对象。先从定义确认查找前提，按条件填写 constraints。"
        "核对 coverage 和 unique，再用候选的键查详情。",
        reader.lookup,
    )
    register_read(
        endpoint,
        "query_objects",
        "按键、筛选条件或接口读取对象。沿一条链接查看明细时，填写起点侧端名。"
        "只要总数请用 aggregate_objects。沿用上次结果的 release 和 dataSnapshot 可保持读取版本。"
        "核对 rowScope、withheld 和 freshness 后再使用结果。",
        reader.query,
    )
    register_read(
        endpoint,
        "review_references",
        "复核引用的定义、对象和查询结果。按 id 查看各项的可见性和变化，未读完的结果无法判定。",
        reviews.review,
    )
    register_read(
        endpoint,
        "aggregate_objects",
        "按对象集统计，属性名和链接端名来自定义。传上次的 dataSnapshot 可和明细核对。"
        "走链接后按终点去重，按起点分组用 from。核对 byUnit 和 nulls，载入下一组用 next。",
        reader.aggregate,
    )
