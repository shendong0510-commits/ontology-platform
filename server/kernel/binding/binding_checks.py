"""核对对象和关系挂接的结构、字段覆盖与来源数据。"""

from collections import Counter
from copy import deepcopy
from datetime import datetime, timedelta
from typing import Any, Literal

from server.kernel.ontology.candidate import finding
from server.kernel.ontology.value_types import ValueContractError, ValueContracts
from server.kernel.storage.normalization import (
    fingerprint,
    identifier_property,
    normalize_identifier,
    pointer,
)
from server.kernel.storage.values import typed_value

from .column_sources import (
    Origin,
    binding_assets,
    check_column_mappings,
    mapped_fields,
    overlay_columns,
    prepare_lookups,
    shared_key_rows,
)

BINDING_RULES = {
    "BIND_TARGET_EXISTS": "Error",
    "BINDING_UNIQUE": "Error",
    "BINDING_READ_MODE": "Error",
    "COLUMN_SOURCE_POLICY": "Error",
    "COLUMN_SOURCE_ROW_REQUIRED": "Error",
    "ASSOCIATION_SCHEMA_VERSION": "Error",
    "ASSET_REFERENCE_VALID": "Error",
    "MAPPING_TYPE_COMPATIBLE": "Error",
    "PRIMARY_KEY_NON_NULL": "Error",
    "PRIMARY_KEY_UNIQUE": "Error",
    "REQUIRED_MAPPING_COMPLETE": "Error",
    "REQUIRED_VALUE_COMPLETE": "Error",
    "VALUE_CONSTRAINT_VIOLATION": "Error",
    "LINK_REFERENCE_COVERAGE": "Error",
    "ONE_TO_ONE_UNIQUENESS": "Warning",
    "PAIR_UNIQUE": "Error",
    "TITLE_VALUE_COVERAGE": "Warning",
    "OPTIONAL_MAPPING_COVERAGE": "Warning",
    "ASSET_FRESHNESS": "Warning",
}
BINDING_STRUCTURE_RULES = {
    "BIND_TARGET_EXISTS",
    "BINDING_UNIQUE",
    "BINDING_READ_MODE",
    "COLUMN_SOURCE_POLICY",
    "ASSOCIATION_SCHEMA_VERSION",
}


def binding_rule_applies(rule: str, binding: dict[str, Any]) -> bool:
    if rule.startswith("COLUMN_SOURCE_"):
        return bool(binding.get("columnSources"))
    if rule in BINDING_STRUCTURE_RULES or rule == "MAPPING_TYPE_COMPATIBLE":
        return True
    if rule == "LINK_REFERENCE_COVERAGE":
        return bool(binding["bindingKind"] == "link")
    if rule == "ONE_TO_ONE_UNIQUENESS":
        return binding.get("mode") == "foreignKey"
    if rule == "PAIR_UNIQUE":
        return binding.get("mode") == "associationTable"
    if rule in {"ASSET_REFERENCE_VALID", "ASSET_FRESHNESS"}:
        return binding["bindingKind"] == "object" or binding.get("mode") == "associationTable"
    return bool(binding["bindingKind"] == "object")


def asset_version(table: dict[str, Any]) -> dict[str, Any]:
    return {
        k: table[k]
        for k in (
            "assetId",
            "schemaVersion",
            "dataVersion",
            "schemaHash",
            "dataHash",
            "updatedAt",
        )
    }


def target_binding(
    documents: dict[str, dict[str, Any]], name: str, kind: Literal["object", "link"]
) -> dict[str, Any] | None:
    bindings = [
        d
        for d in documents.values()
        if d["kind"] == "binding" and d["bindingKind"] == kind and d["target"] == name
    ]
    return next((b for b in bindings if b["enabled"]), bindings[-1] if bindings else None)


def object_binding(documents: dict[str, dict[str, Any]], name: str) -> dict[str, Any] | None:
    return target_binding(documents, name, "object")


def is_materialized(binding: dict[str, Any] | None) -> bool:
    return bool(binding and binding["enabled"] and binding["readMode"] == "materialized")


def foreign_key_end(
    link: dict[str, Any], foreign_key: dict[str, Any]
) -> Literal["source", "target"] | None:
    forward = link["sourceToTarget"]["cardinality"]
    reverse = link["targetToSource"]["cardinality"]
    owner = foreign_key["objectType"]
    end = foreign_key.get("end")
    if forward == reverse == "ONE" and owner == link["source"] == link["target"] and not end:
        return None
    if forward == "ONE" and owner == link["source"] and end in {None, "source"}:
        return "source"
    if reverse == "ONE" and owner == link["target"] and end in {None, "target"}:
        return "target"
    return None


