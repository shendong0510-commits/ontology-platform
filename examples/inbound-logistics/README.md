# 入厂物流建模示例

2026 年 12 月 20 日北京时间 15:40，北京一期整车厂总装一线 16 点需要 200 套主驾座椅。此时已有 3 笔完成交接，分别为 60 套、40 套和 20 套，合计 120 套，尚缺 80 套。A1 车上的 20 套正在卸货，A3 载着 25 套排队等候。另有 35 套还在 A2 车上，预计 16:40 才能到厂。本例示范如何把跨系统分散的数据建模成统一的业务对象、关联、函数、查询和行动，以便核清每趟车的状态与跟进方，区分装车量与已交接可用量。

本目录提供建表与模拟数据脚本、函数和查询配置包、属性与行动核查片段以及逐项建模说明。按下面五个步骤在独立演练环境中装载数据、打包逻辑并完成建模。

## 1. 明确业务观察范围

所有业务时间的基准观察时刻为 2026 年 12 月 20 日北京时间 15:40，库存快照覆盖至北京时间 15:30。业务口径聚焦北京一期整车厂，模拟数据中另外包含一家工厂，用于验证跨厂数据隔离。

## 2. 准备模拟数据

1. 依次按 [本机启动](../../README.md#本机启动) 与 [本机数据湖](../../deploy/README.md#本机数据湖) 准备好 PostgreSQL、Doris 和 Iceberg。确认 Doris 的 `lake` 目录指向独立演练环境，业务时区为 `Asia/Shanghai`。
2. 执行前先检查 `lake.supply_chain_raw`、`lake.supply_chain` 以及 `internal.ontology_views` 下视图名均处于空闲状态。`op_writer` 拥有 `lake.*.*` 权限，用它在 Doris 中执行 [seed.sql](warehouse/seed.sql) 建表并装载模拟数据。该脚本执行一次即可，遇错立即停止并核对已建表和已写入行，避免重复插入。
3. 执行 [views.sql](warehouse/views.sql) 在 `internal.ontology_views` 中创建两个查询视图，并为平台只读账号授予相关表和视图的读取权限与视图定义查看权限。这一步需要单独具备相应权限的本机管理员账号完成，`op_writer` 无 `internal.ontology_views` 建视图与授权权限。完成后对照 [资产与字段映射](warehouse/mapping.md) 核对 27 张表，其中 12 张作为对象主表。

## 3. 打包并配置函数与查询

从仓库根目录执行以下两条命令打包入厂物流函数与查询。目标目录若已存在同名产物，先核对内容，修改实现时调整包标识以避免覆盖。

```sh
uv run --project apps/server --python 3.15.3 --locked ontology-platform functions pack examples/inbound-logistics/logic/functions deploy/local/.function-packages
uv run --project apps/server --python 3.15.3 --locked ontology-platform functions pack examples/inbound-logistics/logic/queries deploy/local/.function-packages
```

在全新演练环境中，将下面两项写入仓库根目录的 `.env`，随后启动或重启后端 API 与后台任务进程。已有登记库时保留原路径与文件。使用其他包发布目录时，同步修改上面命令中的打包目标路径。

```dotenv
OP_FUNCTION_REPOSITORY_DIR=deploy/local/.function-packages
OP_FUNCTION_ARTIFACT_DIR=deploy/local/.functions
```

`OP_FUNCTION_REPOSITORY_DIR` 存放可供选择的函数包，`OP_FUNCTION_ARTIFACT_DIR` 保存平台已登记的制品，两个目录分开配置。本例中的两个函数采用表达式求值，两个查询直接读取视图，无需启动离线 Python 函数执行器。

## 4. 按依赖顺序建模

在同一张改动单中维护公共分组与入厂物流分组。保留文档中的 API 名，函数与查询均按这些名称查找对象和属性。

| 建模顺序 | 说明文档 | 核对要点 |
| --- | --- | --- |
| 第一步 | [对象类型](model/objects.md) | 建立 3 个公共对象与 10 个入厂物流对象。前 12 个由湖表供数，异常处置单由行动创建 |
| 第二步 | [可复用定义](model/reusable.md) | 建立 3 个共享属性与 2 个值类型，核对计量单位、非负数量下限和工单状态枚举 |
| 第三步 | [链接类型](model/links.md) | 建立 21 条一对多链接，再经发货装载明细建立 1 条多对多链接 |
| 第四步 | [函数与查询](logic/README.md) | 登记 2 个函数与 2 个查询，核对主键、数据范围、判断时点与返回粒度 |
| 第五步 | [行动类型](model/actions.md) | 定义创建、更新、关闭异常处置单 3 个行动，核对角色、状态流转与预检条件 |

## 5. 复核、发布与数据存储分工

完成建模后，在草稿阶段核对计划与实际时间配对、跨厂数据范围隔离、只读字段权限以及行动提交角色，试算函数与查询确认口径一致后再送审发布。审批发布完成后，按需为业务应用或 Ontology Agent 授予对应的 REST 或 MCP 权限。

建模草稿、发布定义与行动记录保存在 PostgreSQL 中，模拟业务行保存在 Iceberg 源表中，撤回或移除对象类型时底层源表和仓库示例文件保持原样。提交代码前请将本机数据库卷、密钥文件、运行日志与本机登记库保留在工作区之外。
