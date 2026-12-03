"""固定样例提供方，用于离线走通草稿与审阅流程，不代表模型质量。"""

import asyncio
from copy import deepcopy
from typing import Any
from uuid import NAMESPACE_URL, uuid5

from server.kernel.ontology.models import DEFAULT_OWNER, RID_NAMESPACE
from server.kernel.storage.normalization import canonical_json

from .contracts import MOCK_NOTICE


def common(kind: str, name: str, job_id: str) -> dict[str, Any]:
    return {
        "kind": kind,
        "rid": f"{RID_NAMESPACE}.{kind}.{uuid5(NAMESPACE_URL, job_id + '/' + name)}",
        "apiName": name,
        "displayName": name + "（固定样例）",
        "description": MOCK_NOTICE,
        "aliases": [],
        "status": "experimental",
        "owner": DEFAULT_OWNER,
        "protected": False,
        "version": 1,
    }


def object_example(name: str, job_id: str) -> dict[str, Any]:
    return {
        **common("objectType", name, job_id),
        "primaryKey": "id",
        "titleProperty": "label",
        "properties": [
            {
                **common("property", field, job_id + name),
                "dataType": {"base": "string", "array": False},
                "required": True,
                "visibility": "normal",
                "sharedPropertyType": None,
                "valueType": None,
            }
            for field in ("id", "label")
        ],
        "implements": [],
        "capabilities": {},
    }


async def generate(job: dict[str, Any], prompt: dict[str, Any]) -> str:
    await asyncio.sleep(0)
    data = prompt["data"]
    task = job["taskType"]
    evidence = data["evidence"]
    source = next(iter(evidence))
    if task in {"draftFromTable", "extractFromDocument"}:
        wanted = "table" if task == "draftFromTable" else "document"
        source = next(item["sourceId"] for item in data["inputs"] if item["kind"] == wanted)
    ref = [{"sourceId": source, "locator": evidence[source][0]}]
    operations = []
    observations = []
    suffix = job["id"].replace("-", "")[:10]
    if task in {"draftFromTable", "extractFromDocument"}:
        name = ("TableCandidate" if task == "draftFromTable" else "DocumentCandidate") + suffix
        value = object_example(name, job["id"])
        operations.append(
            {
                "opId": "example-create",
                "op": "createResource",
                "resourceKind": "objectType",
                "rationale": "固定对象与属性样例，须人审确认业务含义",
                "sourceRefs": ref,
                "value": value,
            }
        )
        if task == "extractFromDocument":
            peer = object_example("DocumentPeer" + suffix, job["id"])
            link = {
                **common("linkType", "DocumentRelation" + suffix, job["id"]),
                "source": name,
                "target": peer["apiName"],
                "sourceToTarget": {
                    "apiName": "peer",
                    "displayName": "关联（固定样例）",
                    "cardinality": "ONE",
                },
                "targetToSource": {
                    "apiName": "origins",
                    "displayName": "来源（固定样例）",
                    "cardinality": "MANY",
                },
            }
            for index, doc in enumerate((peer, link)):
                operations.append(
                    {
                        "opId": "example-extra-" + str(index),
                        "op": "createResource",
                        "resourceKind": doc["kind"],
                        "rationale": "固定链接及端点样例，出处不代表事实获认可",
                        "sourceRefs": ref,
                        "value": doc,
                    }
                )
        else:
            observations.append(
                {
                    "severity": "Advisory",
                    "resourceRid": None,
                    "message": "挂接建议（固定样例）：请人工核对列与属性后另建挂接改动单",
                    "sourceRefs": ref,
                }
            )
    else:
        value = deepcopy(data["resources"][0])
        value["description"] = value["description"][:3900] + "；固定样例：请人工核对术语与共享影响"
        operations.append(
            {
                "opId": "example-metadata",
                "op": "replaceResource",
                "resourceKind": value["kind"],
                "targetRid": value["rid"],
                "expectedResourceVersion": value["version"],
                "rationale": "固定元数据修改，不表示模型理解了业务",
                "sourceRefs": ref,
                "value": value,
            }
        )
        if task == "reviewOntology":
            observations.append(
                {
                    "severity": "Advisory",
                    "resourceRid": value["rid"],
                    "message": "固定观察：请人工检查共享概念与跨域依赖；业务问题仅作为自由文本输入",
                    "sourceRefs": ref,
                }
            )
    return canonical_json(
        {
            "base_version": data["base_version"],
            "summary": MOCK_NOTICE,
            "operations": operations,
            "observations": observations,
        }
    )
