"""启动后台模型任务，并将生成结果交由常规本体审阅流程。"""

import asyncio
import hashlib
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any
from uuid import uuid4

from fastapi import FastAPI
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from server.kernel import AuthContext, DomainError, OntologyService, ProfileManager
from server.kernel.access.identity import EntryPoint
from server.kernel.ontology.candidate import raw_entities
from server.kernel.storage.clock import timestamp
from server.kernel.storage.model_storage import (
    ACTIVE_JOB_STATES,
    all_records,
    ensure_schema,
    load,
    save,
)
from server.kernel.storage.normalization import canonical_json, fingerprint, parse_json

from . import mock as model_mock
from .context import prepare_context
from .contracts import MAX_OUTPUT_BYTES, MOCK_NOTICE, PROMPT_VERSION, ModelDraft, ModelJobRequest
from .providers import HttpJsonAdapter, job_config_snapshot, load_provider


def require_modeler(service: OntologyService, ctx: AuthContext) -> None:
    service.authorize(ctx, "jobs:manage")
    service.authorize(ctx, "models:read")


def public_job(job: dict[str, Any]) -> dict[str, Any]:
    result = {
        key: value
        for key, value in job.items()
        if key not in {"evidence", "tokenId", "contextResourceRids"}
    }
    if "providerConfigVersion" not in result:
        # Jobs written before config versioning retained only the adapter and model.
        result["providerConfigVersion"] = None
        result["providerConfigSnapshot"] = {
            "id": job["providerId"],
            "kind": job["providerKind"],
            "model": job["model"],
            "adapterVersion": job["adapterVersion"],
        }
    return result


def audit_job(service: OntologyService, db: Any, job: dict[str, Any], event: str) -> None:
    fields = (
        "taskType",
        "providerId",
        "providerKind",
        "model",
        "adapterVersion",
        "inputRefs",
        "inputHashes",
        "promptTemplateVersion",
        "outputHash",
        "source",
        "durationMs",
        "parseResult",
        "ruleResults",
        "changeSetId",
        "proposalId",
        "requestId",
        "notice",
        "state",
    )
    db.execute(
        "INSERT INTO audit_events VALUES (?,?,?,?,?,?,?,?,?)",
        (
            str(uuid4()),
            job["actorId"],
            "llm",
            "ModelJob",
            job["id"],
            job["requestId"],
            timestamp(service.clock),
            event,
            canonical_json(
                {
                    "jobId": job["id"],
                    "providerConfigVersion": job.get("providerConfigVersion"),
                    **{key: job[key] for key in fields},
                }
            ),
        ),
    )


