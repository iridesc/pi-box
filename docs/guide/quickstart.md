# 快速开始

> 本文解决什么问题：如何在自己的机器上把 pi-box 跑起来并打开管理台。适合第一次接触 pi-box 的使用者阅读。

`pi-boxd` 基于 `pi-durable` 提供按项目隔离的持久会话、后台Agent、MCP、项目级定时任务和 Web 管理台。会话、任务、模型配置与 Agent 配置在容器重启后恢复。

## 架构

- `/workspace`：用户项目、项目 Agent、全局 Agent 与项目定时任务配置。
- `/home/agent/.pi-boxd`：Durable SQLite、模型配置和应用偏好。
- `/home/agent/.pi/agent`：MCP 配置、用户 Skills 与相关运行数据。
- 项目定时任务由 pi-boxd 内置调度器发现，并作为 Durable submission 提交给项目助理；不依赖 Linux cron 或 crontab。

```text
pi-box/
├── Dockerfile
├── docker-compose.yml
├── entrypoint.sh
├── pi-boxd/                 # Durable 守护进程、HTTP API 与 Web 管理台
├── workspace/               # 宿主机持久化项目目录
└── agent-home/              # 宿主机持久化应用 HOME
```

## 启动

```bash
cp .env.example .env
podman compose up -d --build
```

打开 <http://127.0.0.1:8790>，在系统设置中配置模型厂商、模型、API Key、MCP 与全局 Agent。

## 界面概览

管理台为三栏布局：第一栏选择项目、助理或 Agent，第二栏展示该角色的全部会话及实时状态，第三栏展示当前会话内容；在项目文件浏览模式下，预览区会取代会话内容（详见 [项目文件浏览](./file-browser.md)）。运行状态属于具体会话，同一个 Agent 可以同时拥有多个会话。

下一步阅读：[模型配置](./model-providers.md)（配好模型才能真正对话）、[MCP 与外部服务](./mcp.md)、[项目与 Agent](./projects-agents.md)（了解项目目录与 Agent 体系）。