"""在测试进程登记借阅分配示例，生产服务的登记表保持独立。"""

from pathlib import Path

from server.kernel.functions.trusted_registry import Registration

ALLOCATION = Registration(
    id="library.allocate-pages",
    version="1.0.0",
    signature_version="1.0.0",
    parameters=[
        {
            "apiName": "record",
            "required": True,
            "dataType": {"base": "objectRef", "array": False, "objectType": "LoanRecord"},
        },
        {"apiName": "asOf", "required": True, "dataType": {"base": "timestamp", "array": False}},
        {"apiName": "through", "required": True, "dataType": {"base": "date", "array": False}},
        {"apiName": "capacity", "required": True, "dataType": {"base": "integer", "array": False}},
    ],
    returns={"base": "decimal", "array": False},
    inputs={
        "focus": {"op": "property", "name": "id"},
        "capacity": {"op": "parameter", "name": "capacity"},
        "queue": {
            "op": "rows",
            "start": {"parameter": "record"},
            "path": [
                {"linkType": "BranchLoans", "side": "branch", "targetType": "LibraryBranch"},
                {"linkType": "BranchLoans", "side": "loans", "targetType": "LoanRecord"},
            ],
            "fields": ["pagesRead", "updatedAt", "day"],
            "filters": [
                {
                    "property": "status",
                    "op": "eq",
                    "value": {"op": "literal", "base": "string", "value": "open"},
                },
                {
                    "property": "updatedAt",
                    "op": "lte",
                    "value": {"op": "parameter", "name": "asOf"},
                },
                {
                    "property": "day",
                    "op": "between",
                    "lower": {"op": "literal", "base": "date", "value": "2026-10-01"},
                    "upper": {"op": "parameter", "name": "through"},
                },
                {"property": "closedAt", "op": "isNull"},
            ],
            "sort": [
                {"property": "priority", "direction": "desc"},
                {"property": "updatedAt", "direction": "asc"},
            ],
            "maxRows": 500,
        },
    },
    package=Path(__file__).with_name("allocate_pages.py"),
    pinned_digest="be848bbcbf2a77b18f30f2efead5c5936cfdc10442e61d929050b7810a48196e",
)
