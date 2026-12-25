# 运维操作

> 本文解决什么问题：备份、常用命令、环境变量、安全建议与开发验证用的隔离实例。适合负责部署与日常运维的读者阅读。

## 持久化与备份

生产环境只需备份：

```text
workspace/
agent-home/
```

备份 `agent-home/.pi-boxd/session.sqlite*` 时应先停止容器，确保 SQLite 主文件、WAL 和 SHM 一致。

`agent-home` 可能包含模型 API Key、MCP Token 和聊天记录，应限制宿主机访问权限，不要提交到 Git。

## 常用命令

```bash
podman compose up -d
podman compose logs -f pi
podman compose restart pi
podman compose down
```

## 环境变量

以下为 `pi-boxd/src` 实际读取的环境变量（可用 `grep -ohE "process\.env\.[A-Z_0-9]+" pi-boxd/src` 核对）。`HOME`、`HOSTNAME` 等仅作为系统信息读取，不作为配置项列出。

### 认证

- `PI_BOX_AUTH_USERNAME` / `PI_BOX_AUTH_PASSWORD`：管理台凭据，语义为**登录页 + 服务端会话 cookie**（`pisid`）；密码为空时认证关闭（不出现登录页，请求直接放行）。早期版本的 HTTP Basic 弹框方式已废弃。
- `PI_BOX_COOKIE_SECURE`：`1` / `true` 时给登录下发的会话 cookie（`pisid`）加 `Secure` 属性；**默认不加**，便于本机 `http://127.0.0.1` 直连调试。

### 路径与部署

- `TZ`：容器时区，默认 `Asia/Shanghai`。
- `PORT`：HTTP 监听端口；镜像默认 `8790`（源码直接运行默认 `8787`）。
- `PI_BOXD_DATA_DIR`：Durable 数据目录；镜像默认 `/home/agent/.pi-boxd`。
- `PI_BOX_WORKSPACE`：项目工作区根目录，默认 `/workspace`（每个子目录是一个项目）。
- `PI_BOX_PROJECTS_DIR`：业务项目目录，默认跟随 `PI_BOX_WORKSPACE`。
- `PI_BOX_META_DIR`：元项目（pi-box-expert）目录，默认 `~/.pi/agent/meta`；元项目独立于业务项目目录。
- `PI_BOX_SANDBOX_DIR`：派生子进程的一次性沙箱根目录，默认系统临时目录下的 `pi-box-sandboxes`；不放在平台数据目录内。
- `PI_BOXD_WEB_DIR`：静态页面目录，默认 pi-boxd 安装目录下的 `web/`。
- `PI_BOX_USER_SKILLS_DIR`：用户 Skill 库；默认 `~/.pi/agent/skills`。
- `PI_BOX_BUILTIN_SKILLS_DIR`：内置 Skill 库；默认 `/opt/pi-box/skills`。
- `PI_BOX_MCP_CONFIG`：MCP 配置文件路径，默认 `~/.pi/agent/mcp.json`。
- `PI_BOX_PUBLIC_URL`：对外可访问的基地址（如 `http://pi-box.example.com:30142`），用于拼公开报告的可分享链接；未配置则不生成分享链接（不用 localhost 兜底）。
- `PI_BOX_IMAGE`：本容器镜像名，仅用于状态页展示，默认 `localhost/pi-box_pi:latest`。
- `PI_BOX_GIT_SHA`：构建期注入的 git commit sha（`/api/system` 展示时取前 7 位短 sha）；仅展示用，未注入时默认 `unknown`。
- `PI_BOX_BUILD_TIME`：构建期注入的构建时刻；仅展示用，未注入时默认 `unknown`。

### 上传与附件

- `PI_BOX_UPLOAD_MAX_BYTES`：项目文件上传的单文件上限；默认 200MB。
- `PI_BOX_ATTACHMENT_MAX_BYTES`：会话附件的单文件上限；默认 200MB。
- `PI_BOX_ATTACHMENT_MAX_COUNT`：单条消息附件数量上限；默认 10。
- `PI_BOX_ATTACHMENT_MAX_IMAGES`：单条消息附件中图片数量上限；默认 6。

### 公开报告

- `PI_BOX_REPORT_ALLOW_PUBLIC`：是否允许把报告组设为公开，默认允许；显式设 `0` 关闭。
- `PI_BOX_REPORT_RETENTION_DAYS`：报告保留天数，默认 30；取值收敛到 1~365。

### 运行时调优

