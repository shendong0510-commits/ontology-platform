# 部署与可选组件

| 目录 | 用途 |
| --- | --- |
| [local/](local/compose.yaml) | `core` 本机平台库、`auth` 本机身份服务、`lake` 本机数据湖、`logic` [离线函数执行器](../apps/executor/README.md) |
| `production/` | 企业内网部署模板预留目录 |

环境初始化负责准备平台运行所需的基础组件，业务表与本体定义按需另行创建。配置模板通过文件路径引用部署方提供的口令。

## 本机平台库

按照 [本机启动](../README.md#本机启动) 初始化平台库。仓库根目录缺少 `.env` 时，`scripts/core.py` 会从 `.env.example` 复制一份。`local/.secrets/` 目录保存实例、迁移、服务和只读投影各自的独立密码文件，与数据库卷配对使用。重复执行会保留现有文件，已有数据库卷会跳过 [init.sql](local/init.sql)。遗失密码文件时，先找回备份或由实例管理员轮换密码。

宿主机通过 `127.0.0.1:55432` 访问容器。停止服务并保留数据可执行以下命令，WSL 环境在对应发行版内执行。

```sh
docker compose -f deploy/local/compose.yaml --profile core stop
```

本机工作台使用 `core` 与前后端进程运行。浏览器打开 [http://127.0.0.1:5173/](http://127.0.0.1:5173/) 会自动建立会话，所有浏览器共用 [本机直接进入工作台](../README.md#本机直接进入工作台) 所述的开发身份，本机其他进程也可以复用该身份。默认监听单人本机回环地址，对外开放或多人使用时请接入下述身份服务。

## 本机身份服务

当业务应用通过 REST 或 Agent 通过 MCP 携带外部令牌访问平台时，先启动 `core`，再从仓库根目录运行以下命令启用本机身份服务。Docker 运行在 WSL 内时，在命令末尾追加 `--wsl 发行版名`。

```sh
uv run --project apps/server --python 3.15.3 --locked python scripts/auth.py
```

与平台联调时，在根目录 `.env` 中按 [.env.example](../.env.example) 启用身份服务相关配置并重启后端。平台依据签发方和 `sub` 匹配已绑定的在用成员，并分别核对应用开放范围与成员权限。

`auth` 服务使用 Keycloak，内存上限 768 MiB，监听 `127.0.0.1:58080`，容器在管理端口 9000 自检。签发方地址为 `http://127.0.0.1:58080/realms/ontology-local`，在其下的 `/.well-known/openid-configuration` 可发现授权、换码和公钥端点。这些 HTTP 地址供本机开发使用。

| 机密客户端 | 授权回调地址 | 可请求范围 | 访问令牌的平台受众 |
| --- | --- | --- | --- |
| Agent `op-agent` | `http://127.0.0.1:58081/callback` | `openid`，按需加 `platform:read`、`platform:submit` | `http://127.0.0.1:8000/mcp` |
| 业务应用 `op-app` | `http://127.0.0.1:58082/callback` | `openid`，按需加 `platform:read`、`platform:submit` | `http://127.0.0.1:8000/api/v1` |

- 两个客户端各自保存独立密钥，采用授权码流程与 PKCE S256。联调登录收到回跳后直接换取授权码，无需监听回调端口，隐式授权、服务账号与密码直连处于关闭状态。
- 访问令牌有效期 5 分钟，载荷为 `typ=Bearer`，`azp` 为客户端编号。只读访问申请 `platform:read`，需要提交行动时同时申请两项范围。平台接口校验访问令牌，ID Token（`typ=ID`）受众是客户端编号，用于客户端识别用户身份。
- [开发 realm](local/ontology-local-realm.json) 预置三个联调账号。`dev-admin` 的 `sub` 与本机工作台默认身份一致，`dev-a` 与 `dev-b` 需要管理员在平台中新增成员、绑定外部身份并按需授予分组角色。
- [初始化脚本](../scripts/auth.py) 在已有 PostgreSQL 实例中为 `op_keycloak` 单独建库 `keycloak`，无需重跑 `init.sql`。密码和客户端密钥按账号或客户端编号分文件保存在 `local/.secrets/`，重复执行会保留原有账号、凭据与数据卷。Keycloak 启动时会跳过已存在的 realm，修改模板后需要重建或手动同步配置，凭据遗失时先找回原文件。
- 单独停止身份服务可执行以下命令，本机工作台仍可继续使用。

```sh
docker compose -f deploy/local/compose.yaml --profile auth stop keycloak
```

## 本机数据湖

需要连接本机 Iceberg 湖表或演练入厂物流样例数据时，先启动 `core`，再从仓库根目录运行以下命令。Docker 在 WSL 内时追加 `--wsl 发行版名`。

```sh
uv run --project apps/server --python 3.15.3 --locked python scripts/lake.py
```

- 启动前在运行 Docker 的 WSL2 发行版中执行 `sysctl vm.max_map_count` 检查映射上限，Doris 建议设为 2000000。若 BE 因映射数不足启动失败，由管理员在对应环境执行 `sudo sysctl -w vm.max_map_count=2000000`，需要重启后保留时写入 sysctl 配置。
- [初始化脚本](../scripts/lake.py) 核对已有 PostgreSQL 实例，建立独立的 `op_lakekeeper` 角色和 `lakekeeper` 库，并在 SeaweedFS 的 S3 网关创建桶 `ontology-lake`。完成写入和删除探测后，脚本依次执行目录迁移、首次初始化并创建仓库 `ontology`（采用 S3 兼容模式、路径寻址与 Iceberg 表格式），首次初始化时确认 Lakekeeper 开源许可。
- 目录服务和对象网关在容器网络内部通信。Doris FE 就绪且 BE 注册上线后，脚本自动配置 `lake` REST Catalog 并执行 `SHOW DATABASES FROM lake`。Doris 单节点镜像按 IP 登记成员，本机开发网络默认使用 `172.29.46.0/24`。如与已有 Docker 网段冲突，在运行 Compose 的环境中指定 `OP_LAKE_PREFIX`（默认 `172.29.46`，改成未占用网段的前三段），使用 WSL 时将该变量传入对应发行版。
- 宿主机通过 `127.0.0.1:59030` 访问 Doris。平台查询服务使用只读账号 `op_reader`（口令位于 `local/.secrets/lake-reader`），可读 `lake` 目录与下述行动投影视图。样例建表与湖表写入使用账号 `op_writer`（口令位于 `local/.secrets/lake-writer`），该账号拥有 `lake.*.*` 权限，与平台只读账号分开保管。首次搭建前若仓库根目录已有 `.env`，按 [.env.example](../.env.example) 补齐 `OP_DORIS_*` 配置。
- 本地读取连接池默认设置 `OP_DORIS_PARALLEL_PIPELINE_TASK_NUM=1`，控制单节点并发查询的内存占用，连接池可同时处理多个请求。设为 `0` 时由 Doris 自动决定并行度，该配置作用于新建读取会话，更换硬件规格后可重新评估。

### 在湖表中联合读取行动值

在平台库完成数据库迁移后运行 `scripts/lake.py`。脚本会下载 [锁定的驱动](local/postgresql-jdbc.sha256) 对应的 pgJDBC 驱动，校验 SHA-256 后放入 `local/.drivers/` 并以只读方式挂载给 FE 与 BE。本地已有缓存时走离线校验，离线环境可提前把同名驱动放入该目录。旧环境若需加入本机湖网络，重新运行 `scripts/core.py` 即可接入网络并保留数据卷。

脚本随后配置 PostgreSQL JDBC Catalog `platform_pg`。PostgreSQL 账号 `op_doris` 具备 `action_data.created_object_v` 与 `action_data.property_edit_v` 两张视图的只读权限。两张视图就绪后向 `op_reader` 授予查询权限，迁移前可正常查询 Iceberg 表，迁移完成后重跑 `scripts/lake.py` 即可启用联查。已固定读取清单的查询按提交序号上限返回一致结果。

排查湖表查询 SQL 时，可在 FE 容器的 `/opt/apache-doris/fe/log/fe.audit.log` 中按 `trace_id=<追踪号>` 检索。重复运行 `scripts/lake.py` 会保留现有账号、口令、桶、仓库与数据卷，密钥文件与数据卷配套保存。单独停止数据湖服务可执行以下命令。

```sh
docker compose -f deploy/local/compose.yaml --profile lake stop doris-be doris-fe lakekeeper seaweedfs
```
