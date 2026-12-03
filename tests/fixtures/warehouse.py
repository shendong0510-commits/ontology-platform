"""提供独立档案的测试数据。"""

from pathlib import Path
from typing import Any

import duckdb

from tests.fixtures.bindings import object_map
from tests.fixtures.definitions import object_doc, property_doc


def create_warehouse(path: Path, *, rows: int = 5200) -> None:
    if path.exists():
        raise FileExistsError("示意数仓已存在，不会覆盖")
    path.parent.mkdir(parents=True, exist_ok=True)
    with duckdb.connect(str(path)) as db:
        db.execute("CREATE SCHEMA dwd")
        db.execute("CREATE SCHEMA ads")
        db.execute(
            "CREATE TABLE dwd.loans AS SELECT i::INTEGER AS loan_id, "
            "'借阅需求 ' || i::VARCHAR AS loan_title, "
            "(i % 17)::INTEGER AS quantity, "
            "CASE WHEN i % 3 = 0 THEN '待借出' ELSE '已借出' END AS loan_status "
            "FROM range(1, ?) AS r(i)",
            [rows + 1],
        )
        db.execute(
            "CREATE TABLE ads.loan_summary AS SELECT loan_status AS status_id, "
            "'借阅汇总 · ' || loan_status AS summary_name, count(*)::INTEGER AS loan_count, "
            "sum(quantity)::INTEGER AS quantity_total FROM dwd.loans GROUP BY loan_status"
        )


def warehouse_models(assets: list[dict[str, Any]]) -> list[dict[str, Any]]:
    result = []
    for schema, name, api, label, mapping, numbers in (
        (
            "dwd",
            "loans",
            "WarehouseLoan",
            "借阅需求明细",
            {
                "id": "loan_id",
                "name": "loan_title",
                "quantity": "quantity",
                "status": "loan_status",
            },
            {"id", "quantity"},
        ),
        (
            "ads",
            "loan_summary",
            "LoanSummary",
            "借阅状态汇总",
            {
                "id": "status_id",
                "name": "summary_name",
                "loanCount": "loan_count",
                "quantityTotal": "quantity_total",
            },
            {"loanCount", "quantityTotal"},
        ),
    ):
        table = next(a for a in assets if a.get("locator") == {"schema": schema, "table": name})
        definition = object_doc(api)
        definition["displayName"] = label
        definition["properties"] = [property_doc(field, api) for field in mapping]
        for prop in definition["properties"]:
            if prop["apiName"] in numbers:
                prop["dataType"]["base"] = "integer"
        result.extend([definition, object_map(api, table["assetId"], mapping)])
    return result


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="创建独立示意数仓；已有文件不会覆盖")
    parser.add_argument("path", type=Path)
    args = parser.parse_args()
    create_warehouse(args.path.resolve())
    print("已创建示意数仓：DWD 5200 行、ADS 2 行；测试资料。")
