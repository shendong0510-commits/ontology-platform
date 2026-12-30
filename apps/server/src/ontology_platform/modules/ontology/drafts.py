"""分配定义标识，核对单项条件，在改动单已经锁定的事务内追加对象正文。"""

import json
from collections.abc import Awaitable, Callable
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path
from typing import Never
from uuid import UUID, uuid7

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from ...infra import canonical
from ...infra.context import RequestContext
from ...infra.errors import DomainError, field_error, validate_input
from ...infra.idempotency import Data
from ..access import api as access
from .action_rules import action_findings
from .actions import action_models
from .effective import workspace_graph
from .functions import function_models
from .links import LinkMatch, link_references, resolve_link
from .object_history import published_match
from .retirement import check_replacements, validate_status
from .reuse import Documents, check_labels, inherit, sources, validate_references
from .review import model_domains
from .review_graph import review_view
from .table_specs import occupied_tables
from .view import models

type SourceCheck = Callable[[RequestContext, Data, list[LinkMatch]], Awaitable[None]]


def _schema(name: str) -> Data:
    schema: Data = json.loads(
        (Path(__file__).parents[2] / f"generated/{name}-draft.json").read_text(encoding="utf-8")
    )
    return schema


_DOCUMENT = _schema("object")
_LINK = _schema("link")
_REUSABLE = _schema("reusable")
_FUNCTION = _schema("function")
_QUERY = _schema("query")
QUERY_INPUT = {"$ref": "#/$defs/input", "$defs": _QUERY["$defs"]}
_ACTION = _schema("action")
ACTION_INPUT = {"$ref": "#/$defs/input", "$defs": _ACTION["$defs"]}
FUNCTION_INPUT = {"$ref": "#/$defs/input", "$defs": _FUNCTION["$defs"]}
OBJECT_INPUT = {"$ref": "#/$defs/input", "$defs": _DOCUMENT["$defs"]}
LINK_INPUT = {"$ref": "#/$defs/input", "$defs": _LINK["$defs"]}
REUSABLE_INPUT = {"$ref": "#/$defs/input", "$defs": _REUSABLE["$defs"]}


@dataclass(frozen=True)
class ItemRevision:
    """内容编号只供事务重建回执，不能用来直接读取另一份草稿。"""

    id: UUID
    revision: int
    content_id: UUID | None = None
    withdrawn: bool = False


def invalid(path: list[str | int], reason: str) -> Never:
    """把局部矛盾直接指到本次文档中的字段。"""
    raise DomainError("invalid_input", fields=[field_error(path, reason)])


def check_text(value: object, path: list[str | int]) -> None:
    """JSON 允许空字符，数据库正文不允许，保存前指出相应字段。"""
    if isinstance(value, str) and "\x00" in value:
        invalid(path, "请删除空字符。")
    elif isinstance(value, dict):
        for field, child in value.items():
            check_text(child, [*path, field])
    elif isinstance(value, list):
        for index, child in enumerate(value):
            check_text(child, [*path, index])


def check_status(
    entry: Data, original: Data, path: list[str | int], *, restore_trial: bool = False
) -> None:
    """新项从试用开始，正式名称不能用整份文档替换的方式改掉。"""
    status = entry.setdefault("status", original.get("status", "trial"))
    if not original and status != "trial":
        invalid([*path, "status"], "新增定义从试用开始。")
    if original.get("status") in {"active", "deprecated"}:
        if status == "trial" and not (restore_trial and original["status"] == "deprecated"):
            invalid([*path, "status"], "正式定义不能改回试用。")
        if entry.get("apiName") != original.get("apiName"):
            invalid([*path, "apiName"], "正式定义的 API 名不能更改。")
    validate_status(entry, path)


async def check_function_models(
    conn: AsyncConnection, ctx: RequestContext, change: UUID, doc: Data
) -> None:
    if isinstance(doc.get("basis"), dict):
        graph = await workspace_graph(conn, ctx, change)
        owner = graph.owners.get(doc["basis"]["property"])
        if not owner or UUID(graph.documents[owner]["domainId"]) not in model_domains(ctx):
            raise DomainError("not_found")
    elif "basis" not in doc:
        await models(conn, ctx, change, function_models(doc))


