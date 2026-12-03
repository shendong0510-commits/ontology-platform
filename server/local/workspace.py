"""为本机浏览器打开工作区。REST 和 MCP 继续使用各自的令牌。"""

from pathlib import Path

from fastapi import FastAPI, Request

from server.api.routes_identity import grant_json
from server.api.support import credential
from server.kernel import AuthContext, DomainError, OntologyService, ProfileManager
from server.kernel.ontology.models import StrictModel

from .runtime import load_manager, save_allowlist


class WorkspaceRequest(StrictModel):
    profileId: str | None = None


def prepare_workspace(root: Path | None, profile: str, allowed: set[str]) -> ProfileManager:
    manager = load_manager(root, allowed | {profile})
    if not manager.profile_path(profile).is_dir():
        manager.create_profile(profile)
    save_allowlist(manager)
    return manager


def install_local_workspace(
    app: FastAPI, manager: ProfileManager, profiles: tuple[str, ...], ports: tuple[int, ...]
) -> None:
    hosts = {f"{host}:{port}" for host in ("127.0.0.1", "localhost") for port in ports}

    def local_service(request: Request, selection: WorkspaceRequest) -> OntologyService:
        # 浏览器的来源必须与本机页面一致。外部页面可以发起表单请求，但不能借此领取角色凭据。
        host = request.headers.get("host", "")
        if (
            not request.client
            or request.client.host not in {"127.0.0.1", "::1"}
            or host not in hosts
            or request.headers.get("origin") != f"http://{host}"
        ):
            raise DomainError("LOCAL_WORKSPACE_ONLY", "请从本机平台页面打开工作区", 403)
        profile = selection.profileId or profiles[0]
        if profile not in profiles:
            raise DomainError("PROFILE_NOT_FOUND", "此档案未在本机启动器中打开", 404)
        return OntologyService(manager.open(profile))

    @app.post("/api/local/session", include_in_schema=False)
    def open_workspace(request: Request, selection: WorkspaceRequest) -> dict[str, object]:
        service = local_service(request, selection)
        grants = service.open_local_session(request.state.request_id)
        return {
            "data": {
                "profile": service.store.profile_id,
                "profiles": profiles,
                "grants": {name: grant_json(grant) for name, grant in grants.items()},
            }
        }

    @app.post("/api/local/logout", include_in_schema=False)
    def logout(request: Request, selection: WorkspaceRequest) -> dict[str, object]:
        service = local_service(request, selection)
        service.close_local_session(AuthContext(credential(request), request.state.request_id))
        return {"data": {"revoked": True}}
