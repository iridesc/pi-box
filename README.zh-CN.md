# pi-box：持久化多 Agent 管理台

[English](README.md) | 中文 · [日本語](README.ja.md)

> 两份 README 内容等价；改动其一请同步另一份。

把「多项目、多级 Agent、持久会话」收进一个可自托管的 Web 管理台：
**pi-box 面向想在自己机器上运行多 Agent 工作台的人**——项目助理派发任务给多级直属
Agent，会话、定时任务与配置在容器重启后原样恢复，不依赖任何云端服务。

[![build](https://github.com/iridesc/pi-box/actions/workflows/build.yml/badge.svg)](https://github.com/iridesc/pi-box/actions/workflows/build.yml)

`镜像 ghcr.io/iridesc/pi-box:latest` · `运行环境 Podman / Docker` · `存储 SQLite（自托管）`

## 能力地图

底层基于 **pi-durable**（持久执行内核）：所有状态**提交后才对外可见**，进程中途崩溃后重开能**接着上次断点继续干**，容器重启后会话、定时任务与配置**原样恢复**。

**多项目与 Skill**

- 多项目：`/workspace` 下每个目录一个项目，项目之间数据与 Agent 完全隔离；
- 项目分享：把一个项目连同助理与全部 Agent 的层级、配置、提示词导出成项目包（zip），在另一处导入还原；不含会话历史与报告正文，项目名冲突即拒绝、不覆盖不合并；
- Skill：按需加载的专项说明——只登记名字与路径，模型判定匹配时才读正文，不占上下文。

**稳定性与持久化**

- 会话、派发、任务全部落 Durable SQLite（`pi-durable`）：提交后才对外可见，进程中途崩了重开能接着干（未完成的模型请求按失败重试）；
- 容器重启后会话/定时任务/配置原样恢复，`harness.resume()` 接着跑上次遗留的持久任务；
- 定时任务带 `abandonOnRestart`：重启时中断不重跑，避免有副作用的命令重复执行；
- 会话级故障隔离：出问题的会话被降级隔离、不拖累其他会话，自动重试与看门狗兜底（卡死的工具会被判定失败并释放并发额度）。

**多级 Agent 与继承**

- 项目助理 + 多级直属 Agent（层级由 Agent 路径决定），层级与定义存 durable 数据库，每次编辑留 revision 可回滚；
- 遗传提示词（heredity）：沿 Agent 树「外 → 内」继承（系统 → 项目根 → 祖先链 → 自己），改一处对整棵子树生效，兄弟分支与祖先看不到——这是继承链，不是提示词副本；
- 派发会话模式（`sessionMode`）：可控制复用 / 新建，`!` 后缀是强制声明（冲突直接报错）；
- 分子 Agent 分叉：多会话、避免同名冲突、递归终止（`abort_conversation` 按会话树后序终止）。

**MCP（客户端 + 服务端 + 管理）**

- 作为 MCP 客户端：任意 stdio / Streamable HTTP MCP server 按 server 接入，`mcps` / `mcpTools` 按角色收窄，server 级 / per-tool 级输出上限，连不上可见且自愈；
- 作为 MCP 服务端：`/mcp` 端点（Streamable HTTP）+「🔑 MCP Token」管理（明文只出现一次、只存 sha256），调用审计落 `mcp-audit.log`；
- 自己的 Agent 可进程内直连自己的 MCP（`url: "internal://pi-box"`，不握手不校验 token）；
- 平台自己也能通过 MCP 被管理：列项目、新建 / 改名项目、列会话 / 读会话 / 给会话改名、发消息、列定时任务、列报告 / 读报告、活跃会话树、会话树、终止会话、浏览项目文件（列目录 / 读预览 / 建目录 / 改名）——共 17 个工具。

**模型与上下文**

- 提供商（provider）与模型两层：OpenAI / Anthropic / Gemini 等内置来源 + Ollama / vLLM 等自建来源，模型级能力（推理 / 图片 / 上下文 / 输出上限），API Key 可用 `$ENV` 引用密钥；
- 模型并发上限 + FIFO 排队 + 并发额度；
- 模型组：平台级有序模型列表（成员可跨提供商、顺序即优先级）——绑定组的会话按顺序挑第一个可用模型，把多个订阅 / 多份 token plan 的产能有序榨干（决策见 docs/adr/0037-model-group-fallback.md）；
- 自动压缩（默认开启：阈值 90 / 后台起点 80 / 保留比例 30），保留量按模型窗口比例算；
- 思考等级（`off … max`，模型级默认 + Agent 级覆盖）；
- Provider 级重试（指数退避 + 抖动）；
- 引导队列与合并引导（steer）、上下文占用可视化。

**定时任务**

- cron / 间隔 / 每天 / 工作日 / 每周 / 每月 / 仅一次；纯命令 / 纯模型 / 命令 + 模型组合，不依赖 Linux cron；运行锁、跳过退出码、并发策略 skip / queue。

**报告与文件**

- 报告组 + 公开报告（`report_publish`，content 可以是项目内文件路径；公开链接免登录 + 私有链接）；
- 文件浏览：列目录 / 文本 + 代码预览 / Markdown 渲染 / 图片 PDF 音视频内联 / 上传下载 / Range 拖动进度，文件树在左栏内联展开；
- 会话附件落 `.pi-box/uploads/`；
- 大图处理：长条图切块 15% 重叠 / 等比缩放，边长阈值 1568 可配。

**服务代理**

- 服务代理：Agent 起本机 HTTP 服务后，用 `proxy_route` 申请一条 `/proxy/<token>` 路由，用户拿到链接就能在浏览器里访问；带租约（默认 5 分钟）、可主动释放，可选自定义路径 + Basic 账号密码，`proxy_list` 可查本会话仍有效的路由。

**运维与界面**

- 会话库在线备份（🧰 系统维护 → 💾 备份，不打断服务）、日志 / 数据库保留策略、统一维护时间点与维护窗口；
- 会话树 + 活跃会话弹窗 + 未读 / 完成提醒；
- 登录页 + 服务端会话 cookie 认证、品牌自定义（标签页标题 / 图标）、页头「关于」弹窗（版本 commit sha）。

![主界面：项目树 + 会话列表 + 派发与回流对话](docs/images/01-overview.png)

![项目文件浏览：文件树 + 代码预览](docs/images/03-files-preview.png)

### 服务代理：把 Agent 的临时服务变成一条可分享的链接

Agent 在做开发/验证时起的临时 HTTP 服务，可以一键变成一条可分享的链接：最短流程是
**起服务 → 调 `proxy_route` → 拿到 `url` → 用完 `proxy_release`**（`proxy_list` 可查本会话仍有效的路由）。
两种形态：随机 token 形态免 cookie 认证，拿到链接即访问；自定义路径 + HTTP Basic 形态
需要强口令，可换取更长的租约。租约默认 5 分钟；随机 token 上限 1 小时、自定义路径上限
7 天；到期自动失效、可主动释放、会话结束自动回收。转发前缀固定 `/proxy/`，且只转发到
`127.0.0.1`，不支持 WebSocket；pi-box cookie 认证只豁免 `/proxy/` 前缀。完整外链需要配置
`PI_BOX_PUBLIC_URL`（未配置时只返回 path，不猜对外地址）。

## 项目分享：把一整套 Agent 流水线交给别人

一套调好的 Agent 流水线可以直接交给别人，不用手工重建 Agent：

- **导出**：打开项目配置面板的「分享 / 导出项目」，默认带上助理与全部 Agent 的定义（层级、模型、工具、MCP、skills、思考等级、会话模式、遗传提示词、自动压缩、提示词正文）与报告组定义；额外文件（项目根目录下的文件）默认不选、可手动勾选，勾选的在包内保留项目内层级。
- **导入**：点「+ 新建项目」→ 弹窗里的「从 zip 文件导入」，项目包即还原成一个新项目。
- **明确不包含**：会话历史、报告正文（只带报告组定义，含公开状态，原样保持）。
- **冲突即拒绝**：项目名已存在时导入直接报错，不覆盖、不合并。

详见[项目分享手册](docs/guide/project-share.md)；这是配置分享而不是备份，备份见[运维操作](docs/guide/operations.md)。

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
  P["项目目录（/workspace 下）"] --> A["项目助理（durable 数据库中的 Agent 定义）"]
  A -->|subagent 派发| G["直属 Agent（durable 数据库中的 Agent 定义）"]
  G -->|可再派发| C["更深层 Agent（durable 数据库中的 Agent 定义）"]
  A --> S["会话（Durable SQLite）"]
  G --> S
  T["项目定时任务（durable 文档）"] -->|到点提交| A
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
- `/proxy/` 代理路由前缀与 `/r/*` 公开报告同属**匿名可达**的前缀（拿到链接就能访问），发布前请自行确认内容可出网；自定义路径的代理路由走 HTTP Basic（账号 + 密码）。
- **本机直连不要暴露公网**：http 下凭据与会话 cookie 均为明文传输；确需经 HTTPS 反代对外服务时设置 `PI_BOX_COOKIE_SECURE=1`。

## 文档索引

全部手册已按主题下沉到 `docs/guide/`，入口索引见 **[docs/README.md](docs/README.md)**：

- [快速开始（架构与启动）](docs/guide/quickstart.md) · [模型配置](docs/guide/model-providers.md) · [MCP 与外部服务](docs/guide/mcp.md)
- [项目与 Agent](docs/guide/projects-agents.md) · [项目分享](docs/guide/project-share.md) · [Skill 管理](docs/guide/skills.md) · [项目定时任务](docs/guide/schedules.md)
- [项目文件浏览](docs/guide/file-browser.md) · [元项目](docs/guide/meta-project.md) · [系统维护](docs/guide/data-cleanup.md)
- [运维操作（备份 / 环境变量 / 安全）](docs/guide/operations.md) · [大图处理](docs/guide/image-handling.md) · [品牌自定义](docs/guide/branding.md) · [UI 组件规范](docs/guide/ui-components.md)

界面一览：

![助理配置 · 直属 Agent](docs/images/04-assistant-agents.png)

![系统设置 · 模型来源](docs/images/05-models.png)

![直属 Agent 自己的会话](docs/images/02-subagent.png)

## 开发者 / 贡献者

- [架构说明 docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- [变更日志 docs/CHANGELOG.md](docs/CHANGELOG.md)
- [架构决策记录 docs/adr/](docs/adr/)（含数据目录访问策略、Agent 层级等 37 篇）

本地开发与验证请使用受支持的隔离入口 `node scripts/dev-sandbox.mjs`，
详见[运维操作 · 隔离实例](docs/guide/operations.md)。