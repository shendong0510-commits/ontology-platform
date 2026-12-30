"""按部署的只读授权检测目录。只保存各项结论，试读值不会离开检测过程。"""

import asyncio
import re
from contextlib import AsyncExitStack
from dataclasses import dataclass, field
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from asyncmy.errors import Error
from pydantic import ValidationError

from ...infra.clock import now
from ...infra.doris import DorisReader, DorisSettings, RowLimitExceeded, open_doris
from ...infra.errors import DomainError, field_error
from ...infra.idempotency import Data
from ...infra.tracing import Trace
from .metadata import MetadataError, MetadataSettings, Service

CHECKS = (
    "connectivity",
    "readOnly",
    "listing",
    "systemTables",
    "snapshotRead",
    "metadata",
    "schemaHistory",
)
UNAVAILABLE = (Error, OSError, EOFError, RowLimitExceeded, ValidationError)
NO_TABLE = "当前范围内没有可见表。有表和快照后可重新检测。"
NO_SNAPSHOT = "表尚无快照。首次写入后可重新检测。"
REMEDY = {
    "connectivity": "无法连接 Doris，请检查服务地址、网络和只读账号。",
    "readOnly": "无法确认只读权限，请运维人员检查账号的读取和写入授权。",
    "listing": "无法列出目录，请检查目录服务和所选命名空间的访问权限。",
    "systemTables": "无法核对系统表，请检查快照元数据和读取权限。",
    "snapshotRead": "无法按指定快照读取，请检查快照和数据文件的可用性。",
    "metadata": "无法读取元数据，请检查服务配置和凭据。",
}


def identifier(name: str) -> str:
    """目录、命名空间和表名分别引用，不能把调用方输入拼成路径表达式。"""
    return "`" + name.replace("`", "``") + "`"


def validate(config: Data, services: dict[str, Service]) -> None:
    """目录存在性由在线检测核对，元数据服务只接受部署时登记的名称。"""
    fields = []
    for key in ("name", "catalog"):
        if not config[key].strip() or "\x00" in config[key]:
            fields.append(field_error([key], "请填写有效的名称。"))
    if any(not n.strip() or "\x00" in n for n in config.get("namespaces", [])):
        fields.append(field_error(["namespaces"], "请核对命名空间。"))
    if config.get("sourceTimezone") is not None:
        try:
            ZoneInfo(config["sourceTimezone"])
        except ValueError, OSError, ZoneInfoNotFoundError:
            fields.append(field_error(["sourceTimezone"], "请选择有效的 IANA 时区。"))
    if config.get("metadataService") is not None and config["metadataService"] not in services:
        fields.append(field_error(["metadataService"], "请选择已登记的元数据服务。"))
    if fields:
        raise DomainError("invalid_input", fields=fields)


def version_supports_history(comment: str) -> bool:
    """只认 Doris 构建版本，协议兼容版本不能证明改列后仍能读取旧快照。"""
    match = re.search(r"(?i)\bdoris[- ](\d+)\.(\d+)\.(\d+)\b", comment)
    return bool(match and tuple(map(int, match.groups())) >= (4, 1, 5))


def read_only(rows: list[tuple[Any, ...]]) -> bool:
    """只看本账号的有效授权，包含继承的权限，无法证明时拒绝启用。"""
    grants = {
        p.lower()
        for entry in rows
        for value in entry[4:]
        for p in re.findall(r"[A-Za-z_]+_priv\b", str(value), re.IGNORECASE)
    }
    return "select_priv" in grants and grants <= {"select_priv", "usage_priv", "show_view_priv"}


@dataclass(frozen=True)
class Sample:
    namespace: str
    table: str
    main: int
    recent: set[int]


