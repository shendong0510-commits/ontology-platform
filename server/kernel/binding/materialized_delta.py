"""按有效主键比对索引记录，保存变化区间和每份挂接的同步统计。"""

import sqlite3
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from server.kernel.storage.normalization import canonical_json

from .binding_checks import foreign_key_end
from .materialized_storage import read_model_state

if TYPE_CHECKING:
    from .materialization import BuildPlan, CandidateMember


@dataclass
class MemberDelta:
    lineage: str | None = None
    generation: int = 0
    compatible: bool = False
    added: int = 0
    modified: int = 0
    deleted: int = 0
    identities: int = 0
    new_objects: list[tuple[str, str]] = field(default_factory=list)
    new_origins: list[tuple[str, str]] = field(default_factory=list)
    new_pairs: list[tuple[str, str]] = field(default_factory=list)
    close_objects: list[tuple[str, str]] = field(default_factory=list)
    close_pairs: list[tuple[str, str, str]] = field(default_factory=list)


def _schemas(assets: list[dict[str, Any]]) -> list[tuple[str, str, int]]:
    return sorted((a["assetId"], a["schemaHash"], a["schemaVersion"]) for a in assets)


def compare_member(
    db: sqlite3.Connection, plan: "BuildPlan", rid: str, candidate: "CandidateMember", now: str
) -> MemberDelta:
    binding = plan.bindings[rid]
    old = read_model_state(db, plan.inspector, binding, now).last_success
    count = len(candidate.objects) + len(candidate.pairs)
    if old is None:
        return MemberDelta(added=count, identities=count)
    versions = db.execute(
        "SELECT definitions_json FROM read_model_members WHERE version=? AND binding_rid=?",
        (old.version, rid),
    ).fetchone()
    delta = MemberDelta(
        lineage=old.lineage,
        generation=old.generation + 1,
        compatible=old.lineage is not None
        and versions[0] == canonical_json(plan.definitions[rid])
        and _schemas(old.assets) == _schemas(candidate.assets),
    )
    if binding["bindingKind"] == "object":
        prior = {
            key: (v, row, origin)
            for v, key, row, origin in db.execute(
                *old.records(
                    "objects",
                    "r.version,r.object_key,r.values_json,o.origins_json",
                    with_origins=True,
                )
            )
        }
        origins = dict(candidate.origins)
        for key, row in candidate.objects:
            previous = prior.pop(key, None)
            origin = origins.get(key)
            if previous is None:
                delta.added += 1
            elif previous[1:] != (row, origin):
                delta.modified += 1
                delta.close_objects.append((previous[0], key))
            else:
                continue
            delta.new_objects.append((key, row))
            if origin is not None:
                delta.new_origins.append((key, origin))
        delta.deleted = len(prior)
        delta.close_objects.extend((previous[0], key) for key, previous in prior.items())
    else:
        pairs = {
            (left, right): v
            for v, left, right in db.execute(
                *old.records("pairs", "r.version,source_key,target_key")
            )
        }
        for pair in candidate.pairs:
            if pairs.pop(pair, None) is None:
                delta.new_pairs.append(pair)
        delta.close_pairs = [(v, *pair) for pair, v in pairs.items()]
        if binding.get("mode") == "foreignKey":
            owner = foreign_key_end(
                plan.inspector.by_name[binding["target"]], binding["foreignKey"]
            )
            pos = 0 if owner == "source" else 1
            delta.modified = len({p[pos] for p in delta.new_pairs} & {p[pos] for p in pairs})
        delta.added = len(delta.new_pairs) - delta.modified
        delta.deleted = len(pairs) - delta.modified
    delta.identities = count + delta.deleted
    return delta


def write_records(
    db: sqlite3.Connection,
    version: str,
    rid: str,
    member: "CandidateMember",
    delta: MemberDelta,
    incremental: bool,
) -> None:
    if incremental:
        db.executemany(
            "UPDATE read_model_objects SET end_generation=? "
            "WHERE binding_rid=? AND version=? AND object_key=?",
            ((delta.generation, rid, v, k) for v, k in delta.close_objects),
        )
        db.executemany(
            "UPDATE read_model_pairs SET end_generation=? "
            "WHERE binding_rid=? AND version=? AND source_key=? AND target_key=?",
            ((delta.generation, rid, *record) for record in delta.close_pairs),
        )
    db.executemany(
        "INSERT INTO read_model_objects(version,binding_rid,object_key,values_json) "
        "VALUES (?,?,?,?)",
        ((version, rid, *r) for r in (delta.new_objects if incremental else member.objects)),
    )
    db.executemany(
        "INSERT INTO read_model_origins VALUES (?,?,?,?)",
        ((version, rid, *r) for r in (delta.new_origins if incremental else member.origins)),
    )
    db.executemany(
        "INSERT INTO read_model_pairs(version,binding_rid,source_key,target_key) VALUES (?,?,?,?)",
        ((version, rid, *r) for r in (delta.new_pairs if incremental else member.pairs)),
    )
