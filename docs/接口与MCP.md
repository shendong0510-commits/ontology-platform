# 接口与 MCP

平台在同一端口提供 REST 接口和两个 MCP 入口。集成应用用 REST 查询或管理档案。业务 Agent 连接消费 MCP，在已发布的范围内发现和调用工具。

## REST 入口

从仓库根目录启动平台，打开 `http://127.0.0.1:8015/api/docs`。要查看机器可读的契约，在 PowerShell 7 中执行以下命令。空档案也可以查看。

```powershell
$origin = 'http://127.0.0.1:8015'
$spec = (Invoke-WebRequest "$origin/api/openapi.json").Content | ConvertFrom-Json -AsHashtable
$spec.paths.Keys | Where-Object { $_ -like '*/objects/*' }
```

档案内的路径以 `/api/v1/profiles/{profileId}` 开头。请求携带 `Authorization: Bearer <令牌>`。成功响应的 `data` 是业务结果，顶层 `requestId` 用于对照请求，查询返回的 `readContext` 标明读取时的本体版本和范围。 [API 封装](../server/api/support.py) · [契约测试](../tests/mcp_integration/test_documentation.py)

| 任务 | 常用接口（省略档案前缀） |
| --- | --- |
| 浏览已发布模型 | `GET /metadata/resources`、`GET /metadata/object-types/{apiName}/links`、`GET /metadata/graph` |
| 读取或保存类型图布局 | `GET /layouts/typeGraph` 读取共享布局。`PUT /layouts/typeGraph` 携带当前 `layoutVersion` 和节点坐标 `positions`。重复保存相同的共享布局时返回原版本，提交过期版本时返回 409。如需固定端点，在 `edgePorts` 中按链接 RID 指定 `source` 或 `target`（`l`、`r`、`t`、`b`）。省略的链接沿用原设置，给某个链接传 `{}` 可恢复自动选边。草稿中的新链接还需传 `changeSetId`。 |
| 保存定义、挂接或范围 | `POST /changesets` → `POST /changesets/{identity}/check` → `POST /changesets/{identity}/publish`。开启双人审阅时按发布策略送审 |
| 交换本体包 | `POST /imports/preview`、`POST /imports`、`GET /exports` |
| 恢复历史定义 | `POST /history/restore/preview`、`POST /history/restore`。选中的修订形成新改动单，保存后产生新版本 |
| 登记来源、构建索引 | `POST /sources`、`GET /assets`、`GET /bindings`、`POST /read-models/{target}/build` |
| 查对象、沿关系查询 | `POST /objects/{type}/search`、`GET /objects/{type}/{pk}`、`GET /objects/{type}/{pk}/links/{side}`，其中 `side` 是从当前类型出发的关系访问名 |
| 运行业务逻辑 | `POST /functions/{apiName}/run` 执行函数。行动依次走 `/actions/{type}/preview`、`/actions/{type}/proposals`、`/action-proposals/{identity}/review` 和 `/action-proposals/{identity}/execute`，均为 POST |
| 管理访问 | `GET /scopes`、`POST /tokens`、`DELETE /tokens/{identity}` |

### 查询可见对象类型

先在「接入 Agent」发布包含对象类型和 `metadata:read` 的消费范围，签发令牌。将令牌放在当前终端的 `ONTOLOGY_CONSUMER_TOKEN` 中。下面查询默认档案 `workspace`。使用其他档案时，把 `$profileId` 改为令牌所属的档案名。

```powershell
$profileId = 'workspace'
$base = "$origin/api/v1/profiles/$profileId"
$headers = @{ Authorization = "Bearer $env:ONTOLOGY_CONSUMER_TOKEN" }
$page = Invoke-RestMethod "$base/metadata/resources?kind=objectType&pageSize=10" -Headers $headers
$page.data.items | Select-Object apiName, displayName
```

