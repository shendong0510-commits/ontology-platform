"""保存回执和重开详情共用的单项静态检查。"""

from ...infra.idempotency import Data
from ..ontology import api as ontology


def check_definition(document: Data) -> list[Data]:
    """只根据本次保存的正文重建回执，不把样本当作发布检查证据。"""
    if document["kind"] == "objectType":
        return check_object(document)
    issues: list[Data] = []

    def issue(path: str, reason: str, severity: str = "blocking") -> None:
        issues.append(
            {
                "stableId": document["stableId"],
                "pointer": path,
                "reason": reason,
                "severity": severity,
            }
        )

    if document["kind"] in (
        "valueType",
        "sharedProperty",
        "interface",
        "function",
        "query",
        "actionType",
    ):
        if not document.get("name", "").strip():
            issue("/name", "请填写业务名称。")
        if not ontology.valid_api_name(document.get("apiName", "")):
            issue("/apiName", "请填写以大写字母开头的 API 名。")
        if document["kind"] == "interface":
            if not document["properties"]:
                issue("/properties", "请添加接口属性。")
            used: set[str] = set()
            for i, field in enumerate(document["properties"]):
                path = f"/properties/{i}/"
                if not field.get("name", "").strip():
                    issue(path + "name", "请填写接口属性名称。")
                if "baseType" not in field:
                    issue(path + "baseType", "请选择接口属性类型。")
                name = field.get("apiName", "")
                if not ontology.valid_api_name(name, prop=True) or name.lower() in used:
                    issue(path + "apiName", "请填写以小写字母开头且不重复的属性 API 名。")
                used.add(name.lower())
        return issues

    if not ontology.valid_api_name(document.get("apiName", "")):
        issue("/apiName", "请填写大写字母开头的链接 API 名。")
    for side, end in document["ends"].items():
        path = f"/ends/{side}/"
        if not end.get("name", "").strip():
            issue(path + "name", "填写从这一端看到的业务名称。")
        if not end.get("sentence", "").strip():
            issue(path + "sentence", "用一句话说明从这一端能看到多少个对方。")
        if not ontology.valid_api_name(end.get("apiName", ""), prop=True):
            issue(path + "apiName", "请填写小写字母开头的端 API 名。")
    if document["cardinality"] == "oneToOne":
        issue("/source/property", "一对一的非空外键须全表唯一，待正式核验。", "warning")
    elif document["source"]["kind"] == "joinTable":
        issue("/source/table", "关联表两列须非空且成对唯一，待正式核验。", "warning")
    return issues


def check_object(document: Data) -> list[Data]:
    """回执按这次保存的顺序定位字段，属性改名或换序后仍可按稳定标识找到。"""
    issues: list[Data] = []

    def check(entry: Data, path: str, reason: str, *, warning: bool = False) -> None:
        issues.append(
            {
                "stableId": entry["stableId"],
                "pointer": path,
                "reason": reason,
                "severity": "warning" if warning else "blocking",
            }
        )

    required = {
        "name": "填写对象名称。",
        "grain": "说明一个对象代表什么。",
        "source": "补充对象的数据来源。",
        "primaryKey": "选择主键。",
        "title": "选择标题属性。",
        "dataScope": "选择数据范围。",
    }
    if document.get("dataScope") == "plant":
        required["plantPropertyId"] = "选择范围属性。"
    if document.get("source", {}).get("kind") == "table":
        required["systemOfRecord"] = "填写最初记录数据的权威来源。"
        check(document, "/source", "主键与来源待全量核验。", warning=True)
    for field, reason in required.items():
        if not document.get(field) or not str(document[field]).strip():
            check(document, "/" + field, reason)
    if not ontology.valid_api_name(document.get("apiName", "")):
        check(document, "/apiName", "使用大写字母开头的 API 名，只含英文字母和数字，最长 64 位。")
    if not document.get("description", "").strip():
        check(document, "/description", "补充业务说明。", warning=True)

    names: set[str] = set()
    for i, prop in enumerate(document["properties"]):
        path = f"/properties/{i}/"
        if not prop.get("name", "").strip():
            check(prop, path + "name", "填写属性名称。")
        api_name = prop.get("apiName", "")
        if not ontology.valid_api_name(api_name, prop=True):
            check(
                prop,
                path + "apiName",
                "使用小写字母开头的 API 名，只含英文字母和数字，最长 64 位。",
            )
        elif api_name.lower() in names:
            check(prop, path + "apiName", "与本类型的其他属性重名，请修改 API 名。")
        names.add(api_name.lower())
        if "baseType" not in prop:
            check(prop, path + "baseType", "选择属性类型。")
        if "source" not in prop:
            check(prop, path + "source", "补充属性的值来源。")
        if (
            document.get("source", {}).get("kind") == "action"
            and document.get("primaryKey") == prop["stableId"]
            and prop.get("baseType") != "string"
        ):
            check(document, "/primaryKey", "行动供数的对象须使用文本主键。")
        if prop.get("role") == "quantity" and not (
            prop.get("unit", {}).get("fixed", "").strip()
            or prop.get("unit", {}).get("fromProperty")
        ):
            check(prop, path + "unit", "缺少单位的数量不能相加。", warning=True)
    return issues
