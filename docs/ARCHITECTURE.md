# pi-box 架构索引

这份文档给 agent 读，不给人读。目的只有一个：**回答「pi-box 怎么实现 X / 为什么这样设计」时，知道去哪找，以及别凭印象编。**

规则：

1. 涉及实现细节，先去源码里确认。本文只给地图，不给答案。
2. 本文与源码冲突时，以源码为准，并指出本文过期的地方。
3. 不要在第 1 层（本文）找到答案后就停止。本文第 9 节列了「常见问题的入口文件」，去读那里的注释——大部分模块头部有 `// 设计要点` 段落，写的是理由。

---

## 1. 这是什么

单进程 Node 服务（包名 pi-boxd）。它把 `pi-durable-web` 的持久化会话能力，包装成一个多 Agent 管理台：项目管理、助理、Agent、定时任务、报告、文件浏览。

同一个进程里跑着五样东西：

| 东西 | 说明 |
|---|---|
| HTTP 服务 | `pi-durable-web/src/core.mjs` 的 `createWebServer` |
| Harness | 每个会话一个，持久的（存在 SQLite），不是每请求新建 |
| 定时任务调度器 | 进程内 cron 循环，到点 spawn |
| MCP 桥 | 把 MCP server 的工具注入 agent |
| 清理调度器 | 日志在线清；数据库清理会短暂中断服务 |

技术约束（改动前必须知道）：

- 前端**无框架、无构建**。`web/app.js` + `web/style.css` 直接进镜像，浏览器原样加载。没有 webpack/vite/tsc。
- 后端**不用 ORM**。配置文件除 `config.json` 外统一存 durable 文档（与会话数据同库，见 `src/config-docs.mjs`）；Agent 定义存数据库（见 ADR 0014）；会话数据与 Agent 定义进 SQLite。
- 一切路径都用绝对路径常量，集中在 `src/paths.mjs`，全部支持环境变量覆盖。

## 2. 启动顺序

`src/index.mjs` 是唯一入口，顺序不可随意调换：

```
initProvider()        读 config.json 的来源配置，没有可用来源就退到 faux（离线假模型）
refreshProvider()     把已配置来源（内置 + 自建）的模型全部加载进 pi-ai 的 Models 集合
bootRuntime()         装配 Harness / Context / MCP 桥 / 调度器
harness.resume()      恢复上次进程遗留的 generation / tool / reporter 持久任务
startMaintenanceScheduler()
createWebServer({harness, context, getSnapshot, createConversation, extraRoutes, webDir})
installStaticOptimizer(server)    gzip + ETag + 缓存头（静态资源）
installApiCompression(server)     API 响应按 Accept-Encoding gzip（JSON/文本，SSE 排除）
installSseHeartbeat(server, {...})  /api/events 心跳（sse.mjs；认证内侧）
installProxyForward(server, proxyRouteTable)   /proxy/* 服务代理转发层（proxy-forward.mjs，ADR 0034；认证外侧）
installReportPages(server)        /reports 与公开报告 /r/*（认证外侧）
installSessionAuth(server, {exempt: isMcpEndpointRequest ‖ isPublicReportRequest ‖ isProxyRequest})   服务端会话 cookie 认证 + 退出登录 POST /api/auth/logout（auth.mjs，ADR 0031；/mcp、/r/*、/proxy/* 豁免）
installLoginRoutes(server)        /login 登录页与 POST /api/auth/login（auth.mjs；装在 installSessionAuth 之后 = 监听器最外层）
server.listen(PORT)
```

两条关键事实：

- **中间件顺序有意义。** 静态优化装在认证内侧（认证仍覆盖静态资源）。API 压缩装在静态优化之后（静态层直接命中就结束，不重复压）、认证之前。登录页与登录端点必须装在 `installSessionAuth` **之后**（= 监听器最外层，`installLoginRoutes`），否则未认证请求会先被 302/401 分流拦掉、永远到不了 `/login`；退出登录（`POST /api/auth/logout`）由认证层 `installSessionAuth` 自己处理（auth.mjs）；报告页（`/reports`、`/r/*`）与服务代理转发（`/proxy/*`，`installProxyForward`）都必须装在认证**之前**（外侧），否则豁免后的请求还要再穿一层。
- **`harness` / `context` 是转发代理（Proxy）。** 系统维护会在同一进程内重建 Harness，代理自动指向新实例。任何模块都不要长期持有 `harness` 的原始引用，只持有代理。

## 3. 目录布局（容器内）

