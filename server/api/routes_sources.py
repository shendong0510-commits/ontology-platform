"""登记数据来源和文件资产，并查询表、列及版本。"""

import json
import unicodedata

from fastapi import APIRouter, Request
from pydantic import ValidationError
from python_multipart.exceptions import MultipartParseError
from starlette.datastructures import UploadFile
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse

from server.kernel.binding.source_management import SemanticsInput, SourceInput
from server.kernel.binding.uploaded_assets import ConfirmUpload, UploadOptions
from server.kernel.storage.errors import DomainError

from .contracts import EmptyRequest
from .routing import register
from .support import body, call, queries


def install(router: APIRouter) -> None:
    @register(
        router,
        "POST",
        "/asset-imports/preview",
        "asset_import_preview",
        "assets:read",
        multipart_model=UploadOptions,
    )
    async def asset_import_preview(request: Request, profileId: str) -> JSONResponse:
        if request.headers.get("content-type", "").split(";")[0].lower() != "multipart/form-data":
            raise DomainError("CONTENT_TYPE_UNSUPPORTED", "文件预览需要 multipart/form-data", 415)
        try:
            async with request.form(max_files=1, max_fields=4) as form:
                if len(form) != len(form.multi_items()) or not isinstance(
                    file := form.get("file"), UploadFile
                ):
                    raise DomainError("SCHEMA_INVALID", "请提供唯一的 file 文件和无重复的字段")
                options = UploadOptions.model_validate(
                    {k: v for k, v in form.items() if k != "file"}
                )
                # The request middleware bounds the whole form before the multipart parser runs.
                content = await file.read()
                filename = (file.filename or "").replace("\\", "/").rsplit("/", 1)[-1]
                if not filename or len(filename) > 255:
                    raise DomainError("SCHEMA_INVALID", "文件名需要 1–255 个字符")
        except (HTTPException, MultipartParseError, ValidationError) as exc:
            raise DomainError("SCHEMA_INVALID", "文件、资产标识或附加字段无效") from exc
        return await call(
            request,
            profileId,
            "assets:read",
            lambda s, c: s.preview_upload(c, filename, content, options),
        )

    @register(
        router,
        "POST",
        "/asset-imports/{previewId}/confirm",
        "asset_import_confirm",
        "assets:read",
        model=ConfirmUpload,
        idempotent=True,
    )
    async def asset_import_confirm(
        request: Request, profileId: str, previewId: str
    ) -> JSONResponse:
        data = body(request, ConfirmUpload)
        return await call(
            request,
            profileId,
            "assets:read",
            lambda s, c: s.confirm_upload(c, previewId, data),
            payload=data,
            idempotent=True,
        )

    @register(
        router,
        "DELETE",
        "/asset-imports/assets/{assetId}",
        "uploaded_asset_delete",
        "assets:read",
    )
    async def uploaded_asset_delete(request: Request, profileId: str, assetId: str) -> JSONResponse:
        body(request, EmptyRequest)
        return await call(
            request, profileId, "assets:read", lambda s, c: s.delete_upload(c, assetId)
        )

    @register(
        router,
        "DELETE",
        "/asset-imports/{previewId}",
        "asset_import_discard",
        "assets:read",
    )
    async def asset_import_discard(
        request: Request, profileId: str, previewId: str
    ) -> JSONResponse:
        body(request, EmptyRequest)
        return await call(
            request, profileId, "assets:read", lambda s, c: s.discard_upload_preview(c, previewId)
        )

    @register(router, "GET", "/sources", "sources", "assets:read")
    async def sources(request: Request, profileId: str) -> JSONResponse:
        queries(request, set())
        return await call(request, profileId, "assets:read", lambda s, c: s.sources(c))

    @register(
        router,
        "POST",
        "/sources",
        "source_register",
        "assets:read",
        model=SourceInput,
        status=201,
        idempotent=True,
    )
    async def source_register(request: Request, profileId: str) -> JSONResponse:
        data = body(request, SourceInput)
        original_path = json.loads(request.state.raw_body).get("path")
        if (
            not isinstance(original_path, str)
            or unicodedata.normalize("NFKC", original_path) != original_path
        ):
            raise DomainError(
                "SOURCE_PATH_INVALID", "文件路径含规范化会改变的字符，请先使用无歧义的本机路径"
            )
        return await call(
            request,
            profileId,
            "assets:read",
            lambda s, c: s.register_source(c, data),
            payload=data,
            idempotent=True,
            status=201,
        )

    @register(
        router,
        "POST",
        "/sources/{sourceId}/refresh",
        "source_refresh",
        "assets:read",
        model=EmptyRequest,
    )
    async def source_refresh(request: Request, profileId: str, sourceId: str) -> JSONResponse:
        body(request, EmptyRequest)
        return await call(
            request, profileId, "assets:read", lambda s, c: s.refresh_source(c, sourceId)
        )

    @register(
        router,
        "PUT",
        "/assets/{identity}/semantics",
        "asset_semantics",
        "assets:read",
        model=SemanticsInput,
    )
    async def asset_semantics(request: Request, profileId: str, identity: str) -> JSONResponse:
        data = body(request, SemanticsInput)
        return await call(
            request, profileId, "assets:read", lambda s, c: s.source_semantics(c, identity, data)
        )

    @register(
        router,
        "DELETE",
        "/sources/{identity}",
        "source_delete",
        "work:delete",
        idempotent="required",
    )
    async def remove(request: Request, profileId: str, identity: str) -> JSONResponse:
        """删除登记的来源"""
        return await call(
            request,
            profileId,
            "work:delete",
            lambda s, c: s.delete_source(c, identity),
            idempotent=True,
        )
