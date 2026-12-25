# 项目定时任务

> 本文解决什么问题：如何为项目配置定时任务（命令 / 模型 / 命令+模型），以及运行记录与兼容性。适合需要让项目按时间自动执行工作的读者阅读。

定时任务在项目设置页面配置。支持每隔一段时间、每天、工作日、每周、每月以及指定时间仅运行一次，也可以手动立即运行。

每个任务由两个可选阶段组成，因此分三类：

| 类型 | 配置 | 行为 |
|---|---|---|
| 纯命令 | `command` | 到点直接 `bash -c` 执行，**不创建会话、不消耗 token** |
| 纯模型 | `llm` | 把提示词交给指定角色执行，产生会话 |
| 命令 + 模型 | 两者 | 先跑命令，再把输出（`{{stdout}}` / `{{exitCode}}` / `{{logPath}}` / `{{durationMs}}`）交给模型出结论 |

- 命令段可配 `timeoutSec`（默认 900）与 `concurrency`（`skip` 重叠跳过 / `queue` 允许并行），由 `bash -c` 在项目目录执行，环境变量沿用容器全局配置。
- 模型段可配 `agent`（`assistant` 或 `agent:<项目内Agent>`）、`session`（`ephemeral` 每次新建 / `persistent` 沿用会话）、`onCommandFailure`（命令失败时是否继续交给模型）与 `reportTo`（`none` / `main`）。
- 每次运行都是一个 Durable 任务（`pibox.schedule.command` + 子任务 `pibox.schedule.llm`），带 `abandonOnRestart`：进程重启时中断而不重跑，避免重复执行有副作用的命令。
- 运行日志：`<项目>/.pi/schedule-logs/<任务 id>/<YYYYmmdd-HHMMSS>.log`（含命令输出与模型回答，`latest.log` 指向最近一次），单次输出上限可配（默认 20 MB）。
- 任务定义与最近运行记录保存在 **durable 文档**中（每项目一个成员文档，原 `<项目>/.pi/schedules.json` 已迁入），Durable 执行状态与完整会话历史保存在 SQLite 中。没有 `command` / `llm` 字段的旧任务（只有 `prompt`）继续按「纯模型」执行，以保持兼容。

任务与数据库的保留策略见 [系统维护](./data-cleanup.md)。