- `PI_BOX_API_COMPRESS_MIN_BYTES`：API 响应 gzip 压缩阈值（字节），≥ 该值才压缩；`0` 表示不限，非法/负值回落默认 `1024`。
- `PI_BOX_COMPACT_KEEP_TOKENS`：上下文压缩保留 token 预算的**兜底值**；默认 `8000`。正常会话的保留量不走这里——带 Agent 配置的会话在创建/同步时已按「该会话模型窗口 × 压缩保留比例（默认 30%）」换算出会话级保留量并写入会话压缩策略，手动与自动压缩都用那一份；只有算不出时（如旧会话、模型窗口未知的会话）才回落到该环境变量 / 默认 `8000`。自动压缩**默认开启**：压缩阈值 90% / 后台压缩起点 80% / 保留比例 30%；在 Agent 定义写 `autoCompaction: false` 可显式关闭。
- `PI_BOX_CODEMODE_TIMEOUT_MS`：codemode 脚本未声明 `timeout_ms` 时的默认执行超时（毫秒）；默认 `300000`。
- `PI_BOX_REPORTER_TIMEOUT_MS`：Reporter 任务等待子 Agent 回答的上限（毫秒，Harness 时钟）；兜底而非常态——回答信号先到立即醒，到点未回答才按「等待超时」回流；默认 `2 * 60 * 60 * 1000`（2 小时）。设置时必须为正整数，非法值直接报错（不静默回落默认）。
- `PI_BOX_SCHEDULE_LLM_TIMEOUT_MS`：定时任务 LLM 段等待 LLM 回答的上限（毫秒，Harness 时钟）；兜底而非常态——回答信号先到立即醒，到点未回答按「等待超时」失败结算；默认 `2 * 60 * 60 * 1000`（2 小时）。设置时必须为正整数，非法值直接报错（不静默回落默认）。
- `PI_BOX_MCP_MAX_OUTPUT_BYTES`：MCP 工具输出的字节上限；超限时完整输出写入工作区文件、给模型返回「已截断 + 全文路径」提示，避免半截 JSON；默认 `32 * 1024`（32KB，须小于 pi-durable 的 50KB 上限，配置再大也夹到上限减 1 字节，非法值回落默认）。属「env 注入白名单」项（ADR 0032 规则 E）：**存在即完全盖过**存储值（`DATA_DIR/mcp-output.json`）。注意：该变量经动态索引读取（`process.env[MCP_MAX_OUTPUT_ENV]`），开头的 grep 命令核对不到它。
- `PI_BOX_MCP_CACHE_TTL_MS`：MCP 配置读取缓存 TTL（毫秒），非负整数即生效（`0` 等价于立即过期）；默认 `2000`。
- `PI_BOX_STATIC_CACHE_TTL_MS`：静态数据快照缓存 TTL（毫秒），非负整数即生效（`0` 等价于立即过期）；默认 `2000`。
- `PI_BOX_PROJECT_DELETE_IDLE_MS`：删除项目时等待全部会话中止的预算（毫秒），超出则返回 409 让调用方重试；默认 `8000`。
- `PI_BOX_FAUX_TOKENS_PER_SEC`：本地无真实模型时 faux 模型的吐字速率（token/秒，仅调试用）；未设置或非正值时用 faux 内置速率。

## 安全建议

- 管理台只绑定到 `127.0.0.1`，通过 Caddy/Nginx 提供 HTTPS。
- 为 `.env`、模型配置、MCP 配置和 SQLite 数据库设置严格权限。
- 不要把 `agent-home` 或项目敏感文件提交到 Git。
- 定期检查 `.pi-box-trash` 并按恢复策略清理。

## 隔离实例（开发验证）

想不起一个不碰现有实例（生产数据目录与 8790 端口）的 pi-box 做端到端验证时，用受支持的入口：

```bash
node scripts/dev-sandbox.mjs              # 自动挑空闲端口
node scripts/dev-sandbox.mjs --port 8912 # 指定端口
node scripts/dev-sandbox.mjs --copy-config <config.json 路径>  # 可选：复制模型配置进沙箱（真调模型时用）
```

它做的事：

- 建一个临时沙箱目录（缺省 `/tmp/pi-box-dev-sandboxes/<scope>`，可用 `PI_BOX_DEV_SANDBOX_ROOT` 覆盖），数据目录、工作区、元项目、MCP 配置（空配置）、skills 目录全部指向沙箱内，平台内部认证凭据不进入实例环境；
- 启动时输出实例地址、数据目录、工作区与日志文件路径，并断言实例数据目录 ≠ 平台数据目录（不同就直接拒绝启动）；
- 退出即清理：Ctrl-C / SIGTERM / 实例崩溃都会删掉沙箱目录（含日志），端口随进程退出释放。只有脚本本身被 `SIGKILL` 强杀才可能残留，手动 `rm -rf` 沙箱根即可。

**隔离环境与平台的「子进程环境隔离」机制（`pi-boxd/src/runtime-guard.mjs`，票 #72）同源**：脚本不自己罗列任何 `PI_BOX_*` 变量，而是直接调用平台模块的 `ensureSandbox()` / `sandboxEnv()` / `releaseSandbox()`——平台变量清单以后增删，这里自动跟上。

本命令替代此前手工拼环境变量的做法（`PORT=89xx PI_BOXD_DATA_DIR=/tmp/<临时目录> node src/index.mjs`）：手工拼法漏一个变量就会撞上生产会话库（2026-12-17 事故成因，见 `docs/adr/0009-platform-data-directory-access-policy.md`），不要再用。