# pi-box Documentation Index

English | [中文](README.zh-CN.md)

> The two READMEs are kept in sync; when you change one, update the other.

> What this page is for: it indexes the manual documents under `docs/guide/`, plus a "original README section → new location" migration map. It is meant for readers who arrive from the README and want to go straight to a topic.

## Guide Index (docs/guide/)

| Document | Description |
|---|---|
| [Quick Start](guide/quickstart.md) | What pi-box is, the directory architecture, and how to run it on your own machine and open the console |
| [Model Configuration](guide/model-providers.md) | The two layers of providers and models, built-in and self-hosted providers, the default model, configuration persistence and production image deployment |
| [MCP & External Services](guide/mcp.md) | pi-box does not bundle an MCP server; how to deploy an external service and connect it in the console |
| [Skill Management](guide/skills.md) | Where the skill library lives, per-role enablement, the `read` hard dependency, the injection mechanism and the upload API |
| [Project Schedules](guide/schedules.md) | The three shapes of a schedule (command / model / command + model), run logs and compatibility |
| [Projects & Agents](guide/projects-agents.md) | The `/workspace` project structure, the Assistant and the Agent hierarchy, `sessionMode` and `heredity` |
| [Project Sharing](guide/project-share.md) | Project package export / import: default values in the selection panel, the boundary of package contents (no conversation history and no report bodies), and the reject-on-conflict policy |
| [Project File Browsing](guide/file-browser.md) | Browsing / previewing / downloading / uploading in the file tree, its security boundaries and its API |
| [Meta Project (pi-box-expert)](guide/meta-project.md) | The positioning, capability boundaries and host-machine modification method of the platform-administrator project |
| [System Maintenance](guide/data-cleanup.md) | Log and database retention policies, maintenance windows and the security boundaries of cleanup |
| [Operations](guide/operations.md) | Persistence and backup, common commands, environment variables, security recommendations and isolated instances (development verification) |
| [Large-image Handling](guide/image-handling.md) | Slicing rules for tall images and proportional scaling, side-length thresholds and slice overlap parameters |
| [Branding](guide/branding.md) | The UI entry points for customizing the browser tab title and icon, their persistence and their API |
| [UI Component Guidelines](guide/ui-components.md) | The single canonical way to write each control, plus counter-examples (Toggle Switch, single-select dropdown, Disabled State, Help Tip, tree guide lines) |

## Migration Map (original README section → new location)

This table corresponds line by line to the section titles from before the README was restructured, so that long-time readers and old links can find where the original text now lives:

| Original README section | New location |
|---|---|
| （标题引言：pi-box 是什么） | [quickstart.md](guide/quickstart.md) |
| 架构 | [quickstart.md](guide/quickstart.md#架构) |
| 启动 | [quickstart.md](guide/quickstart.md#启动) |
| 隔离实例（开发验证） | [operations.md](guide/operations.md#隔离实例开发验证) |
| MCP 与外部服务 | [mcp.md](guide/mcp.md) |
| 模型配置（提供商与模型） | [model-providers.md](guide/model-providers.md) |
| 大图处理（切块与缩放） | [image-handling.md](guide/image-handling.md) |
| 品牌（标签页标题与图标） | [branding.md](guide/branding.md) |
| 项目数据（含 sessionMode / heredity / Agent 层级 / 直属 Agent 管理 / 删除项目） | [projects-agents.md](guide/projects-agents.md) |
| 项目文件浏览 | [file-browser.md](guide/file-browser.md) |
| 元项目（pi-box-expert）（含各小节：区别 / 工具 / 能做什么 / 使用 / 改提示词 / 加 Agent） | [meta-project.md](guide/meta-project.md) |
| Skill 管理（含各小节：技能库 / 谁在用 / read 硬依赖 / 注入机制 / 上传与管理） | [skills.md](guide/skills.md) |
| 项目定时任务 | [schedules.md](guide/schedules.md) |
| 系统维护 | [data-cleanup.md](guide/data-cleanup.md) |
| 持久化与备份 | [operations.md](guide/operations.md#持久化与备份) |
| 常用命令 | [operations.md](guide/operations.md#常用命令) |
| 环境变量 | [operations.md](guide/operations.md#环境变量) |
| 安全建议 | [operations.md](guide/operations.md#安全建议) |

> During the migration, the fact-check list was used to correct descriptions that no longer matched the implementation: the image address is now unified to `ghcr.io/iridesc/pi-box:latest`; the UI layout description was rewritten to match the current three-column layout on main (it no longer claims that "the fourth column shows the Durable task graph" — the fourth column only appears as the preview area in File Browser mode).

## License

This project is licensed under the [MIT License](../LICENSE) (standard full MIT text, copyright line `Copyright (c) 2026 iridesc`).

## Repository Metadata (manual settings checklist)

The two items below **can only be changed on the GitHub repository settings page (Settings → General) — code cannot do it for you**, so repository administrators should apply them as listed:

| Field | Suggested value |
|---|---|
| Description | `多项目、多 Agent 的持久化 AI 工作台：会话/定时任务落盘可恢复，自托管 Docker，MCP 接入` (built around "a durable console for multiple projects and multiple Agents"; do not reuse the old description that mentions the deprecated pi-web / cron wording) |
| Topics | `pi-box` · `agent` · `multi-agent` · `ai` · `llm` · `self-hosted` · `docker` · `mcp` · `durable` · `automation` |

> Settings entry: repository home page → Settings → General → Description / Topics. The LICENSE file has already been committed at the repository root, and GitHub recognizes it as MIT automatically.