| 路径 | 内容 | 可写 |
|---|---|---|
| `/home/pi-boxd/app/` | 程序本体：`src/`、`web/`、`README.md`、`docs/` | 否（镜像内） |
| `/home/pi-boxd/seed/` | 首次启动的模板：`SYSTEM.md`、`meta/assistant.md`、`mcp.json` | 否 |
| `/workspace/` | 所有业务项目的根，`/workspace/<项目名>/` | 是 |
| `/home/agent/.pi/agent/` | 系统级配置：`SYSTEM.md`、`skills/`、`mcp.json` | 是 |
| `/home/agent/.pi/agent/meta/` | 元项目：`assistant.md`、`agents/` | 部分（`assistant.md` 是 444） |
| `/home/agent/.pi-boxd/` | 运行时数据：`config.json`、`prefs.json`、`session.sqlite` | 是 |

程序本体是只读的。**任何改造都要走「改源码 → 重新构建镜像」的路径，不能在容器里就地改。**

## 4. 后端模块表

`src/` 下 115 个模块（口径：`ls pi-boxd/src/*.mjs | wc -l` 实测，含入口 `index.mjs`，不含 seed/web；下表列主要模块）。一句话职责，细节读文件头注释。

| 模块 | 职责 |
|---|---|
| `index.mjs` | 入口：装配 + 启动 + 优雅退出 |
| `paths.mjs` | 全部路径常量，支持环境变量覆盖。**要加新目录先改这里** |
| `routes.mjs` | HTTP 路由组装器（`extraRoutes`）：**只做组装**（按原注册顺序装配 + `guardErrors` / `guardMaintenance` 包装层）；具体路由按职责在 `routes-*.mjs`，**加 API 改对应 `routes-*.mjs`（或新建一个）** |
| `routes-agents.mjs` | Agent 与助理配置路由：增删改、目录、heredity 与工具目录 |
| `routes-backups.mjs` | 数据库备份管理路由 |
| `routes-conversation.mjs` | 会话读写与消息收发路由：详情、上下文、提示词、压缩、发送、附件、插话队列与中断 |
| `routes-conversation-delete.mjs` | 单会话删除路由：记账 + 立刻隐藏（ADR 0016） |
| `routes-degraded.mjs` | 服务降级状态与恢复操作路由 |
| `routes-files.mjs` | 项目文件读写路由：列表、预览、原文、上传、删除、mkdir、rename |
| `routes-maintenance.mjs` | 系统维护窗口路由：状态、配置、日志、数据库与孤儿清理 |
| `routes-mcp.mjs` | MCP 配置读写与连接状态路由 |
| `routes-mcp-tokens.mjs` | `/api/mcp-tokens` CRUD 路由：MCP token 管理，与 `/mcp` 共用存储层 |
| `routes-preferences.mjs` | 用户偏好与平台品牌图标路由 |
| `routes-projects.mjs` | 项目管理路由：创建、列表、实体图标、重命名、删除与影响面统计 |
| `routes-proxy.mjs` | 代理路由只读接口 `GET /api/proxy-routes`：路由表 → 展示字段快照（不含 token 字段与口令派生物；不写快照，`/api/state` 不变） |
| `routes-reports.mjs` | 报告分组与条目管理路由 |
| `routes-schedules.mjs` | 定时任务管理路由：列表、增删改、日志与手动触发 |
| `routes-settings.mjs` | 模型供应商与平台设置路由：providers、models、settings 读写与连通性测试 |
| `routes-shared.mjs` | 路由层共享的请求/响应 helper，供各 `routes-*.mjs` 复用 |
| `routes-skills.mjs` | 技能扫描、上传、开关与卸载路由 |
| `routes-static.mjs` | 前端静态资源直出：favicon 与 vendor 高亮库 |
| `routes-system.mjs` | 系统运行时信息路由 |
| `conversation-detail.mjs` | 会话详情的尾部优先分页纯函数（ADR 0006）：条数/体量双闸切批、轮次不切半、游标编解码；读窗口在 `routes-conversation.mjs` |
| `conversation-tree.mjs` | 会话树共享模块：种子 = 非 idle ∪ 时间窗口内活跃，向上收父链、向下反查子孙，10s TTL 缓存（`fresh` 绕过） |
| `conversation-scan.mjs` | 会话全量扫描收口：按游标翻完所有页，修复「单页 1000 条静默截断」类问题 |
| `auth.mjs` | 服务端会话 cookie 认证（ADR 0031）：`pisid` 登录会话校验（`auth-sessions.mjs` 的 durable 文档哈希查表，30 天滑动 TTL）、未认证分流（`/api/*` → 401 JSON 不带 `WWW-Authenticate`，导航 → 302 `/login?next=`）；支持 `exempt` 豁免回调；退出登录 `POST /api/auth/logout` 也在本层处理；`installLoginRoutes`（`/login` 登录页与 `POST /api/auth/login`）同在本文件，必须装在 `installSessionAuth` 之后（= 监听器最外层）；`verifyBasicAuthorization` 保留作回归保护 |
| `auth-sessions.mjs` | 登录会话存储：durable 文档（原 `auth-sessions.json`），只存 sha256 哈希不存明文，滑动 TTL + 续期写库节流 |
| `static.mjs` | 静态资源：gzip + ETag + 缓存头 |
| `compress.mjs` | API 响应压缩层：按 `Accept-Encoding` 对 JSON/文本 gzip（阈值默认 1KB，可配 `PI_BOX_API_COMPRESS_MIN_BYTES`）；SSE、已带 `Content-Encoding` 的响应、以及文件下载/流式响应（带 `Content-Disposition` 或 `Accept-Ranges`，如 `/api/files/raw`）不碰；`Vary` 与既有值合并（不覆盖） |
| `harness.mjs` | Harness 创建、项目主会话管理、配置同步 |
| `box-snapshot.mjs` | 前端首屏快照：`boxSnapshot` / `boxSnapshotParts` 构造、活跃状态聚合、上下文占用摘要（票 #324 从 `harness.mjs` 拆出） |
| `model-gate-handle.mjs` | 模型并发闸门的存放位置与读取（闸门 symbol 挂在 harness 上，快照与路由都要读它） |
| `runtime.mjs` | 运行时装配与**同进程重建**：Harness / Context / MCP 桥 / 调度器 |
| `data-dir-lock.mjs` | 平台数据目录的跨进程独占锁（`<数据目录>/data-dir.lock`）：第二个进程打开即失败并报出占用者 |
| `model.mjs` | 全局模型状态，多来源加载，无可用来源退 faux |
| `provider-catalog.mjs` | 内置来源目录（纯数据）：id / 展示名 / 默认地址 / 凭证环境变量 |
| `providers.mjs` | 来源校验（内置与自建同一套规则）、API Key 解析、自建来源构建 |
| `agents.mjs` | Agent 定义 / 助理 / 项目扫描 / 层级树。定义存数据库（ADR 0014） |
| `agent-paths.mjs` | Agent 路径规范化与直属层级校验（拒绝越界与非法路径） |
| `agent-parent.mjs` | 直接上级 Agent 路径的**唯一**推导实现（会话快照与界面共用） |
| `agent-def-store.mjs` | Agent 定义的数据库存储层（ADR 0014，kind `pibox.agent-defs`）：key = `<项目>/<agentPath>`，值内嵌 revisions 修订历史，可按时间点回读 |
| `heredity.mjs` | 遗传提示词：系统级一份（durable 文档）+ 沿 Agent 树「外 → 内」拼接继承链 |
| `skills.mjs` | Skill 库：扫描 / 解析 / 校验 / prompt 渲染 / 上传 |
| `skills-extension.mjs` | Skill 注入扩展（必须是独立扩展，见第 8 节） |
| `zip.mjs` | 只读极简 zip 读取器：仅服务 skill 包上传；解压限额在解压阶段强制（防 zip bomb），零新依赖 |
| `extension.mjs` | 主扩展：定时任务（ScheduleCommandTask / ScheduleLlmTask）；派发能力已拆到 `subagent-extension.mjs` |
| `subagent-extension.mjs` | 派发扩展：`subagent` 工具 + Anchor + Reporter + 层级提示词 |
| `conversation-meta.mjs` | 会话元数据 doc：项目、角色、Agent 路径与深度 |
| `report-tools.mjs` | 报告工具扩展：`report_publish/list/read/delete` |
| `reports.mjs` | 报告组存储层：CRUD、publish、敏感扫描、保留期清理 |
| `report-pages.mjs` | 报告阅读页 `/reports` 与公开访问 `/r/*`，含 CSP |
| `proxy-routes.mjs` | 服务代理路由表（ADR 0034）：纯逻辑、进程内存态，token → 回环端口 + 租约 + 可选凭据哈希；只存口令哈希不存明文；进程重启即清空 |
| `proxy-tools.mjs` | 服务代理工具扩展 `pi-box-proxy`（独立扩展，同 report-tools 模式）：`proxy_route / proxy_release / proxy_list` + 进程内路由表单例 `proxyRouteTable`（转发层与工具共用） |
| `awaiting-tools.mjs` | 举手工具扩展 `pi-box-awaiting-human`（独立扩展，同 report-tools 模式，ADR 0035）：`await_human`——Agent park 在信号上等人工裁决（无超时、不占模型并发额度）；信号投递出口 `deliverAwaitingAnswer()` 由答题路由与「人在会话里发消息」路径调用 |
| `proxy-forward.mjs` | `/proxy/*` 转发核心（ADR 0034）：原样转发到硬编码回环目标 + 自定义路径的 Basic 校验 + 豁免判定 `isProxyRequest`（认证豁免的组合在 `index.mjs`） |
| `schedules.mjs` | 定时任务定义：规则类型、会话模式、增删改 |
| `schedule-outcome.mjs` | 定时任务成败判定（纯函数，避免与 extension 循环依赖） |
| `schedule-log.mjs` | 定时任务运行日志：落盘、保留清理、并发锁、幂等标记 |
| `schedule-lock.mjs` | 定时运行锁的 durable 文档实现：`ScheduleStores` 文档顶层 locks map，commit 内原子抢/放锁，不用锁文件（ADR 0003 语义） |
| `steering-queue.mjs` | 引导（steer）/跟进（followUp）队列视图：durable inbox 是排队事实源，内存记录补 placed 态展示与条目来源（human/schedule/agent），撤回只放行人类来源 |
| `exec.mjs` | 命令执行：spawn + 流式输出 + 超时杀整个进程组 |
| `runtime-guard.mjs` | 派生子进程的环境隔离：数据目录变量改写到一次性沙箱、令牌摄掉（shell 与定时任务命令段共用一根清单） |
| `tool-watchdog.mjs` | tool 任务运行时长 watchdog 与卡死自愈：running 槽位持续无进度超阈值 → abort 该 tool task，仍无进度则升级 abort 整个会话并释放调度锁 |
| `files.mjs` | 项目文件浏览：列目录、文本预览、原文件流（Range）、上传 |
| `blob.mjs` | blob（工件）存储层：内容落 `DATA_DIR/blobs/<uuid>`（不去重/无上限）、元信息进 durable 文档按 conversationId 索引（ADR 0036） |
| `project-package.mjs` | 项目包（分享导出/导入）的纯逻辑读写：内置 zlib 手写 ZIP、manifest 编解码与包内路径安全校验（ADR 0033） |
| `attachments.mjs` | 会话附件：落盘 `.pi-box/uploads/`、路径校验、组装成消息内容 |
| `image-slices.mjs` | 视觉输入的唯一入口 `prepareImageBlocks`：宽高比 > 1.85 切正方形块（15% 重叠），否则整图缩放；长边统一到边长阈值 |
| `image-budget.mjs` | 上下文图片预算：按消息「组」原子淘汰，跨组按内容哈希去重 |
| `maintenance.mjs` | 系统维护：备份与清理的统一时间点、配置、日志（在线安全）与数据库（需短暂中断） |
| `resilience.mjs` | 会话级故障隔离：降级会话登记表、恢复触发、修复指引 |
| `backup.mjs` | 会话库定期备份（SQLite 在线备份语义）：配置、备份、列出、打开校验、保留期 |
| `io.mjs` | 配置读写（`config.json`）+ HTTP body 工具 |
| `config-docs.mjs` | JSON 配置的 durable 文档存储：`defineDoc` + `harness.commit`（kind `pibox.*`，与会话同库）；`config.json` 明确不迁（对外契约，ADR 0032） |
| `mcp-bridge.mjs` | MCP server 连接与工具注入 |
| `mcp-server.mjs` | `/mcp` Streamable HTTP MCP server 端点：服务端 JSON-RPC 2.0 分发（initialize / tools/list / tools/call），独立 Bearer MCP token 认证 |
| `mcp-tokens.mjs` | MCP token 存储与校验：durable 文档（原 `mcp-tokens.json`），落库只存 sha256 哈希 |
| `mcp-audit.mjs` | MCP 调用审计日志：JSON Lines 落 `<DATA_DIR>/mcp-audit.log`，写入失败不打断调用 |
| `mcp-output.mjs` | MCP 输出超限兜底：超阈值先写完整输出到文件、返回截断提示，避免 pi-durable 层静默截成半截 JSON |
| `tool-guard-extension.mjs` | 工具白名单守卫：会话没启用的工具直接拒绝 |
| `sse.mjs` | `/api/events` 心跳（15s 具名事件帧 `event: heartbeat`，`data: {"t":<Unix ms>}`），防代理层超时假死；客户端看门狗认心跳（注释行仅承担连接建立痕迹与代理保活） |

