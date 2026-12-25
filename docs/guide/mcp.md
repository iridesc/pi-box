# MCP 与外部服务

> 本文解决什么问题：如何在 pi-box 中接入外部 MCP 服务。适合想给助理或 Agent 增加外部服务能力的读者阅读。

pi-box 只负责 MCP 客户端的连接与工具注入，**不内置任何具体 MCP 服务**。想在助理或 Agent 上使用某个外部服务时：

1. 单独部署那个服务（它自己有部署方式，pi-box 不管）
2. 在「系统设置 → MCP」里加一条记录，`command`（stdio）或 `url`（Streamable HTTP）二选一
3. 在助理 / Agent 的 `.md` frontmatter 里写 `mcps: [<server 名>]`

```json
{
  "mcpServers": {
    "my-service": {
      "url": "http://my-service:8788/mcp",
      "headers": { "Authorization": "Bearer <token>" },
      "description": "给模型看的一句话说明",
      "timeout": 120
    }
  }
}
```

`url` 走 Streamable HTTP，可带 `headers`（鉴权用）；`command` + `args` 走 stdio 子进程。两种都支持 `enabled: false` 临时停用。

`timeout` 是单次工具请求的超时（单位秒，pi-box 客户端侧），默认 120 秒。超时错误会明确提示「pi-box 客户端超时」并指引在这里调大；浏览器类 MCP（真实浏览器自动化取数，单次可达一两分钟）建议调到 240。

> 早期版本把 [msg-hub](https://github.com/iridesc/msg-hub) 消息渠道服务打进镜像并默认写入 `mcp.json`。现已拆出：pi-box 不依赖它，也不再自动写默认配置。要用就按上面三步自己接。