def prepare(
    document: Data,
    stable_id: UUID,
    previous: Data,
    published: Data,
    refs: Documents | None = None,
    *,
    restoring: bool = False,
) -> Data:
    """按已保存的标识匹配属性，保留提交顺序。新属性只能由服务端分配标识。"""
    check_text(document, [])
    if "stableId" in document and document["stableId"] != previous.get("stableId"):
        invalid(["stableId"], "请核对正在编辑的定义。")
    body = deepcopy(document)
    body["stableId"] = str(stable_id)
    check_status(body, previous, [])
    check_labels(body)
    if body["kind"] == "actionType":
        validate_input(_ACTION, body)
        return body
    if body["kind"] in {"function", "query"}:
        validate_input(_QUERY if body["kind"] == "query" else _FUNCTION, body)
        if previous and ("basis" in previous) != ("basis" in body):
            invalid(["implementation"], "分摊规则和可调用的函数不能相互换版。")
        if published and published.get("apiName") != body.get("apiName"):
            invalid(["apiName"], "重新登记时请保留已发布的 API 名。")
        return body
    if body["kind"] in ("sharedProperty", "valueType"):
        validate_references(body, refs or {}, published)
        validate_input(_REUSABLE, body)
        return body
    if body["kind"] == "linkType":
        for field in ("from", "to", "cardinality"):
            if published and published[field] != body[field]:
                invalid([field], "已发布链接的两端和基数不可修改，请新建链接。")
        for side in ("from", "to"):
            if previous.get("status") == "active" and (
                previous["ends"][side].get("apiName") != body["ends"][side].get("apiName")
            ):
                invalid(["ends", side, "apiName"], "正式链接的端 API 名不能更改。")
        validate_input(_LINK, body)
        return body
    # 恢复只接收从同一对象的不可变发布记录取出的正文。解除绑定时保留当时的本地设置。
    inherit(body, refs or {}, document if restoring else previous)
    old = {p["stableId"]: p for p in previous.get("properties", [])}
    if restoring:
        # 仅补回历史中被删的属性标识。仍以当前属性校验已有项的状态和 API 名。
        for prop in document["properties"]:
            old.setdefault(prop["stableId"], prop)
    live = {p["stableId"]: p for p in published.get("properties", [])}
    props: dict[str, Data] = {}
    for index, prop in enumerate(body.get("properties", [])):
        key = prop.get("stableId")
        if key is None:
            key = prop["stableId"] = str(uuid7())
        elif key not in old or key in props:
            invalid(["properties", index, "stableId"], "属性标识重复或不属于此对象。")
        if body["kind"] == "objectType":
            check_status(prop, old.get(key, {}), ["properties", index])
        elif (
            key in live
            and published.get("status") == "active"
            and live[key].get("apiName") != prop.get("apiName")
        ):
            invalid(["properties", index, "apiName"], "正式接口的属性 API 名不能更改。")
        if key in live and live[key].get("baseType") != prop.get("baseType"):
            invalid(["properties", index, "baseType"], "已发布的属性要更换类型，请新建属性。")
        props[key] = prop
    body["properties"] = list(props.values())
    # 下标只在首存或新增属性时指向本次提交，先解析范围属性，再检查跨属性声明。
    for field, index in body.pop("propertyRefs", {}).items():
        if field in body or index >= len(props):
            invalid(["propertyRefs", field], "请按当前属性顺序选择，不能重复指定编号和位置。")
        body[field] = body["properties"][index]["stableId"]
    validate_references(body, refs or {}, published)
    if body["kind"] == "interface":
        validate_input(_REUSABLE, body)
        return body
    source = body.get("source", {})
    kind = source.get("kind")
    if published and kind != published.get("source", {}).get("kind"):
        invalid(["source"], "已发布的对象不能更换供数方式。")
    if published and published.get("primaryKey") != body.get("primaryKey"):
        invalid(["primaryKey"], "已发布的对象要更换主键，请新建类型。")
    for i, requirement in enumerate(body.get("lookupRequires", [])):
        if requirement["property"] not in props:
            invalid(["lookupRequires", i, "property"], "请选择当前对象已保存的外键属性。")
    for field in ("primaryKey", "title", "plantPropertyId"):
        if field not in body:
            continue
        target = props.get(body[field])
        if not target:
            invalid([field], "请选择当前对象的属性。")
        if target.get("sensitive"):
            invalid([field], "主键、标题和范围属性不能使用敏感属性。")
        if field == "primaryKey" and kind == "action" and target.get("baseType") != "string":
            invalid([field], "行动供数由平台生成文本主键，请选择文本属性。")
        if field != "title" and target.get("baseType") not in ("string", "integer"):
            invalid([field], "请选择文本或整数属性。")
        if (
            field != "title"
            and kind == "table"
            and (target.get("source", {}).get("tableId") != source["main"]["tableId"])
        ):
            invalid([field], "主键和范围属性只能使用主表的列。")
    if "plantPropertyId" in body and body.get("dataScope") == "domain":
        invalid(["plantPropertyId"], "组内共享时请清除范围属性。")
    if kind == "table":
        check_bindings(body, source, props)
    else:
        for i, prop in enumerate(props.values()):
            if prop.get("source", {}).get("kind") == "column":
                invalid(["properties", i, "source"], "请先为对象指定来源表。")
    validate_input(_DOCUMENT, body)
    return body


