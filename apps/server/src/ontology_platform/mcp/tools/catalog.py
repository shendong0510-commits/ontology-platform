"""向消费应用开放已发布的定义目录，参数和返回值沿用 REST 契约。"""

from functools import partial

from ...modules.consumers import api as consumers
from ..server import Endpoint
from . import register_read

DESCRIPTIONS = {
    "list_definitions": "按页列出当前身份可见的已发布定义。用首页的 totalBytes 判断目录大小，"
    "有 next 时保持其余参数不变并传入 cursor 继续读取。",
    "search_definitions": "按业务词、别名或 API 名查找可见定义。核对命中的种类、名称和 ID，"
    "再用 get_definitions 读取详情。",
    "get_definitions": "按种类和 ID 取定义、版本和依赖。传入搜索结果的 release 可保持同一发布。"
    "missing 同时包含找不到和不可见的项。",
}


def register(endpoint: Endpoint, catalog: consumers.Catalog) -> None:
    """只注册已有处理函数的工具，应用授权不能代替工具部署。"""
    for name, description in DESCRIPTIONS.items():
        register_read(endpoint, name, description, catalog.read)
    register_read(
        endpoint,
        "get_measure",
        "按查询 API 名和定义版本批量核对已发布的合计口径、条件和依赖。"
        "missing 包括无声明、错版或不可见的引用。只返回定义，不计算结果。",
        catalog.measure,
        idempotent=True,
    )
    register_read(
        endpoint,
        "get_measure_v2",
        "按查询 API 名和定义版本批量核对合计、差额、余量及依赖，兼容原口径。"
        "仅返回定义。缺项、拒绝或失败时不要改用旧入口。",
        partial(catalog.measure, protocol=2),
        idempotent=True,
    )
    register_read(
        endpoint,
        "get_measure_v3",
        "按目录中的查询 API 名和定义版本批量核对合计、差额、余量、上级资格及依赖，兼容前两版。"
        "只返回定义。上级允许多个值时逐项精确匹配。missing 中的引用无法核实，缺项或失败时不要换版重试。",
        partial(catalog.measure, protocol=3),
        idempotent=True,
    )
