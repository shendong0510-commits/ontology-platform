# 贡献与开发

## 本地开发

使用 Python 3.12、uv、Node.js 24 和 npm 11。在仓库根目录运行以下命令，`--dev` 会同时启动后端和带热更新的 Vite 服务。

```sh
uv sync --frozen --python 3.12
npm ci
uv run --frozen --python 3.12 python -B dev.py --dev
```

修改后端后重启启动器。普通启动用 `--port` 指定服务端口。要让开发服务和验收服务并行运行，可在其中一个终端设置 `ONTOLOGY_PORT_OFFSET`，同时偏移后端和 Vite 的端口。安装后直接运行构建版的方法见 [README](README.md#启动平台)。

## 本机档案与业务内容

默认的档案根目录是 `data/profiles/`，`--data-root` 可指定其他目录。业务本体包通过平台导入并发布。`--content <目录>` 让启动器读取 `content.yaml` 并发现可信函数。可重复传入该参数，也可在本机的 `data/content.json` 中保存目录路径数组，配置中的相对路径从平台根目录解析。命令行显式提供的目录优先。

```sh
uv run --frozen --python 3.12 python -B -m server.cli validate "<本体包.yaml>"
```

更新可信函数后，在对应业务内容目录升实现版本，再用 `python -m server.kernel.functions.trusted_discovery "<内容目录>"` 更新登记表的代码和契约摘要。该命令使用上述项目环境，会写回业务内容目录。 [可信函数登记](server/kernel/functions/trusted_discovery.py)

## 检查

| 命令 | 覆盖内容 |
| --- | --- |
| `npm run check:fast` | Ruff、mypy、代表性 pytest 用例、前端类型检查、ESLint 和 Prettier 检查 |
| `npm run check` | 全量 pytest、上述静态检查和前端构建 |
| `npm run test:e2e` | Playwright 在两个视口运行浏览器用例。首次先执行 `npm run browsers:install`，界面改动后执行 `npm run build` |

只改一个模块时，可以先运行相关测试。例如，下面这组测试会在临时档案里核对文档公开的接口和真实响应。

```sh
uv run --frozen --python 3.12 python -B -m pytest -q tests/mcp_integration/test_documentation.py
```

提交前运行 `check:fast`。跨模块或准备合并时运行 `check`。`check` 的全量 pytest 默认分 4 组并行，组数可用 `ONTOLOGY_PYTEST_JOBS` 调整。GitHub 的 Windows runner 用 2 组，避免启动子进程的用例互相争用 CPU 而超时。浏览器测试会启动自己的后端，测试端口需要空闲。 [检查脚本](scripts/check.mjs) · [浏览器测试配置](playwright.config.ts)

## 代码与提交

从 `main` 新建分支，一个分支只做一件事。相关检查通过后提交 Pull Request，说明可观察的行为变化和验证命令。

- 不要提交运行数据。本机档案、Agent 对话记录、问答回执、调用追踪、评测答卷、截图和日志都放在仓库外。
- HTTP 和 MCP 处理协议，领域服务负责权限、校验与事务。写入本体定义、历史和审计应一起完成。预期内的领域失败用 `DomainError` 表达，保留具体错误码。后端采用 Ruff 和严格模式的 mypy。 [模块依赖测试](tests/kernel/test_package_dependencies.py)
- 前端功能放在 `web/src/areas/`，共享组件和状态放在 `kit/`、`lib/`。跨目录导入用 `@/`，界面文案集中到 `lib/text/`，布局和颜色复用已有样式变量。 [目录与功能入口](docs/源码导读.md)
- 注释说明容易在修改时破坏的约束。例如，读取截止时点取决于记录何时入库，行动重试必须沿用原幂等键。命名能表达的步骤由代码本身说明。
- 每次提交对应一项可验证的变更。接口、工具或目录发生变化时，同步更新指南和相应契约测试。需要模拟业务数据时先查看 [tests/fixtures](tests/fixtures)。
