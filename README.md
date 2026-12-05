# Ontology Platform

Ontology Platform 是一个在本机运行的本体建模平台。你可以把数仓里的表映射成业务对象和关系，在浏览器里检查模型，再通过 REST 或 MCP 查询已发布的本体。SQLite 保存模型、版本和审计记录，DuckDB 提供业务数据。

一厂 上午要的车门线束，仓库收齐了吗？要回答收货人员这句话，需要把工厂的要货明细、承运的运单明细和仓库的签收记录对起来。这个入厂物流示例附带本体定义、资产挂接、业务函数和可重建的模拟数仓。[运行入厂物流示例](examples/inbound-logistics/README.md#创建独立档案) · [在独立档案上评测 Agent 问答和凭证](examples/inbound-logistics-evaluation/README.md)

![入厂物流类型图。21 个对象类型排成六列四行，26 条链接连接要货、运输、收货、质检和补送等环节。](docs/images/inbound-type-graph.jpg)

## 启动平台

需要 Python 3.12、uv、Node.js 24 和 npm 11。在仓库根目录运行以下命令。

```powershell
uv sync --frozen --python 3.12
npm ci
npm run build
uv run --frozen --python 3.12 python -B dev.py
```

打开终端打印的地址，默认是 `http://127.0.0.1:8015`。首次启动会创建空的 `workspace` 档案，可以从「对象类型」创建第一个类型。REST 接口文档在同一地址的 `/api/docs`。

## 从模型到业务问答

1. 定义对象类型、属性和链接类型。用类型图检查网络，用改动单审阅、发布或恢复定义。
2. 登记 DuckDB 数据源，把对象主键、属性以及关系的外键或关联表映射到资产。可以直接读取来源，也可以构建物化索引。
3. 发布消费范围，选择允许读取的对象、属性、关系和函数。「接入 Agent → 接口文档」可以用消费令牌查看当前范围开放的 MCP 工具。
4. 需要网页问答时，安装配套的 [Ontology Agent](https://github.com/shendong0510-commits/ontology-agent)。管理员在「接入 Agent → 问答模型」配置自己的模型服务和凭证。业务人员在「Ontology Agent」里提问，点回答里的引用即可核对来源系统和原始记录号。[接入说明](docs/接口与MCP.md#业务问答)

<details>
<summary>查看要货明细怎样挂接到数仓字段</summary>

要货明细号取自 `inbound.dwd_inbound_request_line.request_line_id`，作为对象主键。要货数量取自同一行的 `requested_quantity`。

![字段映射页面。要货明细号标为主键，右侧列出要货单号、行号和要货数量各自对应的源字段。](docs/images/inbound-field-mapping.jpg)

</details>

### 平台与 Agent 如何协作

网页问答入口在平台。平台按已发布的消费范围开放对象、关系和函数查询。Agent 通过只读 MCP 调用这些工具，把回答中的引用指向本轮查询返回的具体记录。

![平台负责本体建模、资产挂接和发布授权。基于 Pi Agent Core 的 Agent 通过只读 MCP 定位对象、调用工具并核验凭证。](docs/images/platform-agent-overview.webp)

## 数据存放位置

| 位置 | 内容 |
| --- | --- |
| `data/profiles/` | 本机档案的 SQLite 数据库，包括本体定义、挂接、已发布版本和审计 |
| 外部 DuckDB 文件 | 企业数据资产，由档案登记路径和字段映射 |
| 独立业务内容目录 | 本体 YAML 包供导入，`--content` 让平台发现该目录登记的可信函数 |

用 `--profile <名称>` 选择档案，`--data-root <目录>` 指定档案根目录。示例的初始化命令把档案和数仓写到你指定的目录，可以为日常建模和 Agent 测试各建一份。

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
