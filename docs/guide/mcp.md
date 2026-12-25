# MCP 与外部服务

> 本文解决什么问题：pi-box 在 MCP 里是**双向**的——既是 MCP 客户端（接入外部 MCP 服务），也是 MCP 服务端（把自己的能力通过 `/mcp` 端点开放出去，或被自己以内部直连标记挂载）。适合想给助理或 Agent 增加外部服务能力、或想从外部驱动 pi-box 的读者阅读。

pi-box 对外部服务只负责 MCP 客户端的连接与工具注入，**不内置任何具体 MCP 服务**。想在助理或 Agent 上使用某个外部服务时：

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

## pi-box 自己作为 MCP server

上面是「pi-box 调别人」。pi-box 也可以反过来**被别人调**：它自己提供一个 MCP server，暴露项目 / 会话 / 定时任务 / 报告 / 会话树的读写能力。有两条挂载路径：外部客户端走 HTTP 端点 `/mcp`，pi-box 自己的 Agent 走内部直连标记 `internal://pi-box`。

### 外部路径：`/mcp` 端点（Streamable HTTP）

| 项 | 口径 |
|---|---|
| 端点 | `POST /mcp`（Streamable HTTP，JSON-RPC 2.0，响应一律 `application/json`） |
| 认证 | **只认** `Authorization: Bearer <token>`，**不认**登录 cookie；认证不通过一律 401（响应不带 `WWW-Authenticate`） |
| token 来源 | 「系统设置 → 🔑 MCP Token」创建。明文 token **只在创建那一次响应里出现**，服务端只存 sha256，之后的列表/详情都不带明文；重命名不影响 token，停用与删除立即生效（下次请求即 401） |
| 协议取舍 | `GET /mcp` 返回 405（不提供 SSE 流，规范允许 server 不支持流时这样回）；`DELETE /mcp` 清理 session |
| session | `initialize` 的响应下发 `Mcp-Session-Id` 头，之后的请求必须携带；`DELETE` 主动清理；闲置 24 小时自动过期（session 只在进程内存里，pi-boxd 重启后客户端需重新 `initialize`） |
| JSON-RPC 方法 | `initialize`、`ping`、`tools/list`、`tools/call`（通知类方法按规范忽略） |
| 审计 | 每次 `tools/call` 追加一行 JSON Lines 到 `DATA_DIR/mcp-audit.log`；外部调用的 caller 只记 tokenId，不记 token 明文；写审计失败不打断调用 |

请求体上限 4 MB；一条 HTTP 请求可以带 JSON-RPC 批量数组，全部只通知时返回 202。

### 自身路径：`internal://pi-box`（进程内直连）

pi-box 自己的 Agent 要用这套工具时，不走 HTTP——在 `mcp.json` 里用保留标记声明「这是 pi-box 自己」：

```json
{
  "mcpServers": {
    "pi-box": {
      "url": "internal://pi-box"
    }
  }
}
```

- 保留标记是**精确匹配** `url === "internal://pi-box"`；写成其它 `internal://…` 前缀不会命中，仍按普通 HTTP url 处理（连不上就是连不上）。
- 配置校验里 `url` 与 `command` 必须二选一，`url` 分支只要求非空字符串，所以这个保留标记天然放行，不需要任何特例开关。
- `mcp-bridge` 识别到这个标记后走进程内直连：**不建客户端、不建传输、不握手、不校验 token**（内部调用本来就在进程内，没有凭据可校）；工具定义直接取共享清单。后续的安装、命名、状态展示、工具目录注入路径与外部 server 完全一致。
- 在助理 / Agent 的 frontmatter 里写 `mcps: [<server 名>]` 启用；再用 `mcpTools` 收窄（某个 server 的工具有出现在 `mcpTools` 里就只给列出的，没出现就给该 server 的全部工具）。
- 内外工具集合同源：外部 `/mcp` 端点与内部直连用的是同一份 `PI_BOX_MCP_TOOL_DEFINITIONS`，不存在「两套工具」的漂移。内部调用的审计同样写 `DATA_DIR/mcp-audit.log`，caller 记调用会话的 Agent 路径。

### 工具清单（14 个）

内外两条路径都是这 14 个，不多不少：

| 工具 | 作用 | 参数 |
|---|---|---|
| `list_projects` | 列出全部项目（业务项目 + 元项目） | 无 |
| `list_conversations` | 列出会话摘要（按项目过滤、游标分页） | `project?`、`cursor?`、`limit?`（1–500） |
| `get_conversation` | 读取会话详情（尾部窗口 / 向更早翻页 / 向更新增量） | `conversationId`、`before?`、`after?` |
| `send_message` | 向会话提交一条消息（异步，返回 `submissionId` 不等生成完成） | `conversationId`、`content`、`whenBusy?`（`followUp` 缺省 / `steer`） |
| `list_schedules` | 列出某项目的定时任务与运行记录 | `project` |
| `list_reports` | 列出报告组或组内报告 | `project`、`slug?` |
| `read_report` | 读取一份报告（含正文与前后导航） | `project`、`slug`、`stamp` |
| `list_alive_conversation_trees` | 列出全局活跃会话树森林 | 无 |
| `show_conversation_tree` | 以一个会话为根返回其下完整子树 | `conversationId` |
| `abort_conversation` | 递归终止一个会话的整棵子树（叶→根，已 idle 的幂等 no-op） | `conversationId` |
| `list_files` | 列出项目内某目录下的条目（与 `GET /api/files/list` 同口径，带 `truncated` 标记） | `project`、`path?` |
| `read_file` | 读取文件文本预览（与 `GET /api/files/read` 同口径；二进制/媒体不返回文本） | `project`、`path` |
| `mkdir` | 在项目内新建目录（上级须已存在；受保护目录不可写） | `project`、`path` |
| `rename_file` | 同目录内改名（受保护目录不可改） | `project`、`path`、`name` |

**不含**写文件内容（`write_file` 未做）、设置 / 模型改配、删除 / 上传 / 下载类能力：这套工具只覆盖「看项目与会话、发消息、看定时任务与报告、看会话树、中止会话树、浏览项目文件（列目录 / 读预览 / 建目录 / 改名）」。需要写文件内容、改配置、删数据的能力不在 `/mcp` 暴露面上。