def create_job(
    service: OntologyService, ctx: AuthContext, data: dict[str, Any]
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    request = ModelJobRequest.model_validate(data)
    with service.store.transaction() as db:
        require_modeler(service, ctx)
        ensure_schema(db)
        config = load_provider(db, request.providerId)
        prompt, refs, evidence, warnings = prepare_context(service, ctx, request)
        principal = service.authorize(ctx, "jobs:manage")
        job = {
            "id": str(uuid4()),
            "taskType": request.taskType,
            "providerId": request.providerId,
            "providerKind": config["kind"],
            "providerConfigVersion": fingerprint(config),
            "providerConfigSnapshot": job_config_snapshot(config),
            "model": config["model"],
            "adapterVersion": config["adapterVersion"],
            "actorId": principal.actor_id,
            "tokenId": principal.token_id,
            "source": "llm",
            "state": "queued",
            "base_version": prompt["data"]["base_version"],
            "selectedResourceRids": request.selectedResourceRids,
            "contextResourceRids": [
                raw["rid"]
                for raw in raw_entities([{"value": doc} for doc in prompt["data"]["resources"]])
            ],
            "inputRefs": refs,
            "inputHashes": {item["sourceId"]: item["hash"] for item in refs},
            **(
                {"inputFacts": prompt["data"]["inputFacts"]}
                if "inputFacts" in prompt["data"]
                else {}
            ),
            "evidence": evidence,
            "promptTemplateVersion": PROMPT_VERSION,
            "outputHash": None,
            "durationMs": 0,
            "parseResult": {"status": "pending"},
            "ruleResults": [],
            "changeSetId": None,
            "proposalId": None,
            "output": None,
            "error": None,
            "warnings": warnings,
            "requestId": ctx.request_id,
            "createdAt": timestamp(service.clock),
            "updatedAt": timestamp(service.clock),
            "notice": MOCK_NOTICE
            if config["kind"] == "mock"
            else "httpJson 通用协议；暂不支持任务生成",
        }
        if sum(item["state"] in ACTIVE_JOB_STATES for item in all_records(db, "model_jobs")) >= 8:
            raise DomainError("MODEL_JOB_BUSY", "本档案已有 8 个进行中的任务；请取消或等待", 429)
        save(db, "model_jobs", job)
        audit_job(service, db, job, "created")
    return public_job(job), config, prompt


def get_job(service: OntologyService, ctx: AuthContext, identity: str) -> dict[str, Any]:
    with service.store.transaction() as db:
        require_modeler(service, ctx)
        ensure_schema(db)
        return public_job(load(db, "model_jobs", identity))


def list_jobs(service: OntologyService, ctx: AuthContext) -> list[dict[str, Any]]:
    with service.store.transaction() as db:
        require_modeler(service, ctx)
        ensure_schema(db)
        return [public_job(job) for job in reversed(all_records(db, "model_jobs"))]


def delete_job(service: OntologyService, ctx: AuthContext, identity: str) -> dict[str, Any]:
    from server.kernel.storage.model_storage import retain_job_inputs

    with service.store.transaction() as db:
        actor = service._human_operator(db, ctx, "work:delete")
        service._auth(db, ctx, "jobs:manage")
        ensure_schema(db)
        job = load(db, "model_jobs", identity)
        if job["state"] not in {"completed", "failed", "cancelled"}:
            raise DomainError("MODEL_JOB_ACTIVE", "请先结束建模任务", 409)
        retain_job_inputs(db, job)
        db.execute("DELETE FROM model_jobs WHERE id=?", (identity,))
        service._audit(db, ctx, actor, "modelJobDeleted", identity)
        return {"id": identity, "deleted": True}


def cancel_job(service: OntologyService, ctx: AuthContext, identity: str) -> dict[str, Any]:
    with service.store.transaction() as db:
        require_modeler(service, ctx)
        ensure_schema(db)
        job = load(db, "model_jobs", identity)
        if job["state"] == "cancelled":
            return public_job(job)
        if job["state"] not in ACTIVE_JOB_STATES:
            raise DomainError("MODEL_JOB_TERMINAL", "任务已结束；可回查结果或另建任务", 409)
        job.update(state="cancelled", updatedAt=timestamp(service.clock))
        save(db, "model_jobs", job)
        audit_job(service, db, job, "cancelled")
        return public_job(job)


def model_failure(code: str, path: str, message: str) -> DomainError:
    return DomainError(code, message, 422, [{"ruleId": code, "path": path, "message": message}])


def parse_output(raw: str, job: dict[str, Any]) -> dict[str, Any]:
    if len(raw.encode("utf-8")) > MAX_OUTPUT_BYTES:
        raise model_failure("MODEL_OUTPUT_LIMIT", "/", "模型输出超过 2 MiB")
    try:
        decoded = parse_json(raw)
    except DomainError:
        raise model_failure(
            "MODEL_OUTPUT_JSON", "/", "模型未返回合法 JSON；不会自动修复或执行"
        ) from None
    try:
        output = ModelDraft.model_validate(decoded).model_dump()
        for op in output["operations"]:
            if op["op"] == "createResource":
                op.pop("targetRid")
                op.pop("expectedResourceVersion")
    except ValidationError as exc:
        raise DomainError(
            "MODEL_OUTPUT_SCHEMA",
            "模型输出不符合闭合契约",
            422,
            [
                {
                    "ruleId": "OBJECT_FIELDS",
                    "path": "/(unknown)"
                    if error["type"] == "extra_forbidden"
                    else "/" + "/".join(map(str, error["loc"])),
                    "message": "字段不符合模型输出契约",
                }
                for error in exc.errors(include_input=False, include_url=False)
            ],
        ) from None
    if output["base_version"] != job["base_version"]:
        raise model_failure("CONCURRENCY_BASE", "/base_version", "模型不得改写输入基线")
    if not output["operations"] and (
        job["taskType"] != "reviewOntology" or not output["observations"]
    ):
        raise model_failure(
            "MODEL_EMPTY_OPERATIONS",
            "/operations",
            "此任务未提供任何修改操作；请检查输出或另建任务",
        )
    observation_targets = {
        *job.get("contextResourceRids", job["selectedResourceRids"]),
        *[raw["rid"] for raw in raw_entities(output["operations"])],
    }
    for collection in ("operations", "observations"):
        for index, item in enumerate(output[collection]):
            for offset, ref in enumerate(item["sourceRefs"]):
                if ref["locator"] not in job["evidence"].get(ref["sourceId"], []):
                    raise model_failure(
                        "EVIDENCE_RESOLVE",
                        f"/{collection}/{index}/sourceRefs/{offset}",
                        "出处不属于本任务的实际输入位置",
                    )
            if collection == "observations" and item.get("resourceRid") not in (
                None,
                *observation_targets,
            ):
                raise model_failure(
                    "REFERENCE_RESOLVE",
                    f"/observations/{index}/resourceRid",
                    "观察目标不属于选定输入或本次候选；出处仍只能引用实际输入",
                )
    return output


def check_task_scope(service: OntologyService, job: dict[str, Any], output: dict[str, Any]) -> None:
    with service.store.read() as db:
        baseline = service._baseline(db, job["base_version"])
    for index, op in enumerate(output["operations"]):
        path = f"/operations/{index}"
        if op["op"] == "replaceResource" and op["targetRid"] not in job["selectedResourceRids"]:
            raise model_failure(
                "MODEL_SELECTION", path + "/targetRid", "模型只可替换显式选定的资源"
            )
        if job["taskType"] == "draftFromTable" and op["resourceKind"] == "binding":
            raise model_failure("MODEL_TASK_OPERATION", path, "表建模任务的挂接只能另列观察建议")
        if job["taskType"] == "improveMetadata":
            old = baseline.get(op.get("targetRid"))
            if old is None or op["op"] != "replaceResource":
                raise model_failure(
                    "MODEL_METADATA_ONLY", path, "元数据任务只允许替换选定资源的名称、描述和别名"
                )
            left = raw_entities([{"value": old}])
            right = raw_entities([op])

            def structural(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
                return [
                    {
                        k: v
                        for k, v in item.items()
                        if k not in {"displayName", "description", "aliases", "properties"}
                    }
                    for item in items
                ]

            if structural(left) != structural(right):
                raise model_failure(
                    "MODEL_METADATA_ONLY", path + "/value", "元数据任务不得修改类型结构或资源身份"
                )


class ModelRunner:
    def __init__(self, manager: ProfileManager) -> None:
        self.manager = manager
        self.tasks: set[asyncio.Task[None]] = set()

    def start(
        self,
        profile: str,
        ctx: AuthContext,
        identity: str,
        config: dict[str, Any],
        prompt: dict[str, Any],
    ) -> None:
        task = asyncio.create_task(self.run(profile, ctx, identity, config, prompt))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    async def run(
        self,
        profile: str,
        ctx: AuthContext,
        identity: str,
        config: dict[str, Any],
        prompt: dict[str, Any],
    ) -> None:
        started = time.monotonic()
        service = OntologyService(self.manager.open(profile))
        with service.store.transaction() as db:
            if not db.execute("SELECT 1 FROM model_jobs WHERE id=?", (identity,)).fetchone():
                return
            job = load(db, "model_jobs", identity)
            if job["state"] != "queued":
                return
            job.update(state="running", updatedAt=timestamp(service.clock))
            save(db, "model_jobs", job)
        try:
            coroutine = (
                model_mock.generate(job, prompt)
                if config["kind"] == "mock"
                else HttpJsonAdapter().generate(config, prompt)
            )
            raw = await asyncio.wait_for(coroutine, timeout=config["timeoutSeconds"])
            await run_in_threadpool(self.finish, service, ctx, identity, raw, started)
        except asyncio.CancelledError:
            await run_in_threadpool(
                self.fail,
                service,
                identity,
                DomainError(
                    "MODEL_JOB_INTERRUPTED", "服务已停止；输入正文未持久化，请重新提交任务", 409
                ),
                started,
            )
            raise
        except TimeoutError:
            await run_in_threadpool(
                self.fail,
                service,
                identity,
                DomainError("MODEL_PROVIDER_TIMEOUT", "生成超时；可改用 mock 或重新提交", 504),
                started,
            )
        except DomainError as error:
            await run_in_threadpool(self.fail, service, identity, error, started)
        except Exception:
            await run_in_threadpool(
                self.fail,
                service,
                identity,
                DomainError(
                    "MODEL_PROVIDER_UNAVAILABLE", "提供方不可用；可检查配置或改用 mock", 502
                ),
                started,
            )

    def finish(
        self, service: OntologyService, ctx: AuthContext, identity: str, raw: str, started: float
    ) -> None:
        with service.store.transaction() as db:
            if not db.execute("SELECT 1 FROM model_jobs WHERE id=?", (identity,)).fetchone():
                return
            job = load(db, "model_jobs", identity)
            if job["state"] not in ACTIVE_JOB_STATES:
                audit_job(service, db, job, "lateResponseIgnored")
                return
            job["durationMs"] = round((time.monotonic() - started) * 1000)
            job["outputHash"] = hashlib.sha256(raw.encode("utf-8")).hexdigest()
            try:
                require_modeler(service, ctx)
                output = parse_output(raw, job)
                job["parseResult"] = {"status": "valid"}
                check_task_scope(service, job, output)
                machine = OntologyService(service.store, entry=EntryPoint.LLM)
                # A nested savepoint makes malformed/machine-forbidden candidates leave
                # neither a draft nor reserved identities. Invalid shared-rule reports
                # are deliberately kept for inspection and can never be submitted here.
                with service.store.transaction():
                    machine._check_machine_scope(machine.authorize(ctx, "models:propose"), output)
                    if output["operations"]:
                        cs = machine.create_changeset(ctx, output)
                        job["changeSetId"] = cs["id"]
                        save(db, "model_jobs", job)
                        report = machine.validate(ctx, cs["id"], cs["revision"])
                        job["ruleResults"] = report["ledger"]
                        job["statusSuggestions"] = report["statusSuggestions"]
                        if not report["valid"]:
                            job["error"] = {
                                "code": "VALIDATION_FAILED",
                                "message": "候选未通过内核校验；请查看规则路径，修正后重新提交",
                                "details": report["ledger"],
                            }
                            job["state"] = "failed"
                        else:
                            job["state"] = "completed"
                    else:
                        job["state"] = "completed"
                    job["output"] = output
            except DomainError as error:
                job.update(
                    state="failed",
                    error={"code": error.code, "message": error.message, "details": error.details},
                )
                job["parseResult"] = {
                    "status": "failed",
                    "code": error.code,
                    "findings": error.details
                    or [{"ruleId": error.code, "path": "/operations", "message": error.message}],
                }
                job["changeSetId"] = None
            job["updatedAt"] = timestamp(service.clock)
            save(db, "model_jobs", job)
            audit_job(service, db, job, job["state"])

    def fail(
        self, service: OntologyService, identity: str, error: DomainError, started: float
    ) -> None:
        with service.store.transaction() as db:
            if not db.execute("SELECT 1 FROM model_jobs WHERE id=?", (identity,)).fetchone():
                return
            job = load(db, "model_jobs", identity)
            if job["state"] not in ACTIVE_JOB_STATES:
                audit_job(service, db, job, "lateResponseIgnored")
                return
            job.update(
                state="failed",
                durationMs=round((time.monotonic() - started) * 1000),
                updatedAt=timestamp(service.clock),
                error={"code": error.code, "message": error.message, "details": []},
            )
            save(db, "model_jobs", job)
            audit_job(service, db, job, "failed")

    def recover(self) -> None:
        for profile in self.manager.allowed_profiles:
            if not (self.manager.profile_path(profile) / "ontology.sqlite").is_file():
                continue
            service = OntologyService(self.manager.open(profile))
            with service.store.transaction() as db:
                ensure_schema(db)
                for job in all_records(db, "model_jobs"):
                    if job["state"] in ACTIVE_JOB_STATES:
                        job.update(
                            state="failed",
                            updatedAt=timestamp(service.clock),
                            error={
                                "code": "MODEL_JOB_INTERRUPTED",
                                "message": "上次任务被中断；输入正文未持久化，请重新提交",
                                "details": [],
                            },
                        )
                        save(db, "model_jobs", job)
                        audit_job(service, db, job, "interrupted")


def propose_job(service: OntologyService, ctx: AuthContext, identity: str) -> dict[str, Any]:
    with service.store.transaction() as db:
        require_modeler(service, ctx)
        for operation in ("models:propose", "models:validate"):
            service.authorize(ctx, operation)
        ensure_schema(db)
        job = load(db, "model_jobs", identity)
        if job["proposalId"]:
            return {
                "job": public_job(job),
                "proposal": service.proposal(ctx, job["proposalId"]),
                "changeSet": service.changeset(ctx, job["changeSetId"]),
                "diff": service.changeset_diff(ctx, job["changeSetId"]),
                "validation": service.validation(
                    ctx, service.proposal(ctx, job["proposalId"])["validationRun"]
                ),
            }
        if job["state"] != "completed" or not job["changeSetId"]:
            raise DomainError(
                "MODEL_JOB_NOT_PROPOSABLE",
                "仅已校验且有操作的任务可送审；观察结果可回查，失败任务请修正后重建",
                409,
            )
        machine = OntologyService(service.store, entry=EntryPoint.LLM)
        cs = machine.changeset(ctx, job["changeSetId"])
        if (
            cs["actorId"] != job["actorId"]
            or cs["source"] != "llm"
            or any(
                cs[field] != job["output"][field]
                for field in ("operations", "observations", "summary", "base_version")
            )
        ):
            raise DomainError(
                "MODEL_DRAFT_CHANGED", "草稿已被改稿；请使用普通改动单重新校验送审", 409
            )
        proposal = machine.submit(
            ctx, cs["id"], {"revision": cs["revision"], "digest": cs["digest"]}
        )
        job.update(proposalId=proposal["id"], updatedAt=timestamp(service.clock))
        save(db, "model_jobs", job)
        audit_job(service, db, job, "proposed")
        return {
            "job": public_job(job),
            "changeSet": machine.changeset(ctx, cs["id"]),
            "proposal": proposal,
            "diff": machine.changeset_diff(ctx, cs["id"]),
            "validation": machine.validation(ctx, cs["validationRun"]),
        }


def install_runner(app: FastAPI, manager: ProfileManager) -> None:
    runner = ModelRunner(manager)
    app.state.model_runner = runner
    original = app.router.lifespan_context

    @asynccontextmanager
    async def lifespan(application: FastAPI) -> AsyncIterator[None]:
        async with original(application):
            await run_in_threadpool(runner.recover)
            try:
                yield
            finally:
                tasks = list(runner.tasks)
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)

    app.router.lifespan_context = lifespan
