# pi-box：持久化多 Agent 管理台

把「多项目、多级 Agent、持久会话」收进一个可自托管的 Web 管理台：
**pi-box 面向想在自己机器上运行多 Agent 工作台的人**——项目助理派发任务给多级直属
Agent，会话、定时任务与配置在容器重启后原样恢复，不依赖任何云端服务。

[![build](https://github.com/iridesc/pi-box/actions/workflows/build.yml/badge.svg)](https://github.com/iridesc/pi-box/actions/workflows/build.yml)

`镜像 ghcr.io/iridesc/pi-box:latest` · `运行环境 Podman / Docker` · `存储 SQLite（自托管）`

## 能力地图

| 能力 | 能干什么 |
|---|---|
| 多项目 | `/workspace` 下每个目录一个项目，项目之间数据与 Agent 完全隔离 |
| 助理与多级 Agent | 项目助理通过 `subagent` 工具派发给直属 Agent，Agent 还能再带自己的直属 Agent（层级由目录结构决定） |
| 持久会话 | 会话、派发与回流全部落 Durable SQLite，容器重启后恢复，运行状态按会话可见 |
| 项目定时任务 | 内置调度器按 cron/每天/每周/每月触发，纯命令、纯模型或「命令 + 模型」三段组合，不依赖 Linux cron |
| MCP 接入 | 任意 MCP 服务（stdio / Streamable HTTP）按 server 接入助理或 Agent，pi-box 不内置具体服务 |
| Skill | 按需加载的专项说明：只登记名字与路径，模型判定匹配时才读正文，不占上下文 |
| 文件浏览 | 项目文件树、代码高亮预览、Markdown 渲染、图片/PDF/音视频内联、上传下载 |
| 多来源模型 | OpenAI / Anthropic / Gemini 等内置来源 + Ollama / vLLM 等自建来源，统一在设置面板管理 |

![主界面：项目树 + 会话列表 + 派发与回流对话](docs/images/01-overview.png)

![项目文件浏览：文件树 + 代码预览](docs/images/03-files-preview.png)

## 3 步快速开始

> 需要你自己的模型 API Key（pi-box 不自带模型，也不承诺零配置）。

1. **复制 env 文件**：

   ```bash
   cp .env.example .env
   ```

2. **构建并启动**（Podman 或 Docker 均可）：

   ```bash
   podman compose up -d --build   # 或 docker compose up -d --build
   ```

3. **打开管理台**：访问 <http://127.0.0.1:8790>，在系统设置里填入你的模型厂商、
   模型与 API Key，即可开始对话与派发。

生产环境推荐直接拉取已发布镜像 `ghcr.io/iridesc/pi-box:latest`，见
[模型配置 · 生产部署](docs/guide/model-providers.md)。

## 关系与数据落盘一览

```mermaid
flowchart TD
  P["项目目录（/workspace 下）"] --> A["项目助理 assistant.md"]
  A -->|subagent 派发| G["直属 Agent agents/*.md"]
  G -->|可再派发| C["更深层 Agent agents/上级/*.md"]
  A --> S["会话（Durable SQLite）"]
  G --> S
  T["项目定时任务 schedules.json"] -->|到点提交| A
  P --> F["项目文件 / 项目 Skill"]
  D[("agent-home/.pi-boxd")] -.持久化.-> S
```

会话与任务的完整历史落在 `agent-home/.pi-boxd` 的 SQLite 中；生产环境只需备份
`workspace/` 与 `agent-home/` 两个目录（见[运维操作](docs/guide/operations.md)）。

## 环境变量（认证相关）

- `PI_BOX_AUTH_USERNAME` / `PI_BOX_AUTH_PASSWORD`：管理台凭据；密码为空时认证关闭（不出现登录页，请求直接放行）。
- `PI_BOX_COOKIE_SECURE`：`1` / `true` 时给登录下发的会话 cookie（`pisid`）加 `Secure` 属性；**默认不加**，便于本机 `http://127.0.0.1` 直连调试。

完整变量清单见[运维操作 · 环境变量](docs/guide/operations.md)。

## 安全建议

- 认证已从 HTTP Basic 弹框改为**登录页 + 服务端会话 cookie**：访问管理台未登录会跳到 `/login`，登录态由 `pisid` cookie 承载（30 天滑动 TTL），页面内提供退出登录入口。
- 公开报告 `/r/<slug>/...` 仍是**匿名可达**（拿到链接就能看），发布公开组前请自行确认内容可出网。
- **本机直连不要暴露公网**：http 下凭据与会话 cookie 均为明文传输；确需经 HTTPS 反代对外服务时设置 `PI_BOX_COOKIE_SECURE=1`。

## 文档索引

全部手册已按主题下沉到 `docs/guide/`，入口索引见 **[docs/README.md](docs/README.md)**：

- [快速开始（架构与启动）](docs/guide/quickstart.md) · [模型配置](docs/guide/model-providers.md) · [MCP 与外部服务](docs/guide/mcp.md)
- [项目与 Agent](docs/guide/projects-agents.md) · [Skill 管理](docs/guide/skills.md) · [项目定时任务](docs/guide/schedules.md)
- [项目文件浏览](docs/guide/file-browser.md) · [元项目](docs/guide/meta-project.md) · [系统维护](docs/guide/data-cleanup.md)
- [运维操作（备份 / 环境变量 / 安全）](docs/guide/operations.md) · [大图处理](docs/guide/image-handling.md) · [品牌自定义](docs/guide/branding.md)

界面一览：

![助理配置 · 直属 Agent](docs/images/04-assistant-agents.png)

![系统设置 · 模型来源](docs/images/05-models.png)

![直属 Agent 自己的会话](docs/images/02-subagent.png)

## 开发者 / 贡献者

- [架构说明 docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- [变更日志 docs/CHANGELOG.md](docs/CHANGELOG.md)
- [架构决策记录 docs/adr/](docs/adr/)（含数据目录访问策略、Agent 层级等 17 篇）

本地开发与验证请使用受支持的隔离入口 `node scripts/dev-sandbox.mjs`，
详见[运维操作 · 隔离实例](docs/guide/operations.md)。