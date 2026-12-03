"""定义本体交换包的格式，校验资源集合和发布契约。"""

from copy import deepcopy
from datetime import datetime
from typing import Any, Literal

from pydantic import Field, TypeAdapter, ValidationError, model_validator

from server.kernel.functions.function_definitions import release_key
from server.kernel.ontology.models import (
    RESOURCE_MODELS,
    FunctionRelease,
    StrictModel,
    ValueRelease,
    object_properties,
)
from server.kernel.ontology.value_types import canonical_release
from server.kernel.storage.errors import DomainError
from server.kernel.storage.normalization import MAX_SAFE_INTEGER, fingerprint, normalize

COLLECTIONS = {
    "objectTypes": "objectType",
    "linkTypes": "linkType",
    "typeGroups": "typeGroup",
    "actionTypes": "actionType",
    "interfaceTypes": "interfaceType",
    "sharedPropertyTypes": "sharedPropertyType",
    "valueTypes": "valueType",
    "functionSignatures": "functionSignature",
}
OPEN_COLLECTIONS = frozenset(COLLECTIONS)


class Ontology(StrictModel):
    objectTypes: list[dict[str, Any]]
    linkTypes: list[dict[str, Any]]
    typeGroups: list[dict[str, Any]]
    actionTypes: list[dict[str, Any]]
    interfaceTypes: list[dict[str, Any]]
    sharedPropertyTypes: list[dict[str, Any]]
    valueTypes: list[dict[str, Any]]
    functionSignatures: list[dict[str, Any]]


class ArchivedValueRelease(ValueRelease):
    rid: str = Field(min_length=1, max_length=150)
    apiName: str = Field(min_length=1, max_length=100)


class ArchivedFunctionRelease(FunctionRelease):
    rid: str = Field(min_length=1, max_length=150)
    apiName: str = Field(min_length=1, max_length=100)


class Contracts(StrictModel):
    valueTypes: list[ArchivedValueRelease]
    functionSignatures: list[ArchivedFunctionRelease]


class SnapshotHashes(StrictModel):
    resourceHashes: dict[str, str]
    contractHashes: dict[str, dict[str, str]] | None = None


class Manifest(SnapshotHashes):
    ontologyVersion: int = Field(ge=0, le=MAX_SAFE_INTEGER)
    gitCommit: str | None = None


class CandidateManifest(SnapshotHashes):
    kind: Literal["draftCandidate"]
    baseVersion: int = Field(ge=0, le=MAX_SAFE_INTEGER)
    changeSetId: str = Field(min_length=1, max_length=150)
    revision: int = Field(ge=1, le=MAX_SAFE_INTEGER)
    baseResourceHashes: dict[str, str]


manifest_adapter = TypeAdapter(Manifest | CandidateManifest)


def candidate_resource_hashes(documents: list[dict[str, Any]]) -> dict[str, str]:
    hashes = {}
    for document in documents:
        if document["kind"] == "functionSignature" and document.get("releases"):
            # History is a set of exact releases. Package collection order is presentation only.
            document = {**document, "releases": sorted(document["releases"], key=release_key)}
        hashes[document["rid"]] = fingerprint(document, metadata_aliases=False)
    return hashes


class Package(StrictModel):
    formatVersion: Literal["1.0"]
    packageId: str = Field(min_length=1, max_length=150)
    displayName: str = Field(min_length=1, max_length=200)
    notice: str | None = Field(default=None, max_length=500)
    asOf: str
    ontology: Ontology
    contracts: Contracts
    bindings: list[dict[str, Any]]
    scopes: list[dict[str, Any]]
    manifest: Manifest | CandidateManifest | None = None

    @model_validator(mode="after")
    def metadata(self) -> "Package":
        if not self.asOf.endswith("Z"):
            raise ValueError("观察时点必须为 UTC Z 时间")
        datetime.fromisoformat(self.asOf.replace("Z", "+00:00"))
        return self


