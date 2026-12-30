# Ontology Platform 接入指南

## 接入顺序与关键入口

1. 按 [`.env.example`](../.env.example) 与 [部署与可选组件](../deploy/README.md) 准备平台数据库与只读数据源连接。
2. 在改动单草稿内定义业务对象、链接、可复用约束、函数与查询、行动类型以及敏感字段和数据范围属性。
3. 经改动单检查、送审与域审批后发布，生成不可变发布快照，审批逻辑见 [`approvals.py`](../apps/server/src/ontology_platform/modules/release/approvals.py)。
4. 在管理界面完成成员外部身份绑定、消费应用登记与资源授权，外部系统再经 REST 或 MCP 调用，协议装配与鉴权见 [`app.py`](../apps/server/src/ontology_platform/app.py)、[`tokens.py`](../apps/server/src/ontology_platform/modules/access/tokens.py) 与 [`policy.py`](../apps/server/src/ontology_platform/modules/access/policy.py)。

## 配置与参数来源

运行配置通过仓库根目录 `.env` 注入，各项定义以 [`.env.example`](../.env.example) 为准。

| 配置组 | 关键变量 | 来源与说明 |
| --- | --- | --- |
| 本机平台库 | `OP_DB_HOST`、`OP_DB_PORT`、`OP_DB_NAME`、`OP_DB_USER`、`OP_DB_PASSWORD_FILE`、`OP_DB_MIGRATOR_*`、`OP_CURSOR_KEY_FILE` | 运行 [`scripts/core.py`](../scripts/core.py) 初始化 PostgreSQL 并生成独立口令文件 |
| 消费本体标识 | `OP_ONTOLOGY_ID` | 供外部消费端匹配目标本体，按部署环境设定 |
| 本机数据湖 | `OP_DORIS_HOST`、`OP_DORIS_PORT`、`OP_DORIS_USER`、`OP_DORIS_PASSWORD_FILE`、`OP_DORIS_PARALLEL_PIPELINE_TASK_NUM` | 需要连接本机湖表时运行 [`scripts/lake.py`](../scripts/lake.py)，平台查询端使用只读账号 `op_reader` |
| 外部身份与协议受众 | `OP_OIDC__ISSUER`、`OP_OIDC__DISCOVERY`、`OP_OIDC__REST_AUDIENCE`、`OP_OIDC__MCP_AUDIENCE`、`OP_OIDC__ALGORITHMS`、`OP_OIDC__ACCESS_TYPES` | 外部应用携带 Bearer 令牌调用时启用，本机联调可运行 [`scripts/auth.py`](../scripts/auth.py)，生产接入企业 OIDC 签发方 |
| 函数包与执行器 | `OP_FUNCTION_REPOSITORY_DIR`、`OP_FUNCTION_ARTIFACT_DIR`、`OP_EXECUTOR_ADDRESS`、`OP_EXECUTOR_PORT` | 表达式函数与视图查询使用前两项独立目录，离线 Python 函数再按 [函数执行器](../apps/executor/README.md) 启用 |

## 哪些改动走审批，哪些按角色直接生效

平台对本体定义变更和日常管理操作采用不同流程，具体边界见 [`policy.py`](../apps/server/src/ontology_platform/modules/access/policy.py) 与 [`approvals.py`](../apps/server/src/ontology_platform/modules/release/approvals.py)。

- **本体定义变更走改动单** 业务对象、链接、可复用定义、函数查询与行动类型都在改动单草稿中编辑。改完后依次经过 `/api/v1/changes/{id}/checks` 检查、`/api/v1/changes/{id}/submit` 送审，由责任域当前审批人在 Web 工作台执行 `/api/v1/tasks/{id}/approve` 审批，再经 `/api/v1/changes/{id}/publish` 发布。管理员或建模成员同样遵循这套流程。
- **平台管理操作按角色直接生效** 成员与角色管理、外部 OIDC 身份绑定、消费应用登记与资源授权、数据连接配置和系统设置，由管理员或域负责人通过管理接口直接生效，无需创建改动单。
- **本机编辑器访问方式** 未接入外部 OIDC 身份前，平台编辑器面向本机回环地址运行，所有浏览器共用同一个开发身份，适合单人本机建模。

## 外部身份与权限模型

对照 [`tokens.py`](../apps/server/src/ontology_platform/modules/access/tokens.py)、[`policy.py`](../apps/server/src/ontology_platform/modules/access/policy.py) 与 [`validation.py`](../apps/server/src/ontology_platform/modules/actions/validation.py)，外部系统接入时需要分清三组配置。

1. **OIDC `issuer` 与两类协议 `audience`**
   - `OP_OIDC__ISSUER` 标识身份服务的签发方，本机默认为 `http://127.0.0.1:58080/realms/ontology-local`，用于校验令牌来源并与成员 `sub` 绑定身份。
   - `OP_OIDC__REST_AUDIENCE`（本机为 `http://127.0.0.1:8000/api/v1`）与 `OP_OIDC__MCP_AUDIENCE`（本机为 `http://127.0.0.1:8000/mcp`）分别是 REST 和 MCP 两条入口的令牌受众 `aud`，按协议分开配置，生产环境填写各自的 HTTPS 地址。
