# 私人 ACR 部署的 MCP 配置

部署 [带 `/langfuse` 前缀的 Web 镜像](../README.cn.md#从阿里云-acr-拉取镜像并部署) 后，Langfuse 在 Web 的 3000 端口提供项目级 MCP 工具，传输方式为 Streamable HTTP，路径为 `/langfuse/api/public/mcp`。发现文档位于 `/langfuse/.well-known/mcp.json`。客户端跨网络访问时，使用反向代理提供的 HTTPS 地址，并保留 `/langfuse` 路径、`Host` 和 `Authorization` 请求头。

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

## 诊断失败问答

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

工具在项目密钥所属的项目内汇总最多 100 条 Observation。`error_observed` 表示找到明确的错误记录，`no_explicit_error` 表示已检查的记录没有明确错误，`no_data` 表示指定窗口内没有可用记录。`truncated` 为 `true` 时，先缩小时间范围或用 `listObservations` 分页，再判断失败原因。

使用摘要中的证据链接定位 Observation。需要明细时，用 `getObservation` 传入证据的 `observationId`、`traceId` 和包含其开始时间的时间范围。摘要只返回定位所需的信息。评估回答质量时，结合已有评分或获准使用的脱敏问答样本。

## 评测、发布与回滚 Prompt

1. 用 `getPrompt` 显式指定 `label: "production"` 读取基线，记录 Prompt 名称和版本。请 Agent 基于诊断证据提出修改，再用 `createTextPrompt` 或 `createChatPrompt` 保存候选。创建候选会自动移动 `latest`，线上消费者应按 `production` 取版。
2. 在项目的 **Prompts** 页面打开基线版本，点击 **Run experiment**，使用同一脱敏数据集版本、模型配置和评测标准分别运行基线和候选。记录两个 Prompt 版本、实验链接和评测结果。
3. 评测通过并获人工确认后，维护者打开候选版本的 **Prompt labels**，选中 `production` 并保存。再次用 `getPrompt` 按 `production` 查询，确认返回候选版本。回滚时，在原版本的 **Prompt labels** 将 `production` 移回，再按标签查询确认。

在现有 WeKnora 部署验收时，使用测试项目和测试 Prompt 分别记录三项结果。

1. 在 WeKnora 仓库运行 `go run ./cmd/sync_prompts --pull --name <name> --label production`，将 `<name>` 换成测试 Prompt 名称，确认拉取的版本号。
2. 发起一条测试问答，从 Trace 或应用日志核对实际使用的 Prompt 版本。若证据只有 CLI 拉取结果，记录远端版本可读，运行时采用情况待验证。
3. 在测试环境重启 WeKnora，再查 `production`。启动同步可能重新发布带 `production` 标签的本地模板，需核对重启后的标签仍指向预期版本。

## 宿主机存储监控

在使用 systemd 的 Linux 宿主机上运行 `./scripts/deploy-acr.sh`。应用健康检查通过后，脚本会根据实际 Compose 项目名安装或更新定时器、重启定时器并提交一次后台采样。部署用户须为 root 或可使用 sudo，宿主机须有 Python 3 和 GNU `du`。在无 systemd 的环境，部署脚本会输出跳过提示。

```bash
systemctl list-timers langfuse-storage-monitor.timer
sudo journalctl -u langfuse-storage-monitor.service -p warning --since today
```

安装时立即采样一次，之后每 15 分钟采样。监控按文件系统汇总 Postgres、ClickHouse 数据和日志、Redis、MinIO 的本地 Docker 卷。当 **Langfuse 数据卷用量**或**文件系统总使用率**达到该文件系统容量的 **50%**，systemd Journal 记录一条告警。超阈值期间每次采样都会告警。采集失败会记录错误，并保留上一次成功的快照。文件系统总量包含同盘其他服务的数据。

如需通过 MCP 查询，在部署机的 `.env` 中设置 `LANGFUSE_STORAGE_MONITOR_PROJECT_ID` 为专用运维项目的 ID，然后运行 `./scripts/deploy-acr.sh` 加载配置。部署需要包含 `getStorageStatus` 的 Web 镜像。使用该项目的 API Key 初始化 MCP，在 `tools/list` 中确认工具存在，再发送以下请求。

```json
{
  "jsonrpc": "2.0",
  "id": 4,
  "method": "tools/call",
  "params": { "name": "getStorageStatus", "arguments": {} }
}
```

`alertReasons` 中的 `project_volume_usage` 和 `filesystem_usage` 区分两种阈值。快照超过 30 分钟时返回 `stale`，此时数值是上次成功采集结果。快照缺失或无法读取时返回 `unavailable`。MCP 返回卷类型和容量，不返回宿主机目录。告警写入系统日志，MCP 用于主动查询。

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

通过外部 HTTPS 地址完成 MCP 初始化后，沿用认证和内容协商请求头，并将 `MCP-Protocol-Version` 设为初始化响应返回的协议版本。发送 `{"jsonrpc":"2.0","id":2,"method":"tools/list"}`，确认注册了 `diagnoseTrace`。随后发送上面的 `tools/call` 请求，确认返回的是测试 Trace 的诊断摘要。诊断工具随现有 Observation 工具一起启用。如果新镜像的工具列表中缺少这些工具，检查服务是否显式关闭了 `LANGFUSE_MIGRATION_V4_ALLOW_PREVIEW_OPT_IN`。

- **404**。先用 `/langfuse/api/public/health` 确认正在运行带前缀的 Web 镜像，并检查代理是否保留了路径。
- **401**。确认使用了同一项目的公钥和密钥，并且代理保留了 `Authorization`。
- **403 `Invalid Host header` 或 `Invalid Origin header`**。检查请求使用的域名与 `NEXTAUTH_URL` 是否一致。如需其他入口，在部署机 `.env` 的 `LANGFUSE_MCP_ALLOWED_HOSTS` 中添加具体主机名或来源。来源只包含协议、域名和端口。

Langfuse 内置 Agent 默认从 `NEXTAUTH_URL` 推导 MCP 地址。若希望 Worker 通过 Compose 网络直接访问，在部署机 `.env` 中设置以下变量。如果已有 `LANGFUSE_MCP_ALLOWED_HOSTS`，请把新来源合并到逗号分隔的列表中。

```dotenv
LANGFUSE_MCP_BASE_URL=http://langfuse-web:3000/langfuse
LANGFUSE_MCP_ALLOWED_HOSTS=http://langfuse-web:3000
```

保存后重新运行 Compose 部署命令，使 Web 和 Worker 读取配置。
