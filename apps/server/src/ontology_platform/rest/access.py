"""管理接口统一处理会话、条件请求、写入结果引用和分页。"""

from typing import Any, Literal
from uuid import UUID

from fastapi import APIRouter, Request
from pydantic import BaseModel, ValidationError
from starlette.responses import JSONResponse

from ..generated import models
from ..infra.errors import DomainError, field_error
from ..modules.access import api as access
from .protocol import etag, if_match
from .writes import idempotency_key, revision_response

router = APIRouter()


def response(data: dict[str, Any]) -> JSONResponse:
    headers = {"ETag": etag(data["revision"])} if "revision" in data else {}
    return JSONResponse(data, headers=headers)


async def read(request: Request, view: access.View, **params: Any) -> JSONResponse:
    data = await access.read(
        request.app.state.database,
        request.state.context,
        request.app.state.cursor_keys,
        view,
        **params,
    )
    return response(data)


async def write(
    request: Request,
    command: access.Command,
    *,
    body: type[BaseModel] | None = None,
    new: bool = False,
    can_create: bool = False,
    **extra: Any,
) -> JSONResponse:
    ctx = request.state.context
    access.web_only(ctx)
    key = idempotency_key(request)
    params = {k: str(v) for k, v in request.path_params.items()} | extra
    if can_create and "if-none-match" in request.headers:
        if "if-match" in request.headers or request.headers.getlist("if-none-match") != ["*"]:
            raise DomainError("invalid_input")
        params["create"] = True
    elif not new:
        params["expected"] = if_match(request)
    if body:
        try:
            command_body = body.model_validate_json(await request.body(), strict=True)
        except ValidationError as exc:
            raise DomainError(
                "invalid_input",
                fields=[
                    field_error(err["loc"], "请核对字段和取值。")
                    for err in exc.errors(include_input=False)
                ],
            ) from None
        values = command_body.model_dump(mode="json", exclude_unset=True)
        if not values:
            raise DomainError("invalid_input")
        params.update(values)
    result = await command.run(request.app.state.database, ctx, key, params)
    return revision_response(result)


@router.get("/members", operation_id="listMembers")
async def list_members(
    request: Request,
    q: str = "",
    status: Literal["pending", "active", "disabled"] | None = None,
    pageSize: int | None = None,
    cursor: str | None = None,
) -> JSONResponse:
    """查找成员和待加入的人。"""
    return await read(request, access.MEMBERS, q=q, status=status, size=pageSize, cursor=cursor)


@router.post("/members", operation_id="createMember")
async def create_member(request: Request) -> JSONResponse:
    """新成员不继承创建者的身份或角色。"""
    return await write(request, access.CREATE_MEMBER, body=models.CreateMember, new=True)


@router.get("/members/candidates", operation_id="listCandidates")
async def list_candidates(
    request: Request, q: str = "", pageSize: int | None = None, cursor: str | None = None
) -> JSONResponse:
    """按姓名或邮箱选择在用成员。"""
    return await read(request, access.CANDIDATES, q=q, size=pageSize, cursor=cursor)


@router.get("/members/{id}", operation_id="getMember")
async def get_member(request: Request, id: UUID) -> JSONResponse:
    """读取成员和已绑定的身份。"""
    return await read(request, access.MEMBERS, item=id)


@router.post("/members/{id}/activate", operation_id="activateMember")
async def activate_member(request: Request, id: UUID) -> JSONResponse:
    """将待加入成员设为在用。"""
    return await write(request, access.member_command("activate"))


@router.post("/members/{id}/disable", operation_id="disableMember")
async def disable_member(request: Request, id: UUID) -> JSONResponse:
    """停用成员并删除其全部会话。"""
    return await write(request, access.member_command("disable"))


@router.post("/members/{id}/enable", operation_id="enableMember")
async def enable_member(request: Request, id: UUID) -> JSONResponse:
    """恢复已停用成员。"""
    return await write(request, access.member_command("enable"))


