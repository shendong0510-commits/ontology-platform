# 函数执行器

平台负责审批、授权、取数、输出复核和回执。执行器中的程序只依赖固定镜像、Linux 内核和 Python 标准库，不连接数据库，也不使用平台身份，用于隔离运行已登记的 Python 函数制品。

## 启用步骤

1. 准备受信的本机运行环境。Docker 需支持 cgroup v2、只读挂载、内存与进程数限制。子进程需能加载镜像内的 libseccomp，宿主机内核需支持 Landlock ABI 3 及以上。不要向容器传入平台环境变量、凭据或管理套接字。
2. 准备独立登记库目录。平台进程通过 `OP_FUNCTION_ARTIFACT_DIR` 写入按摘要命名的清单和 ZIP 文件，运行 Compose 的终端需将同名变量指向同一目录的绝对路径。使用 WSL 时，容器侧填写对应的 Linux 挂载路径。登记库须与函数包来源目录分开。
3. 在仓库根目录执行以下命令启动执行器与本地转发服务。监管进程会先核对资源限额并试运行受限子进程，通过后再创建 Unix 套接字。转发服务只在本机回环端口接收平台请求，不要暴露给远程客户端，也不要加入业务网络。

```sh
docker compose -f deploy/local/compose.yaml --profile logic up -d --wait executor executor-relay
```

4. 为平台服务配置 `OP_EXECUTOR_ADDRESS=127.0.0.1:7071` 并重启服务。如需更换端口，同步修改 Compose 中的 `OP_EXECUTOR_PORT`。未配置转发或登记库时，平台只启用表达式求值。执行器离线时，Python 函数调用会返回依赖不可用，平台进程始终不会直接导入函数制品。

## 更新与停止

更新镜像或脚本后需重新创建两项服务，待健康检查通过后再恢复使用。停止服务可执行以下命令。

```sh
docker compose -f deploy/local/compose.yaml --profile logic stop executor-relay executor
```
