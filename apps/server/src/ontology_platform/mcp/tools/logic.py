"""函数调用和口径解释都使用已发布的定义与当前请求身份。"""

from ...modules.logic import api as logic
from ..server import Endpoint
from . import register_read


def register(endpoint: Endpoint, service: logic.Execution) -> None:
    register_read(
        endpoint,
        "get_metrics",
        "用 list_action_candidates 返回的选项键和读取清单计算同一口径的指标。"
        "按原顺序返回值、单位、未知原因和读取依据。先用 validate_actions 检查适用性，"
        "仅比较有值且符合条件的选项。",
        service.metrics,
        idempotent=True,
    )
    register_read(
        endpoint,
        "call_function",
        "按 API 名调用已发布的规则或登记查询。规则提供主体键，查询可以附加筛选和分页。"
        "表达式按返回版本用 get_rule 复算，Python 函数按清单和制品摘要追溯。"
        "读取原始属性用 query_objects。",
        service.call,
        idempotent=True,
    )
    register_read(
        endpoint,
        "get_rule",
        "按 call_function 返回的 id 和 version 取完整表达式，用返回的输入复算各输出。"
        "只读定义，不重新取业务数据。",
        service.rule,
        idempotent=True,
    )
