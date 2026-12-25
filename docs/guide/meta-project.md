# 元项目（pi-box-expert）

> 本文解决什么问题：什么是元项目、它能做什么、如何维护它。适合需要做平台级管理的读者阅读。

pi-box 启动时会在 `agent-home/.pi/agent/meta/` 下安装一个**身份特殊的内置项目**，代号 `pi-box-expert`。它不是用户创建的业务项目，而是平台级的“管理员项目”，在左侧项目列表中始终排在最前面，标记为 🔧。它的助理与 Agent 定义存在 durable 数据库中（key 前缀 `meta/`，助理为保留 key `meta/@assistant`），与业务项目走同一套 Web UI / API 维护（ADR 0014）。

## 与业务项目的区别

| 维度 | 业务项目 | 元项目 |
|---|---|---|
| 位置 | `/workspace/<name>/` | `/home/agent/.pi/agent/meta/` |
| 创建方式 | UI “+ 新建项目” | 镜像内置，首启自动安装 |
| 项目助理提示词 | 业务定位、可改 | 默认提示词写死为管理员身份（代码内置），界面同样可改 |
| 助理与 Agent 定义 | durable 数据库，key `<项目>/@assistant`、`<项目>/<agentPath>` | durable 数据库，key 前缀 `meta/`（`meta/@assistant`、`meta/<agentPath>`），业务项目助理看不到 |
| Agent 创建 | UI / API 可创建 | UI / API 可创建（同一套，key 前缀 `meta/`） |
| 面向客户 | 交互主题 | 平台管理 |
| `name === "meta"` | 拒绝 | 占位名 |

## 元项目助理的工具（固定，不可关闭）

元项目助理的 `read / write / edit / bash` 是**平台强制项**：界面上这四项显示 🔒 必需且不可取消，「不可关闭」是运行时语义——运行时由后端强制合并一次，不依赖任何文件约定。它的提示词与工具配置在界面上与业务项目同样维护（定义存数据库，key `meta/@assistant`）。

因此它提示词里描述的「查源码 / 调后端 API / 改项目配置」是真能用的。

## 元项目能做什么

- **读**：所有业务项目的源码与任意文件；所有业务项目的助理 / Agent / 定时任务定义（经后端 API 从数据库读取）；业务项目助理的 Durable 会话（只读 snapshot）。
- **读写**：业务项目的助理提示词、Agent 定义、定时任务；全局 `config.json`（仍是文件）与 UI 偏好、MCP 配置等 durable 文档；自己的直属 Agent。
- **不能做**：给业务项目助理的会话发消息 / reset / abort；调用 `/api/schedules/run` 触发业务项目的 schedule；删除被锁定（locked）的预置 Agent。

## 怎么使用

1. 启动后在左侧项目列表最上面看到 🔧 `meta（元项目）`。
2. 点开它，与 `pi-box-expert` 助理对话；典型问题：
   - “帮我看看 /workspace 下所有项目状态怎么样”
   - “优化 `test` 项目的助理提示词”
   - “为 `travel` 加一个每天 9 点总结昨日日志的定时任务”
   - “在元项目新建一个 `code-reviewer` Agent”
3. 元项目助理会调 `bash` + 后端 API 读写文件与配置，操作透明可追。

## 怎么修改元项目助理提示词

助理定义存在 durable 数据库（key `meta/@assistant`），与业务项目一样在 Web UI 里修改保存即可；定义修改从下次派发生效，运行中会话不热更新。

> 历史口径：旧版 pi-box 把助理提示词存为宿主机文件 `agent-home/.pi/agent/meta/assistant.md`（`chmod 444` 只读、镜像 seed 同步）。新版首次启动会把该文件导入数据库后删除，文件不再是真相来源；镜像里的 `pi-boxd/seed/meta/assistant.md` 仅作为首次安装的迁移来源保留。

## 元项目 Agent 怎么加

与业务项目一样，在 Web UI（或同一套 API）里创建；定义存入 durable 数据库，key 为 `meta/<agentPath>`。

锁定（`locked: true`）的定义受保护、不可删除；被锁定的 Agent 在 UI 中显示 🔒，子树里有锁定后代时整次删除会被拒绝（locked 语义与文件时代一致）。预置 Agent 一般保持锁定以防误删；「软停用」只需把定义的 `tools` 改为空数组 `[]`，助理仍然在但 Agent 不会被 spawn。