## 5. 模块边界守则

新增模块 / 新增代码时的硬约束，违反即埋维护坑：

1. **依赖只准单向下行**：接入层（`routes.mjs`、`auth.mjs`、`sse.mjs`、`static.mjs`、`report-pages.mjs` 等 HTTP 出入口）→ 装配层（`index.mjs`、`runtime.mjs`、`harness.mjs`）→ 领域层（`schedules.mjs`、`reports.mjs`、`skills.mjs`、`agents.mjs` 等业务模块）→ 基础层（`paths.mjs`、`io.mjs`、`exec.mjs`、`runtime-guard.mjs` 等无业务语义的支撑模块）。业务模块不得反向依赖接入层：领域逻辑不 import 路由模块、不接触 HTTP 请求对象，需要什么就由接入层作参数传入。
2. **路径常量只准在 `paths.mjs` 定义**：新增数据目录 / 目录布局先改 `paths.mjs`，其他模块一律引用常量，不散写目录字符串。
3. **「Agent 也要用」的能力必须独立成扩展**：凡是创建 Agent 会话时要保留的能力（派发、报告工具、skill 注入等），不能挂在主扩展 `extension.mjs` 上（它会被 `extensions.remove` 拿掉），必须新建独立扩展文件，理由见第 8 节。
4. **纯函数与被会话对象驱动的读写在文件上分离**：选窗、游标编解码、成败判定这类纯逻辑放专门的纯函数模块（如 `conversation-detail.mjs`、`schedule-outcome.mjs`），依赖会话对象 / HTTP 上下文的读写留在接入或存储模块，两者不混在一个文件里——纯函数才能被测试直接调用，也避免循环依赖（`schedule-outcome.mjs` 拆出来就是为了避开与 extension 的环）。

