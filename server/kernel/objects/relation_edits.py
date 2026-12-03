"""处理行动内部编辑批次中的关系命令和版本约束。"""

from typing import Any, Literal

from pydantic import Field

from server.kernel.binding.binding_checks import foreign_key_end
from server.kernel.ontology.models import StrictModel
from server.kernel.storage.edit_storage import key_contract
from server.kernel.storage.normalization import fingerprint


class ForeignKeyTarget(StrictModel):
    linkType: str = Field(min_length=1, max_length=100)
    ownerKey: str | int
    targetKey: str | int | None


class AssociationTarget(StrictModel):
    linkType: str = Field(min_length=1, max_length=100)
    sourceKey: str | int
    targetKey: str | int


class SetForeignKey(ForeignKeyTarget):
    operation: Literal["setForeignKey"] = "setForeignKey"
    expectedVersion: str = Field(pattern=r"^[0-9a-f]{64}$")


class EditAssociation(AssociationTarget):
    operation: Literal["addLink", "removeLink"]
    expectedVersion: str = Field(pattern=r"^[0-9a-f]{64}$")


class RestoreAssociation(AssociationTarget):
    operation: Literal["restoreAssociation"] = "restoreAssociation"
    expectedVersion: str = Field(pattern=r"^[0-9a-f]{64}$")
    batchId: int = Field(gt=0)


def relation_contract(
    link: dict[str, Any],
    binding: dict[str, Any],
    source: dict[str, Any],
    target: dict[str, Any],
) -> str:
    mapping = (
        {
            "asset": binding.get("assetId"),
            "sourceColumn": binding.get("sourceColumn"),
            "targetColumn": binding.get("targetColumn"),
        }
        if binding["mode"] == "associationTable"
        else foreign_key_contract(link, binding, source, target)
    )
    return fingerprint(
        {
            "link": link["rid"],
            "binding": binding["rid"],
            "mode": binding["mode"],
            "source": [source["rid"], key_contract(source), link["sourceToTarget"]["cardinality"]],
            "target": [target["rid"], key_contract(target), link["targetToSource"]["cardinality"]],
            "mapping": mapping,
        }
    )


def foreign_key_contract(
    link: dict[str, Any], binding: dict[str, Any], source: dict[str, Any], target: dict[str, Any]
) -> dict[str, Any]:
    fk = binding["foreignKey"]
    end = foreign_key_end(link, fk)
    owner = source if end == "source" else target
    field = next(
        (prop["rid"] for prop in owner["properties"] if prop["apiName"] == fk["property"]), None
    )
    return {"owner": end, "property": field}