返回的是当前范围内的类型定义。需要实例时，再用类型的 `apiName` 调用搜索接口，令牌还要有 `instances:read`。对象、关系和分页的完整请求可以在仓库自带的图书借阅测试中运行。 [REST 契约示例](../tests/mcp_integration/test_documentation.py)

### 按对象主键挂接多个资产

在挂接编辑器选择第一张表并映射主键，再用「添加数据源」指定其他表的对齐列。`sourceMode: sharedPrimaryKey` 取各表主键的并集。每个主键在结果中只生成一个对象。每张表的对齐列须唯一、非空且类型一致，普通属性各由一个来源供值。缺少对应行时该属性为空。

第一张表的映射在 `assetId`、`expectedSchemaVersion`、`primaryKey` 和 `propertyMappings` 中，其余表在 `columnSources` 中分别声明 `assetId`、`expectedSchemaVersion`、`keyColumn` 和 `propertyMappings`。预览能在发布前核对合并结果。读取时看 `provenance.propertySources`，可以区分源单元格为空与缺少整行。调用者有资产读取权限时才会返回资产名和列名。旧挂接若带 `priority`、`missingRow` 或 `nullValue`，仍按保存的策略读取。 [挂接校验](../server/kernel/binding/binding_checks.py) · [凭证测试](../tests/rest/ontology/test_column_sources.py)

### 判断索引失败后能否查询

`GET /diagnostics` 的 `types[].state` 会区分首次索引失败（`readModelFailed`）和刷新索引失败（`readModelRefreshFailed`）。查询 `GET /read-models/{target}` 的 `readable` 可以确定是否还有可读版本。刷新失败且 `readable` 为真时，REST 和 MCP 继续读取上次成功发布的索引。修复来源并成功刷新后，查询才会读到新数据。 [刷新与读取测试](../tests/rest/binding/test_materialized_refresh.py)

## MCP 连接和授权

| 入口 | 身份 | 用途 |
| --- | --- | --- |
| `/mcp/consume` | 绑定已发布消费范围的 `consumer` 令牌 | 读类型、查对象、走关系、执行获准函数 |
| `/mcp/model` | `modelerMcp` 令牌，档案所有者须先启用入口 | 校验建模改动、提交提案、查看提案结果 |

两个入口都使用 Streamable HTTP。请求头包含 `Authorization` 和 `X-Profile-Id`。客户端初始化后用 `tools/list` 发现本次连接可用的工具。收窄范围会立即限制已签发令牌，增加权限需要重新签发。 [传输层](../server/mcp/transport.py) · [范围校验](../server/kernel/access/scopes.py) · [建模入口设置](../server/mcp/settings.py)

### 运行随仓库提供的消费客户端

从平台的「接口文档」复制消费端 JSON 配置，存入仓库外的 `consume.json`。保留其中的 `Bearer <消费令牌>` 占位符。程序从环境变量 `ONTOLOGY_CONSUMER_TOKEN` 读取真实值。在交互式终端也可按提示输入。下例假设文件位于系统临时目录。

```powershell
$config = Join-Path ([IO.Path]::GetTempPath()) 'consume.json'
uv run --frozen --python 3.12 python -B -m scripts.consume_client --config $config --discover
```

把 `--discover` 换成 `--object-type <可见类型的 API 名> --compare-rest`，可以用同一令牌比对 REST 首屏，并在存在可见关系时沿关系查询。输出区分完整结果、空结果和部分结果。 [示例客户端](../scripts/consume_client.py) · [客户端测试](../tests/mcp_integration/test_consume_client.py)

### 工具、分页与证据

`describe_ontology` 可传 `kind=objectType`、`q` 和 `rankForQuestion=true`，按问句中的可见类型名称、别名、属性、关系和说明排序。查询明细沿用关键词检索和 `get_type`。

