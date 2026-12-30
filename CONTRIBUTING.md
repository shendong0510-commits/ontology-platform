# 参与贡献

欢迎通过问题反馈、文档改进或 Pull Request 参与 Ontology Platform。日常使用问题、缺陷报告与功能建议可直接提交至 [GitHub Issues](https://github.com/shendong0510-commits/ontology-platform/issues)。

## 提交流程

- 修复明确缺陷、错别字或小范围改动可直接提交 Pull Request，在说明中写清改动影响与本机验证结果。
- 涉及模块结构、API 或 MCP 契约调整的改动，建议先开 Issue 对齐方案再动手。
- 提交代码前请检查工作区，将本机 `.env`、密码文件、数据库卷、运行日志与私有业务数据保留在仓库之外。

## 本地验证方法

提交代码前，按改动涉及的范围从仓库根目录运行以下验证命令。

### 后端静态检查

准备 uv 与 Python 3.15.3。

```sh
uv run --directory apps/server --locked ruff check src migrations
uv run --directory apps/server --locked mypy
```

### 前端类型检查、代码规范与构建

准备 Node 24 并完成 `npm --prefix apps/web ci`。

```sh
npm --prefix apps/web run typecheck
npm --prefix apps/web run lint
npm --prefix apps/web run build
```

### 接口契约与启动核验

- 修改 `contracts/mcp/`、`contracts/rest/openapi.yaml` 或 `contracts/schemas/` 下的源契约后，运行以下命令检验打包一致性（需要按源契约重新生成 `contracts/mcp/dist/` 时在末尾追加 `--generate`）。

```sh
uv run --project apps/server --locked python scripts/pack_mcp.py
```

- 改动涉及服务启动、数据库迁移或前端工作台时，按 [本机启动](README.md#本机启动) 启动底座与前后端进程，确认 [http://127.0.0.1:8000/api/v1/health/ready](http://127.0.0.1:8000/api/v1/health/ready) 就绪且 [http://127.0.0.1:5173](http://127.0.0.1:5173) 页面正常打开。

## 许可

向本仓库提交的贡献按现有 MIT 许可对外发布，详见 [LICENSE](LICENSE)。涉及安全问题时请先阅读 [SECURITY.md](SECURITY.md)。
