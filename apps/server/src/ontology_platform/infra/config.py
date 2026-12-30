"""装载平台库连接参数。运行服务和执行迁移使用互相独立的密钥。"""

import logging
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Literal, Self
from urllib.parse import urlsplit
from uuid import UUID

from pydantic import (
    AwareDatetime,
    BaseModel,
    BeforeValidator,
    Field,
    SecretStr,
    ValidationError,
    ValidationInfo,
    field_validator,
    model_validator,
)
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

from .tracing import JsonFormatter


def read_secret(value: str | SecretStr) -> SecretStr:
    """只去掉密钥文件末尾的换行，校验失败时不回显内容。"""
    if isinstance(value, SecretStr):
        return value
    try:
        password = Path(value).read_text(encoding="utf-8").rstrip("\r\n")
    except (OSError, UnicodeError, ValueError) as exc:
        raise ValueError("密钥文件不可读") from exc
    if not password:
        raise ValueError("密钥文件为空")
    return SecretStr(password)


PasswordFile = Annotated[SecretStr, BeforeValidator(read_secret)]


class CursorKeys(BaseModel):
    """密钥轮换时只接受上一把密钥，截止时间从实际换钥时刻算。"""

    current: SecretStr
    previous: SecretStr | None = None
    rotated_at: AwareDatetime | None = None

    @model_validator(mode="after")
    def check_keys(self) -> Self:
        if (self.previous is None) != (self.rotated_at is None):
            raise ValueError("旧密钥和轮换时刻必须同时设置")
        for key in (self.current, self.previous):
            if key is not None and len(bytes.fromhex(key.get_secret_value())) != 32:
                raise ValueError("游标密钥应为 32 字节")
        return self


def load_keys(path: str) -> CursorKeys:
    """从独立文件读取密钥，解析错误只报告配置名。"""
    try:
        return CursorKeys.model_validate_json(read_secret(path).get_secret_value())
    except ValueError:
        raise ValueError("游标密钥文件不可读或格式错误") from None


WORKSPACE_ORIGIN = "http://127.0.0.1:5173"
LOCAL_ISSUER = "http://127.0.0.1:58080/realms/ontology-local"
LOCAL_SUBJECT = UUID("00000000-0000-4000-8000-000000000001")


@dataclass(frozen=True)
class LocalWorkspace:
    """独立工作台只使用本机预设的绑定。显式指定成员时禁止初始化或提权。"""

    subject: UUID = LOCAL_SUBJECT
    initialize: bool = True


class IdentitySettings(BaseModel):
    """网页和身份服务都使用部署时登记的地址，回环 HTTP 仅供显式开启的开发环境。"""

    origin: str
    issuer: str
    discovery: str
    client_id: str = Field(min_length=1)
    bootstrap_issuer: str = Field(min_length=1)
    bootstrap_subject: str = Field(min_length=1)
    local_http: bool = False
    local_workspace_subject: UUID | None = None
    mcp_audience: str | None = None
    rest_audience: str | None = None
    algorithms: tuple[Literal["RS256", "PS256", "ES256"], ...] = ("RS256", "PS256", "ES256")
    access_types: tuple[str, ...] = ("Bearer",)

    def resource(self, protocol: Literal["mcp", "api/v1"]) -> str:
        audience = self.mcp_audience if protocol == "mcp" else self.rest_audience
        return audience or self.origin + "/" + protocol

    def metadata_url(self, protocol: Literal["mcp", "api/v1"]) -> str:
        base = self.resource(protocol).removesuffix("/" + protocol)
        return base + "/.well-known/oauth-protected-resource/" + protocol

    def check_url(self, value: str) -> str:
        """发现文档中的端点同样需要安全传输。"""
        parts = urlsplit(value)
        local = self.local_http and parts.scheme == "http" and parts.hostname == "127.0.0.1"
        if (
            not parts.hostname
            or parts.username is not None
            or parts.fragment
            or (parts.scheme != "https" and not local)
        ):
            raise ValueError("身份服务需要可信的 HTTPS 地址")
        return value

    @model_validator(mode="after")
    def check_addresses(self) -> Self:
        """源地址只包含协议、主机和端口。"""
        origin = urlsplit(self.check_url(self.origin))
        self.check_url(self.discovery)
        self.check_url(self.issuer)
        for protocol in ("mcp", "api/v1"):
            resource = urlsplit(self.check_url(self.resource(protocol)))
            if resource.path != "/" + protocol or resource.query:
                raise ValueError("令牌受众必须是对应协议的完整资源地址")
        if not self.algorithms or any(
            not value.strip() or value == "ID" for value in self.access_types
        ):
            raise ValueError("请核对允许的签名算法和访问令牌类型")
        if origin.path or origin.query or urlsplit(self.issuer).query:
            raise ValueError("请核对平台源地址和身份签发方")
        if self.local_workspace_subject is not None and not self.is_local_workspace():
            raise ValueError("本机工作台直达仅限回环开发环境和本机身份服务")
        return self

    def is_local_workspace(self) -> bool:
        return (
            self.local_http
            and self.origin == WORKSPACE_ORIGIN
            and self.issuer == LOCAL_ISSUER
            and self.discovery == LOCAL_ISSUER + "/.well-known/openid-configuration"
            and self.client_id == "op-web"
        )


