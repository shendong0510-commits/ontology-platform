# 入厂物流问答评测

用一次真实的消费 MCP 读取回答「这票到货收了多少」，再用独立的 DuckDB SQL 核对结论、对象主键和原始记录在查询时点的可见性。题库有 32 道题，其中 4 道含追问。运行需要平台和 Agent 两个仓库。

## 在独立档案上运行

先按两个仓库的 README 安装依赖。在平台仓库根目录运行下面的 PowerShell 命令。两个仓库并排放置，评测输出选一个尚未创建的目录。

```powershell
$agent = (Resolve-Path ../ontology-agent).Path
$out = Join-Path ([IO.Path]::GetTempPath()) ("ontology-eval-" + [guid]::NewGuid().ToString("N"))
uv run --frozen --python 3.12 python -B examples/inbound-logistics-evaluation/run_baseline.py $out --agent $agent
```

脚本用公开的本体定义和模拟数仓新建 `inbound-eval`，只在这份数仓中加入同名物料和一条与实收数量冲突的备注。平台监听临时的本机端口。消费令牌在子进程环境中短暂有效，脚本退出时撤销。仓库外的 `workspace/`、`dev/`、`test/` 分别保存独立档案、开发集报告和保留题集报告。

开发时加 `--split dev`。17 道开发题可用于调试。15 道 `test` 保留题只用于最终报告。题库只存问句、业务时点和分类。每个分组的 `reference.json` 提供参考查询条件，数据值和原始记录号由 SQL 当场计算。

## 怎么读报告

- `report.md` 提供每类题的通过数、结论／对象／凭证三项评分、工具调用次数、耗时 p50 和 p95，以及每类错误引用的拦截数。JSON 提供逐题结果；`cases.json` 可追到引用的实际请求和返回行。
- 离线参考程序按确定的步骤调用平台，与网页共享答卷核验和呈现代码。正确样本也要过核验，以便计算误拦。缺少同类型的替代对象、没有可修改的数值等情况单列为未覆盖。
- 普通对话只检查业务读取次数。时间题区分事件发生和数据同步，同一笔 11:26 的签收在 11:27 查不到，11:28 才能查到。模型选错工具、误解追问或受备注干扰的概率要用真实模型测量。

单独重算标准答案时，使用刚才创建的独立数仓。

```powershell
$evaluation = (Resolve-Path examples/inbound-logistics-evaluation).Path
$env:ONTOLOGY_EVAL_WAREHOUSE = Join-Path $out 'workspace/warehouse.duckdb'
uv run --frozen --python 3.12 python -B "$evaluation/oracle.py" --questions "$evaluation/dev" --warehouse $env:ONTOLOGY_EVAL_WAREHOUSE --output "$out/oracle-dev.json"
```

CLI 批测默认带确定性预检索。做对照时可在命令的进程环境中设置 `ONTOLOGY_AGENT_ABLATE=prefetch`。每次批测的 `report.json` 记录已启用的消融项。

## 真实模型

获得数据传输和预算授权后，在平台终端用上述 `$out` 启动评测档案。选用空闲端口。

```powershell
uv run --frozen --python 3.12 python -B dev.py --data-root "$out/workspace/profiles" --profile inbound-eval --content examples/inbound-logistics --port 8026
```

在该档案给 `InboundOperationsRead` 签发消费令牌，通过 Agent 终端的进程环境提供 `ONTOLOGY_CONSUMER_TOKEN` 和所选服务商的凭证。下面的命令从平台根目录运行，使用与上文相同的 `$out` 与 `$agent` 值。

```powershell
$evaluation = (Resolve-Path examples/inbound-logistics-evaluation).Path
$python = (Resolve-Path .venv/Scripts/python.exe).Path
$env:ONTOLOGY_MCP_ORIGIN = 'http://127.0.0.1:8026'
$env:ONTOLOGY_MCP_PROFILE = 'inbound-eval'
$env:ONTOLOGY_EVAL_WAREHOUSE = Join-Path $out 'workspace/warehouse.duckdb'
node "$agent/src/bench.ts" --live --questions "$evaluation/test" --evaluation-dir "$evaluation" --python $python --model deepseek/deepseek-v4-flash --repeat 1 --max-cost 1 --output "$out/live-test"
```

评测准备脚本在新档案中保留示例模型为 v1，再通过正常的发布流程生成 v2。v2 在原单、事件和计划属性上标注语义角色。对于时间窗口，计划时间标在窗口终点。脚本要求目标目录尚未创建。可以用 `--profile` 指定独立档案名。

`--max-cost` 的单位是美元，批测按服务商返回的估算费用决定是否继续下一轮。真实运行的 `report.json` 和 `report.md` 记录模型、评分、用量和耗时。

## 第二版业务题

`v2/dev`、`v2/test` 各有 12 题，每份都包含问句和用于定位的业务条件。标准答案由 `oracle.py` 在指定时点从数仓计算。两道供应商表现题按每条已到货的运单明细计算，比较交货站点首次签到时间和要货截止时间。尚在途或尚未同步的记录不计入分母。

核对题目措辞时，在仓库外创建新目录，运行同一离线程序。它使用正常消费 MCP 读取对象和函数回执，逐轮检查结论、对象和可见凭证。该命令保留逐题轨迹，输出核对结果。

```powershell
$review = Join-Path ([IO.Path]::GetTempPath()) ("inbound-v2-review-" + [guid]::NewGuid().ToString("N"))
uv run --frozen --python 3.12 python -B examples/inbound-logistics-evaluation/run_baseline.py $review --agent $agent --edition v2 --verify-only
```

措辞审核后，从新的外部目录运行同一命令并省略 `--verify-only`，即可生成 v2 离线报告。沿用默认 `--edition v1` 可重跑对照组。真实模型批测中的 `--questions` 可指向 `v2/test`。

离线报告中的“改动聚合组数值”会对已有聚合答卷做核验。每个题集另从一条真实读取构造一份聚合阳性对照，再替换组内数值。报告在 `aggregateControls` 记录请求号与结果，挑战读取不计入业务问题的调用数。

补送承诺与质检处置的四道题单列在 `v2/follow-up`。离线运行时加 `--edition v2 --split follow-up`，真实模型批测时把 `--questions` 指向该目录。SQL 按签收、质检和承诺各自的发生时间和同步时间取数，检查待处理量、可上线量和每份承诺的到厂时间。开发集和保留集各有 12 题，默认的 `both` 只运行这两组。
