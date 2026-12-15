# 私人 ACR 部署的 MCP 与 Inspect 运维配置

部署 [带 `/langfuse` 前缀的 Web 镜像](../README.cn.md#从阿里云-acr-拉取镜像并部署) 后，Langfuse 在 Web 的 3000 端口提供项目级 MCP 工具（Streamable HTTP，路径 `/langfuse/api/public/mcp`，发现文档 `/langfuse/.well-known/mcp.json`）以及面向自托管运维排障的只读巡检台 `/langfuse/inspect`。客户端跨网络访问时，使用反向代理提供的 HTTPS 地址，并保留 `/langfuse` 路径、`Host` 和 `Authorization` 请求头。

## 项目 API 密钥

在 Langfuse 打开目标项目，进入 **Settings → API Keys** 创建一对项目 API 密钥。将 `pk-lf-…:sk-lf-…` 按原样拼接后做 Base64 编码，作为 `Authorization: Basic <base64>` 的值。项目密钥可访问该项目，并可能调用写入工具。验证连接时可以先使用只读的 `listPrompts` 工具。

## 配置 Codex

在 `~/.codex/config.toml` 加入以下内容，并将 URL 换成客户端可访问的地址。[Codex 的 MCP 配置](https://learn.chatgpt.com/docs/extend/mcp#streamable-http-servers)

```toml
[mcp_servers.langfuse]
url = "https://langfuse.example.com/langfuse/api/public/mcp"
env_http_headers = { Authorization = "LANGFUSE_MCP_AUTHORIZATION" }
```

在启动 Codex 的 shell 中设定请求头。以下命令适用于 Bash，通过交互输入密钥。

```bash
read -r -p 'Langfuse public key: ' LANGFUSE_PUBLIC_KEY
read -r -s -p 'Langfuse secret key: ' LANGFUSE_SECRET_KEY
printf '\n'
export LANGFUSE_MCP_AUTHORIZATION="Basic $(printf '%s:%s' "$LANGFUSE_PUBLIC_KEY" "$LANGFUSE_SECRET_KEY" | base64 | tr -d '\r\n')"
unset LANGFUSE_PUBLIC_KEY LANGFUSE_SECRET_KEY
codex
```

在 Codex 中运行 `/mcp` 查看连接，然后请它调用 `listPrompts` 列出当前项目的提示词。

## 诊断失败或慢问答

请 Agent 调用 `diagnoseTrace`，传入测试项目中的 Trace ID 和包含这次问答的起止时间。两个时间必须为带时区的 ISO 8601 时间戳。`fromStartTime` 包含起点，`toStartTime` 排除终点，跨度最长为 14 天。以下是 `tools/call` 的 JSON 请求体，使用前请替换样例 Trace ID 和时间。

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "tools/call",
  "params": {
    "name": "diagnoseTrace",
    "arguments": {
      "traceId": "0123456789abcdef0123456789abcdef",
      "fromStartTime": "2026-12-02T09:00:00+08:00",
      "toStartTime": "2026-12-02T09:15:00+08:00"
    }
  }
}
```

工具在项目密钥所属的项目内汇总最多 100 条 Observation，**不返回任何原始输入、输出或错误原文**：

- **`status`**：`error_observed`（找到明确的错误记录）、`no_explicit_error`（已检查记录无明确错误）、`no_data`（指定窗口内无记录）。`truncated` 为 `true` 时，先缩小时间范围或用 `listObservations` 分页，再判断原因。
- **`activity`（耗时分解与空等定位）**：给出整条链路墙钟总跨度 `traceWallClockMs`、有活跃 Observation 覆盖的 `activeWallClockMs`、无活动空等时间 `idleWallClockMs`，按类型（`GENERATION` / `RETRIEVER` / `TOOL` / `SPAN`）拆分的墙钟耗时、平均并发度与平均首字延迟 `avgTimeToFirstTokenMs`，以及最长无记录空等区间 `idleGaps`（定位慢在模型还是慢在环节间空等）。
- **`findings`（按严重度排序的结构化发现）**：隔离根因叶子错误（`leaf_errors`）、识别同一父节点下多次同类型重试失败（`repeated_sibling_errors`）、未闭合 Span（`unclosed_observations`）及高占比空等。

使用摘要中的证据链接定位 Observation。需要明细时，用 `getObservation` 传入证据的 `observationId`、`traceId` 和包含其开始时间的时间范围。

对于项目内配置的业务监控告警，可通过 `listAlerts`、`getAlert` 查询规则与当前严重度；需要临时静默或恢复告警时，可在授权后调用 `setAlertStatus`（传入 `monitorId` 与 `ACTIVE` / `PAUSED`）。

## 评测、发布与回滚 Prompt

1. 用 `getPrompt` 显式指定 `label: "production"` 读取基线，记录 Prompt 名称和版本。请 Agent 基于诊断证据提出修改，再用 `createTextPrompt` 或 `createChatPrompt` 保存候选。创建候选会自动移动 `latest`，线上消费者应按 `production` 取版。
2. 在项目的 **Prompts** 页面打开基线版本，点击 **Run experiment**，使用同一脱敏数据集版本、模型配置和评测标准分别运行基线和候选。记录两个 Prompt 版本、实验链接和评测结果。
3. 评测通过并获人工确认后，维护者打开候选版本的 **Prompt labels**，选中 `production` 并保存。再次用 `getPrompt` 按 `production` 查询，确认返回候选版本。回滚时，在原版本的 **Prompt labels** 将 `production` 移回，再按标签查询确认。

在现有 WeKnora 部署验收时，使用测试项目和测试 Prompt 分别记录三项结果。

1. 在 WeKnora 仓库运行 `go run ./cmd/sync_prompts --pull --name <name> --label production`，将 `<name>` 换成测试 Prompt 名称，确认拉取的版本号。
2. 发起一条测试问答，从 Trace 或应用日志核对实际使用的 Prompt 版本。若证据只有 CLI 拉取结果，记录远端版本可读，运行时采用情况待验证。
3. 在测试环境重启 WeKnora，再查 `production`。启动同步可能重新发布带 `production` 标签的本地模板，需核对重启后的标签仍指向预期版本。

## 实时运维巡检页面（`/langfuse/inspect`）

在部署机的 `.env` 中设置 `LANGFUSE_STORAGE_MONITOR_PROJECT_ID`（推荐，指定专用运维项目 ID）或 `LANGFUSE_INSPECT_TOKEN`（至少 16 位随机口令）后，运行 `./scripts/deploy-acr.sh` 即可启用只读运维巡检台：

- **访问地址**：`https://langfuse.example.com/langfuse/inspect`
- **认证方式**：
  1. 已在浏览器登录 Langfuse 且拥有运维项目读取权限的成员可直接打开，无需额外口令；
  2. 未登录时可访问 `/langfuse/inspect#token=<LANGFUSE_INSPECT_TOKEN>` 或在页面顶栏点「口令」输入（口令仅保存在当前标签页 `sessionStorage` 并自动从地址栏清除）。
- **页面页签**：
  - **系统诊断**：置顶按严重度排序的 `findings` 预警清单，展示 Postgres 连接池与 `pg_stat_activity` 在线进程分布、ClickHouse 写入新鲜度与未完成 Mutation、Redis 内存与驱逐键、v4 事件同步延迟与后台迁移状态。
  - **存储与容量**：展示宿主机总盘与 Langfuse 数据卷双进度条、24 小时容量趋势曲线、净增速与预计满盘天数、Docker 各数据卷分卷明细，以及 ClickHouse `system.parts` 与 Postgres `pg_stat_user_tables` Top 表体积拆解。
  - **队列与迁移**：实时汇总全部 BullMQ 分片队列的执行中 / 排队 / 定时待触发（Cron 周期调度） / 延迟重试（失败退避 `attemptsMade > 0`） / 失败（DLQ）任务数与最老等待时长，点击失败队列可查看脱敏 `failedReason`（不读取客户业务载荷）。
  - **项目告警**：查看运维项目内业务告警规则的状态与当前严重度。

所有 Inspect 接口均为纯只读查询，带并发信号量保护（繁忙时返回 `429 Retry-After: 5`）与单探针超时隔离，不会写入数据库或阻塞主业务事件循环。

## 宿主机存储监控与主动预警

在使用 systemd 的 Linux 宿主机上运行 `./scripts/deploy-acr.sh`。应用健康检查通过后，脚本会根据实际 Compose 项目名与 `.env` 中的 `LANGFUSE_STORAGE_*` 配置安装或更新定时器（配置文件 `/etc/langfuse-storage-monitor.conf` 权限为 `0600`）、重启定时器并立即提交一次后台采样。部署用户须为 root 或可使用 sudo，宿主机须有 Python 3 和 GNU `du`。

```dotenv
# 专用运维项目 ID（启用运维 MCP 工具与登录态访问 /langfuse/inspect）
LANGFUSE_STORAGE_MONITOR_PROJECT_ID=cm...
# 可选：独立 Inspect 访问口令（至少 16 位）
LANGFUSE_INSPECT_TOKEN=replace-with-at-least-16-random-chars

# 存储分级阈值（默认 50% 预警、80% 严重）
LANGFUSE_STORAGE_WARN_PERCENT=50
LANGFUSE_STORAGE_CRITICAL_PERCENT=80

# 可选：Webhook 主动告警推送（自动适配飞书、钉钉、企业微信、Slack 与通用 JSON Webhook）
LANGFUSE_STORAGE_ALERT_WEBHOOK_URL=https://open.feishu.cn/open-apis/bot/v2/hook/...
# 持续超阈值时的重复提醒冷却秒数（默认 21600 = 6 小时；状态首次触发、升级到 critical 或恢复为 ok 时立即推送）
LANGFUSE_STORAGE_ALERT_COOLDOWN_SECONDS=21600
```

查看宿主机定时任务与系统日志：

```bash
systemctl list-timers langfuse-storage-monitor.timer
sudo journalctl -u langfuse-storage-monitor.service -p warning --since today
```

安装时立即采样一次，之后每 15 分钟采样，并在 `/var/lib/langfuse-storage-monitor/status.json` 中保留各 Docker 卷独立字节数（`volumeBytes`）与最近 24 小时滚动历史（最多 96 个点）。采集失败会记录错误并保留上一次成功的快照。

### 运维排障 MCP 工具

使用 `LANGFUSE_STORAGE_MONITOR_PROJECT_ID` 项目的外部 API Key 连接 MCP 后，除常规项目工具外还会额外提供三个部署级只读排障工具：

| 工具 | 用途 |
| --- | --- |
| `inspectDeployment` | **首选运维诊断工具**。先读 `summaryText` 与按严重度排序的 `findings`：一次调用完成 Postgres 连接/进程、ClickHouse 写入新鲜度/Mutation、Redis 内存/驱逐、宿主机与数据库存储水位及队列积压巡检（`full: true` 获取完整历史与长报错）。 |
| `getStorageStatus` | 读取宿主机存储快照（含 `warnPercent` / `criticalPercent`、`severity`、按占用排序的 `volumeBreakdown` 分卷明细、`growth` 小时净增速与预计满盘天数）；传 `includeDatabaseBreakdown: true` 可同时拉取 ClickHouse `system.disks`/`system.parts` 与 Postgres Top 表体积。 |
| `inspectQueues` | 下钻排查 BullMQ 异步队列（默认 `state: "problem"` 只看有失败、失败退避重试或慢积压队列，可按 `search` 过滤），自动区分 `scheduled`（Cron 定时待触发）与 `retrying`（失败延迟重试），返回各分片聚合计数、最老等待秒数及最近失败任务的脱敏 `failedReason`。 |

调用示例：

```json
{
  "jsonrpc": "2.0",
  "id": 4,
  "method": "tools/call",
  "params": {
    "name": "inspectDeployment",
    "arguments": { "full": false }
  }
}
```

```json
{
  "jsonrpc": "2.0",
  "id": 5,
  "method": "tools/call",
  "params": {
    "name": "getStorageStatus",
    "arguments": { "includeDatabaseBreakdown": true }
  }
}
```

## 验证与排查

在设置了 `LANGFUSE_MCP_AUTHORIZATION` 的 shell 中运行以下命令来验证初始化。

```bash
curl --fail-with-body --silent --show-error \
  'https://langfuse.example.com/langfuse/api/public/mcp' \
  -H "Authorization: $LANGFUSE_MCP_AUTHORIZATION" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"langfuse-smoke-test","version":"1.0"}}}'
```

成功响应包含 `result.serverInfo`。客户端会协商协议版本并通过 `tools/list` 获取当前部署提供的工具。

发布镜像并按 [ACR 部署步骤](../README.cn.md#从阿里云-acr-拉取镜像并部署) 更新后，在部署机检查 Web 服务。

```bash
curl -fsS http://127.0.0.1:3000/langfuse/api/public/health
```

- **404**。先用 `/langfuse/api/public/health` 确认正在运行带前缀的 Web 镜像，并检查代理是否保留了路径。
- **401**。确认使用了同一项目的公钥和密钥，并且代理保留了 `Authorization`（访问 `/langfuse/inspect` 时确认已登录运维项目或携带 `X-Inspect-Token`）。
- **403 `Invalid Host header` 或 `Invalid Origin header`**。检查请求使用的域名与 `NEXTAUTH_URL` 是否一致。如需其他入口，在部署机 `.env` 的 `LANGFUSE_MCP_ALLOWED_HOSTS` 中添加具体主机名或来源。来源只包含协议、域名和端口。

Langfuse 内置 Agent 默认从 `NEXTAUTH_URL` 推导 MCP 地址。若希望 Worker 通过 Compose 网络直接访问，在部署机 `.env` 中设置以下变量。如果已有 `LANGFUSE_MCP_ALLOWED_HOSTS`，请把新来源合并到逗号分隔的列表中。

```dotenv
LANGFUSE_MCP_BASE_URL=http://langfuse-web:3000/langfuse
LANGFUSE_MCP_ALLOWED_HOSTS=http://langfuse-web:3000
```

保存后重新运行 Compose 部署命令，使 Web 和 Worker 读取配置。
