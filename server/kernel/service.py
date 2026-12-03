"""将发布、历史、读取、身份、交换和函数服务组装成领域入口。"""

from server.kernel.access.tokens import TokenService
from server.kernel.functions.function_service import FunctionService
from server.kernel.governance.exchange import ExchangeService
from server.kernel.governance.history_restore import HistoryRestoreService
from server.kernel.governance.merging import FAULT_POINTS as FAULT_POINTS
from server.kernel.governance.merging import MergeService
from server.kernel.governance.rebase import RebaseService
from server.kernel.governance.views import ViewService
from server.kernel.objects.saved_object_sets import SavedObjectSetService


class OntologyService(
    MergeService,
    RebaseService,
    HistoryRestoreService,
    SavedObjectSetService,
    TokenService,
    ViewService,
    ExchangeService,
    FunctionService,
):
    """HTTP 和 MCP 共用的领域服务入口，权限和审计规则在服务内执行。"""
