"""验证HTTP 接口在临时档案中的行为。"""

from datetime import date, datetime
from io import BytesIO

import pytest

from server.kernel.binding.upload_parser import MAX_UPLOAD_BYTES, MAX_UPLOAD_ROWS, parse_upload
from server.kernel.storage.errors import DomainError
from tests.fixtures.http_host import error, success
from tests.rest.in_process import profile_host


def test_csv_types_preserve_keys_and_compare_exact_decimals():
    data = (
        "编号,数量,金额,启用,日期,时点,备注\r\n"
        '001,-2,3.50,TRUE,2026-10-22,2026-10-22T08:00:00+08:00,"甲,乙"\r\n'
        '002,,3.500,false,2026-10-23,2026-10-23T01:00:00Z,"二\n行"\r\n'
    ).encode()
    parsed = parse_upload("one.csv", data)
    assert [c["dataType"]["base"] for c in parsed["columns"]] == [
        "string",
        "integer",
        "decimal",
        "boolean",
        "date",
        "timestamp",
        "string",
    ]
    assert parsed["rows"][0] == {
        "编号": "001",
        "数量": -2,
        "金额": "3.50",
        "启用": True,
        "日期": "2026-10-22",
        "时点": "2026-10-22T00:00:00.000Z",
        "备注": "甲,乙",
    }
    assert parsed["nullCounts"]["数量"] == 1 and parsed["rows"][1]["备注"] == "二\n行"
    assert "编号" in parsed["candidateKeys"] and "金额" not in parsed["candidateKeys"]
    with pytest.raises(DomainError, match="无法转成") as exc:
        parse_upload("one.csv", data, column_types={"备注": "integer"})
    assert exc.value.details[0] == {"row": 2, "column": "备注", "base": "integer"}
    with pytest.raises(DomainError) as too_big:
        parse_upload("large.csv", b"," * (MAX_UPLOAD_BYTES + 1))
    assert too_big.value.status == 413
    with pytest.raises(DomainError) as too_long:
        parse_upload("long.csv", b"id\n" + b"x\n" * (MAX_UPLOAD_ROWS + 1))
    assert too_long.value.status == 413


def test_xlsx_selected_sheet_preview_confirm_and_formula_rejection(tmp_path):
    from openpyxl import Workbook

    book = Workbook()
    book.active.title = "说明"
    book.active.append(["备注"])
    book.active.append(["先读说明"])
    sheet = book.create_sheet("订单Ａ")
    sheet.append(["编号", "发货日", "更新时点"])
    sheet.append(["A01", date(2026, 11, 1), datetime(2026, 11, 1, 14, 2, 0)])
    formula = book.create_sheet("计算")
    formula.append(["小计"])
    formula.append(["=1+2"])
    output = BytesIO()
    book.save(output)
    content = output.getvalue()
    with profile_host(tmp_path) as host:
        profile = host.archive()

        def preview(**fields):
            return profile.req(
                "POST",
                "/asset-imports/preview",
                data={"assetId": "loans", **fields},
                files={"file": ("订单.xlsx", content)},
            )

        assert success(preview())["sheet"] == "说明"
        error(preview(sheet="不存在"), 422, "ASSET_SHEET_NOT_FOUND")
        error(preview(sheet="计算"), 422, "ASSET_FILE_INVALID")
        selected = success(preview(sheet="订单Ａ"))
        assert selected["items"] == [
            {"编号": "A01", "发货日": "2026-11-01", "更新时点": "2026-11-01T14:02:00.000Z"},
        ]
        success(profile.req("POST", f"/asset-imports/{selected['previewId']}/confirm", json={}))
        assert success(profile.req("GET", "/assets/loans/preview"))["items"] == selected["items"]