## 6. 前端结构

前端按职责拆成多个 ES module：`web/app.js` 是入口（import 各模块并接线，含副作用导入的交互接线），`web/js/*.js` 按职责分模块。当前实测 **45 个文件（`app.js` + `web/js/` 下 44 个模块），共 13038 行**（2026-12-25 实测；口径 `wc -l pi-boxd/web/app.js pi-boxd/web/js/*.js`，**以 wc -l 为准，不要凭印象写约数**）。

| 位置 | 内容 |
|---|---|
| `web/app.js` | 入口：import 各模块、接线与启动分支 |
| `web/js/*.js` | 44 个按职责划分的模块（如 `snapshot.js`、`sse.js`、`settings.js`、`files.js`、`reports.js`、`tree.js` 等） |
| `web/style.css` | 全部样式。深色主题，CSS 变量在顶部 |
| `web/index.html` | 极简骨架，只有挂载点 |

组织方式：

- `el(tag, className, text)` —— 唯一的 DOM 构造辅助函数，定义在 `web/js/snapshot.js`，各模块 import 使用。
- `state` —— 全局快照对象（同样定义在 `web/js/snapshot.js`），由 `refresh()` 从 `/api/state` 拉取后整体替换。
- 渲染函数命名 `renderXxx()`，几乎都是「清空容器 → 重新 append」。
- 弹窗统一 `.drawer-submodal-backdrop` + `.drawer-submodal`，变体类单独设宽度（基类 `max-width` 会截断，变体必须自己声明 `max-width`）。
- 入口 `app.js` 会按 URL 决定走主界面还是独立阅读页（`REPORT_ROUTE`，解析与启动在 `web/js/reports.js`）。**改动时注意不要把启动入口重复执行。**

