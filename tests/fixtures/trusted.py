"""登记图书借阅的测试函数，供隔离的可信计算检查使用。"""

from pathlib import Path

from server.kernel.functions.trusted_registry import Registration

BRANCH_BUNDLES = Registration(
    id="library.loan-bundles",
    version="1.0.0",
    signature_version="1.0.0",
    parameters=[
        {
            "apiName": "branch",
            "required": True,
            "dataType": {"base": "objectRef", "array": False, "objectType": "LibraryBranch"},
        }
    ],
    returns={"base": "integer", "array": False},
    inputs={
        "pagesRead": {
            "op": "relationAggregate",
            "path": [{"linkType": "BranchLoans", "side": "loans", "targetType": "LoanRecord"}],
            "metric": {"op": "sum", "property": "pagesRead"},
            "filter": {
                "property": "status",
                "op": "eq",
                "value": {"op": "literal", "base": "string", "value": "open"},
            },
        }
    },
    package=Path(__file__).with_name("loan_bundles.py"),
    pinned_digest="645c55fbf40863c1bf6c2eed40d3e2013f383f223e2fecb711571b1c425895d8",
)
