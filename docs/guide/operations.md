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

- `TZ`：容器时区，默认 `Asia/Shanghai`。
- `PI_BOXD_DATA_DIR`：Durable 数据目录；镜像默认 `/home/agent/.pi-boxd`。
- `PI_BOX_USER_SKILLS_DIR`：用户 Skill 库；默认 `~/.pi/agent/skills`。
- `PI_BOX_BUILTIN_SKILLS_DIR`：内置 Skill 库；默认 `/opt/pi-box/skills`。
- `PI_BOX_UPLOAD_MAX_BYTES`：项目文件上传的单文件上限；默认 200MB。
- `PORT`：HTTP 监听端口；镜像默认 `8790`。
- `PI_BOX_AUTH_USERNAME` / `PI_BOX_AUTH_PASSWORD`：应用层 HTTP Basic Auth；密码为空时禁用认证。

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