前端有三条硬规矩：

1. 不引入构建工具。写的代码必须浏览器直接能跑（原生 ES module 或普通 script）。
2. 不引入框架。用 `el()` 手写。
3. CSS 用现有变量，不要硬编码颜色。

## 7. 数据落盘

仍是文件的：

| 数据 | 位置 | 形态 |
|---|---|---|
| 会话（消息、锚点、任务图） | `DATA_DIR/session.sqlite` | SQLite |
| 全局配置（来源、模型、key、默认模型） | `DATA_DIR/config.json` | JSON 文件（0600）。ADR 0032 定调按对外契约保留（目标形态为导入/导出交换格式），迁移实现由后续票承接；**现状真相源仍是该文件**（旧版表曾误记「迁移前为 `DATA_DIR/config.json`、已迁 session.sqlite」） |
| Skill 库 | `<项目>/.pi/skills/` | Markdown + 附件文件 |
| 定时任务日志 | `<项目>/.pi/schedule-logs/<id>/` | 文本 |
| 报告组 | `<项目>/.pi/reports/<组名>/` | JSON meta + md/html |
| 品牌图标 | `DATA_DIR/branding/icon.<ext>` | 图片文件 |
| 数据库备份产物 | `DATA_DIR/backups/session-<时间戳>.sqlite` | SQLite 在线备份 |
| 会话附件 | `<项目>/.pi-box/uploads/` | 上传文件 |

已迁 durable 文档的（#528 起，与会话数据同库 `DATA_DIR/session.sqlite`；kind 名以 `src/config-docs.mjs` 为准）：

