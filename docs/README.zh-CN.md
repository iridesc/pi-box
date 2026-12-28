# pi-box 文档索引

[English](README.md) | 中文

> 两份 README 内容等价；改动其一请同步另一份。

> 本文解决什么问题：为 `docs/guide/` 下的手册文档提供索引，以及「原 README 章节 → 新位置」迁移映射表。适合从 README 跳转过来、想直达某个主题的读者阅读。

## 指南目录（docs/guide/）

| 文档 | 说明 |
|---|---|
| [快速开始](guide/quickstart.md) | pi-box 是什么、目录架构，以及如何在自己的机器上跑起来并打开管理台 |
| [模型配置](guide/model-providers.md) | 提供商与模型两层概念、内置/自建提供商、默认模型、配置持久化与生产镜像部署 |
| [MCP 与外部服务](guide/mcp.md) | pi-box 不内置 MCP 服务；如何部署外部服务并在管理台接入 |
| [Skill 管理](guide/skills.md) | 技能库位置、角色级启用、read 硬依赖、注入机制与上传 API |
| [项目定时任务](guide/schedules.md) | 定时任务的三类形态（命令/模型/命令+模型）、运行日志与兼容性 |
| [项目与 Agent](guide/projects-agents.md) | `/workspace` 项目结构、项目助理与 Agent 层级、`sessionMode` 与 `heredity` |
| [项目分享](guide/project-share.md) | 项目包导出 / 导入：勾选面板默认值、包内容边界（不含会话历史与报告正文）与冲突即拒绝策略 |
| [项目文件浏览](guide/file-browser.md) | 文件树的浏览/预览/下载/上传能力、安全边界与接口 |
| [元项目（pi-box-expert）](guide/meta-project.md) | 平台级管理员项目的定位、能力边界与宿主机修改方式 |
| [系统维护](guide/data-cleanup.md) | 日志与数据库保留策略、维护窗口与清理安全边界 |
| [运维操作](guide/operations.md) | 持久化与备份、常用命令、环境变量、安全建议与隔离实例（开发验证） |
| [大图处理](guide/image-handling.md) | 长条图切块与等比缩放规则、边长阈值与切块重叠参数 |
| [品牌](guide/branding.md) | 自定义浏览器标签页标题与图标的界面入口、持久化与接口 |
| [UI 组件规范](guide/ui-components.md) | 每类控件唯一写法 + 反例（启用开关、下拉单选、禁用态、帮助提示、树状引导线） |

## 迁移映射表（原 README 章节 → 新位置）

本表逐条对应 README 重构前的章节标题，方便老读者与老链接找到原文位置：

| 原 README 章节 | 新位置 |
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

> 迁移时按事实核对清单修正了与当前实现不符的描述：镜像地址统一为 `ghcr.io/iridesc/pi-box:latest`；界面布局按当前 main 的三栏实现改写（不再宣称「第四栏展示 Durable 任务图」，第四栏仅在文件浏览模式作为预览区出现）。

## 许可证

本项目采用 [MIT 许可证](../LICENSE)（标准 MIT 全文，版权行 `Copyright (c) 2026 iridesc`）。

## 仓库元信息（人工设置清单）

以下两项**只能在 GitHub 仓库设置页（Settings → General）修改，代码无法代劳**，请仓库管理员照单执行：

| 字段 | 建议值 |
|---|---|
| Description | `多项目、多 Agent 的持久化 AI 工作台：会话/定时任务落盘可恢复，自托管 Docker，MCP 接入`（围绕「多项目、多 Agent 的持久化管理台」；不要沿用含已废弃 pi-web / cron 说法的旧描述） |
| Topics | `pi-box` · `agent` · `multi-agent` · `ai` · `llm` · `self-hosted` · `docker` · `mcp` · `durable` · `automation` |

> 设置入口：仓库主页 → Settings → General → Description / Topics。LICENSE 文件已随本票提交（仓库根目录），GitHub 会自动识别为 MIT。
