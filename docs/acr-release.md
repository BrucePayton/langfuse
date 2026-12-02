# 私人 ACR 自动发布和部署

GitHub Actions 在原生 amd64 runner 上从同一个提交构建 Web、Worker 和 AI Gateway。发布脚本验证七个镜像的架构，在独立的 Compose 项目中运行健康检查，然后更新 ACR 上的 `langfuse-deploy:stable`。发布包包含两份 Compose 文件、Git 提交和七个不可变镜像 digest。部署机通过 ACR 获取发布包，无需访问 GitHub。

## GitHub Actions 设置

在 fork 的 **Settings → Secrets and variables → Actions → Variables** 设置仓库变量 `ACR_IMAGE_ROOT` 为 `<registry>/<namespace>`。在 **Settings → Environments → acr-release** 添加 `ACR_USERNAME` 和 `ACR_PASSWORD` secrets，并将环境限制为 `main` 和 `acr-v*` 发布标签。凭据需要推送 `langfuse`、`langfuse-worker`、`ai-gateway` 和 `langfuse-deploy` 的权限。需要时在 ACR 创建发布包仓库。

发布时对 `main` 上已验证的提交打 `acr-v*` 标签，或在 GitHub Actions 中手动运行 **Publish Langfuse to private ACR**。四个基础服务的镜像 digest 固定在 [infrastructure.json](../scripts/acr-deploy/infrastructure.json)，独立于应用版本更新。升级基础服务前，先验证兼容性并安排数据备份。

首次发布也可以用已有镜像。在干净的 Git 工作区、已登录 ACR 且能够运行 amd64 容器的构建机上执行以下命令。首版复用已有的 Worker 和 Gateway，后续由 workflow 统一构建三个应用镜像。

```bash
python3 scripts/acr-deploy/publish.py \
  --image-root '<registry>/<namespace>' \
  --app-tag 4-20261109-amd64 --web-tag 4-20261109-amd64-langfuse
```

## 首次安装部署机更新器

部署机需要 Python 3.9+、Docker Compose v2、curl 和 systemd。先给运行 timer 的系统用户登录 ACR，使用拉取凭据。保留项目目录原来的 `.env`、Compose 项目名以及数据卷。当前部署的项目名可通过 `docker compose ls` 核对。若与 `langfuse` 不同，在配置文件中指定 `COMPOSE_PROJECT_NAME`。

以下命令从 ACR 取安装文件。部署包容器仅用于复制文件。

```bash
(
  set -euo pipefail
  image_root='<registry>/<namespace>'
  bundle="$image_root/langfuse-deploy:stable"
  scratch="$(mktemp -d)"
  docker pull --platform linux/amd64 "$bundle"
  container="$(docker create --platform linux/amd64 --network none "$bundle" /export-only)"
  trap 'docker rm "$container" >/dev/null; rm -r -- "$scratch"' EXIT
  docker cp "$container:/release/." "$scratch/"
  install -m 0755 "$scratch/update.py" /usr/local/sbin/langfuse-acr-update
  install -m 0644 "$scratch/"*.service "$scratch/"*.timer /etc/systemd/system/
  if [ ! -f /etc/langfuse-acr-deploy.conf ]; then
    printf 'ACR_IMAGE_ROOT=%s\nCOMPOSE_PROJECT_NAME=langfuse\n' "$image_root" \
      > /etc/langfuse-acr-deploy.conf
  fi
  systemctl daemon-reload
  /usr/local/sbin/langfuse-acr-update --image-root "$image_root" --prepare
)
```

`--prepare` 验证 Compose 配置并预拉取镜像。首次正式更新运行 `systemctl start langfuse-acr-update.service`。检查 `journalctl -u langfuse-acr-update.service`、数据卷及 `/var/lib/langfuse-acr/state.json`，确认成功后运行 `systemctl enable --now langfuse-acr-update.timer`。

每次部署检查本机端口 3000。若从部署机能直接访问公开 HTTPS 健康端点，可在 `/etc/langfuse-acr-deploy.conf` 设置 `ACR_PUBLIC_HEALTH_URL=https://<public-host>/langfuse/api/public/health`，将它作为第二道检查。若入口要求额外登录，使用有权限的外部探测器监控入口。更新失败时，systemd 会记录 `daemon.err` 事件。已有监控可订阅 `langfuse-acr-update` 日志标签。

## 故障恢复

更新开始前会记录待验证版本。启动失败、健康检查失败或进程中断后，定时器暂停应用新版本，避免重复重启或在部分迁移后继续升级。排除故障后，用 `--retry --image-root '<registry>/<namespace>'` 手动重试。

状态文件保留当前及上一成功发布包的完整引用。仅在确认旧程序兼容当前数据库结构后，停止 timer 并运行 `langfuse-acr-update --image-root '<registry>/<namespace>' --retry --release-digest sha256:<digest>`。回滚确认后，先处理 ACR 的 `stable` 指向，再恢复 timer。