def check_bindings(body: Data, source: Data, props: dict[str, Data]) -> None:
    """仅校验文档内部的归属。待补属性可以暂时不指定来源。"""
    tables = {source["main"]["tableId"]}
    for index, extension in enumerate(source["extensions"]):
        table = extension["table"]["tableId"]
        path: list[str | int] = ["source", "extensions", index]
        if table in tables:
            invalid([*path, "table"], "主表与扩展表不能重复使用同一张表。")
        tables.add(table)
        if extension["key"]["tableId"] != table:
            invalid([*path, "key"], "请选择当前扩展表的键。")
        if (
            "primaryKey" not in body
            or props[body["primaryKey"]]["baseType"] != extension["baseType"]
        ):
            invalid([*path, "key"], "请先选择主键，扩展键与主键的类型须相同。")
    for index, prop in enumerate(props.values()):
        ref = prop.get("source", {})
        if ref.get("kind") == "column" and ref["tableId"] not in tables:
            invalid(["properties", index, "source"], "该列不在本对象的来源表中，请重新映射。")


async def draft_domains(conn: AsyncConnection, change: UUID, document: Data) -> set[UUID]:
    """从本单实际内容和新文档取域，客户端不能省略其他已编辑的域。"""
    domains = await conn.scalars(
        text("""
            SELECT DISTINCT c.domain_id FROM platform.change_draft d
            JOIN platform.def_content c ON c.id=d.content_id
            WHERE d.change_id=:change AND d.is_open AND NOT d.automatic
        """),
        {"change": change},
    )
    return {*domains, UUID(document["domainId"])}


async def previous_version(
    conn: AsyncConnection, change: UUID, stable_id: UUID, ctx: RequestContext, params: Data
) -> tuple[Data, Data, int]:
    """已发布项第一次写入用星号。核对所属域后才向调用人返回当前单项版本。"""
    row = (
        await conn.execute(
            text("""
                SELECT d.revision,d.is_removal,c.body AS draft,p.body AS published
                FROM (SELECT CAST(:item AS uuid) AS id) target
                LEFT JOIN platform.change_draft d ON d.stable_id=target.id
                    AND d.change_id=:change AND d.is_open
                LEFT JOIN platform.def_content c ON c.id=d.content_id
                LEFT JOIN platform.def_release_item i ON i.stable_id=target.id
                    AND i.parent_id IS NULL AND i.start_release<=coalesce(d.base_release,:release)
                    AND (i.end_release IS NULL OR coalesce(d.base_release,:release)<i.end_release)
                LEFT JOIN platform.def_content p ON p.id=i.content_id
            """),
            {"change": change, "item": stable_id, "release": ctx.release},
        )
    ).one()
    current = row.draft or row.published
    if (
        not current
        or current["kind"] != params["document"]["kind"]
        or current["domainId"] != params["document"]["domainId"]
    ):
        raise DomainError("not_found")
    if current["kind"] == "linkType":
        await link_references(conn, ctx, change, current)
    if current["kind"] == "actionType":
        graph = await workspace_graph(conn, ctx, change)
        if not action_models(current) <= review_view(graph, model_domains(ctx)).documents.keys():
            raise DomainError("not_found")
    if current["kind"] in {"function", "query"}:
        await check_function_models(conn, ctx, change, current)
    if params["expected"] != row.revision:
        raise DomainError("precondition_failed", revision=row.revision or 0)
    if row.is_removal:
        raise DomainError("state_conflict", "这项定义正申请移除，请先撤回移除。")
    return current, row.published or {}, row.revision or 0


async def _check_version(conn: AsyncConnection, implementation: Data) -> None:
    """并发登记按包版本互斥。已保存过的版本不能在原目录下改写清单后重新使用。"""
    await conn.execute(
        text("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))"),
        {"key": f"function/{implementation['package']}/{implementation['version']}"},
    )
    if await conn.scalar(
        text("""
            SELECT EXISTS (
                SELECT FROM platform.def_content WHERE kind IN ('function','query')
                  AND body#>>'{implementation,package}'=:package
                  AND body#>>'{implementation,version}'=:version
                  AND body#>>'{implementation,manifest}'<>:manifest
            )
        """),
        implementation,
    ):
        invalid(["implementation", "version"], "该版本已有不同清单，请发布新版本。")


