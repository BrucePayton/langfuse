# Langfuse ACR 部署说明

本文是自建 Langfuse 使用阿里云 ACR 镜像仓库的完整部署说明，覆盖环境准备、`.env` 配置、镜像构建、首次部署、升级、验收、回滚与排障。只想看最短命令时使用 [ACR 部署与回滚速查](acr-deploy-runbook.md)。

## 1. 部署架构

| 组件 | Compose 服务 | ACR 镜像 | 宿主机端口 | 说明 |
| --- | --- | --- | --- | --- |
| Web | `langfuse-web` | `<ACR_IMAGE_ROOT>/langfuse` | `3000` | Next.js 应用，使用 `/langfuse` 子路径 |
| Worker | `langfuse-worker` | `<ACR_IMAGE_ROOT>/langfuse-worker` | `127.0.0.1:3030` | 队列消费、迁移与后台任务 |
| AI Gateway | `langfuse-ai-gateway` | `<ACR_IMAGE_ROOT>/ai-gateway` | `3031` | Rust 网关，未配置 service key 时以未配置状态启动 |
| Postgres | `postgres` | `<ACR_IMAGE_ROOT>/postgres` | 仅容器网络 | 关系数据 |
| ClickHouse | `clickhouse` | `<ACR_IMAGE_ROOT>/clickhouse-server` | 仅容器网络 | Trace / Observation 数据 |
| Redis | `redis` | `<ACR_IMAGE_ROOT>/redis` | 仅容器网络 | 队列与缓存 |
| MinIO | `minio` | `<ACR_IMAGE_ROOT>/minio` | `9090` | S3 兼容对象存储 |

- 部署文件为 `docker-compose.yml` 与 `docker-compose.acr.yml`，脚本位于 `scripts/`。
- Web 以 `/langfuse` 为基路径构建；`.env` 里的 `NEXTAUTH_URL` 只写到域名和端口，Compose 会为 Web 追加 `/langfuse/api/auth`，为 Worker 追加 `/langfuse`。
- 三个应用镜像必须使用同一个版本标签发布；基础服务各自使用 `.env` 中固定的版本标签。
- Web 容器启动时执行 Prisma / ClickHouse 迁移；Worker 依赖 Web 健康后才启动，因此迁移总是先由 Web 完成。

## 2. 前置条件

### 部署机

- Linux x86_64（或与 `ACR_IMAGE_PLATFORM` 一致的架构），建议 4 vCPU / 8 GB 内存起步，数据盘按 Trace 量预留。
- Docker Engine 24+、Compose v2 插件、`curl`；启用存储监控时另需 `python3` 与 systemd。
- 已登录 ACR：

  ```bash
  docker login crpi-xxxx.cn-shanghai.personal.cr.aliyuncs.com --username '你的 ACR 用户名'
  ```

- 仓库代码位于部署机（至少包含 `docker-compose*.yml` 与 `scripts/`），并与构建机使用同一个 commit。

### 构建机

- Docker Engine 24+，可跨平台构建 `linux/amd64` 镜像。
- 已登录 ACR，且账号对目标命名空间有推送权限。
- 干净的 `release` 工作树（存在未提交改动时脚本会告警，镜像会包含本地改动）。

### 安全要求

- `.env` 只保存在部署机，权限 `600`，不要提交到 Git。
- `NEXTAUTH_SECRET`、`SALT`、`ENCRYPTION_KEY` 已作为固定默认值写入 `docker-compose.acr.yml`，新部署无需配置；显式覆盖时必须长期保存，否则会导致会话失效、API Key 失效或已加密凭据无法解密。
- 基础服务密码用 `openssl rand -hex 24` 生成；十六进制密码可直接放进 `DATABASE_URL`，避免 URL 转义问题。
- 不使用任何示例密码（`postgres`、`clickhouse`、`myredissecret`、`miniosecret`），也不要显式把上述三项设成 `mysalt` / `salt` / `mysecret` / `secret` / 全零；`deploy-acr.sh` 会硬拦截这些值。
- 固定默认值随仓库分发，拥有仓库读权限的人即可读取。仓库一旦可能外泄，应在 `.env` 中覆盖这三项并轮换。

## 3. 配置 `.env`