def validate_package(value: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    try:
        package = Package.model_validate(value)
        payload = package.model_dump(exclude_none=True)
        documents = []
        seen: set[str] = set()
        for collection, kind in COLLECTIONS.items():
            rows = payload["ontology"][collection]
            if rows and collection not in OPEN_COLLECTIONS:
                raise DomainError("RESOURCE_KIND_DISABLED", "暂不支持导入此资源种类")
            for row in rows:
                model = RESOURCE_MODELS[kind]
                document = model.model_validate(row).model_dump()
                if document["rid"] in seen:
                    raise _duplicate_identity(document, "/ontology/" + collection)
                seen.add(document["rid"])
                for prop in object_properties(document):
                    if prop["version"] != document["version"]:
                        raise DomainError("SCHEMA_INVALID", "导入属性版本必须跟随父对象")
                documents.append(document)
        values = {doc["rid"]: doc for doc in documents if doc["kind"] == "valueType"}
        functions = {doc["rid"]: doc for doc in documents if doc["kind"] == "functionSignature"}
        for release in package.contracts.functionSignatures:
            target = functions.get(release.rid)
            if target is None or target["apiName"] != release.apiName:
                raise _missing_family(release.rid, release.apiName, "/contracts/functionSignatures")
            target.setdefault("releases", []).append(release.model_dump(exclude={"rid", "apiName"}))
        for value_release in package.contracts.valueTypes:
            target = values.get(value_release.rid)
            if target is None or value_release.apiName != target["apiName"]:
                raise _missing_family(
                    value_release.rid, value_release.apiName, "/contracts/valueTypes"
                )
            history = target.setdefault("releases", [])
            if value_release.valueVersion == target["valueVersion"] or any(
                item["valueVersion"] == value_release.valueVersion for item in history
            ):
                raise DomainError("SCHEMA_INVALID", "值类型精确记录重复")
            history.append(value_release.model_dump(exclude={"rid", "apiName"}))
        for value_type in values.values():
            value_type.update(canonical_release(value_type))
            if "releases" in value_type:
                value_type["releases"] = sorted(
                    (canonical_release(item) for item in value_type["releases"]),
                    key=lambda item: item["valueVersion"],
                )
        for kind, rows in (("binding", payload["bindings"]), ("scope", payload["scopes"])):
            for row in rows:
                document = RESOURCE_MODELS[kind].model_validate(row).model_dump()
                if document["rid"] in seen:
                    raise _duplicate_identity(document, "/" + kind + "s")
                seen.add(document["rid"])
                documents.append(document)
        return payload, sorted(documents, key=lambda d: d["rid"])
    except (ValidationError, ValueError) as exc:
        raise DomainError("SCHEMA_INVALID", "YAML 包字段、类型或元数据无效") from exc


def _duplicate_identity(document: dict[str, Any], path: str) -> DomainError:
    return DomainError(
        "SCHEMA_INVALID",
        "包内资源 rid 重复",
        details=[
            {
                "category": "conflicts",
                "code": "RID_IMMUTABLE",
                "resourceRid": document["rid"],
                "apiName": document["apiName"],
                "path": path,
            }
        ],
    )


def _missing_family(rid: str, api_name: str, path: str) -> DomainError:
    return DomainError(
        "SCHEMA_INVALID",
        "精确记录缺少同一包内 RID、API 名相符的家族定义",
        details=[
            {
                "category": "missingDependencies",
                "code": "IMPORT_CONTRACT_FAMILY_MISSING",
                "resourceRid": rid,
                "apiName": api_name,
                "path": path,
            }
        ],
    )


def migration_projection(documents: list[dict[str, Any]]) -> list[dict[str, Any]]:
    projected = deepcopy(documents)
    for document in projected:
        document.pop("version", None)
        for prop in object_properties(document):
            prop.pop("version", None)
    result: list[dict[str, Any]] = normalize(sorted(projected, key=lambda d: d["rid"]))
    return result