async def store_draft(
    conn: AsyncConnection,
    ctx: RequestContext,
    change: UUID,
    params: Data,
    check_sources: SourceCheck | None = None,
) -> ItemRevision:
    """调用前须已锁单并复核所有涉及域的编辑权。新内容和指针与整单修订一起提交。"""
    if params["id"] is None:
        stable_id = uuid7()
        previous: Data = {}
        published: Data = {}
        revision = 0
    else:
        stable_id = UUID(params["id"])
        previous, published, revision = await previous_version(conn, change, stable_id, ctx, params)
    refs = await sources(conn, ctx, change, previous, params["document"])
    body = prepare(
        params["document"],
        stable_id,
        previous,
        published,
        refs,
        restoring="restoreRelease" in params,
    )
    await check_replacements(conn, ctx, change, body, writing=True)
    if body["kind"] == "actionType":
        await action_findings(conn, ctx, change, body)
    if body["kind"] in {"function", "query"}:
        await check_function_models(conn, ctx, change, body)
        await _check_version(conn, body["implementation"])
    source = body.get("source", {})
    pairs = await resolve_link(conn, ctx, change, body) if body["kind"] == "linkType" else []
    if source.get("kind") == "table":
        tables = [source["main"], *(ext["table"] for ext in source["extensions"])]
        if await occupied_tables(conn, change, stable_id, [UUID(t["tableId"]) for t in tables]):
            invalid(["source"], "其他对象或链接已使用该表，请重新选择。")
    if source.get("kind") == "table" or pairs:
        if check_sources is None:
            raise DomainError("dependency_unavailable", "无法核对数据目录，请稍后重试。")
        await check_sources(ctx, body, pairs)
    same = None
    if body["kind"] == "objectType" and published:
        same = await published_match(conn, ctx, change, published, [body])
        if "restoreRelease" in params and bool(params.get("withdrawDraft")) != bool(same):
            raise DomainError("state_conflict", "撤回条件已变化，请刷新历史并重新确认。")
        if same and same.blocked:
            raise DomainError("state_conflict", same.blocked)
        if same and same.content_id:
            return ItemRevision(stable_id, revision, same.content_id, withdrawn=True)
    content_id = uuid7()
    await conn.execute(
        text("""
            INSERT INTO platform.def_content
                (id,stable_id,domain_id,kind,body,digest,schema_version,saved_by)
            VALUES (:id,:item,:domain,:kind,CAST(:body AS jsonb),:digest,1,:actor)
        """),
        {
            "id": content_id,
            "item": stable_id,
            "domain": UUID(body["domainId"]),
            "kind": body["kind"],
            "body": json.dumps(body),
            "digest": canonical.digest(body),
            "actor": ctx.actor,
        },
    )
    if same:
        # 共享属性换版后，存下当次展开的正文以便幂等重放，不新增草稿指针。
        return ItemRevision(stable_id, revision, content_id, withdrawn=True)
    saved = await conn.scalar(
        text("""
            INSERT INTO platform.change_draft
                (change_id,stable_id,content_id,revision,base_release)
            VALUES (:change,:item,:content,:revision,:base)
            ON CONFLICT (change_id,stable_id) DO UPDATE
                SET content_id=excluded.content_id,revision=change_draft.revision+1,
                    is_open=true,is_removal=false,automatic=false,
                    base_release=CASE WHEN change_draft.is_open THEN change_draft.base_release
                                      ELSE excluded.base_release END
            RETURNING revision
        """),
        {
            "change": change,
            "item": stable_id,
            "content": content_id,
            "revision": revision + 1,
            # 开单后可能又发布过。单项锁定首次编辑读取的发布，后续只推进草稿修订。
            "base": ctx.release,
        },
    )
    return ItemRevision(stable_id, saved, content_id)


async def saved_document(
    conn: AsyncConnection, ctx: RequestContext, change: UUID, content_id: UUID
) -> Data:
    """重放按结果引用回到原正文，后续保存不能改变这次分配的属性标识。"""
    row = (
        await conn.execute(
            text("SELECT domain_id,body FROM platform.def_content WHERE id=:id"),
            {"id": content_id},
        )
    ).one()
    access.require(ctx, access.Operation.EDIT, access.ResourceRef(row.domain_id))
    if row.body["kind"] == "linkType":
        await link_references(conn, ctx, change, row.body)
    if row.body["kind"] in {"function", "query"}:
        await check_function_models(conn, ctx, change, row.body)
    # 幂等重放同样复核当前可见性，不把撤权前使用的引用发回浏览器。
    await sources(conn, ctx, change, row.body)
    await check_replacements(conn, ctx, change, row.body, writing=False)
    return dict(row.body)


async def close_drafts(conn: AsyncConnection, change: UUID) -> None:
    """改动单关闭时，正文保留，草稿退出工作区和名称提示。"""
    await conn.execute(
        text("UPDATE platform.change_draft SET is_open=false WHERE change_id=:id AND is_open"),
        {"id": change},
    )
