# 入厂物流示例

“一厂上午那批车门线束到齐了没？”跟单员知道工厂和物料就能开口问。要核对结果，可以顺着要货明细找到运单，再逐笔查看仓库签收了多少。下面的业务时间均为 2026-12-02 北京时间。[数仓 SQL](warehouse.sql)

「入厂物流」分组下有 21 个对象类型和 26 个链接类型，均配好资产挂接。模型还包括 3 个行动类型、6 个函数、4 个共享属性、2 个值类型和 1 个业务凭证接口。车辆节点记录、收货明细、运输异常、补送承诺和质检处置都实现了这个接口（`InboundEvidence`），可用相同的字段核对来源系统、原始记录号和同步时间。[本体定义](ontology.yaml) · [函数实现](ontology/functions)

业务样本覆盖 11 月 30 日至 12 月 2 日，共有 20 行要货。上午、早上、一早、今早指当地当天 12:00 前，下午从 12:00 开始。所要批次按要货窗口截止时间归段，实际签收按收货时间归段。两个工厂各有一个收货仓和两个卸货口，四家供应商各有一个发货月台。准时率按交货站点签到有没有超过要货截止时间计算。

## 业务模型

| 业务问题 | 模型中的处理 |
| --- | --- |
| 两张表描述同一件物料 | 按物料主键对齐，各来源提供自己的属性。某个物料只在一个来源出现时，其他来源负责的属性为空。 |
| 一家工厂接收多张要货单 | 要货单的工厂外键指向工厂主键，可以从要货单找工厂，也可以反查工厂的要货单。 |
| 一张运单承运多种物料 | 运单明细有自己的主键，逐行记录数量和签收结果，连接运单和对应的要货明细。 |

流程从工厂要货开始，经过备货派车、供应商提货、在途运输和到厂交货，最后由仓库签收。发生差异时，从收货明细查看 QMS 的质检处置和 SRM 的补送承诺。每份承诺分别保留到厂时间及补送运单明细。

## 创建独立档案

从平台仓库根目录运行。下面使用 PowerShell 7，将运行目录放在仓库旁边。选择一个尚未创建的目录，每次初始化会生成专用的 SQLite 档案和 DuckDB 数仓。

```powershell
uv sync --frozen --python 3.12
npm ci
npm run build
$work = Join-Path (Split-Path -Parent $PWD.Path) 'inbound-example-run'
uv run --frozen --python 3.12 python -B examples/inbound-logistics/setup.py $work --profile inbound-test
uv run --frozen --python 3.12 python -B dev.py --data-root "$work/profiles" --profile inbound-test --content examples/inbound-logistics --port 8026
```

打开 `http://127.0.0.1:8026/p/inbound-test`。在「函数」里把查询时点设为 2026-12-02 14:00，可以直接核对以下结果。

| 函数 | 输入 | 预期结果 |
| --- | --- | --- |
| `TraceInboundDelay` | 要货明细 `RL-20261202-001` | 提货预约截止 07:20，司机 07:52 签到，晚了 32 分钟。打卡来源为 `TMS_APP`，原始记录号为 `APP/20261202/0001/P-IN`。 |
| `ReconcileWaybillReceipts` | 运单 `WB-001` | 实收 110 套，返回两笔收货明细的编号。在「对象浏览」按编号查看「收货明细」，可核对 10:50、11:26 各收 55 套。 |
| `ReviewReceiptFollowUp` | 收货明细 `RC-L-20261202-006`，时点 15:30 | 实收 40 套，破损 2 套，其中 1 套让步接收、1 套退货，可上线 39 套。安驰承诺次日 10:30 前补 1 套。 |
| `ListReadinessGaps` | 一厂，业务日期 12 月 2 日 | 仪表板线束的一行要货 80 套，已备妥 30 套，还差 50 套。 |
| `ListYardWaiting` | 一厂 | 苏E8R3N2 在 13:52 到厂签到，14:00 还未进门，已等 8 分钟。 |
| `AssessTransitArrivals` | 一厂 | 车身控制器预计 14:55 到厂，比 14:30 的截止时间晚 25 分钟。 |

## 用同一模型测试 Agent

安装配套仓库 `ontology-agent`，在档案的「接入 Agent → 问答模型」配置模型。打开「Ontology Agent」，选择「查收货进度」，在输入框旁把查询时点设为 2026-12-02 11:00，然后发送。此时仓库只签了 55 套，还有 55 套待签收。新建对话，把时点改为 14:00，再问同一句。此时能看到第二笔 55 套的签收记录，发生在 11:26。点开回答里的引用，可以核对仓库系统（WMS）的原始记录号。另外三个示例按钮分别查晚点原因和司机上报、供应商这周的准时情况、仓库少收的货和供应商答应的补发。[示例问句](agent-examples.json) · [网页问答接入](../../docs/接口与MCP.md#业务问答)

在下午这轮接着问“那车按时到了吗？晚在哪一环？”。可以用交货站点的预约和司机的到厂签到核对回答。最晚到厂时间是 10:00，实际签到是 10:06。仓库收到第二笔货的 11:26 是签收时间。

要演示处置建议，可在独立测试档案的消费范围勾选已有行动“更新预计到厂时间”（`ReportDeliveryEta`），在范围和消费令牌中授予 `actions:preview`。用交货站次、原始凭证号、上报时间、预计到达时间和本次 ETA 记录主键预览。返回的链接打开预填表单，实际提交由现场调度核对。示例默认的 `InboundOperationsRead` 用于查询。

命令行问答需要单独给 **测试档案** 的 `InboundOperationsRead` 范围签发消费令牌。在 Agent 终端设置以下变量，并通过进程环境提供 `ONTOLOGY_CONSUMER_TOKEN` 和模型凭证。`$work` 指上一步创建的绝对路径。

```powershell
$env:ONTOLOGY_MCP_ORIGIN = 'http://127.0.0.1:8026'
$env:ONTOLOGY_MCP_PROFILE = 'inbound-test'
$env:ONTOLOGY_AGENT_RUNS_DIR = Join-Path $work 'runs'
node src/cli.ts ask "一厂上午那批车门线束到齐了没？" --as-of 2026-12-02T11:00:00+08:00 --time-zone Asia/Shanghai
```

需要更多记录时，初始化命令可加 `--warehouse "<本机模拟数仓.duckdb>"`。初始化程序在一个只读快照中复制示例挂接的 21 张表，按新来源生成资产 ID。旧数仓缺少 SRM 承诺表或 QMS 处置表时，对应类型为空。其余表须提供相同的表名、字段和类型。使用自己的业务记录时，可在运行档案的 `agent-examples.json` 中换成对应的工厂、物料和问句。每个外部运行目录都拥有自己的 `warehouse.duckdb`、`profiles/` 和 Agent 输出。[初始化程序](setup.py)