class DatabaseSettings(BaseSettings):
    """连接位置由部署方明确指定，环境变量优先于本机配置。"""

    model_config = SettingsConfigDict(
        env_prefix="OP_DB_",
        env_nested_delimiter="__",
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        hide_input_in_errors=True,
    )
    host: str = Field(min_length=1)
    port: int = Field(ge=1, le=65535)
    name: str = Field(min_length=1)


class ServiceSettings(DatabaseSettings):
    """禁止服务进程复用迁移身份。"""

    identity: IdentitySettings | None = Field(None, validation_alias="OP_OIDC")
    ontology_id: str | None = Field(None, min_length=1, validation_alias="OP_ONTOLOGY_ID")
    cursor_keys: Annotated[CursorKeys, NoDecode, BeforeValidator(load_keys)] = Field(
        validation_alias="OP_CURSOR_KEY_FILE"
    )
    heavy_limit: int = Field(1, ge=1, validation_alias="OP_JOB_HEAVY_LIMIT")
    query_limit: int = Field(16, ge=1, validation_alias="OP_QUERY_MAX_CONCURRENCY")
    function_repository: str | None = Field(None, validation_alias="OP_FUNCTION_REPOSITORY_DIR")
    function_artifacts: str | None = Field(None, validation_alias="OP_FUNCTION_ARTIFACT_DIR")
    executor_address: str | None = Field(None, validation_alias="OP_EXECUTOR_ADDRESS")
    user: Literal["op_service"]
    password_file: PasswordFile

    @property
    def workspace(self) -> LocalWorkspace | None:
        """仅本机数据库及固定回环工作台可直接进入。外部令牌配置不参与网页换码。"""
        if self.host != "127.0.0.1":
            return None
        identity = self.identity
        if identity is None:
            return LocalWorkspace()
        if not identity.is_local_workspace():
            return None
        if identity.local_workspace_subject:
            return LocalWorkspace(identity.local_workspace_subject, initialize=False)
        if identity.bootstrap_issuer != LOCAL_ISSUER:
            return None
        try:
            return LocalWorkspace(UUID(identity.bootstrap_subject))
        except ValueError:
            return None

    @field_validator("identity")
    @classmethod
    def check_workspace_database(
        cls, value: IdentitySettings | None, info: ValidationInfo
    ) -> IdentitySettings | None:
        if value and value.local_workspace_subject and info.data.get("host") != "127.0.0.1":
            raise ValueError("本机工作台直达仅限本机平台库")
        return value

    @field_validator("executor_address")
    @classmethod
    def loopback(cls, value: str | None) -> str | None:
        if value is not None:
            host, _, port = value.partition(":")
            if host != "127.0.0.1" or not port.isdecimal() or not 0 < int(port) < 65536:
                raise ValueError("执行转发只允许本机 127.0.0.1 和有效端口。")
        return value


class MigrationSettings(DatabaseSettings):
    """只在独立的迁移进程中读取这个身份。"""

    migrator_user: Literal["op_migrator"]
    migrator_password_file: PasswordFile


def startup() -> ServiceSettings:
    """两个入口一次报告所有缺失项，日志不带原始输入。"""
    handler = logging.StreamHandler()
    handler.setFormatter(JsonFormatter())
    logging.basicConfig(level=logging.INFO, handlers=[handler], force=True)
    try:
        return ServiceSettings()
    except ValidationError as exc:
        problems = []
        for error in exc.errors(include_input=False):
            name = str(error["loc"][0]).upper()
            if name == "OP_OIDC":
                name = "__".join(str(part).upper() for part in error["loc"])
            elif not name.startswith("OP_"):
                name = "OP_DB_" + name
            problems.append(f"{name} {error['msg']}")
        logging.getLogger(__name__).error("启动配置有误，%s", "，".join(problems))
        raise SystemExit(1) from None