@dataclass
class Probe:
    """进程内按需建立共享读取池。目录故障不影响登录、查看历史或停用连接。"""

    settings: DorisSettings | None = None
    services: dict[str, Service] = field(default_factory=lambda: MetadataSettings().services())
    stack: AsyncExitStack = field(default_factory=AsyncExitStack)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    reader: DorisReader | None = None

    async def query(
        self, trace: Trace, sql: str, *args: object, describe: bool = False
    ) -> list[tuple[Any, ...]]:
        async with self.lock:
            if self.reader is None:
                self.reader = await self.stack.enter_async_context(
                    open_doris(self.settings or DorisSettings())
                )
        return await self.reader.query(sql, args, trace=trace, describe=describe)

    async def catalogs(self, trace: Trace) -> list[str]:
        """SHOW CATALOGS 的其他列不传给浏览器。"""
        rows = await self.query(trace, "SHOW CATALOGS")
        return sorted(str(r[1]) for r in rows if str(r[2]).lower() == "iceberg")

    async def namespaces(self, trace: Trace, catalog: str, allowed: list[str]) -> list[str]:
        """空命名空间也保留在目录中，系统命名空间不可选。"""
        rows = await self.query(trace, f"SHOW DATABASES FROM {identifier(catalog)}")
        return [
            ns
            for (ns,) in rows
            if ns.lower() not in {"information_schema", "mysql", "__internal_schema"}
            and (not allowed or ns in allowed)
        ]

    async def tables(self, trace: Trace, catalog: str, allowed: list[str]) -> list[tuple[str, str]]:
        names = await self.namespaces(trace, catalog, allowed)
        return await self.list_tables(trace, catalog, names)

    async def list_tables(
        self, trace: Trace, catalog: str, names: list[str]
    ) -> list[tuple[str, str]]:
        """仅枚举允许范围内的表。"""
        prefix = identifier(catalog)
        result: list[tuple[str, str]] = []
        for namespace in names:
            tables = await self.query(trace, f"SHOW TABLES FROM {prefix}.{identifier(namespace)}")
            result.extend((namespace, row[0]) for row in tables)
        return result

    async def sample(
        self, trace: Trace, catalog: str, tables: list[tuple[str, str]]
    ) -> Sample | None:
        """空的系统表也算可读，继续寻找首张有主分支快照的表。"""
        for namespace, table in tables:
            prefix = f"{identifier(catalog)}.{identifier(namespace)}."
            refs = await self.query(
                trace,
                f"SELECT snapshot_id FROM {prefix}{identifier(table + '$refs')} WHERE name='main'",
            )
            snapshots = await self.query(
                trace,
                f"SELECT snapshot_id FROM {prefix}{identifier(table + '$snapshots')} "
                "ORDER BY committed_at DESC, snapshot_id DESC LIMIT 5",
            )
            if bool(refs) != bool(snapshots):
                raise ValueError
            if refs:
                return Sample(namespace, table, int(refs[0][0]), {int(r[0]) for r in snapshots})
        return None

    async def run(self, trace: Trace, config: Data, *, registering: bool = False) -> Data:
        """以同一张表核对两端。没有样本只豁免对应项，错误或超时不算空目录。"""
        key = "connectivity"
        results: dict[str, Data] = {}
        service_name = config.get("metadataService")
        service = self.services.get(service_name) if service_name else None
        catalog = config["catalog"]
        deadline = asyncio.get_running_loop().time() + 30

        def limit() -> asyncio.Timeout:
            return asyncio.timeout_at(min(deadline, asyncio.get_running_loop().time() + 10))

        def mark(item: str, state: str = "passed", reason: str = "") -> None:
            results[item] = {"key": item, "status": state}
            if reason:
                results[item]["reason"] = reason

        if not service_name:
            mark("metadata", "unconfigured")
        elif not service:
            mark("metadata", "failed", "元数据服务已移除，请重新选择。")
        else:
            try:
                service.credential()
            except MetadataError as exc:
                mark("metadata", "failed", str(exc))

        try:
            async with limit():
                version = (await self.query(trace, "SELECT @@version_comment"))[0][0]
                mark(key)
                if version_supports_history(version):
                    mark("schemaHistory")
                else:
                    mark(
                        "schemaHistory",
                        "unverified",
                        "当前版本未验证改列后的历史读取，已关闭此能力。",
                    )
            key = "readOnly"
            async with limit():
                if not read_only(await self.query(trace, "SHOW GRANTS")):
                    raise ValueError
                mark(key)
            key = "listing"
            async with limit():
                if catalog not in await self.catalogs(trace):
                    if registering:
                        raise DomainError(
                            "invalid_input",
                            fields=[field_error(["catalog"], "请选择当前可见的 Iceberg 目录。")],
                        )
                    raise ValueError
                tables = await self.tables(trace, catalog, config.get("namespaces", []))
                mark(key)
            key = "systemTables"
            async with limit():
                sample = await self.sample(trace, catalog, tables)
                if tables:
                    mark(key)
                else:
                    mark(key, "unverified", NO_TABLE)
            key = "snapshotRead"
            if sample is None:
                reason = NO_SNAPSHOT if tables else NO_TABLE
                mark(key, "unverified", reason)
                if "metadata" not in results:
                    mark("metadata", "unverified", reason)
            else:
                table = ".".join(map(identifier, (catalog, sample.namespace, sample.table)))
                async with limit():
                    await self.query(
                        trace, f"SELECT * FROM {table} FOR VERSION AS OF %s LIMIT 1", sample.main
                    )
                    mark(key)
                if service and "metadata" not in results:
                    key = "metadata"
                    async with limit():
                        await service.verify(
                            sample.namespace, sample.table, sample.main, sample.recent
                        )
                        mark(key)
        except TimeoutError:
            mark(key, "failed", "检测超时，请检查服务负载后重试。")
        except MetadataError as exc:
            mark(key, "failed", str(exc))
        except (*UNAVAILABLE, ValueError, IndexError, TypeError):
            mark(key, "failed", REMEDY[key])
        for item in CHECKS:
            if item not in results:
                mark(item, "unverified", "请修复前面的检测项后重试。")
        basic_ok = all(
            results[k]["status"] == "passed" for k in ("connectivity", "readOnly", "listing")
        )
        can_read = all(results[k]["status"] != "failed" for k in ("systemTables", "snapshotRead"))
        return {
            "checkedAt": now().isoformat(),
            "canEnable": basic_ok and can_read,
            "checks": [results[k] for k in CHECKS],
        }
