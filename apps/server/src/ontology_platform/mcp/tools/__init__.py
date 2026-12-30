"""按能力组织工具适配器，业务逻辑由对应模块执行。"""

from pathlib import Path

import mcp_types as mt

from ..server import Endpoint, Handler, Tool

SCHEMAS = Path(__file__).parents[2] / "generated/mcp"


def register_read(
    endpoint: Endpoint,
    name: str,
    description: str,
    handle: Handler,
    *,
    idempotent: bool | None = None,
) -> None:
    """读取工具按契约名称登记，调用时另行检查当前连接的授权。"""
    tool = Tool.load(SCHEMAS, name, description, name, handle)
    tool.definition.annotations = mt.ToolAnnotations(
        read_only_hint=True, idempotent_hint=idempotent, open_world_hint=False
    )
    endpoint.tools[name] = tool