在部署机仓库根目录复制模板并修改：

```bash
cp .env.prod.example .env
chmod 600 .env
```

模板里的 `NEXTAUTH_SECRET`、`SALT`、`ENCRYPTION_KEY` 是示例值。这三项已由 `docker-compose.acr.yml` 提供固定默认值，请删除或注释模板中的对应行，否则 preflight 会以“覆盖固定默认值”为由拦截。

### 3.1 ACR 镜像变量（多数可省略）

构建脚本会写出 `release.env`，包含 `ACR_IMAGE_ROOT`、`ACR_IMAGE_PLATFORM`、`ACR_LANGFUSE_TAG` 和 `ACR_LANGFUSE_WEB_TAG`。把它提交到 `release` 后，部署机拉取代码即可用 `--release-file release.env` 部署，`.env` 中不必重复这些值。

基础服务标签在 `docker-compose.acr.yml` 中已有默认值，只有 ACR 镜像使用了不同标签时才需要在 `.env` 覆盖：

| 变量 | 默认值 / 来源 |
| --- | --- |
| `ACR_IMAGE_ROOT` | 无默认值；由 `release.env` 或 `.env` 提供 |
| `ACR_IMAGE_PLATFORM` | `linux/amd64` |
| `ACR_LANGFUSE_TAG` | `--tag` > 环境变量 > `release.env` > `.env` > `latest-amd64` |
| `ACR_CLICKHOUSE_TAG` | `26.3.62.3-amd64` |
| `ACR_MINIO_TAG` | `20261109-amd64` |
| `ACR_REDIS_TAG` | `7-20261109-amd64` |
| `ACR_POSTGRES_TAG` | `17-20261109-amd64` |

不使用 release 清单时，`.env` 里写一行即可：

```dotenv
ACR_IMAGE_ROOT=crpi-xxxx.cn-shanghai.personal.cr.aliyuncs.com/your-namespace
```

### 3.2 访问地址

```dotenv
# 用户访问 Web 的协议 + 域名 + 端口，末尾不要带斜杠，也不要带 /langfuse
NEXTAUTH_URL=https://langfuse.example.com
```

`NEXTAUTH_SECRET`、`SALT`、`ENCRYPTION_KEY` 已固定在 `docker-compose.acr.yml`，无需写入 `.env`。需要为独立环境覆盖时再显式设置，并长期保存；preflight 会拒绝示例值。

### 3.3 基础服务密码（最小集）

只需设置四个独立密码；`DATABASE_URL` 与三个 S3 凭据默认从这些值派生，显式设置时仍以显式值为准：

```dotenv
POSTGRES_USER=postgres
POSTGRES_DB=postgres
POSTGRES_PASSWORD=<openssl rand -hex 24>

CLICKHOUSE_PASSWORD=<openssl rand -hex 24>
REDIS_AUTH=<openssl rand -hex 24>

MINIO_ROOT_USER=minio
MINIO_ROOT_PASSWORD=<openssl rand -hex 24>
```

- `DATABASE_URL` 默认拼为 `postgresql://<POSTGRES_USER>:<POSTGRES_PASSWORD>@postgres:5432/<POSTGRES_DB>`。密码含 `@`、`:`、`/`、`#` 等字符时，改用十六进制密码或显式设置经过百分号编码的 `DATABASE_URL`；preflight 会拦截无法自动拼接的密码。
- `LANGFUSE_S3_*_ACCESS_KEY_ID` / `LANGFUSE_S3_*_SECRET_ACCESS_KEY` 默认取 `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD`。使用外部 S3 时显式覆盖。
- 浏览器需要直接访问 MinIO 上传媒体时，显式设置对外地址：

  ```dotenv
  LANGFUSE_S3_MEDIA_UPLOAD_ENDPOINT=https://langfuse.example.com:9090
  ```

### 3.4 首次初始化的管理员

首次启动时可用以下变量自动创建组织、项目与管理员；已有数据后这些变量不会覆盖现有账号：

```dotenv
LANGFUSE_INIT_ORG_ID=default
LANGFUSE_INIT_ORG_NAME=Langfuse
LANGFUSE_INIT_PROJECT_ID=default
LANGFUSE_INIT_PROJECT_NAME=Default
LANGFUSE_INIT_USER_EMAIL=admin@example.com
LANGFUSE_INIT_USER_NAME=Admin
LANGFUSE_INIT_USER_PASSWORD=<强密码>
```

