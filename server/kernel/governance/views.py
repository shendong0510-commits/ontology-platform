"""按身份投影资源、接口、关系及跨域影响视图。"""

import json
from typing import Any

from server.kernel.access.identity import AuthContext, Principal
from server.kernel.access.scopes import visible_documents
from server.kernel.objects.interface_query import plan_interface_read, scoped_interface_definition
from server.kernel.ontology.interface_types import InterfaceIndex
from server.kernel.ontology.models import object_properties
from server.kernel.storage.errors import DomainError
from server.kernel.storage.profile_store import current_documents, head_version
from server.kernel.storage.records import _load

from .cross_domain_impact import resource_impact
from .reading import ReadService


class ViewService(ReadService):
    def impact(self, ctx: AuthContext, rid: str) -> dict[str, Any]:
        with self.store.read() as db:
            self._auth(db, ctx, "models:read")
            return resource_impact(db, current_documents(db), rid)

    def authorize(self, ctx: AuthContext, operation: str) -> Principal:
        with self.store.read() as db:
            if operation in {"metadata:read|models:read", "layouts:read|models:read"}:
                principal = self._auth(db, ctx, None)
                if not principal.operations.intersection(operation.split("|")):
                    raise DomainError("OPERATION_FORBIDDEN", "此 token 未获授读取能力", 403)
                return principal
            return self._auth(db, ctx, operation)

    def profile_info(self, ctx: AuthContext) -> dict[str, Any]:
        with self.store.read() as db:
            self._auth(db, ctx, "profiles:list")
            return {"profileId": self.store.profile_id, "ontologyVersion": head_version(db)}

    def metadata(self, ctx: AuthContext) -> dict[str, Any]:
        with self.store.read() as db:
            principal = self._auth(db, ctx, "metadata:read")
            return visible_documents(current_documents(db), principal.scope)

    def interface_metadata(self, ctx: AuthContext, name: str) -> dict[str, Any]:
        with self.store.read() as db:
            principal = self._auth(db, ctx, "metadata:read")
            plan = plan_interface_read(InterfaceIndex(current_documents(db)), name, principal.scope)
            if principal.scope is None:
                definition = plan.shape.definition
                properties = list(plan.shape.properties.values())
                links = list(plan.shape.links.values())
            else:
                definition = scoped_interface_definition(plan, principal.scope)
                properties = definition["properties"]
                links = definition["linkConstraints"]
            members = []
            for member in plan.members:
                detail = {
                    key: member.definition[key]
                    for key in ("rid", "apiName", "displayName", "version")
                }
                if principal.scope is None:
                    detail["propertyMapping"] = member.property_mapping
                    detail["linkMapping"] = {
                        alias: {
                            "apiName": link.definition[link.side]["apiName"],
                            "linkTypeRid": link.definition["rid"],
                            "linkType": link.definition["apiName"],
                            "target": link.target,
                            "side": link.side,
                        }
                        for alias, link in member.link_mapping.items()
                    }
                members.append(detail)
            return {
                "definition": definition,
                "properties": properties,
                "linkConstraints": links,
                "implementations": members,
            }

    def resource(self, ctx: AuthContext, rid: str, version: int | None = None) -> dict[str, Any]:
        with self.store.read() as db:
            principal = self._auth(db, ctx, "metadata:read")
            record = db.execute(
                "SELECT resource_rid FROM rid_registry WHERE rid=?", (rid,)
            ).fetchone()
            if record is None:
                raise DomainError("RESOURCE_NOT_FOUND", "资源不存在", 404)
            parent = record[0]
            if version is None:
                row = db.execute(
                    "SELECT document_json FROM resources WHERE rid=? AND deleted=0", (parent,)
                ).fetchone()
            else:
                row = db.execute(
                    "SELECT document_json FROM resource_versions WHERE resource_rid=? "
                    "AND version=? AND deleted=0",
                    (parent, version),
                ).fetchone()
            if row is None:
                raise DomainError("RESOURCE_NOT_FOUND", "资源或修订不存在", 404)
            document = json.loads(row[0])
            if principal.scope is not None:
                if document["kind"] == "interfaceType":
                    current = current_documents(db)
                    if current.get(parent, {}).get("version") != document["version"]:
                        raise DomainError("RESOURCE_NOT_FOUND", "接口修订不存在", 404)
                    plan = plan_interface_read(
                        InterfaceIndex(current), document["apiName"], principal.scope
                    )
                    visible = {parent: scoped_interface_definition(plan, principal.scope)}
                else:
                    dependencies = {}
                    if document["kind"] == "objectType":
                        dependencies = {
                            row["rid"]: json.loads(row["document_json"])
                            for row in db.execute(
                                "SELECT rid,document_json FROM resources "
                                "WHERE kind='valueType' AND deleted=0"
                            )
                        }
                    visible = visible_documents({parent: document, **dependencies}, principal.scope)
                if parent not in visible:
                    raise DomainError("RESOURCE_NOT_FOUND", "资源不存在", 404)
                document = visible[parent]
            if parent == rid:
                return dict(document)
            for prop in object_properties(document):
                if prop["rid"] == rid:
                    return {**prop, "objectTypeRid": parent}
            raise DomainError("RESOURCE_NOT_FOUND", "属性在此修订中不存在", 404)

    def work_items(self, ctx: AuthContext, kind: str) -> list[dict[str, Any]]:
        if kind not in {"changesets", "proposals"}:
            raise AssertionError("只允许工作对象列表")
        with self.store.read() as db:
            self._auth(db, ctx, "models:read")
            return [
                json.loads(row[0])
                for row in db.execute(f"SELECT document_json FROM {kind} ORDER BY id")
            ]

    def proposal(self, ctx: AuthContext, proposal_id: str) -> dict[str, Any]:
        with self.store.read() as db:
            self._auth(db, ctx, "models:read")
            proposal = _load(db, "proposals", proposal_id)
            proposal["reviews"] = [
                json.loads(row[0])
                for row in db.execute(
                    "SELECT document_json FROM reviews WHERE proposal_id=? ORDER BY rowid",
                    (proposal_id,),
                )
            ]
            return proposal

    def write_target(
        self, ctx: AuthContext, identity: str, base: Any, operation: str, *, proposal: bool = False
    ) -> str:
        with self.store.read() as db:
            self._auth(db, ctx, operation)
            changeset_id = _load(db, "proposals", identity)["changeSetId"] if proposal else identity
            cs = _load(db, "changesets", changeset_id)
            if type(base) is not int:
                raise DomainError("SCHEMA_INVALID", "写入请求必须明确给出 base_version")
            if base != cs["base_version"]:
                raise DomainError("RESOURCE_CONFLICT", "请求与改动单基线不一致", 409)
            return str(changeset_id)

    def changeset_diff(self, ctx: AuthContext, identity: str) -> dict[str, Any]:
        with self.store.read() as db:
            self._auth(db, ctx, "models:read")
            cs = _load(db, "changesets", identity)
            candidate = self._candidate(db, cs)
            return {
                "changeSetId": cs["id"],
                "revision": cs["revision"],
                "base_version": cs["base_version"],
                "diff": candidate.changes,
                "operations": cs["operations"],
                "candidateHash": candidate.candidate_hash,
                "diffHash": candidate.diff_hash,
                "affectedResourceRids": sorted(candidate.writes),
                "stale": cs["base_version"] != head_version(db),
            }

    def graph(
        self,
        ctx: AuthContext,
        *,
        group: str | None = None,
        query: str = "",
        center: str | None = None,
        depth: int = 1,
    ) -> dict[str, Any]:
        with self.store.read() as db:
            # Scope resolution and returned definitions must use the same snapshot.
            principal = self._auth(db, ctx, None)
            if not principal.operations.intersection({"metadata:read", "models:read"}):
                raise DomainError("OPERATION_FORBIDDEN", "此 token 未获授读取能力", 403)
            documents = visible_documents(current_documents(db), principal.scope)
        objects = {rid: d for rid, d in documents.items() if d["kind"] == "objectType"}
        groups = [d for d in documents.values() if d["kind"] == "typeGroup"]
        links = [d for d in documents.values() if d["kind"] == "linkType"]
        if group:
            selected = next((g for g in groups if group in {g["apiName"], g["rid"]}), None)
            if selected is None:
                raise DomainError("RESOURCE_NOT_FOUND", "分组不存在", 404)
            objects = {rid: d for rid, d in objects.items() if d["apiName"] in selected["members"]}
        by_name = {d["apiName"]: rid for rid, d in objects.items()}
        edges = [
            {**link, "sourceRid": by_name[link["source"]], "targetRid": by_name[link["target"]]}
            for link in links
            if link["source"] in by_name and link["target"] in by_name
        ]
        selected_ids = set(objects)
        if center:
            if center not in objects:
                raise DomainError("RESOURCE_NOT_FOUND", "中心对象类型不存在或不在分组中", 404)
            reached = frontier = {center}
            for _ in range(depth):
                neighbors = {
                    end
                    for edge in edges
                    for end in (edge["sourceRid"], edge["targetRid"])
                    if edge["sourceRid"] in frontier or edge["targetRid"] in frontier
                }
                frontier = neighbors - reached
                reached |= frontier
            selected_ids &= reached
        if query:
            selected_ids &= {
                rid
                for rid, d in objects.items()
                if query.casefold() in (d["apiName"] + d["displayName"]).casefold()
            }
        nodes = [
            {
                **objects[rid],
                "groupRids": [g["rid"] for g in groups if objects[rid]["apiName"] in g["members"]],
            }
            for rid in sorted(selected_ids)
        ]
        return {
            "nodes": nodes,
            "edges": sorted(
                [
                    e
                    for e in edges
                    if e["sourceRid"] in selected_ids and e["targetRid"] in selected_ids
                ],
                key=lambda e: e["rid"],
            ),
            "groups": sorted(groups, key=lambda g: g["rid"]),
        }