| 数据 | 位置 / key | 形态 |
|---|---|---|
| UI 偏好 | `DATA_DIR/session.sqlite`（原 `DATA_DIR/prefs.json`） | durable 文档（kind `pibox.prefs`） |
| 系统维护配置 | `DATA_DIR/session.sqlite`（原 `maintenance.json` / 旧 `cleanup.json`） | durable 文档（kind `pibox.maintenance`） |
| 全局 MCP 输出上限配置 | `DATA_DIR/session.sqlite`（原 `DATA_DIR/mcp-output.json`） | durable 文档（kind `pibox.mcp-output`） |
| 公开报告索引 | `DATA_DIR/session.sqlite`（原 `DATA_DIR/reports-public.json`） | durable 文档（kind `pibox.reports-public`） |
| 系统级遗传提示词 | `DATA_DIR/session.sqlite`（原 `DATA_DIR/heredity.json`） | durable 文档（kind `pibox.heredity`） |
| 待销毁账本 | `DATA_DIR/session.sqlite`（原 `DATA_DIR/pending-destroy.json`） | durable 文档（kind `pibox.pending-destroy`） |
| 降级登记表 | `DATA_DIR/session.sqlite`（原 `DATA_DIR/degraded.json`） | durable 文档（kind `pibox.degraded`） |
| 备份配置 | `DATA_DIR/session.sqlite`（原 `DATA_DIR/backup.json`） | durable 文档（kind `pibox.backup`） |
| 路径守卫豁免名单 | `DATA_DIR/session.sqlite`（原 `DATA_DIR/guard-exemptions.json`） | durable 文档（kind `pibox.guard-exemptions`） |
| 登录会话 | `DATA_DIR/session.sqlite`（原 `DATA_DIR/auth-sessions.json`） | durable 文档（kind `pibox.auth-sessions`；只存 token 的 sha256 哈希） |
| MCP token | `DATA_DIR/session.sqlite`（原 `DATA_DIR/mcp-tokens.json`） | durable 文档（kind `pibox.mcp-tokens`；只存 sha256 哈希） |
| 定时任务与运行锁 | `DATA_DIR/session.sqlite`（key = 项目名 / `meta`；原 `<项目>/.pi/schedules.json`） | durable 文档（kind `pibox.schedule-stores`） |
| 项目元信息（project.json） | `DATA_DIR/session.sqlite`（key = 项目名；原 `<项目>/.pi/project.json`） | durable 文档（kind `pibox.project-metas`） |
| 项目助理 / 项目 Agent 定义 | `DATA_DIR/session.sqlite`（key `<项目>/@assistant`、`<项目>/<agentPath>`） | durable 文档（kind `pibox.agent-defs`） |

核心原则：**文件即真相。** 没有注册表，没有缓存一致性层。目录里有什么就是什么，读盘即读状态。加数据前先想清楚「能不能不建表」。

适用范围说明：该原则适用于**文件形态**的数据；durable 文档族的真相源在 `session.sqlite`（#528 起），不要按文件去找。

## 8. 关键设计决策

这些决策的理由**在源码里读不出来**（代码只写怎么做），下面是要点，细节看对应文件头。

### 为什么扩展要拆成多个

`extension.mjs` / `subagent-extension.mjs` / `report-tools.mjs` / `skills-extension.mjs` 必须各自独立。

原因：创建 Agent 会话时会执行 `extensions.remove(PiBoxExtension)`，把主扩展拿掉（隔离定时任务等主会话能力）。如果派发、报告工具或 skill 注入塞在同一个扩展里，Agent 就会丢工具、丢 skill。

**推论**：任何「Agent 也要用」的能力，都不能挂在 `extension.mjs` 里。

### 为什么 Agent 层级由路径决定

项目内 Agent 的层级（谁是谁的直属 Agent）**只由 Agent 路径决定**：项目助理是第一层，某个 Agent 的直属 Agent 挂在与其同名的路径段下（旧版为磁盘目录结构，ADR 0014 起存储介质为数据库 key 路径，层级语义沿用 ADR 0001）。

理由：声明式配置（在定义里列引用）要额外引入路径语法、环检测与冲突校验；而路径层级天然表达层级，也天然不可能成环。代价是路径布局成为公共契约 —— 移动定义即改变层级，重命名要连带迁移子树。

推论：

- **身份 = 路径**（相对助理根），不是名字。同名不同路径是两个不同的 Agent。
- **助理只能派发给直属 Agent**，不能跨层。派发目标不在直属路径内一律拒绝。

### 为什么报告组是「容器」不是「版本」

组内每次发布都是独立完整的文档，用时间戳命名。没有「第 N 版」，`latest` 就是列表第一项。

理由：拼版本链就要维护 parent 指针，还要处理分叉与回滚。审计报告天然是一次性快照，不需要版本血缘。

### 为什么报告只允许单文件自包含

写入时扫描 `script/link/img/iframe/video/audio/source/object/embed/use` 标签、`url()`、`@import`，外链一律拒绝。

理由：CDN 上的 JS 等于同源 RCE；外链图片会泄漏访客 IP 和 Referer。

### 为什么用 CSP 而不是子域隔离