`describe_ontology` 首页在有效消费范围有说明时返回 `data.guidance`，内含 `text`、范围 API 名 `scope` 和资源版本整数 `scopeVersion`。翻页时省略。入厂物流指引在 `text` 中声明本地时段、时区及对应的业务时间属性。

`describe_ontology` 和 `get_type` 读目录，`search_objects`、`get_object` 和 `aggregate_objects` 读实例，`traverse_link` 沿已授权的关系查询。函数同时需要 `functions:run` 和 `instances:read`。可独立暴露的函数不超过 16 个时，各自使用 `fn_<API名>`。超过后使用 `run_function`。具体参数、返回列和可见工具以本次 `tools/list` 的契约为准。 [消费能力](../server/mcp/capabilities.py) · [函数工具](../server/mcp/function_tools.py)

返回数组的独立函数工具支持 `columns`、`where`、`pageSize` 和 `cursor`。例如测试中的 `fn_BranchRows` 接受以下 `arguments`，返回分馆中符合状态条件的数量记录。默认每页 25 行，最大 100 行。继续分页时保留原参数并传入 `nextCursor`，直到其值为 `null`。业务参数与 `columns`、`where`、`pageSize` 或 `cursor` 同名时，工具契约将业务参数放入 `parameters`，分页参数保留在顶层。 [可运行的函数示例](../tests/mcp_integration/test_dedicated_functions.py)

```json
{
  "branch": "BR-A",
  "columns": ["status", "quantity"],
  "where": { "status": ["short", "insufficient"] },
  "pageSize": 2
}
```

消费端可记录 `requestId`、`readContext`、函数实现版本及引用行。来源系统和原始记录号由对象或业务函数提供。核对一条业务结论时，沿引用找到当次返回行，再按原始记录号回到来源系统。

业务函数的结果列含 `sourceRecords`（来源系统和原始记录号的字符串数组）时，`data.rowSources[i]` 给出第 `i` 条结果引用的原始凭证。每张凭证含 `system`、`recordId`。函数本次读取的授权字段有对应时间时，还会带上 `occurredAt`（业务发生时间）和 `ingestedAt`（同步时间）。专用 MCP 工具经过筛选、分页或选列后，凭证仍与本页各行一一对应。

### 业务问答

普通问答的 `data`、流式问答的最终 `reply` 事件和会话历史的 `turns[].reply` 使用相同的答复结构。`message` 放结论或回复正文，`basis` 放对象定位和业务时段说明，`details` 放查询明细提示。后两项是可选字符串，旧记录直接展示原有的 `message`。三处文本都可含凭证引用，如 `[c3/0]` 指查询的一行，`[c3]` 指整次查询。

下表省略路径前缀 `/api/v1/profiles/{profileId}/agent`。每人只可读取、删除自己在本档案内的对话。

| 请求 | 返回的 `data` |
| --- | --- |
| `GET /conversations?pageSize=50&cursor=…` | `items` 按最近更新排序，另有 `total`、`pageSize`、`nextCursor`。列表项含 `conversationId`、`title`、`createdAt`、`updatedAt`、`turnCount`。首次请求省略 cursor。 |
| `GET /conversations/{conversationId}` | 列表项及按时间正序的 `turns`。每轮含 `question`、`asOf`、`timeZone`、`startedAt`、`durationMs`、`status`、`receiptId`、`requestId`、`reply`、`error`。 |
| `DELETE /conversations/{conversationId}` | `{conversationId, deleted: true}`。正在处理该会话时返回 `409 AGENT_BUSY`。 |

三者均使用标准响应外壳。已答轮的 `status` 为 `answered`，`reply` 和流式接口的最终 reply 事件完全相同。失败或停止时分别为 `failed`、`stopped`，`reply` 为 null，`error` 含 `code`、`message`、`status`。用原 `conversationId` 继续提问。范围或本体版本变化后，答复带 `contextReset: true`，页面可提示“已按当前范围重新查询”。过期、已删除或属于他人的 ID 统一返回 `404 AGENT_CONVERSATION_GONE`。