@router.put("/members/{id}/admin", operation_id="setAdmin")
async def set_admin(request: Request, id: UUID) -> JSONResponse:
    """授予或取消管理员。"""
    return await write(request, access.member_command("admin"), body=models.AdminChange)


@router.post("/members/{id}/identities", operation_id="bindIdentity")
async def bind_identity(request: Request, id: UUID) -> JSONResponse:
    """按签发方和主体标识绑定身份。"""
    return await write(request, access.member_command("bind"), body=models.BindIdentity)


@router.delete("/members/{id}/identities/{iid}", operation_id="unbindIdentity")
async def unbind_identity(request: Request, id: UUID, iid: UUID) -> JSONResponse:
    """解除身份绑定并删除对应会话。"""
    return await write(request, access.member_command("unbind"))


@router.get("/domains", operation_id="listDomains")
async def list_domains(
    request: Request, pageSize: int | None = None, cursor: str | None = None
) -> JSONResponse:
    """列出可用的业务域。"""
    return await read(request, access.DOMAINS, size=pageSize, cursor=cursor)


@router.post("/domains", operation_id="createDomain")
async def create_domain(request: Request) -> JSONResponse:
    """建立业务域并指定负责人。"""
    return await write(request, access.CREATE_DOMAIN, body=models.CreateDomain, new=True)


@router.get("/domains/{id}", operation_id="getDomain")
async def get_domain(request: Request, id: UUID) -> JSONResponse:
    """读取业务域。"""
    return await read(request, access.DOMAINS, item=id)


@router.patch("/domains/{id}", operation_id="updateDomain")
async def update_domain(request: Request, id: UUID) -> JSONResponse:
    """修改业务域或更换负责人。"""
    return await write(request, access.UPDATE_DOMAIN, body=models.UpdateDomain)


@router.delete("/domains/{id}", operation_id="deleteDomain")
async def delete_domain(request: Request, id: UUID) -> JSONResponse:
    """删除没有依赖的普通分组。"""
    return await write(request, access.DELETE_DOMAIN)


@router.get("/domains/{id}/members", operation_id="listDomainMembers")
async def list_domain_members(
    request: Request, id: UUID, pageSize: int | None = None, cursor: str | None = None
) -> JSONResponse:
    """列出本域显式角色。"""
    return await read(request, access.ROLES, domain=id, size=pageSize, cursor=cursor)


@router.put("/domains/{id}/members/{mid}", operation_id="setDomainMember")
async def set_domain_member(request: Request, id: UUID, mid: UUID) -> JSONResponse:
    """新增角色传 If-None-Match 星号，修改传 If-Match。"""
    return await write(request, access.SET_ROLE, body=models.AssignRole, can_create=True)


@router.delete("/domains/{id}/members/{mid}", operation_id="removeDomainMember")
async def remove_domain_member(request: Request, id: UUID, mid: UUID) -> JSONResponse:
    """从本域移除角色。"""
    return await write(request, access.REMOVE_ROLE)


@router.get("/settings", operation_id="getSettings")
async def get_settings(request: Request) -> JSONResponse:
    """读取平台设置。"""
    return await read(request, access.SETTINGS)


@router.patch("/settings", operation_id="updateSettings")
async def update_settings(request: Request) -> JSONResponse:
    """保存平台设置和 IANA 业务时区。"""
    return await write(request, access.UPDATE_SETTINGS, body=models.UpdateSettings)


@router.get("/plants", operation_id="listPlants")
async def list_plants(
    request: Request, pageSize: int | None = None, cursor: str | None = None
) -> JSONResponse:
    """读取厂清单。"""
    return await read(request, access.PLANTS, size=pageSize, cursor=cursor)


@router.post("/plants", operation_id="createPlant")
async def create_plant(request: Request) -> JSONResponse:
    """登记厂键和名称。"""
    return await write(
        request, access.named_command("plant", "create"), body=models.CreatePlant, new=True
    )


