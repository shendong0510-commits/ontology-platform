"""返回查询模块可以使用的行列范围，策略按类型和属性的稳定标识核对。"""

from dataclasses import dataclass
from typing import Literal
from uuid import UUID

from ...infra.context import RequestContext
from .policy import SYSTEM, Operation, ResourceRef, can


@dataclass(frozen=True)
class TypePolicy:
    stable_id: UUID
    policy_release: int
    domain_id: UUID
    data_scope: Literal["plant", "domain"]
    plant_property: UUID | None
    sensitive: frozenset[UUID]


@dataclass(frozen=True)
class Withheld:
    property_id: UUID
    reason: Literal["not_released"] = "not_released"


@dataclass(frozen=True)
class DataScope:
    rows: Literal["none", "all", "plants"]
    plants: frozenset[str] = frozenset()
    include_missing_plant: bool = False
    properties: frozenset[UUID] | None = None
    withheld: tuple[Withheld, ...] = ()


def scope(ctx: RequestContext, policy: TypePolicy, *, aggregate: bool = False) -> DataScope:
    """传入当前策略。旧发布缺少厂列时，调用方还须把行范围收为 none。"""
    if ctx.system_operation in SYSTEM:
        return DataScope("all", include_missing_plant=True)
    ref = ResourceRef(policy.domain_id, policy.stable_id, aggregate=aggregate)
    if not can(ctx, Operation.READ, ref):
        return DataScope("none", properties=frozenset() if ctx.application else None)
    properties = (
        ctx.authorization.resources[policy.stable_id].properties if ctx.authorization else None
    )
    withheld = tuple(
        Withheld(prop)
        for prop in sorted(policy.sensitive)
        if (properties is None or prop in properties)
        and not ctx.is_admin
        and (policy.domain_id, prop) not in ctx.released
    )
    if ctx.is_admin or policy.data_scope == "domain":
        return DataScope(
            "all", include_missing_plant=ctx.is_admin, properties=properties, withheld=withheld
        )
    plants = ctx.plants.get(policy.domain_id, frozenset())
    if policy.data_scope != "plant" or policy.plant_property is None or not plants:
        return DataScope("none", properties=properties, withheld=withheld)
    return DataScope("plants", plants=plants, properties=properties, withheld=withheld)