def foreign_key_pairs(
    rows: list[dict[str, Any]], primary_key: str, foreign_key: str, end: Literal["source", "target"]
) -> list[tuple[Any, Any]]:
    pairs = []
    for row in rows:
        value = row[foreign_key]
        if value is None:
            continue
        key = row[primary_key]
        pairs.append((key, value) if end == "source" else (value, key))
    return pairs


class BindingInspector:
    """Pure checks over one asset snapshot and one normalized candidate."""

    def __init__(self, documents: dict[str, dict[str, Any]], catalog: dict[str, Any]) -> None:
        self.documents = documents
        self.by_name = {d["apiName"]: d for d in documents.values()}
        self.catalog = catalog
        self.value_contracts = ValueContracts(documents)
        self.tables = catalog.get("tables", {})
        self.bindings = {r: d for r, d in documents.items() if d["kind"] == "binding"}
        self.reports: dict[str, dict[str, Any]] = {}
        self.projected: dict[str, list[dict[str, Any]]] = {}
        self.origins: dict[str, dict[str | int, dict[str, Origin]]] = {}
        self.pairs: dict[str, list[tuple[Any, Any]]] = {}

    def foreign_key_fields(self, name: str) -> set[str]:
        return {
            fk["property"]
            for binding in self.bindings.values()
            if (fk := binding.get("foreignKey")) is not None and fk["objectType"] == name
        }

    def structure_findings(self, binding: dict[str, Any]) -> list[dict[str, Any]]:
        result = []

        def issue(rule: str, path: str, message: str) -> None:
            result.append(
                {
                    **finding(binding["rid"], path, message),
                    "ruleId": rule,
                    "severity": BINDING_RULES[rule],
                }
            )

        target = self.by_name.get(binding["target"])
        kind = "objectType" if binding["bindingKind"] == "object" else "linkType"
        if target is None or target["kind"] != kind:
            issue("BIND_TARGET_EXISTS", "/target", "目标类型不存在或种类不匹配")
        elif target.get("objectBacking"):
            issue("BIND_TARGET_EXISTS", "/target", "请通过中间对象的两条链接挂接数据")
        elif kind == "objectType" and binding["enabled"] and target.get("editOnly"):
            issue("BIND_TARGET_EXISTS", "/target", "仅编辑类型不能同时启用来源挂接")
        if (
            binding["enabled"]
            and sum(
                b["enabled"]
                and b["target"] == binding["target"]
                and b["bindingKind"] == binding["bindingKind"]
                for b in self.bindings.values()
            )
            > 1
        ):
            issue("BINDING_UNIQUE", "/target", "同一目标只能有一个启用挂接")
        if is_materialized(binding) and target and target["kind"] == kind:
            if kind == "linkType" and not all(
                is_materialized(object_binding(self.documents, target[end]))
                for end in ("source", "target")
            ):
                issue("BINDING_READ_MODE", "/readMode", "物化关系的两个端点须启用物化挂接")
        if sources := binding.get("columnSources"):
            assets = {binding["assetId"]}
            shared_key = binding.get("sourceMode") == "sharedPrimaryKey"
            fields = set(binding["propertyMappings"])
            primary = binding["primaryKey"]["property"]
            priorities: set[int] = set()
            for index, source in enumerate(sources):
                path = f"/columnSources/{index}"
                if source["assetId"] in assets:
                    issue("COLUMN_SOURCE_POLICY", path + "/assetId", "同一资产只能声明一次")
                mappings = source["propertyMappings"]
                if shared_key:
                    for name in sorted((fields & mappings.keys()) - {primary}):
                        issue(
                            "COLUMN_SOURCE_POLICY",
                            path + "/propertyMappings/" + pointer(name),
                            f"属性 {name} 只能映射到一个数据源",
                        )
                    if primary in mappings and mappings[primary] != source["keyColumn"]:
                        issue("COLUMN_SOURCE_POLICY", path + "/keyColumn", "主键映射须与对齐列相同")
                    fields.update(mappings)
                elif source["priority"] in priorities:
                    issue("COLUMN_SOURCE_POLICY", path + "/priority", "各补充来源的优先级须唯一")
                else:
                    priorities.add(source["priority"])
                if not shared_key and primary in mappings:
                    issue(
                        "COLUMN_SOURCE_POLICY", path + "/propertyMappings", "补充来源不可覆盖主键"
                    )
                assets.add(source["assetId"])
        if (
            binding["bindingKind"] == "object" or binding.get("mode") == "associationTable"
        ) and binding.get("expectedSchemaVersion") is None:
            issue("ASSOCIATION_SCHEMA_VERSION", "/expectedSchemaVersion", "必须明确资产版本")
        if target and target["kind"] == "linkType" and binding["enabled"]:
            for end in ("source", "target"):
                mapped = object_binding(self.documents, target[end])
                if mapped is None:
                    issue("LINK_REFERENCE_COVERAGE", "/target", "两端对象必须有有效挂接")
                elif not mapped["enabled"]:
                    issue("LINK_REFERENCE_COVERAGE", "/target", "端点对象挂接失效或停用")
        return result

    def dependency_documents(self, binding: dict[str, Any]) -> dict[str, dict[str, Any]]:
        resources = {binding["rid"]: binding}

        def add_object(name: str) -> None:
            obj = self.by_name.get(name)
            if obj:
                resources[obj["rid"]] = obj
                mapped = object_binding(self.documents, name)
                if mapped:
                    resources[mapped["rid"]] = mapped

        target = self.by_name.get(binding["target"])
        if target:
            resources[target["rid"]] = target
            if binding["bindingKind"] == "object":
                add_object(target["apiName"])
            elif target["kind"] == "linkType":
                add_object(target["source"])
                add_object(target["target"])
        return resources

    def asset_ids(self, binding: dict[str, Any]) -> set[str]:
        return {
            asset
            for doc in self.dependency_documents(binding).values()
            if doc["kind"] == "binding"
            for asset in binding_assets(doc)
        }

    def dependencies(self, binding: dict[str, Any]) -> dict[str, Any]:
        documents = self.dependency_documents(binding)
        asset_ids = self.asset_ids(binding)
        return {
            "resources": {rid: fingerprint(doc) for rid, doc in documents.items()},
            "assets": {
                asset_id: asset_version(self.tables[asset_id]) if asset_id in self.tables else None
                for asset_id in sorted(asset_ids)
            },
            "asOf": (
                None
                if any(doc.get("columnSources") for doc in documents.values())
                or any("asOf" in self.tables.get(key, {}) for key in asset_ids)
                else self.catalog.get("localAsOf", self.catalog.get("asOf"))
            ),
        }

    def inspect(
        self,
        binding: dict[str, Any],
        *,
        published_endpoints: dict[str, list[dict[str, Any]]] | None = None,
    ) -> dict[str, Any]:
        rid = binding["rid"]
        if rid in self.reports:
            return self.reports[rid]
        deps = self.dependencies(binding)
        report: dict[str, Any] = {
            "bindingRid": rid,
            "bindingVersion": binding["version"],
            "bindingFingerprint": fingerprint(binding),
            "dependencies": deps,
            "dependencyFingerprint": fingerprint(deps),
            "coverage": {},
            "findings": [],
            "bound": True,
            "asOf": deps["asOf"],
        }
        self.reports[rid] = report

        def issue(rule: str, path: str, message: str) -> None:
            report["findings"].append(
                {**finding(rid, path, message), "ruleId": rule, "severity": BINDING_RULES[rule]}
            )

        target = self.by_name.get(binding["target"])
        kind = "objectType" if binding["bindingKind"] == "object" else "linkType"
        report["findings"].extend(self.structure_findings(binding))
        if not binding["enabled"]:
            report.update(state="disabled", valid=not report["findings"], rowCount=None)
            return report
        table = self.tables.get(binding.get("assetId"))
        needs_table = (
            binding["bindingKind"] == "object" or binding.get("mode") == "associationTable"
        )
        if needs_table:
            if table is None:
                unavailable = self.catalog.get("sourceErrors", {}).get(binding.get("assetId"))
                issue(
                    "ASSET_REFERENCE_VALID",
                    "/assetId",
                    unavailable["message"] if unavailable else "资产目录未加载或资产不存在",
                )
            elif binding.get("expectedSchemaVersion", 0) > table["schemaVersion"]:
                issue("ASSET_REFERENCE_VALID", "/expectedSchemaVersion", "资产版本尚不存在")
            if table:
                observed_at = table.get("observedAt") or self.catalog.get("asOf")
                if observed_at and table.get("updatedAt"):
                    observed = datetime.fromisoformat(observed_at.replace("Z", "+00:00"))
                    updated = datetime.fromisoformat(table["updatedAt"].replace("Z", "+00:00"))
                    if abs(observed - updated) > timedelta(hours=24):
                        issue("ASSET_FRESHNESS", "/assetId", "资产与目录观察时点相差超过 24 小时")
                if binding.get("expectedSchemaVersion") != table["schemaVersion"]:
                    issue(
                        "ASSET_FRESHNESS",
                        "/expectedSchemaVersion",
                        "资产 schema 已更新，按当前字段复检",
                    )
        if target is not None and target["kind"] == kind:
            if kind == "objectType" and table:
                self._object(binding, target, table, report, issue)
            elif kind == "linkType":
                self._link(binding, target, table, report, issue, published_endpoints or {})
        report["valid"] = not any(f["severity"] == "Error" for f in report["findings"])
        report.setdefault("rowCount", 0)
        report["state"] = (
            "invalid" if not report["valid"] else "healthy" if report["rowCount"] else "empty"
        )
        return report

    def _object(
        self,
        binding: dict[str, Any],
        target: dict[str, Any],
        table: dict[str, Any],
        report: dict[str, Any],
        issue: Any,
    ) -> None:
        props = {p["apiName"]: p for p in target["properties"] if not p.get("derived")}
        columns = {c["name"]: c for c in table["columns"]}
        mappings = binding["propertyMappings"]
        all_fields = mapped_fields(binding)
        shared_key = bool(
            binding.get("columnSources") and binding.get("sourceMode") == "sharedPrimaryKey"
        )
        # Shared-key lookups validate every asset, including the first one.
        if not shared_key:
            check_column_mappings(mappings, props, columns, "", issue)
        required = {p["apiName"] for p in props.values() if p["required"]}
        missing = required - all_fields
        if missing:
            issue(
                "REQUIRED_MAPPING_COMPLETE",
                "/propertyMappings",
                "必需属性未映射：" + ", ".join(sorted(missing)),
            )
        for field, attr in (("primaryKey", "primaryKey"), ("title", "titleProperty")):
            src = binding[field]
            sources = (
                [binding, *binding.get("columnSources", [])] if field == "title" else [binding]
            )
            if src["property"] != target[attr] or not any(
                source["propertyMappings"].get(src["property"]) == src["column"]
                for source in sources
            ):
                issue(
                    "REQUIRED_MAPPING_COMPLETE",
                    "/" + field,
                    "主键/标题来源必须与类型及属性映射一致",
                )
        if target["titleProperty"] not in all_fields:
            issue("REQUIRED_MAPPING_COMPLETE", "/title", "标题必须映射")
        unmapped = props.keys() - all_fields
        if unmapped:
            issue(
                "OPTIONAL_MAPPING_COVERAGE",
                "/propertyMappings",
                "未映射属性：" + ", ".join(sorted(unmapped)),
            )
        report["coverage"]["fields"] = {
            "mapped": len(props.keys() & all_fields),
            "total": len(props),
            "requiredMapped": len(required & all_fields),
            "requiredTotal": len(required),
            "missingRequired": sorted(missing),
            "unmapped": sorted(unmapped),
        }
        projected = []
        keys = []
        valid_required = title_count = 0
        lookups = (
            prepare_lookups(binding, target, self.tables, issue)
            if binding.get("columnSources")
            else []
        )
        origins = self.origins.setdefault(binding["rid"], {})
        primary = target["primaryKey"]
        identifier_fields = (
            self.foreign_key_fields(target["apiName"])
            | {name for name in props if identifier_property(name)}
        ) & props.keys() - {primary}
        inputs = (
            shared_key_rows(primary, lookups)
            if shared_key
            else ((row, {}) for row in table["rows"])
        )
        for index, (row, row_origins) in enumerate(inputs):
            path = "/rows/" + str(index)
            if shared_key:
                obj = {name: row.get(name) for name in props}
            else:
                obj = {
                    name: row.get(mappings[name]) if name in mappings else None for name in props
                }
            key = obj[primary] = normalize_identifier(obj[primary])
            if lookups and not shared_key:
                row_origins = overlay_columns(obj, key, lookups, issue)
            if row_origins and isinstance(key, str | int):
                origins[key] = row_origins
            for name in identifier_fields:
                obj[name] = normalize_identifier(obj[name])
            row_valid = True
            if not shared_key and row.keys() != columns.keys():
                issue("REQUIRED_VALUE_COMPLETE", path, "资产行的字段集合不符合列契约")
                row_valid = False
            for name, prop in props.items():
                value = obj[name]
                if shared_key and name not in row_origins:
                    # A missing source row leaves its properties null, even for a partial object.
                    continue
                try:
                    self.value_contracts.check(value, prop)
                    if not shared_key and name in mappings and mappings[name] in columns:
                        col = columns[mappings[name]]
                        typed_value(
                            row.get(mappings[name]), col["dataType"], nullable=col["nullable"]
                        )
                except ValueContractError as exc:
                    issue("VALUE_CONSTRAINT_VIOLATION", path + "/" + pointer(name), str(exc))
                    row_valid = False
                except (ValueError, TypeError, OverflowError):
                    origin_column = (
                        row_origins[name][1]
                        if name in row_origins
                        else mappings.get(name, "未映射")
                    )
                    issue(
                        "REQUIRED_VALUE_COMPLETE",
                        path + "/" + pointer(name),
                        f"属性 {name}、源列 {origin_column} 的值不符合契约"
                        f"（主键值：{obj.get(target['primaryKey'])!r}）",
                    )
                    row_valid = False
            valid_required += int(row_valid)
            key = obj[target["primaryKey"]]
            if key is None or key == "":
                issue(
                    "PRIMARY_KEY_NON_NULL",
                    path + "/" + pointer(target["primaryKey"]),
                    f"主键列 {binding['primaryKey']['column']} 不能为空或空串（值：{key!r}）",
                )
            else:
                try:
                    keys.append(
                        typed_value(key, props[target["primaryKey"]]["dataType"], nullable=False)
                    )
                except (ValueError, TypeError):
                    issue("PRIMARY_KEY_UNIQUE", path, "主键值类型不合法")
            title_count += int(obj[target["titleProperty"]] not in (None, ""))
            projected.append(obj)
        duplicates = [key for key, count in Counter(keys).items() if count > 1]
        if duplicates:
            issue(
                "PRIMARY_KEY_UNIQUE",
                "/rows",
                f"主键列 {binding['primaryKey']['column']} 的业务主键重复："
                + repr(duplicates[:5])
                + ("（仅列前 5 个）" if len(duplicates) > 5 else ""),
            )
        total = len(projected)
        report["rowCount"] = total
        report["coverage"]["values"] = {
            "validRows": valid_required,
            "titleNonNull": title_count,
            "totalRows": total,
            "requiredRatio": valid_required / total if total else None,
            "titleRatio": title_count / total if total else None,
            "evidence": "fullSample" if total else "noSamples",
        }
        if total and title_count < total:
            issue("TITLE_VALUE_COVERAGE", "/title", "部分标题为空，读取时使用主键兜底")
        self.projected[binding["rid"]] = projected

    def _link(
        self,
        binding: dict[str, Any],
        link: dict[str, Any],
        table: dict[str, Any] | None,
        report: dict[str, Any],
        issue: Any,
        published_endpoints: dict[str, list[dict[str, Any]]],
    ) -> None:
        endpoints = []
        for end in ("source", "target"):
            target = self.by_name.get(link[end])
            mapped = object_binding(self.documents, link[end])
            if not target or target["kind"] != "objectType" or mapped is None:
                issue("LINK_REFERENCE_COVERAGE", "/target", "两端对象必须有有效挂接")
                return
            if mapped["rid"] in published_endpoints:
                endpoints.append((target, mapped, published_endpoints[mapped["rid"]]))
                continue
            health = self.inspect(mapped)
            if health["state"] not in {"healthy", "empty"}:
                issue("LINK_REFERENCE_COVERAGE", "/target", "端点对象挂接失效或停用")
                return
            endpoints.append((target, mapped, self.projected[mapped["rid"]]))
        source, dest = endpoints
        source_prop = next(
            p for p in source[0]["properties"] if p["apiName"] == source[0]["primaryKey"]
        )
        dest_prop = next(p for p in dest[0]["properties"] if p["apiName"] == dest[0]["primaryKey"])
        source_keys = {r[source[0]["primaryKey"]] for r in source[2]}
        dest_keys = {r[dest[0]["primaryKey"]] for r in dest[2]}
        pairs = []
        if binding.get("mode") == "foreignKey":
            fk = binding["foreignKey"]
            owner_end = foreign_key_end(link, fk)
            if owner_end is None:
                issue(
                    "LINK_REFERENCE_COVERAGE",
                    "/foreignKey",
                    "请指定持有外键的一端，自关联的一对一还须指定 end",
                )
                return
            owner = source if owner_end == "source" else dest
            other_prop = dest_prop if owner_end == "source" else source_prop
            prop = next((p for p in owner[0]["properties"] if p["apiName"] == fk["property"]), None)
            if prop is None or fk["property"] not in mapped_fields(owner[1]):
                issue("LINK_REFERENCE_COVERAGE", "/foreignKey/property", "外键属性不存在或未映射")
                return
            if prop["dataType"] != other_prop["dataType"]:
                issue(
                    "MAPPING_TYPE_COMPATIBLE", "/foreignKey/property", "外键与另一端主键类型须一致"
                )
                return
            pairs = foreign_key_pairs(owner[2], owner[0]["primaryKey"], fk["property"], owner_end)
            if all(
                link[side]["cardinality"] == "ONE" for side in ("sourceToTarget", "targetToSource")
            ):
                index = 1 if owner_end == "source" else 0
                counts = Counter(pair[index] for pair in pairs)
                duplicate_count = sum(count > 1 for count in counts.values())
                if duplicate_count:
                    issue(
                        "ONE_TO_ONE_UNIQUENESS",
                        "/foreignKey/property",
                        f"有 {duplicate_count} 个外键值被多行引用，请确认一对一关系",
                    )
        else:
            if (
                link["sourceToTarget"]["cardinality"] != "MANY"
                or link["targetToSource"]["cardinality"] != "MANY"
            ):
                issue("LINK_REFERENCE_COVERAGE", "/mode", "关联表模式仅支持 MANY/MANY")
                return
            if table is None:
                return
            cols = {c["name"]: c for c in table["columns"]}
            for key, prop in (("sourceColumn", source_prop), ("targetColumn", dest_prop)):
                col = cols.get(binding[key])
                if col is None:
                    issue("ASSET_REFERENCE_VALID", "/" + key, "关联键列不存在")
                    return
                if col["dataType"] != prop["dataType"]:
                    issue("MAPPING_TYPE_COMPATIBLE", "/" + key, "关联键与对象主键类型须一致")
                    return
            for index, row in enumerate(table["rows"]):
                left = normalize_identifier(row.get(binding["sourceColumn"]))
                right = normalize_identifier(row.get(binding["targetColumn"]))
                try:
                    typed_value(left, source_prop["dataType"], nullable=False)
                    typed_value(right, dest_prop["dataType"], nullable=False)
                except (TypeError, ValueError):
                    issue(
                        "LINK_REFERENCE_COVERAGE",
                        "/rows/" + str(index),
                        "关联键不能为空且类型须匹配",
                    )
                    continue
                pairs.append((left, right))
            if len(set(pairs)) != len(pairs):
                repeated = [pair for pair, count in Counter(pairs).items() if count > 1]
                issue(
                    "PAIR_UNIQUE",
                    "/rows",
                    f"关联列 {binding['sourceColumn']} / {binding['targetColumn']} 键对重复："
                    + repr(repeated[:5]),
                )
        matches = sum(left in source_keys and right in dest_keys for left, right in pairs)
        if matches != len(pairs):
            missing = [
                (left, right)
                for left, right in pairs
                if left not in source_keys or right not in dest_keys
            ]
            issue(
                "LINK_REFERENCE_COVERAGE",
                "/rows",
                "非空悬挂键（源端主键 → 目标端主键）："
                + repr(missing[:5])
                + ("（仅列前 5 对）" if len(missing) > 5 else ""),
            )
        report["coverage"]["links"] = {
            "matched": matches,
            "nonNullKeys": len(pairs),
            "ratio": matches / len(pairs) if pairs else None,
        }
        report["rowCount"] = len(pairs)
        self.pairs[binding["rid"]] = pairs

    def all_reports(self) -> dict[str, dict[str, Any]]:
        for binding in self.bindings.values():
            self.inspect(binding)
        return deepcopy(self.reports)