@router.get("/plants/{id}", operation_id="getPlant")
async def get_plant(request: Request, id: UUID) -> JSONResponse:
    """读取单个厂。"""
    return await read(request, access.PLANTS, item=id)


@router.patch("/plants/{id}", operation_id="renamePlant")
async def rename_plant(request: Request, id: UUID) -> JSONResponse:
    """修改厂名称。"""
    return await write(request, access.named_command("plant", "rename"), body=models.Rename)


@router.get("/members/{id}/plants", operation_id="getMemberPlants")
async def get_member_plants(request: Request, id: UUID, domain: UUID) -> JSONResponse:
    """读取成员在指定域的厂授权。"""
    return response(
        await access.grants(request.app.state.database, request.state.context, id, domain)
    )


@router.put("/members/{id}/plants", operation_id="setMemberPlants")
async def set_member_plants(request: Request, id: UUID, domain: UUID) -> JSONResponse:
    """整体替换成员在指定域的厂授权。"""
    return await write(request, access.SET_PLANTS, body=models.ReplacePlants, domain=str(domain))


@router.get("/member-groups", operation_id="listGroups")
async def list_groups(
    request: Request, pageSize: int | None = None, cursor: str | None = None
) -> JSONResponse:
    """读取成员组。"""
    return await read(request, access.GROUPS, size=pageSize, cursor=cursor)


@router.post("/member-groups", operation_id="createGroup")
async def create_group(request: Request) -> JSONResponse:
    """建立成员组。"""
    return await write(
        request, access.named_command("group", "create"), body=models.Rename, new=True
    )


@router.get("/member-groups/{id}", operation_id="getGroup")
async def get_group(request: Request, id: UUID) -> JSONResponse:
    """读取成员组。"""
    return await read(request, access.GROUPS, item=id)


@router.patch("/member-groups/{id}", operation_id="renameGroup")
async def rename_group(request: Request, id: UUID) -> JSONResponse:
    """修改成员组名称。"""
    return await write(request, access.named_command("group", "rename"), body=models.Rename)


@router.delete("/member-groups/{id}", operation_id="deleteGroup")
async def delete_group(request: Request, id: UUID) -> JSONResponse:
    """删除成员组和对应放行项。"""
    return await write(request, access.named_command("group", "delete"))


@router.get("/member-groups/{id}/members", operation_id="getGroupMembers")
async def get_group_members(request: Request, id: UUID) -> JSONResponse:
    """读取组成员。"""
    return response(
        await access.group_members(request.app.state.database, request.state.context, id)
    )


@router.put("/member-groups/{id}/members", operation_id="setGroupMembers")
async def set_group_members(request: Request, id: UUID) -> JSONResponse:
    """整体替换组成员。"""
    return await write(request, access.SET_MEMBERS, body=models.ReplaceGroupMembers)


@router.get("/sensitive-releases", operation_id="listSensitiveReleases")
async def list_sensitive_releases(
    request: Request, pageSize: int | None = None, cursor: str | None = None
) -> JSONResponse:
    """读取已有放行集合。"""
    return await read(request, access.RELEASES, size=pageSize, cursor=cursor)


@router.get("/sensitive-releases/{propertyId}", operation_id="getSensitiveRelease")
async def get_sensitive_release(request: Request, propertyId: UUID) -> JSONResponse:
    """按属性稳定标识读取放行对象。"""
    return response(
        await access.sensitive(
            request.app.state.database,
            request.state.context,
            propertyId,
            request.app.state.property_catalog,
        )
    )


@router.put("/sensitive-releases/{propertyId}", operation_id="setSensitiveRelease")
async def set_sensitive_release(request: Request, propertyId: UUID) -> JSONResponse:
    """核对属性归属后整体替换放行对象。"""
    return await write(
        request,
        access.release_command(request.app.state.property_catalog),
        body=models.ReplaceRelease,
    )