2. **应用授权与成员授权各自独立判定**
   - 每次外部请求先校验消费应用是否启用及是否开放该资源与操作（`read`、`aggregate`、`call`、`validate`、`submit`），再校验当前成员在对应业务分组中的角色、行动提交角色和数据范围授权，两道校验同时通过才放行。
   - 成员通过 `/api/v1/members/{id}/identities` 绑定外部身份，消费应用通过 `/api/v1/consumers`、`/clients` 与 `/grants` 绑定客户端和开放资源，通过 `/connection` 读取接入信息并用 `/preview` 预览可见目录。
3. **三层行动权限**
   - **普通只读预检 `validate`** 校验参数与规则，对应应用资源的 `validate` 操作和 `platform:read` 令牌范围，无需 `platform:submit`。
   - **带可提交凭据的预检** 面向后续真实执行，要求消费应用用途为 `submit`、资源开放 `submit`、令牌同时带有 `platform:read` 与 `platform:submit`，且当前成员具备该行动声明的提交角色，通过后平台签发确认凭据。
   - **实际提交与原意图查证 `submit` / `check`** 与可提交预检使用同一套提交用途应用、双向令牌范围和成员提交角色。

## REST 与 MCP 契约

全部 REST 路径、参数与响应结构见 [`openapi.yaml`](../contracts/rest/openapi.yaml)，MCP 工具的独立 JSON Schema 位于 `contracts/mcp/dist/`，由 [`scripts/pack_mcp.py`](../scripts/pack_mcp.py) 打包并校验一致性。

| 用途 | REST 路径 | 对应 MCP 工具契约 |
| --- | --- | --- |
| 发现可见定义 | `/api/v1/catalog/list`、`/api/v1/catalog/search`、`/api/v1/catalog/get` | [`list_definitions.json`](../contracts/mcp/dist/list_definitions.json)、[`search_definitions.json`](../contracts/mcp/dist/search_definitions.json)、[`get_definitions.json`](../contracts/mcp/dist/get_definitions.json) |
| 对象查询与聚合 | `/api/v1/objects/lookup`、`/api/v1/objects/query`、`/api/v1/objects/aggregate`、`/api/v1/objects/counts` | [`lookup_objects.json`](../contracts/mcp/dist/lookup_objects.json)、[`query_objects.json`](../contracts/mcp/dist/query_objects.json)、[`aggregate_objects.json`](../contracts/mcp/dist/aggregate_objects.json) |
| 函数与口径读取 | `/api/v1/functions/call`、`/api/v1/functions/rule`、`/api/v1/functions/measure-v3` | [`call_function.json`](../contracts/mcp/dist/call_function.json)、[`get_rule.json`](../contracts/mcp/dist/get_rule.json)、[`get_measure_v3.json`](../contracts/mcp/dist/get_measure_v3.json) |
| 回执复核与重读 | `/api/v1/receipts/{id}`、`/api/v1/receipts/{id}/pages/{page}/reread`、`/api/v1/references/review` | [`review_references.json`](../contracts/mcp/dist/review_references.json) |
| 行动说明、预检与提交 | `/api/v1/actions/describe`、`/api/v1/actions/validate`、`/api/v1/actions/submit`、`/api/v1/actions/check` | [`describe_action.json`](../contracts/mcp/dist/describe_action.json)、[`validate_action.json`](../contracts/mcp/dist/validate_action.json)、[`submit_action.json`](../contracts/mcp/dist/submit_action.json)、[`check_action.json`](../contracts/mcp/dist/check_action.json) |

## 联调核对

1. 访问 [http://127.0.0.1:8000/api/v1/health/ready](http://127.0.0.1:8000/api/v1/health/ready)，确认数据库与后端就绪。
2. 在消费应用 `/preview` 视图中核实敏感字段与未开放对象已排除。
3. 使用不同数据范围和角色的用户令牌调用 REST 或 MCP 接口，确认应用授权与成员授权的交集生效，以及缺少 `platform:submit` 时提交被拒绝。
4. 跨步骤查询保持同一发布号与 `dataSnapshot`，需要复查原记录时按回执号调用 `/api/v1/receipts/{id}`。

## 换到新业务怎么配置

将平台用于新业务域时，按以下四步配置即可。

1. 准备新业务数据源的只读连接账号，在数据资产中确认主表粒度、主键唯一性与水位时区。
2. 在改动单中按业务语义新建对象、链接、共享属性、值约束、函数查询和行动类型，按实际业务选定数据隔离维度并标记敏感列，入厂物流示例按工厂划分，其他业务可以按组织、区域或业务单元配置。
3. 在草稿阶段试算函数和行动预检，送审并通过域审批后发布。
4. 为消费应用与目标成员分别配置新发布的资源权限，把本体标识、发布号和契约交付给业务应用或 [ontology-agent](https://github.com/shendong0510-commits/ontology-agent)。

如果想先完整走一遍建模流程，可按 [入厂物流建模示例](../examples/inbound-logistics/README.md) 逐步搭建。