创建完成后建议从 `.env` 删除初始化密码，再重新部署。

### 3.5 可选能力

```dotenv
# 邮件验证 / 邀请 / 密码重置；不配置时部署脚本只告警
EMAIL_FROM_ADDRESS=langfuse@example.com
SMTP_CONNECTION_URL=smtps://user:password@smtp.example.com:465

# AI Gateway（Web 与 Gateway 使用同一个 key）
LANGFUSE_AI_GATEWAY_SERVICE_KEY=<openssl rand -hex 32>
LANGFUSE_AI_GATEWAY_PUBLIC_URL=https://langfuse.example.com:3031

# 只读运维巡检台（二选一）
LANGFUSE_STORAGE_MONITOR_PROJECT_ID=<专用运维项目 ID>
LANGFUSE_INSPECT_TOKEN=<至少 16 位随机口令>
```

- AI Gateway 未配置 `LANGFUSE_AI_GATEWAY_SERVICE_KEY` 时容器仍会启动，但推理返回 503。
- 存储监控安装需要 root 或 sudo；非 systemd 宿主机上 `deploy-acr.sh` 会跳过并提示。

## 4. 构建并推送镜像

在与 `release` 一致的构建机上执行：

```bash
git status                  # 确认工作树干净
./scripts/build-acr.sh --push
```

脚本会：

1. 读取 `ACR_IMAGE_ROOT`（也可显式 export）。
2. 用当前 commit 生成标签 `4-<9 位 short sha>-amd64`，同时打 `latest-amd64`。
3. 构建并推送 `langfuse`、`langfuse-worker`、`ai-gateway` 三个 amd64 镜像；Web 构建参数包含 `NEXT_PUBLIC_BASE_PATH=/langfuse`。
4. 输出 `GIT_COMMIT`、`ACR_LANGFUSE_TAG` 与三个镜像的 digest。
5. 写出部署清单 `release.env`（默认 `./release.env`；`--release-file <path>` 改路径，`--no-release-file` 关闭），包含 ACR 地址、平台、应用标签和 digest 注释。

把 `release.env` 和代码一起提交到 `release` 分支；部署机 `git pull` 后就得到该发布清单。`release.env` 仍在 `.dockerignore` 中，不会进入镜像构建上下文。清单提交会让 HEAD 再前进一个提交，镜像标签仍指向构建时的 commit，部署以清单中的标签为准。不要覆盖或复用已发布的版本标签；每次发布用新 commit 生成新标签。

可选参数：`--tag <tag>` 自定义标签、`--no-latest` 不推送 `latest-amd64`、`--platform <platform>` 指定架构、`--release-file <path>` / `--no-release-file` 控制部署清单。

## 5. 首次部署

在部署机仓库根目录执行：

```bash
# release.env 由构建机生成并提交到 release 分支
# 已有数据时必须先备份；首次部署可跳过
./scripts/backup-acr.sh --release-file release.env

./scripts/deploy-acr.sh --release-file release.env
```

没有 `release.env` 时也可以直接指定标签：`./scripts/deploy-acr.sh --tag 4-<short-sha>-amd64`。

`deploy-acr.sh` 会依次：

1. 运行 preflight，检查 `.env` 权限、`ACR_IMAGE_ROOT`、默认/占位密钥、`NEXTAUTH_URL` 尾斜杠与 `DATABASE_URL` 拼接条件，并对未配置的邮件参数告警。
2. 解析版本标签：`--tag` > 环境变量 `ACR_LANGFUSE_TAG` > `release.env` > `.env` > `latest-amd64`。
3. 打印本次将使用的全部镜像。
4. 先拉取三个应用镜像；全部成功后才更新容器，基础镜像缺失时才拉取。
5. `docker compose up -d --wait` 等待容器健康。
6. 打印三个应用容器的镜像与 Image ID。
7. 校验 Web 与 Worker 健康端点。
8. 在 Linux + systemd 宿主机上安装或更新存储监控定时器。

