"""执行转发客户端。仅传递命名输入，回包按本地的版本和主体清单复核。"""

import asyncio
import json
from dataclasses import dataclass, field
from typing import Any, Never

from ...infra import canonical
from ...infra.errors import DomainError
from ...infra.idempotency import Data
from ..ontology import api as ontology
from .evaluation import earliest
from .expressions import matches


def _kinds(doc: Data, graph: ontology.DefinitionGraph) -> Data:
    result: Data = {}
    for name, spec in doc["inputs"].items():
        if via := spec["source"].get("objects"):
            target = graph.effective(via["objectType"])
            types = {p["stableId"]: p["baseType"] for p in target["properties"] if "baseType" in p}
            result[name] = {
                "key": types[target["primaryKey"]],
                **{key: types[stable] for key, stable in via["select"].items()},
            }
        else:
            result[name] = spec["type"]
    return result


def valid_rows(rows: Any, types: Data) -> bool:
    return isinstance(rows, list) and all(
        isinstance(row, dict)
        and row.keys() == types.keys()
        and all(
            (name != "key" and row[name] is None) or matches(row[name], kind)
            for name, kind in types.items()
        )
        for row in rows
    )


def artifact_error() -> DomainError:
    return DomainError("internal_error", "登记清单或制品与实现不符，请核对登记版本。")


def _error(kind: object) -> Never:
    if kind == "busy":
        raise DomainError("rate_limited", "执行排队超过 2 秒，请稍后重试。", retry_after=1)
    if kind == "timeout":
        raise DomainError("query_timeout", "函数执行超过 2 秒，请减少主体后重试。")
    if kind == "artifact":
        raise artifact_error()
    if kind == "memory":
        raise DomainError("limit_exceeded", "函数内存超过 256 MiB。", limit="memory")
    if kind == "size":
        raise DomainError("limit_exceeded", "函数输入或输出过大，请减少主体或选列。", limit="bytes")
    raise DomainError("dependency_unavailable", "执行服务不可用，请稍后重试。")


def _unique(pairs: list[tuple[str, Any]]) -> Data:
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError
    return data


async def exchange(address: str, request: Data) -> list[Data]:
    raw = canonical.encode(request)
    if len(raw) > 16 << 20:
        _error("size")
    try:
        async with asyncio.timeout(5):
            host, port = address.split(":")
            if host != "127.0.0.1":
                _error("unavailable")
            reader, writer = await asyncio.open_connection(host, int(port))
            try:
                writer.write(len(raw).to_bytes(4, "big"))
                writer.write(raw)
                await writer.drain()
                size = int.from_bytes(await reader.readexactly(4), "big")
                if size > 1 << 20:
                    _error("size")
                reply = await reader.readexactly(size)
            finally:
                writer.close()
        data = json.loads(reply.decode(), object_pairs_hook=_unique)
        if not isinstance(data, dict) or b"\\u0000" in canonical.encode(data):
            _error("unavailable")
        if isinstance(data.get("error"), dict):
            _error(data["error"].get("kind"))
        results = data.get("results")
        subjects = request["subjects"]
        if not isinstance(results, list) or len(results) != len(subjects):
            _error("unavailable")
        for item, subject in zip(results, subjects, strict=True):
            if (
                not isinstance(item, dict)
                or type(item.get("key")) is not type(subject["key"])
                or item["key"] != subject["key"]
            ):
                _error("unavailable")
        return results
    except OSError, ValueError, RecursionError, asyncio.IncompleteReadError:
        _error("unavailable")


def _apply(doc: Data, target: Data, item: Data, generated: str | None, trial: bool) -> None:
    declared = doc["outputs"]
    values = item.get("outputs")
    if (
        item.keys() != {"key", "outputs"}
        or not isinstance(values, dict)
        or values.keys() != declared.keys()
        or any(v is not None and not matches(v, declared[k]["type"]) for k, v in values.items())
    ):
        if trial:
            issue = item.get("failed")
            if (
                isinstance(issue, dict)
                and isinstance(issue.get("type"), str)
                and isinstance(issue.get("message"), str)
            ):
                lines = issue["message"].splitlines()
                target["failed"] = {
                    "type": issue["type"][:80],
                    "message": lines[0][:240] if lines else "",
                }
            else:
                target["failed"] = {"type": "TypeError", "message": "请核对返回的输出名称和类型。"}
        return
    for name, value in values.items():
        if value is None:
            continue
        output = declared[name]
        known: Data = {"value": value}
        if "unit" in output:
            known["unit"] = output["unit"]
        if generated and output.get("metric", {}).get("forecast"):
            known["generatedAt"] = generated
        target["outputs"][name] = known


@dataclass
class Batch:
    """每个版本共用一次调用。只要缺一项输入，该主体就留在平台内。"""

    doc: Data
    types: Data
    subjects: list[Data] = field(default_factory=list)
    targets: list[tuple[Data, str | None]] = field(default_factory=list)

    @classmethod
    def for_doc(cls, doc: Data, graph: ontology.DefinitionGraph) -> Batch | None:
        if doc["implementation"]["kind"] != "python":
            return None
        return cls(doc, _kinds(doc, graph))

    def add(
        self, key: str | int, values: Data, result: Data, coverage: dict[str, str | None] | None
    ) -> None:
        shown = result["inputs"]
        missing = sorted(name for name, item in shown.items() if "unknown" in item)
        result["outputs"] = {k: {"unknown": True, "missing": missing} for k in self.doc["outputs"]}
        if not missing:
            inputs = {
                name: values[name] if "rows" in item else item["value"]
                for name, item in shown.items()
            }
            self.subjects.append({"key": key, "values": inputs})
            self.targets.append((result, earliest(list(coverage.values())) if coverage else None))

    async def run(self, address: str | None, zone: str | None, trial: bool) -> None:
        if not self.subjects:
            return
        if not zone and any(
            "timestamp" in t.values() if isinstance(t, dict) else t == "timestamp"
            for t in self.types.values()
        ):
            raise DomainError("data_unavailable", "请先设置业务时区。")
        if not address:
            _error("unavailable")
        impl = self.doc["implementation"]
        request = {
            **{k: impl[k] for k in ("manifest", "artifact", "entry", "module", "function")},
            "inputs": self.types,
            "outputs": {name: spec["type"] for name, spec in self.doc["outputs"].items()},
            "timezone": zone,
            "subjects": self.subjects,
        }
        results = await exchange(address, request)
        for (target, generated), item in zip(self.targets, results, strict=True):
            _apply(self.doc, target, item, generated, trial)