报告内容的 CSP 是 `sandbox allow-scripts` + `connect-src 'none'`。

- `allow-scripts` 让报告能跑图表脚本。
- **绝不能加 `allow-same-origin`**，否则沙箱形同虚设。
- `connect-src 'none'` 关死一切外发请求。

子域隔离需要额外域名和证书，CSP 不需要。已实测：报告内 `fetch('/api/state')` 被拒，`document.cookie` 抛 SecurityError，iframe origin 是 `null`。

### 为什么报告可见性只能人操作

agent 没有设置可见性的工具，只能在组内发布。

理由：公开 = 数据出网。让 agent 决定数据出网，等于把「误发」变成一个默认可能。

### 为什么绑定即授权

Agent 的 frontmatter 写 `reports: [组名]` 才能发布到该组。没绑定就调用会被拒，并提示怎么绑。

推论：

- 组名从绑定推导，**不要写进提示词**。提示词里记路由信息必然过期。
- 发布到不存在的组**报错，不自动建组**。自动建组会让 agent 随手造出垃圾组。

### 为什么 content 可以是文件路径

完整明细报告动辄几百 KB。让模型逐字复述不但慢（实测 26 万字符要 4~6 分钟、4 万 output tokens），而且极不可靠：实测 33 次发布只有 5 次内容完整，其余要么流被掐断，要么少抄几百台设备却不报错。

所以 `report_publish` 的 `content` 认两种形态，服务端自动分辨：

| 形态 | 判定 | 处理 |
|---|---|---|
| 正文 | 不是「单行绝对路径 + 有扩展名」 | 原样作为正文发布 |
| 路径 | 单行、绝对路径、无空白、带扩展名 | 服务端直接读该文件 |

路径必须落在**本项目目录**之内（`realpath` 之后校验，`..` 穿越与软链指向项目外都拒绝）。像路径但文件不存在 → 明确报错，**不把路径当正文存进去**。

回执带「正文来源」与「正文规模（字节 / 行 / `<tr>` 数）」，让 agent 有硬依据自检——这是堵住「静默残件混过模糊自检」的关键。

### 为什么报告链接要分成两个字段

`report_publish` 返回两个链接：

| 字段 | 形态 | 谁能打开 |
|---|---|---|
| `report_url` | `<base>/reports?project=&group=&stamp=` | 仅登录用户（管理页） |
| `report_public_url` | `<base>/r/<publicSlug>/<stamp>` | **任何人，免认证** |

`report_public_url` **只在公开组才有**：报告里含内网 IP / HASH，私有组不该有免认证入口。

两者都基于 `PI_BOX_PUBLIC_URL` 环境变量。**没配就两个都返回空字符串** —— 工具执行时拿不到 HTTP 请求上下文（`req.headers.host` 只在路由层有），猜一个 localhost 出来的链接在别人浏览器里必然打不开，比不给链接更误导。

链接只出现在 `output` 文本里是不够的：`details` 不会进模型上下文（pi 只把 `content` 发给模型），所以两个字段同时写进 `output` 文本（模型可见）与 `details`（程序/UI 可见）。

### 为什么图片内联，文件只给路径

模型要「看」图，就必须有 image block 进上下文。用户消息里的 image block **不会**像
`read` 工具那样被 `inputLimits` 自动缩放（缩放只在 `read` 里发生），所以必须在
`prepareImageBlocks()` 里自己缩 —— 这是**唯一**的视觉输入入口，两条路径共用一套编码，
否则同一张图切出来的字节不同，内容哈希对不上，`image-budget` 的去重就失效。

其他文件不给内容只给路径：把 200MB 的 pdf base64 进上下文纯粹烧钱，让模型自己
`read` / `bash` 更灵活，也更容易在需要时只取一部分。

### 为什么附件目录是 `.pi-box/uploads/`

- 在会话的工作目录内，模型 `read` / `bash` 直接够得着，不需要路径映射；
- `.pi-box` 已在 `files.mjs` 的 `PROTECTED_HEADS` 里，删不掉（附件是会话证据）；
- 不在文件树里显示，不污染用户的项目目录。

文件名由后端生成（时间戳 + 随机 + 原名），前端只能给原始文件名，拿不到任意路径的
写权限。`attachmentAbsolute()` 再挡一层：只认 `.pi-box/uploads/` 前缀，且任何一段
是 `..` 就拒绝。

### 为什么定时任务支持「命令 + LLM」组合

纯命令任务跑完没法写报告（没有 LLM）。正确做法是：命令把结构化结果写文件，LLM 段用 `read` 读文件再总结。

注意 `exec.mjs` 的命令 stdout 只保留尾部 16000 字符，提示词模板只用其中 4000（`PROMPT_SOURCE_CHARS`）。数据量大就走文件，不要指望 stdout。

