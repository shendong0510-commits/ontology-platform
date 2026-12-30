"""行动工具与工作台共用授权、确认、提交和查证。"""

import mcp_types as mt

from ...infra.context import RequestContext
from ...infra.idempotency import Data
from ...modules.actions import api as actions
from ..server import Endpoint, Tool
from . import SCHEMAS, register_read


def register(
    endpoint: Endpoint, validation: actions.Validation, submissions: actions.Submissions
) -> None:
    async def submit(ctx: RequestContext, args: Data) -> Data:
        request = {k: v for k, v in args.items() if k != "idempotencyKey"}
        return (await submissions.submit(ctx, request, args["idempotencyKey"], agent=True)).body

    tool = Tool.load(
        SCHEMAS,
        "submit_action",
        "用户确认后提交。带上完整预检参数、确认凭据、运行编号和回执。超时先查证，重试沿用意图和幂等键。",
        "submit_action",
        submit,
    )
    tool.definition.annotations = mt.ToolAnnotations(
        read_only_hint=False, destructive_hint=False, idempotent_hint=True, open_world_hint=False
    )
    endpoint.tools["submit_action"] = tool
    register_read(
        endpoint,
        "check_action",
        "查证本人的提交意图。unknown 表示尚未查到，不能据此另开意图。",
        submissions.check,
    )

    register_read(
        endpoint,
        "describe_action",
        "查看行动的参数、提交条件和预计效果。submittable 只说明当前连接与成员的提交资格。",
        validation.describe,
    )
    register_read(
        endpoint,
        "validate_action",
        "按主键预检单个行动，逐条核对条件、补齐值和预计变化。"
        "仅当 status 为 met 且有 confirmation 时才可请用户确认，预检不会写入业务数据。",
        validation.validate,
    )
    register_read(
        endpoint,
        "list_action_candidates",
        "按授权范围列出行动可选对象。沿链接选取时给出起点键 from，保留返回的 optionKey 用于预检。",
        validation.candidates,
    )
    register_read(
        endpoint,
        "validate_actions",
        "对同一行动的 1 至 50 个选项按输入顺序检查。选定后仍须单项预检和用户确认，批量结果不能提交。",
        validation.validate_batch,
    )
