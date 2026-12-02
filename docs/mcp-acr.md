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

- **404**。先用 `/langfuse/api/public/health` 确认正在运行带前缀的 Web 镜像，并检查代理是否保留了路径。
- **401**。确认使用了同一项目的公钥和密钥，并且代理保留了 `Authorization`。
- **403 `Invalid Host header` 或 `Invalid Origin header`**。检查请求使用的域名与 `NEXTAUTH_URL` 是否一致。如需其他入口，在部署机 `.env` 的 `LANGFUSE_MCP_ALLOWED_HOSTS` 中添加具体主机名或来源。来源只包含协议、域名和端口。

Langfuse 内置 Agent 默认从 `NEXTAUTH_URL` 推导 MCP 地址。若希望 Worker 通过 Compose 网络直接访问，在部署机 `.env` 中设置以下变量。如果已有 `LANGFUSE_MCP_ALLOWED_HOSTS`，请把新来源合并到逗号分隔的列表中。

```dotenv
LANGFUSE_MCP_BASE_URL=http://langfuse-web:3000/langfuse
LANGFUSE_MCP_ALLOWED_HOSTS=http://langfuse-web:3000
```

保存后重新运行 Compose 部署命令，使 Web 和 Worker 读取配置。
