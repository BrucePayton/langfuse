# ACR 部署与回滚速查

本文给出部署机上的最短操作链路：构建发布 → 备份 → 固定版本部署 → 验收 → 回滚。完整的环境准备、`.env` 配置与排障说明见 [ACR 部署说明](acr-deploy-guide.md)；首次配置、`/langfuse` 访问路径与宿主机存储监控另见 [README.cn.md](../README.cn.md#从阿里云-acr-拉取镜像并部署)。

以下命令均在仓库根目录执行。

## 前置条件

- 部署机已安装 Docker 与 Compose v2，并已登录 ACR：

  ```bash
  docker login crpi-xxxx.cn-shanghai.personal.cr.aliyuncs.com --username '你的 ACR 用户名'
  ```

- 仓库根目录存在 `.env`（参考 `.env.prod.example`），权限设为 `600`：`chmod 600 .env`。
- `.env` 主要填写 `NEXTAUTH_URL` 和四个基础服务密码（`NEXTAUTH_SECRET` / `SALT` / `ENCRYPTION_KEY` 已固定在 compose 中）；基础镜像标签有默认值，`ACR_IMAGE_ROOT` 与三个应用标签由构建生成的 `release.env` 提供。
- `langfuse`、`langfuse-worker`、`ai-gateway` 三个应用镜像使用同一个版本标签发布。

## 1. 构建并推送

在与 `release` 一致的工作树中执行：

```bash
./scripts/build-acr.sh --push
```

记录输出末尾的 `ACR_LANGFUSE_TAG`（形如 `4-<short-sha>-amd64`）和三个镜像的 `RepoDigest`。构建同时写出 `release.env`（ACR 地址、平台、应用标签与 digest），把它提交到 `release` 分支；部署机 `git pull` 后即可使用。构建出的 Web 镜像已带 `NEXT_PUBLIC_BASE_PATH=/langfuse`。

## 2. 部署前备份数据

```bash
# 使用 release 清单时
./scripts/backup-acr.sh --release-file release.env
# 或直接使用 .env 中的 ACR 配置
./scripts/backup-acr.sh
```

默认写入 `./backups/langfuse-<UTC 时间>/`（使用其他 env 文件时追加 `--env-file <path>`）：

- `postgres.dump`：Postgres 逻辑备份（`pg_dump --format=custom`）
- `clickhouse-data.tar.gz`、`minio-data.tar.gz`：ClickHouse / MinIO 数据卷归档
- `manifest.txt`：时间戳、项目名、运行中镜像与校验和

只把基础镜像推送或固定到 ACR 不会备份数据卷，改动版本前都要执行本步骤。

## 3. 固定版本部署

```bash
git pull
./scripts/deploy-acr.sh --release-file release.env
# 没有 release.env 时
./scripts/deploy-acr.sh --tag 4-<short-sha>-amd64
```

脚本依次执行：

1. preflight：检查 `.env` 权限、`ACR_IMAGE_ROOT`、默认密钥与占位密码（`mysalt`、`mysecret`、全零 `ENCRYPTION_KEY`、`postgres`、`clickhouse`、`myredissecret`、`miniosecret`）、`NEXTAUTH_URL` 尾斜杠与 `DATABASE_URL` 拼接条件；`EMAIL_FROM_ADDRESS` / `SMTP_CONNECTION_URL` 未配置时只告警。
2. 拉取三个应用镜像，全部成功后才更新容器；基础镜像缺失时才拉取。
3. `docker compose up --wait` 等待容器健康检查。
4. 打印三个应用容器的镜像与 Image ID，作为回滚凭证。
5. 同时校验 Web 与 Worker 健康端点。

可选参数：

- `--release-file <path>`：使用构建生成的发布清单。
- `--backup`：部署前自动执行第 2 步，并把同一份 `release.env` 传给备份脚本。
- `--env-file <path>`：使用其他 env 文件。
- 不传 `--tag` 时，标签按“环境变量 `ACR_LANGFUSE_TAG` → `release.env` → `.env` → `latest-amd64`”解析，不再强制覆盖 `.env` 中固定的版本。

## 4. 验收

```bash
curl -fsS 'http://127.0.0.1:3000/langfuse/api/public/health?failIfDatabaseUnavailable=true'
curl -fsS 'http://127.0.0.1:3030/api/health'
```

浏览器访问 `http://<部署机地址>:3000/langfuse`。记录第 3 步输出的三个 `Image ID`，回滚时用于确认容器确实回到旧镜像。

## 5. 回滚

### 5.1 无破坏性迁移

直接用上一个版本标签重新部署：

```bash
./scripts/deploy-acr.sh --tag 4-<previous-sha>-amd64
# 或使用归档的上一版发布清单
./scripts/deploy-acr.sh --release-file <previous-release.env>
```

### 5.2 迁移失败或需要恢复数据

先停应用容器，避免恢复期间继续写入（本节的 `compose` 变量在下方定义，命令需在同一个 shell 中执行）：

```bash
compose=(docker compose --env-file .env -f docker-compose.yml -f docker-compose.acr.yml)
"${compose[@]}" stop langfuse-web langfuse-worker langfuse-ai-gateway
```

恢复 Postgres（容器内读取 `POSTGRES_USER` / `POSTGRES_DB`，与部署配置一致）：

```bash
"${compose[@]}" exec -T postgres sh -c \
  'pg_restore --clean --if-exists --no-owner --no-privileges -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
  < "<backup-dir>/postgres.dump"
```

`--clean` 会删除目标库中已有的对象，执行前先确认 `<backup-dir>` 指向要回退的那次备份。

需要时再恢复 ClickHouse / MinIO 数据卷（先停容器，清空卷内容后解包）。`<backup-dir>` 用 `backup-acr.sh` 输出的绝对路径：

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

最后部署上一版本标签，脚本会重建容器并重新执行验收：

```bash
./scripts/deploy-acr.sh --tag 4-<previous-sha>-amd64
```
