# Ontology Platform

[![Checks](https://github.com/shendong0510-commits/ontology-platform/actions/workflows/check.yml/badge.svg)](https://github.com/shendong0510-commits/ontology-platform/actions/workflows/check.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Ontology Platform 是一个在本机运行的本体建模平台。** 你可以把数仓里的表映射成业务对象、关系、函数和行动，在浏览器里建模、审阅和发布，再通过 REST 或只读 MCP 查询已发布的本体。SQLite 保存模型、版本和审计记录，DuckDB 提供业务数据。

建模方式参考了 Palantir Foundry 的本体，用对象类型、链接类型、行动类型和函数描述业务。仓库附带一个入厂物流示例，包含本体定义、资产挂接、业务函数和可重建的模拟数仓。

![入厂物流类型图。21 个对象类型排成六列四行，26 条链接连接要货、运输、收货、质检和补送等环节。](docs/images/inbound-type-graph.jpg)

## 主要功能

- 建模
  - **对象与关系**：定义对象类型、属性和链接类型，用接口、共享属性和值类型复用定义。类型图自动排出整个网络。
  - **函数**：业务口径登记为函数。函数先声明要读取的对象、属性和关系，平台取数后再计算，结果可以追溯到原始记录。
  - **行动**：修改业务数据要通过行动。先预览预计的修改，提交和审批都绑定这份预览，执行前再核对一次对象版本。
- 数据与发布
  - **资产挂接**：以只读方式登记 DuckDB 数仓，把主键、属性以及关系的外键或关联表映射到字段。可以直接读取来源，也可以构建物化索引，同一组索引一次切换。
  - **改动单与版本**：编辑先进入改动单，审阅差异后再发布，可以开启双人审阅。已发布的版本可以恢复，每次保存都留下审计记录。
  - **导入导出**：本体定义可以导出为 YAML 包，导入时逐项审阅。
- 查询与开放
  - **对象浏览**：按属性筛选和聚合对象，沿关系查看关联对象。
  - **按时点查询**：每条记录分开业务发生时间和同步进平台的时间。按历史时点查询时，只返回当时已经同步的记录，并带出来源系统和原始记录号。
  - **消费范围与接口**：管理员发布消费范围，决定令牌能读取哪些对象、属性、关系和函数。REST 和只读 MCP 共用同一套查询服务，运行时可以打开 `/api/docs` 查看接口文档。
  - **业务问答**：安装配套的 [Ontology Agent](https://github.com/shendong0510-commits/ontology-agent) 后，业务人员可以在平台里直接提问，回答中的引用指向本轮查到的原始记录。

## 快速开始

需要 Python 3.12、uv、Node.js 24 和 npm 11。在仓库根目录运行以下命令。

```powershell
uv sync --frozen --python 3.12
npm ci
npm run build
uv run --frozen --python 3.12 python -B dev.py
```

打开终端打印的地址，默认是 `http://127.0.0.1:8015`。首次启动会创建空的 `workspace` 档案，可以从「对象类型」创建第一个类型。

## 入厂物流示例

一厂上午要的车门线束，仓库收齐了吗？回答收货人员这句话，需要把工厂的要货明细、承运商的运单明细和仓库的签收记录对起来。示例把要货、运输、收货、质检和补送建成 21 个对象类型和 26 条链接，附带 9 个业务函数、3 个行动类型和三个作业日的模拟数仓。[创建示例档案](examples/inbound-logistics/README.md#创建独立档案)

<details>
<summary>查看要货明细怎样挂接到数仓字段</summary>

要货明细号取自 `inbound.dwd_inbound_request_line.request_line_id`，作为对象主键。要货数量取自同一行的 `requested_quantity`。

![字段映射页面。要货明细号标为主键，右侧列出要货单号、行号和要货数量各自对应的源字段。](docs/images/inbound-field-mapping.jpg)

</details>

## 从建模到使用

1. 定义对象类型、属性和链接类型。用类型图检查网络，用改动单审阅、发布或恢复定义。
2. 登记 DuckDB 数据源，把对象主键、属性以及关系的外键或关联表映射到资产。可以直接读取来源，也可以构建物化索引。
3. 发布消费范围，选择允许读取的对象、属性、关系和函数。「接入 Agent → 接口文档」可以用消费令牌查看当前范围开放的 MCP 工具。
4. 在「对象浏览」查看业务对象，在「行动请求」发起受控修改。需要网页问答时，把 [Ontology Agent](https://github.com/shendong0510-commits/ontology-agent) 以 `ontology-agent` 为目录名放在本仓库旁边并运行 `npm ci`，管理员再到「接入 Agent → 问答模型」配置模型服务和凭证。[接入说明](docs/接口与MCP.md#业务问答)

## 架构

平台负责建模、资产挂接、发布和授权，浏览器、REST 和 MCP 共用已发布的定义和同一套领域服务。Agent 作为独立进程，经平台的只读 MCP 查询对象、关系和函数。[架构说明](docs/架构.md)

![平台负责本体建模、资产挂接和发布授权。基于 Pi Agent Core 的 Agent 通过只读 MCP 定位对象、调用工具并核验凭证。](docs/images/platform-agent-overview.webp)

## 数据存放位置

| 位置 | 内容 |
| --- | --- |
| `data/profiles/` | 本机档案的 SQLite 数据库，包括本体定义、挂接、已发布版本、审计和问答对话记录 |
| 外部 DuckDB 文件 | 企业数据资产，由档案登记路径和字段映射 |
| 独立业务内容目录 | 本体 YAML 包供导入，`--content` 让平台发现该目录登记的可信函数 |
| `ONTOLOGY_TRACE_DIR`、`ONTOLOGY_AGENT_RUNS_DIR` | 可选，部署方指定的本机目录，分别保存每轮问答的调用追踪和回执 |

用 `--profile <名称>` 选择档案，`--data-root <目录>` 指定档案根目录。示例的初始化命令把档案和数仓写到你指定的目录，可以为日常建模和测试各建一份。对话记录默认保留 30 天，`ONTOLOGY_AGENT_HISTORY_DAYS=0` 时不保存。这些运行数据都留在本机，不进仓库。

## 文档

- [贡献与开发](CONTRIBUTING.md) · 环境、热更新、检查和浏览器测试。
- [源码导读](docs/源码导读.md) · 跟踪一次建模、查询或问答经过的代码。
- [架构](docs/架构.md) · 对象和关系如何发布、挂接和进入查询。
- [决策记录](docs/决策记录.md) · 选择 SQLite、只读数仓、整组索引发布和受控行动的原因。
- [接口与 MCP](docs/接口与MCP.md) · REST、消费范围和 Agent。运行中可打开 `/api/docs`。

## 反馈与联系

欢迎在本仓库的 [GitHub Issues](https://github.com/shendong0510-commits/ontology-platform/issues) 提交问题和功能建议。项目交流可邮件联系作者 [shendong020510@163.com](mailto:shendong020510@163.com)。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