如果第 4 步失败，当前运行版本不会被替换；如果第 5 步之后失败，脚本会以非零退出并提示查看日志。

## 6. 验收

```bash
curl -fsS 'http://127.0.0.1:3000/langfuse/api/public/health?failIfDatabaseUnavailable=true'
curl -fsS 'http://127.0.0.1:3030/api/health'
```

| 检查项 | 预期 |
| --- | --- |
| Web 健康端点 | HTTP 200，`status` 为 `OK` |
| Worker 健康端点 | HTTP 200，`status` 为 `ok`；检查 Postgres 与 Redis 连通性 |
| 容器状态 | `docker compose ps` 中 Web / Worker 为 `healthy` |
| 页面 | 浏览器打开 `https://<域名>/langfuse`，可登录并创建工作区 |
| 镜像凭证 | 记录第 5 步输出的三个 Image ID 与标签 |
| 日志 | `docker compose logs --tail 100 langfuse-web langfuse-worker` 无启动错误 |
| 存储监控（可选） | `systemctl status langfuse-storage-monitor.timer` |

首次登录后按需创建项目与 API Key；MCP 与巡检台的配置见 [MCP 与 Inspect 运维配置](mcp-acr.md)。

## 7. 日常升级

1. 在构建机把 `release` 更新到目标 commit，执行 `./scripts/build-acr.sh --push`，生成新的 `release.env`。
2. 把 `release.env` 提交并推送后，在部署机 `git pull`，备份数据：`./scripts/backup-acr.sh --release-file release.env`（或部署时加 `--backup`）。
3. 固定版本部署：`./scripts/deploy-acr.sh --release-file release.env`。
4. 按第 6 节验收，并保存新的 Image ID。

升级前确认新版本没有破坏性数据迁移；若有，按第 8.2 节的恢复流程准备回滚。

## 8. 回滚

### 8.1 无破坏性迁移

直接用上一个版本标签重新部署：

```bash
./scripts/deploy-acr.sh --tag 4-<previous-sha>-amd64
# 或使用归档的上一版发布清单
./scripts/deploy-acr.sh --release-file <previous-release.env>
```

### 8.2 迁移失败或需要恢复数据

先停应用容器，避免恢复期间继续写入：

```bash
compose=(docker compose --env-file .env -f docker-compose.yml -f docker-compose.acr.yml)
"${compose[@]}" stop langfuse-web langfuse-worker langfuse-ai-gateway
```

恢复 Postgres（容器内读取 `POSTGRES_USER` / `POSTGRES_DB`）：

```bash
"${compose[@]}" exec -T postgres sh -c \
  'pg_restore --clean --if-exists --no-owner --no-privileges -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
  < "<backup-dir>/postgres.dump"
```

`--clean` 会删除目标库已有对象，执行前确认 `<backup-dir>` 指向要回退的备份。

需要时恢复 ClickHouse / MinIO 数据卷（先停容器，清空卷内容后解包；`<backup-dir>` 用绝对路径）：

```bash
"${compose[@]}" stop clickhouse minio
project="$("${compose[@]}" config --format json | python3 -c 'import json, sys; print(json.load(sys.stdin)["name"])')"

docker run --rm \
  -v "${project}_langfuse_clickhouse_data:/target" \
  -v "<backup-dir>:/backup:ro" \
  alpine:3.20 \
  sh -c 'find /target -mindepth 1 -maxdepth 1 -exec rm -rf {} + && tar xzf /backup/clickhouse-data.tar.gz -C /target'

docker run --rm \
  -v "${project}_langfuse_minio_data:/target" \
  -v "<backup-dir>:/backup:ro" \
  alpine:3.20 \
  sh -c 'find /target -mindepth 1 -maxdepth 1 -exec rm -rf {} + && tar xzf /backup/minio-data.tar.gz -C /target'

"${compose[@]}" start clickhouse minio
```

最后部署上一版本标签，脚本会重建容器并重新验收：

```bash
./scripts/deploy-acr.sh --tag 4-<previous-sha>-amd64
```