回放一条回答时，用答复的 `receiptId` 调用
`GET /api/v1/profiles/{profileId}/agent/receipts/{receiptId}/trace`。
按提问人保存的追踪可由本人跨标签页回放。按令牌保存的追踪需要原提问令牌。成功响应使用标准信封，从 `data` 取 `traceId`、`receiptId` 和按开始时间排列的 `spans`。顶层 `requestId` 标识本次回放请求。
未启用本地追踪返回 `404 TRACE_UNAVAILABLE`。凭证不存在、属于其他身份或档案时返回
`404 TRACE_NOT_FOUND`。字段与配置见[追踪一轮问答](架构.md#追踪一轮问答)。

档案内的「Ontology Agent」通过 `POST /agent/chat` 提问，完整路径是 `/api/v1/profiles/{profileId}/agent/chat`。将独立仓库 `ontology-agent` 与平台放在同一父目录，用 Node.js 24 在 Agent 仓库运行 `npm ci`。平台也支持原有的相邻目录 `pi_agent/`。其他位置用 `ONTOLOGY_AGENT_ENTRY` 指定入口文件的绝对路径。 [子进程启动](../server/agent/worker.py)

管理员在「接入 Agent → 问答模型」选择 DeepSeek 官方或 OpenAI 兼容网关，填入服务地址与 API Key，测试工具调用后保存。配置按档案生效。尚未保存过设置的档案可使用服务进程的 `DEEPSEEK_API_KEY` 和 `ONTOLOGY_AGENT_MODEL`，默认请求 `deepseek-flash`。兼容网关需支持 Chat Completions、流式响应和函数调用。

| 接口 | 用途 |
| --- | --- |
| `GET /agent/models` | 有问答权限的用户读取可选模型和默认模型引用。 |
| `GET /agent/model-settings` | 有 `providers:manage` 权限的管理员读取配置、修订号与预设。 |
| `POST /agent/model-settings/test` | 用表单中的配置测试指定模型。请求只包含固定测试指令和一个无参数工具。 |
| `PUT /agent/model-settings` | 带当前修订号和幂等键保存。更换服务地址或提供方时须填写新密钥。 |

密钥密文与设置在同一个档案事务中保存。本机加密密钥保存在服务账号的应用配置目录，部署时可用 `ONTOLOGY_AGENT_KEY_FILE` 指定绝对路径。迁移已有配置时需单独保管和迁移此文件。 [模型配置](../server/agent/model_settings.py) · [密钥存储](../server/agent/credentials.py)

问答首页通过同一档案下的 `GET /agent/examples` 读取示例问题。部署者可在档案目录放置 `agent-examples.json`，每项填函数 API 名 `function`、按钮名称 `label` 和完整问句 `question`。页面只展示当前消费范围允许的函数对应的问题。未配置时返回空列表，仍可自由提问。 [示例文件](../examples/inbound-logistics/agent-examples.json)

问答页可用 `fetch` 向 `POST /api/v1/profiles/{profileId}/agent/chat/stream` 发送相同的 JSON、Bearer 和 `Idempotency-Key`。服务先检查消费权限、会话、模型和幂等键。检查通过后返回 `text/event-stream`，检查失败返回与普通问答相同的 HTTP 状态和 JSON 错误。按空行分帧，读取 `event` 和 JSON 编码的 `data`。

| 事件 | data |
| --- | --- |
| `progress` | `{"label":"查询签收记录","summary":"查到 1 条记录","failed":false}`。每完成一次业务查询发一条。 |
| `reply` | 完整的 `ChatReply`，含 `receiptId`、`conversationId` 和凭证。流结束。 |
| `error` | `{"code":"AGENT_BAD_RESPONSE","message":"答复无效","status":502}`。流结束。 |

重复发送已经完成的请求只收到一次 `reply`。原请求正在运行时收到 HTTP 409 和 `AGENT_BUSY`。建流后，错误帧的 `status` 对应该错误在普通问答接口的 HTTP 状态。中途断开会取消本轮查询。

处置建议可含可选的 `action`，形如 `{"label":"更新预计到厂时间","actionType":"ReportDeliveryEta","href":"/p/demo/actions?action=ReportDeliveryEta&p.stop=ST-01","unprefilled":[]}`。页面用 `href` 打开本档案的行动表单，并提示人工补填 `unprefilled` 中的参数。模型只发起预览，用户在平台重新核对并提交。

消费 MCP 在有效范围含行动类型且令牌获准 `actions:preview` 时提供 `preview_action({actionType, parameters})`。它在只读快照内返回 `data.{actionType,displayName,parameters,expectedEdits,warnings,submitHref,unprefilledParameters}`。预期变更是 REST 预览的 `changes`，警告来自未满足的提交条件。标量和对象引用的主键用 `p.<参数名>` 预填，数组列入待补填。预览适用当前档案状态；人工打开表单时平台会重新计算。

每次发送带平台登录令牌和 `Idempotency-Key`，请求填写 `question`。首问可提供带偏移的 `asOf` 和 IANA 时区 `timeZone`。追问带回 `conversationId`。省略 `asOf` 会沿用会话时点，主动切换时点会清掉上一轮定位的对象。使用操作者身份时，平台临时签发只读消费令牌。存在多个合格范围时通过 `ONTOLOGY_AGENT_SCOPE` 指定 API 名或 RID。启用历史保存时，在保留期内可用原会话号继续提问。关闭历史保存后，进程内会话空闲一小时或服务重启即失效。

普通问候和使用说明返回 `conversation`，不附业务凭证。业务问题返回 `verified`、`clarification` 或 `unverified`。正文引用对应**本轮** `evidence` 的 `ref`。来源记录提供 `system`、`recordId`，并可附上发生时间 `occurredAt` 和同步时间 `ingestedAt`。 [请求与响应](../server/agent/contracts.py) · [会话与权限测试](../tests/rest/access/test_agent_chat.py)

每轮可用 `modelRef` 选择档案中已启用的模型。省略时，首问使用档案默认模型，追问沿用上次收到答复的模型。切换时继续传原 `conversationId`，同一业务时点下可以继续追问已定位的对象。切换失败时会话保留上一次答复的模型与上下文。

每轮的 `effectiveModel.modelId` 优先记录提供方在最终响应中报告的模型 ID。提供方省略该字段时，记录 Pi 实际请求的模型 ID。模型被停用时返回 `AGENT_MODEL_UNAVAILABLE`，提供方调用失败时返回 `AGENT_MODEL_FAILED`。

模型列表中的 `reasoning.levels` 是该模型可选的推理等级，`reasoning.defaultLevel` 是已知的默认值。每轮问答都可以带 `reasoningEffort`。省略时采用该模型的默认设置。聊天输入框会记住当前对话的选择，回执的 `effectiveModel.reasoningEffort` 记录这一轮实际发送的档位。选择模型不支持的等级返回 `422 AGENT_REASONING_UNSUPPORTED`。

DeepSeek Flash 和 Pro 提供关闭、低、高和最高四档，默认高。兼容网关可以在 `GET /models` 的模型条目中声明 `effort.supported_levels` 和 `effort.default_level`。管理员在「接入 Agent → 问答模型」测试连接并保存后，聊天页显示该模型公布的档位。网关协议中的 `none` 在聊天接口中写作 `off`。仅提供基本模型列表的网关沿用自身默认设置。 [DeepSeek 模型目录](https://api-docs.deepseek.com/api/list-models/)

如果兼容网关支持 `reasoning_effort`，但模型目录只返回 ID，管理员也可以通过 `PUT /agent/model-settings` 在对应的 `models[]` 条目里显式配置，例如 `"reasoning": {"levels": ["low", "medium", "high"], "defaultLevel": "medium"}`。可选值以该模型的服务方说明为准。

每条凭证的 `tool` 和 `requestId` 可定位产生该行的 MCP 查询。把 `ONTOLOGY_AGENT_RUNS_DIR` 指向仓库外的绝对路径，每轮会生成 `web-<receiptId>.json`，保存问题、业务时点、本体版本、消费范围指纹、回答和本轮执行的 MCP 查询。可按调用号复核参数、返回条数及函数版本。可复核的查询以该轮归档保存的调用为准。重复发送同一幂等请求会得到同一个 `receiptId`。目录含业务数据，由部署方管理访问和保留期限。 [凭证归档](../server/agent/receipts.py)

## 按名称、别名和编码找对象

`POST /api/v1/profiles/{profileId}/objects/{type}/find` 接受 `text`、可选的 `properties`、`limit`（默认 8，最多 20）及 `knownAt`。只读 MCP 工具 `find_objects` 使用相同参数，另传 `objectType`。结果含 `items`、`truncated`、`mode`、`exhaustive`、`readContext`。每项给出 `primaryKey`、`title`、`matchedProperty`、`matchedText`、`match` 和 0 至 1 的 `score`。

检索范围是授权可见的主键、标题，以及标有 `searchable: true` 的字符串或字符串数组。指定重复、不可见或不可检索的属性返回 `SCHEMA_INVALID`。候选按完全相同、前缀、包含、片段相似四档排序，同档按分数、标题、主键排序。实时模式最多比较 2,000 个对象，超出时返回 `exhaustive: false`。来源完整性检查覆盖全表。

文本属性的 `semanticRole: "name"` 表示名称或俗称，`"identifier"` 表示编码。它们可在同一类型上重复。可检索的名称类字段和普通文本标题在其他匹配均落空时可作单字纠错，返回 `fuzzy` 供确认。编码标题可显式标为 `identifier`，继续参加常规检索。

## 对象属性的语义角色

对象属性可通过 `semanticRole` 指明一列在业务凭证中的用途。来源系统（`sourceSystem`）和原始记录号（`sourceRecordId`）用字符串，发生时间（`occurredAt`）和同步时间（`knowledgeTime`）用时间戳，计划时间（`plannedAt`）也支持日期。这些凭证和时间角色在一个类型中各限一个标量。同步时间必须来自存储的属性。

角色随对象定义一起提交、发布、导出和恢复。未设置时省略字段。资源详情和 MCP 发现结果只在可见属性上返回角色。草稿校验失败返回 HTTP 422，`error.details[0].ledger[].findings[]`（已保存报告中的 `ledger[].findings[]`） 给出对象 RID 和具体属性路径，如 `/properties/1/semanticRole`。

在对象类型编辑器的属性行展开“更多”可以设置语义角色。禁用的选项会显示原因。从检查结果定位时，编辑器按提交时的属性顺序找到对应的属性 RID，并显示服务端原话。修改属性后，提示随当前问题更新。

## 查询指定时点已同步的对象

`knownAt` 表示查询当时已经知道哪些记录。REST 搜索和聚合把它放在请求体，读取单个对象与沿链接查询把它放在 URL 查询参数。这些 MCP 工具均使用顶层参数，例如 `{"objectType":"GoodsReceiptLine","knownAt":"2026-12-02T11:27:00+08:00","query":{}}`。时间须带时区，翻页时沿用同一时刻。

当类型声明了同步时间，平台只读取该值非空且不晚于截止时点的有效对象。先过滤再聚合，关联条件也只使用届时可见的目标行。从已给定的对象沿链接查询时只截断目标端。实时来源、已发布索引和本地编辑使用同一规则。按主键读取一条当时尚不可见的记录会返回 HTTP 404 `OBJECT_NOT_KNOWN_AT`。

成功结果在 `readContext.knownAt` 回显 UTC 时刻。未声明同步时间的参与类型照常返回，名字列在 `readContext.knownAtUnapplied`。不传 `knownAt` 时查询当前有效对象。例如签收在 11:26 发生、11:28 同步，查询 11:27 时看不到这笔签收。函数继续使用各自定义中的 `asOf`。

## 常见错误

REST 返回 HTTP 状态和 `error.code`。MCP 的协议错误位于 JSON-RPC `error`。工具执行失败时查看 `result.isError` 和 `structuredContent.error`。

| 错误码 | 处理 |
| --- | --- |
| `TOKEN_INVALID`、`OPERATION_FORBIDDEN` | 核对令牌所属档案、角色和已发布范围。 |
| `BASE_VERSION_STALE`、`PUBLISH_DIGEST_MISMATCH` | 对齐草稿基线，重新生成检查报告并确认摘要。 |
| `BINDING_STALE`、`READ_MODEL_UNBUILT`、`SOURCE_UNAVAILABLE` | 检查来源路径和字段映射，按挂接的读取方式恢复来源或构建索引。 |
| `CURSOR_INVALID` | 核对客户端身份和分页参数，翻页时沿用原查询。 |
| `CURSOR_STALE`、`TOOL_DEFINITION_STALE` | 重新发现工具，从第一页开始读取。 |
| `ACTION_PREVIEW_STALE`、`ACTION_CRITERIA_CHANGED` | 按当前数据重新预览。执行中断时先查询请求状态，再用原幂等键重试。 |

## 问答工作进程协议

平台通过 stdin 向 Node 工作进程发送一条 JSON，通过 stdout 读取一条成功或失败答复。进程只返回本轮模型、凭证和续问所需的状态。平台会核对发布版本、消费范围以及引用，再向浏览器返回答复。[协议 Schema](agent-worker-protocol.schema.json)

运行 `python -B scripts/export_worker_schema.py` 更新协议。将同一份 JSON 同步到配套 Agent 的 `test/fixtures/agent-worker-protocol.schema.json`。跨仓库测试在独立档案上启动真实 HTTP 和 MCP 服务，仅模型使用本地脚本。将 `ONTOLOGY_AGENT_ENTRY` 设为已安装依赖的 Agent 的 `src/web-turn.ts`，再用 `ONTOLOGY_REQUIRE_AGENT_E2E=1` 运行 `tests/rest/access/test_agent_worker_e2e.py`。

## 按关联属性分组与聚合凭证

REST `POST /api/v1/profiles/{profileId}/objects/{type}/aggregate` 的请求体和消费 MCP `aggregate_objects.query` 都支持如下结构。REST 的截止时点 `knownAt` 与 `groupBy` 同层，MCP 放在 `objectType` 旁。

```json
{"groupBy":[{"via":["book","home"],"property":"name"}],"metrics":[{"op":"sum","property":"pagesRead"}],"evidence":{"sample":3}}
```

普通字符串仍按本类型属性分组。路径使用一至两个关系访问名，每跳基数为 ONE，末端属性须为标量。每跳按 `knownAt` 检查目标对象，缺失或空键计入 `excludedNullCount`。未授权的路径或目标字段返回 `RESOURCE_NOT_FOUND`，多值关系或数组字段返回 `QUERY_OPERATOR_TYPE`，路径长度与样本数量越界返回 `SCHEMA_INVALID`。

输出 `groupBy[].property` 包含完整路径，例如 `book.home.name`。样本数量可为 0 到 20，默认 0。正值时各组多返回 `sample`（有序的成员主键）、`sampleComplete` 和 `sampleSources`。每条样本来源含 `primaryKey`、`system`、`recordId`，有权读取且有值时带 `occurredAt` 和 `ingestedAt`。记录号取可见的凭证语义角色，缺省使用成员主键。聚合与样本共用响应的 `readContext`。
