"""在一个目录范围读取元数据，保留可复核的快照谱系，不保存湖表行与存储地址。"""

import json
from dataclasses import dataclass, field
from datetime import datetime
from uuid import UUID

from ...infra.canonical import digest
from ...infra.idempotency import Data
from ...infra.tracing import Trace
from .metadata import MetadataError
from .probe import Probe, identifier
from .structure import descriptor, from_doris, from_iceberg, schema_key


@dataclass(frozen=True)
class Location:
    catalog: str
    namespace: str
    name: str

    def sql(self, suffix: str = "") -> str:
        return ".".join(map(identifier, (self.catalog, self.namespace, self.name + suffix)))

    async def main(self, probe: Probe, trace: Trace) -> int | None:
        rows = await probe.query(
            trace, f"SELECT snapshot_id FROM {self.sql('$refs')} WHERE name='main'"
        )
        return int(rows[0][0]) if rows else None


@dataclass
class Snapshot:
    id: int
    parent: int | None
    committed: datetime
    operation: str
    rows: int | None
    schema_id: str | None = None


@dataclass
class Observation:
    location: Location
    schema_id: str
    schemas: dict[str, list[Data]]
    main: int | None
    history: dict[int, Snapshot]
    version: str
    uuid: UUID | None = None
    format_version: int | None = None
    partitions: list[str] = field(default_factory=list)
    warning: str | None = None


async def discover(probe: Probe, trace: Trace, config: Data, location: Location) -> Observation:
    """按当前主分支读取。快照与结构不一致时不能给向导提供未经确认的统计。"""
    physical = from_doris(await probe.query(trace, f"SHOW FULL COLUMNS FROM {location.sql()}"))
    if not physical:
        raise ValueError("无法取得结构")
    main = await location.main(probe, trace)
    rows = await probe.query(
        trace,
        f"SELECT snapshot_id,parent_id,committed_at,operation,summary FROM {location.sql('$snapshots')} "
        "ORDER BY committed_at DESC,snapshot_id DESC",
    )
    history = {}
    for snap, parent, stamp, op, raw in rows:
        total = json.loads(raw or "{}").get("total-records")
        history[int(snap)] = Snapshot(
            int(snap),
            int(parent) if parent is not None else None,
            stamp,
            op,
            int(total) if total is not None else None,
        )
    if main is not None and main not in history:
        raise ValueError("快照列表已变化")
    key = schema_key(physical)
    observation = Observation(location, key, {key: physical}, main, history, key)
    service_name = config.get("metadataService")
    if service_name:
        try:
            service = probe.services[service_name]
            data = await service.verify(
                location.namespace, location.name, main, set(list(history)[:5])
            )
            restore_metadata(observation, data, physical)
            return observation
        except MetadataError, KeyError, ValueError, TypeError, IndexError:
            observation.warning = "元数据服务未能核实表和字段标识，请检查配置后重新同步。"
    if main is not None:
        desc = await probe.query(
            trace,
            f"SELECT * FROM {location.sql()} FOR VERSION AS OF {int(main)} LIMIT 0",
            describe=True,
        )
        columns = descriptor(desc, physical)
        supported = any(
            c["key"] == "schemaHistory" and c["status"] == "passed"
            for c in config["report"]["checks"]
        )
        if columns and (supported or schema_key(columns) == key):
            sid = schema_key(columns)
            observation.schemas.setdefault(sid, columns)
            history[main].schema_id = sid
        else:
            observation.warning = "无法确定快照结构，请核对元数据服务和查询服务版本。"
    return observation


def restore_metadata(observation: Observation, metadata: Data, physical: list[Data]) -> None:
    """核对两端结构后才采信 UUID 和字段 ID，未记录结构号的历史不能套用新结构。"""
    sid = str(metadata["current-schema-id"])
    schemas = {str(s["schema-id"]): from_iceberg(s, physical) for s in metadata["schemas"]}
    if [(c["name"], c["nativeType"]) for c in schemas[sid] if c["supported"]] != [
        (c["name"], c["nativeType"]) for c in physical if c["supported"]
    ]:
        raise ValueError("两端列结构不一致")
    versions = {
        int(s["snapshot-id"]): str(s["schema-id"])
        if "schema-id" in s
        else (sid if len(schemas) == 1 else None)
        for s in metadata.get("snapshots", [])
    }
    partitions = [
        str(p["name"])
        for spec in metadata.get("partition-specs", [])
        if spec["spec-id"] == metadata.get("default-spec-id")
        for p in spec["fields"]
    ]
    version = digest(metadata.get("metadata-location") or [sid, metadata.get("last-updated-ms")])
    uuid = UUID(metadata["table-uuid"])
    observation.format_version = int(metadata["format-version"])
    observation.uuid = uuid
    observation.version = version
    observation.partitions = partitions
    observation.schema_id = sid
    observation.schemas = schemas
    for snap in observation.history.values():
        schema_id = versions.get(snap.id)
        snap.schema_id = schema_id if schema_id in schemas else None
    if observation.main is not None and observation.history[observation.main].schema_id is None:
        observation.warning = "该快照未记录结构号，无法为它确认列结构。"