## 9. 故障排查

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| preflight 报 `... still uses the ... placeholder` | `.env` 仍是示例密钥 | 用 `openssl rand -hex 32` 替换对应变量 |
| preflight 报 `ACR_IMAGE_ROOT is not set` | 未传 `release.env`，`.env` 也没配置 ACR 地址 | 加 `--release-file release.env`，或在 `.env` 写入命名空间地址 |
| preflight 报 `release manifest ... not found` | `--release-file` 路径不对 | 检查文件是否已复制到部署机 |
| preflight 报 `POSTGRES_PASSWORD contains characters ...` | 密码无法直接拼进 `DATABASE_URL` | 改用十六进制密码，或显式设置百分号编码的 `DATABASE_URL` |
| 部署后发现版本不对 | `--tag` / 环境变量 / `release.env` / `.env` 的标签优先级被混用 | 查看脚本打印的 `Deploying ... tag` 与 `config --images`，只用一种来源 |
| `pull access denied` / `manifest unknown` | 未登录、无拉取权限或标签不存在 | 重新 `docker login`；核对 ACR 中的标签 |
| Web 一直 `starting` / unhealthy | 显式 `DATABASE_URL` 与密码不一致、迁移失败、端口被占用 | `docker compose logs langfuse-web`；核对 `DATABASE_URL`；`lsof -i :3000` |
| Worker unhealthy | Postgres / Redis 连接失败、原生模块加载失败 | `docker compose logs langfuse-worker`；核对 `REDIS_AUTH`、`DATABASE_URL` |
| 登录后跳转异常或 502 | `NEXTAUTH_URL` 带尾斜杠、包含 `/langfuse`，或反向代理未传 Host / X-Forwarded-* | 修正 `NEXTAUTH_URL`，检查代理配置 |
| 媒体上传失败 | `LANGFUSE_S3_MEDIA_UPLOAD_ENDPOINT` 浏览器不可达 | 改为浏览器可访问的 MinIO 地址与端口 |
| 磁盘增长过快 | 备份堆积、日志未轮转 | 日志已限制 `50m × 5`；清理旧备份；检查存储监控告警 |
| Worker 日志出现队列卡住 | Redis 不可用或队列消费停滞 | 检查 Redis；必要时重启 Worker |

排查常用命令：

```bash
docker compose --env-file .env -f docker-compose.yml -f docker-compose.acr.yml ps
docker compose --env-file .env -f docker-compose.yml -f docker-compose.acr.yml logs --tail 200 langfuse-web langfuse-worker
docker compose --env-file .env -f docker-compose.yml -f docker-compose.acr.yml config --images
```

## 10. 运维约束

- **保留数据卷**：不要执行 `docker compose down -v`，也不要手动删除 `langfuse_*` 数据卷；升级与回滚只重建应用容器。
- **项目名一致**：始终在同一个仓库目录、用同一套 compose 文件与 `.env` 部署，保证 Compose 项目名和数据卷不变。
- **备份保留**：`./backups/` 只在本机保留最近若干份，并定期复制到异地存储；备份含数据库明文，按敏感数据管理。
- **标签不可变**：生产环境固定使用 `4-<sha>-amd64`，`latest-amd64` 仅作便利别名；不要覆盖已发布标签。
- **发布清单归档**：`release.env` 提交到 `release` 分支，随版本可回溯；回滚时 checkout 对应提交的清单，保证镜像、平台与标签可复现。
- **固定密钥**：`NEXTAUTH_SECRET`、`SALT`、`ENCRYPTION_KEY` 的默认值在 `docker-compose.acr.yml` 中，随仓库分发；仓库访问权限等同密钥访问权限，对外暴露仓库前应在 `.env` 覆盖并轮换。
- **日志轮转**：`docker-compose.acr.yml` 为全部服务启用 json-file `max-size=50m`、`max-file=5`。
- **权限**：`.env` 保持 `600`；部署用户需在 `docker` 组内，存储监控安装需要 root 或 sudo。
- **升级窗口**：迁移在 Web 启动时执行，无法自动回退；升级前必须备份，破坏性迁移需安排停机窗口。

## 11. 相关文档

- [ACR 部署与回滚速查](acr-deploy-runbook.md)
- [README：从阿里云 ACR 拉取镜像并部署](../README.cn.md#从阿里云-acr-拉取镜像并部署)
- [MCP 与 Inspect 运维配置](mcp-acr.md)
