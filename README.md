# Ontology Platform

Ontology Platform 是面向 AI Agent 和业务应用的企业本体平台。业务人员在一处定义数据的含义、计算规则和允许的操作。经审批发布后，多个应用和 Agent 可以通过 REST 或 MCP 共用这些定义，同一条规则只需维护一次。

平台可独立对接业务系统。配合 [Ontology Agent](https://github.com/shendong0510-commits/ontology-agent)，用户可以用自然语言提问、查看依据并在确认后办理业务。

[核心能力](#核心能力) · [系统架构](#系统架构) · [本机启动](#本机启动) · [入厂物流示例](#入厂物流示例) · [接入与文档](#接入与文档) · [社区与许可](#社区与许可)

![平台工作台总览页](assets/workbench.png)

打开总览页，点击「查看类型图」即可浏览对象之间的关系。在已发布的对象类型详情页点击「查看对象」，可以直接核对该类型的记录及其关联对象。

## 核心能力

- **从数据表到业务对象**　把客户表和订单表映射为客户和订单，再统一定义两者之间的关联和计算规则。
- **改动单审批后发布**　对象、规则和操作都在改动单里编辑。检查通过后，由负责这项业务的审批人审核。审批通过的改动才能发布。
- **应用与用户权限共同生效**　应用和用户都必须具备相应权限。如果应用可以读取全部订单，而你只负责华东区域，查询结果就只包含你有权查看的华东订单。
- **操作先预检再提交**　建模人员在定义操作时指定必填参数、校验条件和允许提交的角色。调用方可先做只读校验，正式提交需要专门的提交权限。

## 系统架构

![平台架构与改动单审批发布机制](assets/architecture.webp)

平台以只读方式连接外部业务表或数据湖，原有数据留在源库中。平台用 PostgreSQL 保存定义草稿、已发布快照、权限配置和行动记录。

外部系统经 REST 和 MCP 读取的是审批通过后的发布快照，草稿阶段的修改不会影响线上调用。

接入其他业务时，先准备只读数据源，在改动单中建模并提交审批。发布后，再分别给应用和成员授权。具体步骤见 [接入指南](docs/integration.md)。

## 本机启动

准备 Python 3.15.3、uv、Node 24 与 Docker Compose，以下命令均从仓库根目录执行。

启动本地 PostgreSQL 数据库。如果 Docker 运行在 WSL 中，在命令末尾追加 `--wsl 发行版名`。

```sh
uv run --no-project --python 3.15.3 python scripts/core.py
```

执行数据库迁移。

```sh
uv run --project apps/server --locked alembic -c apps/server/alembic.ini upgrade head
```

打开三个终端，分别启动后端服务、后台任务和前端工作台。

```sh
uv run --project apps/server --locked ontology-server
```

```sh
uv run --project apps/server --locked python -m ontology_platform.worker
```

```sh
npm --prefix apps/web ci
npm --prefix apps/web run dev
```

启动完成后打开工作台 [http://127.0.0.1:5173](http://127.0.0.1:5173)，后端就绪检查访问 [http://127.0.0.1:8000/api/v1/health/ready](http://127.0.0.1:8000/api/v1/health/ready)。

### 本机直接进入工作台

服务默认只监听本机，各浏览器共用同一个开发身份。首次启动时数据库为空，可以直接在工作台创建对象和关系。如需联调外部系统的 REST 或 MCP 令牌，可按 [部署与可选组件](deploy/README.md) 启动本机身份服务。

## 入厂物流示例

示例采用模拟数据。北京一期整车厂总装一线在 2026 年 12 月 20 日 16 点需要 200 套主驾座椅。截至当天 15:40（北京时间），已完成三笔交接，分别是 60、40、20 套，合计 **120 套**，还差 **80 套**。

A1 车上的 20 套正在卸货，A3 载着 25 套排队等候，另有 35 套还在 A2 车上，预计 16:40 才能到厂。

完成建模后，点开类型图中的「要货批次」并选「只看相邻」，就能看到与它关联的物料、工厂、运输车次、发货装载明细和收货签收记录。

![已完成入厂物流建模的演练环境中要货批次与相邻对象关系](assets/model.png)

「发货装载明细」记录每趟车装了多少货，「收货签收记录」跟踪哪些货已验收、入账并交到用料点。部分收货记录虽然已经入账，但尚未交到用料点或包含拒收数量。

平台中的可用量按收货行去重，只计验收合格、已入账、已交到用料点且供货顺序核对通过的数量。因此，同一车次 P2 分两次完成交接的 40 套和 20 套都会计入可用量，而 A1 车上正在卸货、尚未完成交接的 20 套不计入。

数据导入和建模步骤见 [入厂物流建模示例](examples/inbound-logistics/README.md)。

## 接入与文档

| 文档 | 内容 |
| --- | --- |
| [接入指南](docs/integration.md) | 建模、审批发布、外部身份与权限、REST/MCP 接口与新业务接入步骤 |
| [部署与可选组件](deploy/README.md) | 平台库、身份服务、数据湖启停与网段配置 |
| [函数执行器](apps/executor/README.md) | 离线受限 Python 函数运行环境 |
| [入厂物流示例](examples/inbound-logistics/README.md) | 模拟数据准备、函数打包与建模顺序 |
| [资产与字段映射](examples/inbound-logistics/warehouse/mapping.md) | 27 张湖表、12 张主表与 91 个字段映射 |
| [对象类型](examples/inbound-logistics/model/objects.md) · [可复用定义](examples/inbound-logistics/model/reusable.md) · [链接类型](examples/inbound-logistics/model/links.md) | 13 类对象、共享约束与 22 条链接定义 |
| [函数与查询](examples/inbound-logistics/logic/README.md) · [行动类型](examples/inbound-logistics/model/actions.md) | 口径规则、调用样例与异常处置单行动 |

## 社区与许可

- 缺陷反馈与功能讨论请提交至 [GitHub Issues](https://github.com/shendong0510-commits/ontology-platform/issues)
- 参与协作前可先查阅 [贡献指南](CONTRIBUTING.md)、[行为准则](CODE_OF_CONDUCT.md) 与 [安全反馈说明](SECURITY.md)
- 本项目采用 MIT 许可，详见 [LICENSE](LICENSE)