### 为什么元项目助理的提示词文件是 444

`meta/assistant.md` 只允许首启写入，之后 API 改写会被拒。

理由：这是平台管理员自己的身份定义，被 agent 改掉等于自我提权。

修改方式只有两种：改 seed 后走系统设置的「覆盖」流程，或在宿主机上直接改文件（需先 `chmod`）。

## 9. 改动索引

| 想做的事 | 动哪些文件 |
|---|---|
| 加一个 HTTP API | `routes.mjs`（+ 业务模块） |
| 加一个目录 / 改路径 | `paths.mjs` |
| 给 agent 加工具 | 新扩展文件，然后在 `runtime.mjs` 注册 |
| 改首屏快照 | `box-snapshot.mjs` 的 `boxSnapshot`，同步改前端 `refresh()` |
| 改前端某个界面 | `web/app.js` 里 grep 对应 `renderXxx`，样式在 `style.css` |
| 改某个弹窗尺寸 | `style.css` 里的变体类，**必须同时写 `max-width`** |
| 加定时任务规则 | `schedules.mjs` 的 `RULE_TYPES` + 前端对应表单 |
| 改维护/清理策略 | `maintenance.mjs` |
| 改报告机制 | `reports.mjs`（存储）+ `report-tools.mjs`（工具）+ `report-pages.mjs`（阅读页） |
| 改举手 / 待人工机制（ADR 0035） | `awaiting-tools.mjs`（工具与信号）+ `routes-conversation.mjs`（答题路由 / 发消息同投 signal）+ `web/js/awaiting-inbox.js`（信箱前端） |
| 改 Skill 注入 | `skills.mjs`（库）+ `skills-extension.mjs`（注入） |
| 起隔离实例做验证 | `scripts/dev-sandbox.mjs`（隔离环境复用 `runtime-guard.mjs` 的清单，不另拼变量） |

## 10. 已知陷阱

这些都是踩过的，改之前先看一眼。

1. **`pkill -f "PORT=89xx"` 会自杀。** 执行它的 shell 命令行里就含这个串。改用 `lsof -ti:PORT | xargs -r kill -9`。
2. **`app.js` 末尾的启动入口不能被执行两次。** 文件中部有旧的 `initPrefs(); refresh();`，末尾有路由分支。重复执行会导致 `renderStatus` 读 null。
3. **报告模式下必须重置 `#view` 的 `className`。** 残留 `view-empty` 会继承 `letter-spacing: 8px`，排版全乱。
4. **`isPublicReportRequest` 不能写成 `startsWith("/r")`。** 会把 `/reports` 一起豁免掉，内侧页面直接裸奔。只认 `/r` 和 `/r/`。
5. **静态优化的中间件顺序固定。** 装在认证内侧；报告页装在认证外侧；登录页与登录端点装在监听器最外层（`installSessionAuth` 之后），退出登录在认证层内。
6. **SSE 每帧重绘会冲掉滚动位置和展开状态。** 有状态的列表要加 dirty 标记，别每帧重建。
7. **元项目 `assistant.md` 是 444。** 直接 `write` 会失败，先想清楚走哪条流程。
8. **codemode 里的同步忙等杀不掉。** QuickJS 的 busy loop（如 `while (Date.now() - t < ms) {}`）没有中断检查点，worker 线程会一直空转（2026-12-22 事故）。codemode 沙箱没有 timer，这是有意设计；等外部状态（CI checks pending 等）应返回结论由后续调度再查，或在外部 bash 用 `timeout <s> sleep <s>` 带超时等待。详见 `AGENTS.md` 「codemode 硬规则」。

## 11. 自检方法

改完不确定对不对，按这个顺序验：

```bash
# 1. 语法
node --check web/app.js
for f in src/*.mjs; do node --check "$f"; done

# 2. 单元测试
node --test test/*.test.mjs

# 3. 起一个隔离实例做验证（受支持入口：临时数据目录、独立端口、独立工作区，退出即清理）
node ../scripts/dev-sandbox.mjs
#    不要手工拼环境变量（PORT + PI_BOXD_DATA_DIR + PI_BOX_WORKSPACE + PI_BOX_META_DIR + PI_BOX_MCP_CONFIG ……）：
#    漏一个就撞生产库（2026-12-17 事故）。dev-sandbox.mjs 的隔离环境与票 #72 的平台机制
#    （runtime-guard.mjs）同源，见 README「隔离实例（开发验证）」与 ADR 0009。

# 4. 浏览器验证（前端改动必做）
#    看错误日志 + 截图，不要只看接口返回 200

# 5. 看容器日志
docker logs --since 5m <容器名>
```

`test/durable.test.mjs` 依赖网络（MCP 连接），离线环境会超时，这不算失败。