"""构造本地模型提供方的异常响应，用于验证建模任务的输入边界。"""

import json
from copy import deepcopy

from server.assist.contracts import MAX_OUTPUT_BYTES
from server.kernel import DomainError
from tests.fixtures.bindings import consumer_scope


def corrupt(raw, mode, job):
    if mode == "bad-json":
        return '{"operations": [__import__("os").system("not-executed")]}'
    if mode == "oversized-bytes":
        return " " * (MAX_OUTPUT_BYTES + 1)
    if mode == "unavailable":
        raise DomainError("MODEL_PROVIDER_UNAVAILABLE", "提供方不可用；请重试或改用 mock", 502)
    data = json.loads(raw)
    op = data["operations"][0]
    if mode in {"unknown", "approve"}:
        data["unexpected" if mode == "unknown" else "approved"] = True
    elif mode == "forged-source":
        op["sourceRefs"][0]["sourceId"] = "invented-output"
    elif mode == "forged-locator":
        op["sourceRefs"][0]["locator"] = "line:9999"
    elif mode == "self-source":
        op["sourceRefs"][0] = {"sourceId": op["value"]["rid"], "locator": "/"}
    elif mode == "empty":
        data["operations"] = []
        data["observations"] = []
    elif mode == "too-many":
        data["operations"] = [deepcopy(op) for _ in range(501)]
    elif mode == "delete":
        op["op"] = "deleteResource"
    elif mode == "scope":
        op["resourceKind"] = "scope"
        op["value"] = consumer_scope([], name="ForbiddenScope")
    elif mode == "protected":
        op["value"]["protected"] = True
    elif mode == "property-protected":
        op["value"]["properties"][0]["protected"] = True
    elif mode == "new-owner":
        op["value"]["owner"] = "claimed-owner"
    elif mode in {"owner", "rid", "apiName"}:
        op["value"][mode] += "Changed"
    elif mode == "property-apiName":
        op["value"]["properties"][0]["apiName"] = "changedKey"
    elif mode == "property-delete":
        op["value"]["properties"].pop()
    elif mode == "link-side":
        op["value"]["sourceToTarget"]["apiName"] += "Changed"
    elif mode == "candidate-observation":
        data["observations"] = [
            {
                "severity": "Advisory",
                "resourceRid": op["value"]["rid"],
                "message": "观察指向候选，但出处来自实际输入",
                "sourceRefs": deepcopy(op["sourceRefs"]),
            }
        ]
    elif mode == "metadata-structure":
        op["value"]["properties"][1]["required"] = False
    elif mode == "bad-reference":
        data["operations"][-1]["value"]["target"] = "NonexistentType"
    elif mode == "bad-type":
        op["value"]["properties"][0]["dataType"]["base"] = "notAType"
    elif mode == "bad-name":
        op["value"]["apiName"] = "invalid_name"
    elif mode == "extra-resource-field":
        op["value"]["silentlyIgnored"] = True
    elif mode == "disabled-kind":
        op["resourceKind"] = "actionType"
        op["value"]["kind"] = "actionType"
    elif mode == "wrong-kind":
        op["resourceKind"] = "linkType"
    elif mode == "create-null-target":
        op["targetRid"] = None
    elif mode == "missing-baseline":
        del data["base_version"]
    elif mode == "wrong-baseline":
        data["base_version"] += 1
    elif mode == "review-only":
        data["operations"] = []
    elif mode == "observation-source":
        data["observations"] = [
            {
                "severity": "Advisory",
                "resourceRid": None,
                "message": "伪造观察出处负例",
                "sourceRefs": [{"sourceId": "manual", "locator": "UI"}],
            }
        ]
    return json.dumps(data, ensure_ascii=False)
