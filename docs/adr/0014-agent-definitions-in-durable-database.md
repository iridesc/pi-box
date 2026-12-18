# Agent 定义统一存入 pi-durable 数据库，废除全局 Agent 库

所有 Agent 定义（项目助理、元项目助理及其直属 Agent、各项目的子 Agent）统一存入 pi-durable 数据库的文档族，文件层一次性导入后废除；全局 Agent 库概念废除；元项目「API 禁写」特例规则删除，所有 Agent 一视同仁，写入只走 Web UI / API。运行态链路不变：spawn 时读数据库定义 → 转成 `configure()` 变更写入新会话的 `pi.agent`。

（编号：按 docs/adr/ 现有最大编号顺延；本决策取 0014，与现有编号（最大 0013）不冲突。论证依据：spec #153 的 Implementation Decisions。）

## 背景

Agent 定义以 Markdown 文件散落在四处：全局库、项目 `.pi/agents/`、项目 `.pi/assistant.md`、元项目目录。这带来三个问题：

- **全局库概念空置**：全局 Agent 库无人使用，加载链「项目 → 全局兜底」是纯复杂度（ADR 0002 描述的启用语义从未成为实际用法）。
- **双真相并存**：定义在文件、会话运行态在数据库，同一件事有两个真相来源，心智负担大。
- **元项目特例**：元项目 Agent 因「文件在宿主机」被迫走「API 禁写、手编文件」的特例规则，管理台无法管理平台自身的 Agent。

## 决策

- **存储介质与形态**：pi-durable 的 `defineDocFamily`，kind `pibox.agent-defs`，version 1，scope `"session"`，history `"rewindable"`（每次编辑留 revision，可 `snapshotAsOf` 回读与回滚），`family: true`。
- **key 设计**：`<项目名>/<agentPath>`；元项目用 `meta/<agentPath>`；助理为保留 key `<项目>/@assistant` 与 `meta/@assistant`。`@` 在 Agent 名字符集中非法，保留 key 与用户 key 天然无冲突，不新增字段。
- **值内容**：icon、model、tools、mcps、mcpTools、skills、直属 Agent 引用列表、locked、spawnSession、heredity 等原 frontmatter 字段 + instructions（原正文提示词）全量入库。
- **层级语义**：沿用「路径层级决定 Agent 父子关系」——ADR 0001 的层级语义不变，仅存储介质从磁盘目录变为 family key 路径。
- **助理特殊身份保留**：根会话（actorType assistant）、定时任务默认目标、subagent 工具强制注入，全部跟随保留 key `@assistant` 生效，不降级为普通 Agent。
- **迁移**：新版本首次启动扫描旧文件（项目 `assistant.md`、项目 `.pi/agents/` 全树、元项目目录）→ 导入数据库 → 成功后删除旧文件。导入幂等：数据库中已存在的定义不重复导入、不覆盖。
- **写入路径**：仅 Web UI / API；删除「元项目 Agent 不可通过 API 创建/修改/删除」的限制与「元项目助理文件受保护」限制。
- **废除全局 Agent 库**：删除全局库目录常量、`/api/global-agents` 路由、启动时创建目录与日志、助理直属引用里的全局名过滤逻辑；GLOSSARY 删除「全局 Agent」「启用」词条；ADR 0002 由本 ADR 标记 superseded。
- **运行态不变**：spawn/派发时读数据库定义 → 转成 `configure()` 变更写入新会话的 `pi.agent`；定义修改从下次派发生效，运行中会话不热更新。
- **既有行为等价**：改名/删除/迁移会话引用、配置同步与回滚等既有行为在数据库形态下保持等价（现有回滚测试语义迁移到数据库形态）。

## 备选方案（否决记录）

- **文件层与数据库并存**（文件为真相来源、数据库做镜像）：否决。双真相并存正是本决策要消灭的问题；镜像方案还要解决同步失败与冲突，复杂度只增不减。
- **保留全局 Agent 库概念**（仅把存储介质从文件换成数据库）：否决。全局库概念一直空置，「项目 → 全局兜底」加载链是纯复杂度；确有跨项目复用需求时再另行立项，不预支这个概念。
- **保留元项目「API 禁写」特例**：否决。该特例的成立前提是「文件在宿主机、平台进程不该碰」；定义入库后这个前提消失，保留特例等于逼平台管理员登宿主机手编文件，且让 API 层多一条特判。防线的载体从「文件只读」变为 API 层自身（当前不做额外权限限制，按用户决策）。
- **定义热更新到运行中会话**：否决（明确不做，属 spec Out of Scope）。`configure()` 的语义是会话创建时固化定义；热更新会改变运行中会话的行为语义，与「定义修改从下次派发生效」的既有口径冲突。

## 影响

- `GLOSSARY.md`：删除「全局 Agent」「启用」词条，修订「Agent 定义」为数据库存储语义；「元项目」「Agent 树」等相关词条随之对齐（介质从磁盘目录变为 key 路径）。
- ADR 0002（全局 Agent 库保持扁平）标记 superseded，指向本 ADR；ADR 0001 的层级语义不变，不标记。
- Agent 定义每次编辑保留 revision 历史，可回读、可回滚，提示词改坏能恢复、可审计。
- 旧 `.md` 定义文件在成功导入后删除；导入幂等，重复启动不会重复导入或覆盖。
- 元项目管理不再需要登宿主机手编文件；助理与直属 Agent 通过保留 key `@assistant` 表达特殊身份。
- `pi.agent`（AgentDoc）运行态语义、spawn/configure 派发链路不变；定义修改从下次派发生效。