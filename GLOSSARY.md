# pi-box

pi-box 是一个多项目 Agent 管理台：把持久化会话能力包装成项目、助理、多级 Agent、定时任务、报告与文件浏览的统一界面。

## 语言

### 层级结构

**项目助理（Assistant）**:
一个项目的根 Agent，唯一且常驻；负责理解意图并把工作派发出去。
_Avoid_: 根 agent、元 agent

**助理名（Assistant Name）**:
助理的唯一名字。一个助理只有一个名字：它既是界面上的称呼，也是会话元数据、报告 actor 与运行态提示词里用的那一个字符串。未设置时用默认名（业务项目「助理」，元项目「元项目助理」）；与项目内 Agent 重名不被允许；改名不改写历史会话元数据。决策过程见 `docs/adr/0017-assistant-has-a-single-name.md`。
_Avoid_: 显示名、别名、程序名、昵称

**Agent 定义（Definition）**:
一个 Agent 的静态配置：提示词、模型、工具集、以及它在层级中的位置。统一定义存放在 pi-durable 数据库文档族中（session scope、可回溯 rewindable），以 key 路径标识（`<项目>/<agentPath>`，元项目为 `meta/<agentPath>`，助理为保留 key `@assistant`）；每次编辑保留 revision 历史，可回读与回滚。决策过程见 `docs/adr/0014-agent-definitions-in-durable-database.md`。
_Avoid_: 角色、配置文件

**Agent 会话（Session）**:
一个 Agent 定义的一次运行实例。同一个定义可以有多个会话。
_Avoid_: 子 agent 会话

**Agent 路径（Path）**:
Agent 在所属范围内的唯一标识，由其所在层级决定，形如 `research`、`research/web`。派发时用它指认目标。
_Avoid_: 名字（名字只在同级内唯一）

**直属 Agent**:
与自己只差一层的 Agent。助理的直属 Agent 是项目内第一层；某个 Agent 的直属 Agent 是它的下一层。
_Avoid_: 子 agent、下级

**后代 Agent**:
任意深度的下级，包含直属 Agent。只在删除与级联场景中作为整体出现。
_Avoid_: 子 agent、子孙 agent

**派发（Dispatch）**:
把任务交给直属 Agent 并接收其回答的动作。回答逐级向上回流。
_Avoid_: 委派、下发、调用

**会话模式（Session Mode）**:
一次派发请求所声明的会话取用方式：复用（沿用该 Agent 当前的会话，没有就新建）或新建（每次新建一个互不影响、可并发的会话）。它是逐次任务的属性，由派发方在这一次派发时声明；`subagent` 的 `session` 参数在 spawn 时必填，无回落默认。被派发方定义上的声明见「强制会话模式」与「会话模式倾向」。
_Avoid_: 会话策略、会话选项、全局开关

**强制会话模式（Forced Session Mode）**:
写在**被派发方**自己的定义上的会话模式声明 `sessionMode: new! | reuse!`（`!` 后缀 = 强制），声明"这个 Agent 的会话形态是什么"：本次 `session` 与强制声明冲突时直接报错，不创建会话、不改任何状态，由调用方纠正后重试；一致时按声明执行。决策过程见 `docs/adr/0030-agent-session-mode-declared-on-self.md`（取代 ADR 0008 的发起方强制做法）。
_Avoid_: 默认会话模式、覆盖模式、兜底模式、发起方强制模式

**会话模式倾向（Session Mode Preference）**:
写在被派发方定义上的非强制会话模式声明 `sessionMode: new | reuse`：表达该 Agent 的会话形态倾向并注入在派发方的层级提示词里，但派发方有权违背——本次 `session` 与倾向声明相反时放行，按本次调用执行。
_Avoid_: 建议模式、软性强制、默认值

**未指定（会话模式）（Unspecified Session Mode）**:
被派发方定义上没有 `sessionMode` 声明时的状态：对派发无任何约束，会话取用完全由本次必填的 `session` 参数决定；它不是"回落到某个默认模式"，因为不存在回落默认。
_Avoid_: 默认模式、回落模式、未配置模式

**遗传提示词（Heredity）**:
沿 Agent 树「外 → 内」继承的一组约定短句：系统、项目助理与各层 Agent 都可声明条目，运行期按「系统 → 项目根 → 祖先链 → 自己」拼成链注入会话上下文；一条条目只出现在「自己 + 自己的后代」的链里，兄弟分支与祖先看不到。它是继承链而不是提示词副本——改一处定义即对整棵子树生效；它也不改变派发行为，只改变上下文里可见的约定内容，因此与会话模式（派发时声明的会话取用方式）、强制会话模式（约束派发行为的声明）是两回事。系统级条目存在平台 durable 文档里（kind `pibox.heredity`），不再是一份独立的 JSON 文件。决策过程见 `docs/adr/0011-heredity-chain-along-agent-tree.md`。
_Avoid_: 继承提示词、父级提示词、上级提示词、系统提示词（system prompt 指整个系统提示）

### Agent 的来源与归属

**项目 Agent**:
属于某个项目、随该项目生效的 Agent。
_Avoid_: 私有 agent、局部 agent

**元项目（Meta Project）**:
以平台管理员视角组织的管理项目，不属于任何业务项目；其助理与 Agent 定义与其他项目一视同仁，统一通过 Web UI / API 管理。
_Avoid_: 超级项目、平台项目

**锁定（Locked）**:
Agent 定义被标记为受保护，不可被删除或改写。锁定的后代会阻止其上级被删除。
_Avoid_: 冻结、保护

### 定时任务的运行与并发

**运行锁（Schedule Lock）**:
一个定时任务在同一时刻只允许一轮运行处于活跃状态的所有权标记。一轮运行从进入执行阶段起持有它，直到到达终态（完成、失败或中止）才释放；持有期间新触发的轮次按并发策略处理。持有者已死亡的锁视为陈旧锁，可被下一轮抢占，无需人工清理。
_Avoid_: 文件锁、进程锁、互斥量

**skipped-running**:
定时任务一轮的终态之一：本轮触发时发现同一任务仍有活跃运行，且并发策略为 skip，于是跳过执行并留痕。跳过不是失败，也不会补跑。
_Avoid_: 静默跳过、丢弃

**concurrency: skip / queue**:
定时任务发现同一任务仍有活跃运行时的并发策略。skip 表示跳过本轮并记为 skipped-running；queue 表示照常执行本轮，不做排队等待。两种策略的运行都受运行锁保护，区别只在抢不到活跃运行时的行为。
_Avoid_: 并发度、排队补跑

**跳过退出码（Noop Exit Code）**:
定时任务命令段的一个约定运行信号：命令以约定退出码结束时表达「本轮正常完成但无内容」。它是逐任务的信号约定，不是全局退出码约定；其余退出码保持原有失败语义。
_Avoid_: 全局退出码约定、魔法数字（无文档约定）

**skipped（空跳）**:
定时任务一轮的终态之一：命令段给出跳过退出码信号，LLM 段被跳过，本轮记为 skipped（纯命令任务则记为 completed 并带空跳标记）。它表示「本轮无内容」，与 skipped-running（上一轮仍在运行）和 failed 都不同；不标失败、不回流主会话。
_Avoid_: 失败、静默丢弃

### 项目生命周期

**项目删除（硬删除）**:
删除项目即项目目录与其下全部会话历史一并物理销毁，不可恢复、不提供恢复入口。
_Avoid_: 软删除、回收站、归档

**孤儿会话**:
会话元数据中的项目名指向已不存在项目的会话。孤儿会话的清理入口只接受孤儿（集合校验在路由层），与可以删任意会话的「会话删除」不是同一入口。
_Avoid_: 残留会话、僵尸会话

**会话删除（Conversation Delete）**:
用户确认后以**在线记账 + 延迟物理销毁**删除一条会话：先写一条持久化、幂等、可追溯的待销毁记录（先记账后隐藏；记账失败则删除失败、会话保持可见），记账成功后该会话立刻从界面与接口不可见（**不可恢复、无恢复入口**）；物理销毁在下一个**空闲维护窗口**完成，删净该会话及其 entries、submissions、documents（含 revisions）与属主任务 tasks，清理成功摘账、失败保留账本等下一次。**删除不中止其它会话的任务**，不触发全局保留期清理与 VACUUM，也不再连带删除同属主任务下的兄弟会话；指向被删会话的定时任务一并停用并在界面回传清单。目标会话自身正在忙（仍有未结束任务）时拒绝删除并提示先终止会话，**不自动中止**，也不检查其它会话的运行状态。入口只在会话列表条目；**主会话不做特殊处理**、同样可删（沿用 ADR 0013 裁决）：删后就是没有（重启也不补建）；需要时按需新建一个同 cwd 的新主会话（新 id，旧历史已随物理销毁销毁）：定时任务触发时没找到项目助理会话、页面按角色建会话、新建项目。决策过程见 `docs/adr/0016-conversation-delete-zero-collateral.md`（修订 `docs/adr/0013-conversation-delete-hard-destroy.md` 的执行通道与「不中止任务」落地口径）。
_Avoid_: 软删除、回收站、归档、清理孤儿（只限孤儿会话）、终止会话（中止任务不等于删除）、即时物理销毁（旧口径）

**待销毁会话（Pending-Destroy Conversation）**:
已记入账本、尚未物理销毁的会话：删除请求已写入待销毁记录，界面与接口已不可见（从状态快照、会话详情与会话列表排除），等待下一个空闲**维护窗口**执行物理销毁。**不可恢复、不提供恢复入口**；等待期间数据仍可能在库中，备份里也可能仍有一份（已知代价）。
_Avoid_: 软删除、回收站、归档、停用会话（删除不可恢复，没有停用态）

**维护窗口（Maintenance Window）**:
平台停调度 / 关 Harness / 离线清理 / 重建的时段，是物理销毁类动作（项目删除、待销毁会话的物理销毁、孤儿清理、每日清理）的共用执行通道，只在空闲（没有运行中任务）时执行、共用同一个离线清理器，不新开第二个写连接。新的会话删除口径下，删除请求本身不再进入维护窗口。
_Avoid_: 重启窗口、停机时段、全站维护（不区分空闲触发条件时）

**维护态快照（Maintenance Snapshot）**:
维护期间对外提供的状态：内容取上一份可用快照，并携带维护标记（步骤 / 原因 / 开始时间）；前端识别维护标记后保留本地数据并显示「维护中（步骤 X）」横幅。**不以空值冒充正常语义**（不返回空的项目与会话列表、不把凭据置成未配置）；非 2xx 响应不得当作状态使用。
_Avoid_: 空快照、清空的快照、降级快照（降级会话是另一概念）

### 会话详情与快照

**会话详情（Conversation Detail）**:
打开会话时前端向服务端请求的该会话消息序列；新版语义为尾部优先分页并可增量拉取。
_Avoid_: 全量历史、会话全量接口

**对话轮次（Conversation Turn）**:
以一条用户消息为起点、到该轮助手输出结束的一段对话；用于会话详情的完整性判定（不得把一轮切成两半）。
_Avoid_: 轮次（在定时任务语境下指一轮运行）、turn

**增量拉取（Incremental Fetch）**:
只请求上次已见之后新增消息的读取方式。
_Avoid_: 刷新、重新拉全量

**快照静态块（Snapshot Static Block）**:
管理台快照中不随运行状态变化的部分（Agent 定义树、助理提示词、项目图标、定时任务配置）。
_Avoid_: 静态资源、缓存

**会话提示词（Conversation Prompt）**:
一个会话当前生效的系统提示词 = 角色提示词 + 平台注入的各段；展示以会话库中**实际发送过的那份**为准（transcript 回放），不按当前配置现算。只读接口 `GET /api/prompt` 返回该回放结果；尚无请求时降级展示占位文案并附角色提示词快照。决策见 `docs/adr/0021-conversation-prompt-replay-not-recomputed.md`。
_Avoid_: 提示词原文、原始提示词

### 事件流与连接健康

**事件流心跳（Event Stream Heartbeat）**:
服务端事件流（SSE）周期性发送的**具名事件帧**（`event: heartbeat`，数据 `{"t":<Unix ms>}`）：客户端显式监听并刷新连接健康判据。注释行只承担中间代理保活，不承载客户端语义。决策过程见 `docs/adr/0022-sse-heartbeat-and-change-proportional-pruning.md`。
_Avoid_: ping 注释、注释行心跳（客户端收不到注释行，心跳不是注释）

**状态变更集（State Change Set）**:
事件流一次推送里只含本次真正变化的动态状态：会话集合按会话 id 求新增 / 删除 / 字段变化，其余动态数据按顶层键整键比较。与「增量拉取」（会话详情的读取方式）是两个概念。
_Avoid_: 整包重推、增量拉取（那是读取语义，不是推送语义）

**连接健康判据（Connection Health Criterion）**:
客户端判定事件流连接「还活着」的依据：最近一次收到**心跳或数据**。只有完全收不到任何字节超过静默阈值（25s）才判死重连；安静期只有心跳时不判死。取代旧的「收到数据」判据（那会让健康连接被自己的看门狗掉断）。
_Avoid_: 「收到数据才算活」（旧判据，已被取代）

### 回复区与处理过程框

**回复区（Agent Response）**:
会话详情里承载一轮对话 Agent 输出的整块框（`section.agent-response`）：含标题（运行中「Agent 正在处理…」、结束后「Agent 回复」）、**处理过程框**与该轮最终回复文字；运行中展开并自动跟随最新步骤。
_Avoid_: 回复框、Agent 回复框、输出框

**处理过程框（Agent Process）**:
**回复区**内收纳本轮执行步骤的可折叠框（`details.agent-process`）：摘要行为「处理过程 · N 个步骤」，每个执行动作对应一个步骤（`details.agent-step`）；运行中默认展开，该轮结束后整框折叠、只剩最终回复文字。
_Avoid_: 步骤框、执行过程框、日志框

**滚动区（步骤列表）**:
**处理过程框**内唯一的滚动容器（`div.agent-process-list`）：自持高度上限与内滚（CSS 变量 `--agent-process-list-max-height`，量级 `min(60vh, 560px)`），展开的步骤内容随它一起滚、不带动外层页面；运行中默认贴底跟随最新步骤，用户手动上翻后不再被拽回。滚动能力不依赖 `<details>` 的布局假设（见 ADR 0018）。
_Avoid_: 框内滚动、details 内容区

**步骤展开状态记忆**:
处理过程框及其步骤的展开/折叠状态用**稳定键**（会话 id + entry id + 步骤序号或工具调用 id）记忆：状态存在模块级 Map/Set 里、不依赖 DOM 引用，因此运行中轮询触发的增量重绘（`renderConversationTurn` 整轮重建节点）之后仍能按键恢复，用户点开的步骤不会被下一轮刷新合上。本轮决策与约束见 ADR 0025（`docs/adr/0025-process-step-items-not-flex-compressed.md`）与 ADR 0018；实现位置 `pi-boxd/web/app.js` 的 `renderConversationTurn`。
_Avoid_: DOM 状态记忆、节点引用展开态

**token 速率（估算）**:
运行中回复区展示的每秒 token 生成速度**估算值**：pi-box 的会话详情是轮询快照（约 500ms 一次）而非 token 级流，速率按「估算 token 增量 / 两次快照时间差」算出并标注为估算。估算口径：CJK 约 1 token/字，其余字符约 4 chars/token；无数据（首轮快照、无增量）时不显示。实现位置 `pi-boxd/web/app.js`（运行中回复区统计展示）。
_Avoid_: 实测速率、真实 token/s

### 引导队列与合并引导

**引导（Steer）**:
会话的 Agent 正在执行时，用户插话补充意图或纠偏的那条消息：它不打断 Agent 当前步骤，等 durable 在下一个阶段边界把它 placed 进会话流后，才成为会话流里的一条消息。决策过程见 `docs/adr/0029-steer-queue-overlay-and-batched-steer.md`。
_Avoid_: 插断消息、中断（steer 不打断执行）、追问（follow-up 是另一概念，`followUp` 语义不在本词条范围）

**后续（Follow-up）**:
Agent 执行中发出的消息，等 Agent 这一整轮执行完、由 durable 在轮末（final）边界 placed 进会话流，与**引导（Steer）**（下一个阶段边界插入）并列；排队期间在**后续队列**中可见、可撤回，不做乐观插入会话流。`followUp` 仍只在轮末被 durable 消费，`followUpMode` 不因此改变。决策过程见 `docs/adr/0029-steer-queue-overlay-and-batched-steer.md`（文末修订注记）。
_Avoid_: 引导（后续不打断中途执行，引导才插话）、延迟发送（后续是独立的排队条目，不是延时的普通发送）

**引导队列（Steer Queue）**:
引导在服务端 durable `pi.inbox` 中排队形成的队列，只含尚未 placed（状态 `queued`）的 steer——**只含引导，不含后续**（`mode:"followUp"` 的条目另行构成**后续队列**）：队列以服务端 durable 队列为**唯一真相**，前端不另造内存排队状态；条目从 `queued` 变 `placed`（durable 已把它 append 为会话流 entry，带 entryId）后不再属于队列。排队中的 steer 经服务端只读接口可见。
_Avoid_: 前端内存队列、本地待发列表（真相在服务端，不在前端）

**后续队列（Follow-up Queue）**:
服务端 durable `pi.inbox` 中 `mode:"followUp"` 的 queued 条目构成的队列，与**引导队列**并列：真相同样在服务端 durable 队列，前端不另造内存排队状态；条目从 `queued` 变 `placed`（轮末被 placed，带 entryId）后不再属于队列。排队中的后续经服务端只读接口可见、可撤回。
_Avoid_: 前端内存队列、本地待发列表（真相在服务端，不在前端）

**引导悬浮框（Steer Queue Popover）**:
贴在输入区上边缘（非 modal）的悬浮列表，同时展示**引导队列**与**后续队列**两组尚未 placed 的条目：引导组每条带「引导」标识（引导配色），后续组每条带「后续」标识（另一套配色，与引导以颜色和标识区分）；引导组只含 steer，不含 followUp。每条带内容摘要与撤回按钮；可继续写并叠加在下面，输入区照常可用。某条从 `queued` 变 `placed` 时（引导在阶段边界、后续在轮末），其悬浮框播放「插入到会话流」的过渡动画并从队列移除。撤回对两组队列都只对有 `queued` 有效：撤回成功后内容放回输入框继续编辑；已 placed 的撤回返回 `already_placed`，照常播插入动画。
_Avoid_: 弹窗 / modal（悬浮框贴输入区、不遮会话）、提示气泡（tooltip）

**合并引导（Batched Steer）**:
多条 steer 在同一阶段边界按 ID 序一次全部落进会话流的发出方式（durable `steeringMode: "all"`）：默认开启，可在系统设置经偏好 `steerBatchMode: "all" | "one-at-a-time"` 切换为逐条发出，运行期切换即时生效、无需重启。`followUpMode` 不受影响。
_Avoid_: 逐条发出（那是可切换的另一档，不是默认语义）、消息合并（泛指的消息合并，不是 steer 的发出模式）

### 活跃 Agent 条与活跃会话弹窗

**活跃 Agent**:
此刻至少有一个**活跃会话**的 Agent。活跃会话指状态为运行中、等待工具结果或排队中的**Agent 会话**；空闲会话不算。
_Avoid_: 在线 Agent、忙的 Agent

**活跃 Agent 条（Active Agent Strip）**:
顶栏中位于 SSE 状态指示器与设置按钮之间的一排**活跃 Agent**，每个活跃 Agent 一个自定义头像，角标显示它此刻的活跃会话数；无活跃 Agent 时整条不占位。
_Avoid_: 任务栏、托盘、头像栏

**活跃会话弹窗（Active Sessions Modal）**:
点击**活跃 Agent 条**任意头像后弹出的窗口，也是唯一的「此刻在跑什么」视图：按项目分区，每个项目区域的树根是**项目**（项目图标 + 项目名）；**节点是会话**——父子关系取会话的父会话链（`parentConversationId`），只画活跃会话及其祖先链，仅作结构占位的祖先节点（骨架节点）弱化显示、不参与点击。项目分区 = 该项目的**整棵会话森林**（票 #711）：`/api/conversation-tree` 的森林树根直接按 `project` 挂进对应分区，树根节点排在分区头下，**树间无分隔线**；**不做助理提根**——`actorType === "assistant"` 的会话节点可以挂在另一个助理会话下，会出现「助理 → 助理」层级；子树内保留父子缩进、层级引导线与骨架祖先。助理会话节点（`actorType === "assistant"`）显示**当前助理名**（ADR 0017，`docs/adr/0017-assistant-has-a-single-name.md`），不显示会话元数据里的旧名，也不使用「助理」兜底字样。树用**层级引导线**表示层级（见下条）。弹窗只画会话树，**不消费 `modelRuns.runs[]`**：上下文压缩与定时任务 LLM 段不进弹窗（票 #340 会话树形态，见 ADR 0026 文末修订注记）。不再有独立的「模型运行」弹窗与顶栏模型运行入口，也不设「系统任务」分区。单弹窗决策与当时的形态见 ADR 0026（`docs/adr/0026-active-sessions-modal-absorbs-model-runs-view.md`）。
_Avoid_: 任务面板、会话总览、模型运行弹窗（独立弹窗与顶栏入口已移除，不再作为单独入口存在）

**层级引导线（Tree Guide Line）**:
**活跃会话弹窗**的会话树用竖向引导线表示层级：同一父的兄弟节点连成一段，该父的子树结束（换父）即断开；骨架节点段的引导线更淡。引导线只在每棵森林树根的子树内收集，在森林树根处自然断开（票 #711：树根直接按项目挂分区，树间无分隔线）。
_Avoid_: 连接线、树线（竖向层级线的定名是「层级引导线」）

**Agent 树** (见上文「同级内唯一标识」的 **Agent 路径**):
项目内由数据库 key 路径层级决定的 Agent 父子关系：项目助理为根，其**直属 Agent** 为第一层，更深层级依此类推。本词条描述的是 Agent 路径层级的定义树；**活跃会话弹窗**的会话树层级不取本树，而取会话的父会话链（见「活跃会话弹窗」）。
_Avoid_: 组织树、调用树

### 上下文与压缩

**自动压缩（Auto Compaction）**:
在会话上下文接近模型窗口时，把较早的历史摘要成一段文字（原始记录仍可在页面翻看，但不再发给模型）的自动行为。**默认开启**（票 #530 起，与上游一致）：Agent 定义未被 `autoCompaction: false` 显式关闭时，按该 Agent 定义/默认策略生效（未声明 = 开启，阈值/后台起点/保留比例取默认 90 / 80 / 30）；显式声明 `autoCompaction: false` 的会话不自动压缩。策略由三个百分比描述。
_Avoid_: 自动摘要、自动截断、上下文回收

**压缩阈值（Compaction Threshold）**:
用到模型窗口的这个比例时触发**阻塞压缩**（这一轮先压完再发请求）：`reserveTokens = 窗口 × (1 − 阈值)`。默认 90%。
_Avoid_: 压缩水位、压缩线（不区分阻塞/后台时）

**后台压缩起点（Background Compaction Start）**:
到模型窗口的这个比例时先起**后台压缩**（不挡当前请求）。它落在压缩阈值之下、把两者相减即 `backgroundTokens`。默认 80%。
_Avoid_: 提前压缩线、预压缩阈值

**压缩保留比例（Compaction Keep Ratio）**:
压缩后保留的「最近原文」占**模型窗口**的比例：`keepRecentTokens = 窗口 × 保留比例`。默认 30%。它不是压缩阈值——一个是「何时压」，一个是「压完留多少」。
_Avoid_: 保留量、留存比例（不说明基数时）

### 平台数据与访问边界

**平台数据目录（Platform Data Directory）**:
平台进程独占的运行时数据目录：会话库、平台配置（含 provider 凭据）、偏好、清理配置与公开索引。它是平台的身份与状态所在，任何会话都不得直接写入；第二个进程打开同一目录即失败并报出占用者。
_Avoid_: 数据库目录、数据目录、.pi-boxd（用路径代替术语）、生产库

**受保护面（Protected Surface）**:
访问策略判定的对象集合：平台数据目录与平台凭据文件（平台级认证与令牌文件）。凡属受保护面的路径，访问都要先过「角色 × 操作 × 路径」矩阵的判定，而不是交给提示词里的纪律。
_Avoid_: 敏感目录、危险路径、禁区

**只读分析通道（Read-Only Analysis Access）**:
元项目助理及其直属 Agent 对平台数据目录的只读放行：可以读取会话数据与查看平台配置做平台级洞察与跨项目治理，但不包含写入；平台凭据文件仍默认拒绝。
_Avoid_: 管理员权限、超级用户、平台豁免

**豁免名单（Exemption List）**:
平台级配置的「项目 × 路径 × 操作」列表，用于对具体路径逐条放行访问。运行期变更即时生效，不写在 agent 提示词里；豁免只放宽读，不放宽写。
_Avoid_: 白名单、免检名单、例外规则

**降级会话（Degraded Session）**:
数据损坏、无法正常物化的会话。状态接口逐会话容错：坏会话被标记为降级并从正常视图隔离，平台其余部分保持可用；平台会话失败后自动尝试恢复（重建运行时），恢复不成时保留现场、不自动删数据，并给出可执行的修复指引。
_Avoid_: 坏会话、失败会话、不可用会话

### 认证与登录

**登录会话（Login Session）**:
服务端在平台 durable 文档（kind `pibox.auth-sessions`）中记录的不透明会话：登录成功后服务端生成不透明随机 token 并经 `pisid` cookie（`HttpOnly; Path=/; SameSite=Lax`）下发给浏览器，服务端**只存 token 的 sha256 哈希**、不落盘 token 本体；会话有 **30 天滑动 TTL**——每次成功校验刷新最近使用时间并顺延过期时间，过期会话被丢弃。认证关闭（密码为空）时不存在登录会话。决策过程见 `docs/adr/0031-auth-login-page-session-cookie.md`。
_Avoid_: 记住我 / 持久登录（滑动 TTL 固定 30 天，不提供配置）、客户端持有 token（服务端只存哈希）、Basic 凭据缓存（旧机制，已取代）

**登录页（Login Page）**:
`/login` 的自包含页面（内联 CSS，不依赖主应用脚本）：装在认证**外侧**，未登录即可访问；未认证的**导航请求**会被 302 重定向到它（带 `next` 原路径）。登录失败由服务端返回**带错误提示的登录页**，不区分「用户名错」还是「密码错」（避免账号枚举）。登录页与登录/退出端点必须始终装在认证中间件外侧。
_Avoid_: 原生 Basic 弹框（已取代）、登录弹窗（登录页是独立页面，不是弹窗）

**未认证响应（Unauthenticated Response）**:
服务端对未持有效登录会话的请求按请求类型分流的响应形态：`/api/*`（含 SSE `/api/events`）→ `401` JSON，且**不带 `WWW-Authenticate`**（带了浏览器还会弹原生 Basic 框）；导航请求 → `302` 到 `/login?next=<编码后的原路径>`，`next` 只接受同源相对路径（防开放重定向）。公开报告 `/r/*` 仍豁免认证，不产生未认证响应。
_Avoid_: 401 + `WWW-Authenticate`（旧 Basic Auth 形态，已废弃）、空白 401（登录页要带错误提示回显）

### 模型并发与额度

**模型并发上限（Model Concurrency Limit）**:
针对某个「来源 + 模型配置」的全局同时活跃会话数上限：同一时刻，针对该模型正在运行的会话数不超过这个上限。未配置 = 不限，行为与没有上限时完全一致；配置后全局生效，跨项目、跨助理、跨 Agent。
_Avoid_: 限速、QPS / token 速率限制（限的是速率不是并发数）、项目级并发、连接池

**并发额度（Concurrency Quota）**:
一个会话在一轮运行期间占用的一份额度：一轮会话运行持有一份，同一轮里发起多次模型请求仍只占这一份；轮次开始（起跑）时获取，轮次结束（回答完成、失败或中止）时释放。额度与**模型并发上限**的关系是：上限是同时可被持有的额度总数，额度是单个会话实际持有的那一份。
_Avoid_: token 额度、配额、速率额度（都不是并发额度在说的东西）

**排队中（Queued）**:
一轮会话运行启动时撞上**模型并发上限**、进入等待**并发额度**的状态：它既不是运行中（尚未持有额度、还没有真正开始），也不是等待工具结果（正在跑但在等工具返回），更不是空闲。额度释放后按先来后到自动开跑，无需人工干预；排队中可以取消，取消即放弃等待。
_Avoid_: 失败、被拒绝、限流（排队不是失败也不是拒绝，一定会自动开跑或被取消）

**模型组（Model Group）**:
平台级的一份**有序**模型列表，成员是已配置的模型（可跨提供商）；**顺序即优先级**（第 1 个最优先）。Agent 定义与助理定义用 `group:<组 id>` 引用它，与「指定某个具体模型」二选一。组是平台级一份，不按项目 / 不按 Agent 分；**组与全局默认模型不互通**（默认模型仍是单一模型）。它**不是**负载均衡池（不轮询、不按权重、不做优先级抢占）——「先挑列表里第一个可用的」是它唯一的选模规则。决策过程见 `docs/adr/0037-model-group-fallback.md`。
_Avoid_: 模型池、模型集合、模型数组、负载均衡组

**组内顺延（Model Group Fallback）**:
绑定模型组的会话运行时，**按组内顺序挑第一个可用模型**（「可用」= 未处于**模型不可用冷却** 且 该模型并发额度未满或可以排队）。两条触发路径语义不同：**并发拿不到**只让「本次」跳到下一个候选、**不记不可用**；**真不可用**（provider 返回配额 / 计费 / 鉴权类错误）才记为该模型不可用并进冷却。**轮内锁定**：同一会话同一轮运行内选中的模型锁定，轮内剩余请求继续用它（不在轮内抖动）；**轮间重新从组首选**（不偏爱上一轮用过的）。**不失败兜底**：只要组里还有任何可等成员（可排队 / 冷却未到期），这一轮就继续等，不直接失败。决策过程见 `docs/adr/0037-model-group-fallback.md`（修订 ADR 0015 的「不做优先级与抢占」）。
_Avoid_: 模型降级、模型轮询、负载均衡、重试换模型（重试是 Provider 级重试，不是顺延）

**模型不可用冷却（Model Unavailable Cooldown）**:
一个模型进入「不可用」状态后的**全局共享**内存记录，**跨项目 / 跨会话 / 跨 Agent 共用一份**、重启清零。冷却时长**指数增长**：首次不可用 → 1 分钟；冷却到期后被撞仍不可用 → 2 → 4 → 8 → 16 分钟（**封顶 16 分钟**）；**成功使用一次（一次模型请求正常返回）即清零**并刷新「最后可用时间」。记录里带**最后可用时间**与**最后一次不可用的报错文本**（模型列表里标红、点开可见）。冷却到期 = 该模型重新**可被尝试**（不是「肯定好了」）。并发满**不是**不可用，不进冷却。
_Avoid_: 熔断、限流、封禁、黑名单、模型禁用（那是用户手动停用，不是运行期自动判定）、token 额度（额度是另一概念）

### 待人工介入（awaiting-human）

**待人工（Awaiting Human）**:
Agent 在运行中遇到必须由人裁决的事，通过**举手**工具把问题正式提出来并挂起等待的状态。挂起期间会话 `statusDetail` 为 `waiting-human`、不占模型并发额度、无超时；人给出答案后唤醒。人答仍没解决时 Agent 可重新举手（新请求、新通知）。决策过程见 `docs/adr/0035-awaiting-human-park-on-signal.md`。
_Avoid_: 等待审批、阻塞中、挂起中

**举手（Raise / Hand-raise）**:
Agent 调用一个系统工具（`await_human`，park 在信号上）表达「我需要人裁决」的动作：工具带着问题（`question`）、可选选项（`options`）、可选上下文（`context`）。谁能举手由「该 Agent 定义的工具白名单里有没有该工具」决定，没有单独的授权机制。
_Avoid_: 请求、求助、上报

**待人工信箱（Awaiting Inbox）**:
把人要处理的事项聚合起来的入口。核心不变量：**一条通知 ⟺ 会话里有一个 parked 在人工上的举手工具槽**（`statusDetail === "waiting-human"`）——通知的存在直接由这份 durable 事实推出，没有第二份状态。点选项 → 槽完成、条目消失；点「打开会话」→ 本地记**已阅**，通知不因此消失。
_Avoid_: 通知中心、待办列表

**已阅（Seen）**:
纯前端的显示状态（`localStorage` 按 `requestId` 记）：人点过「打开会话」。**不改变「通知是否存在」**——那由 parked 槽（durable 事实）决定；「已阅」只表达「是不是新的」。与 ADR 0023 的待读口径一致（换浏览器 / 清缓存会丢，已知边界沿用现状）。
_Avoid_: 服务端状态、已处理（点「打开会话」不消通知，通知存在由 parked 槽决定）

### 会话列表时间分组与会话抽屉

**会话时间分组（Conversation Time Grouping）**:
会话列表把当前 Agent 的会话划分为「默认区 + 三个**会话抽屉**」的口径，按会话**最后活跃时间**（`lastActivityAt`）分桶（见 ADR 0019、ADR 0030）：默认区 = 待读 ∪ 活跃 ∪ 3 小时内活跃的普通会话，块顺序为待读 → 活跃 → 普通，各块内按最后活跃时间倒序；**待读与活跃会话无论时间都常驻默认区**，同时满足待读与活跃的按待读处理。其余会话按最后活跃时间折进抽屉：一天以内（3 小时～1 天）、一周以内（1 天～7 天）、更早（超过 7 天或无合法时间）；缺失 `lastActivityAt` 的老会话回落创建时间兜底。分桶是纯函数（`bucketSessions`，当前时间可注入），阈值是写死常量、不提供配置。
_Avoid_: 按创建时间分桶（创建时间只作缺失兜底）、时间排序（列表不是简单按时间排序）、历史分组

**最后活跃时间（Last Activity Time / lastActivityAt）**:
一个会话**产生新 entry**（人类消息、派发回流、定时任务回流、子会话回复）的时刻，是**会话时间分组**的分桶与排序基准（`ConversationMeta` 字段，缺失时回落创建时间兜底）。点开查看、重命名、仅进入运行状态都不算活跃，不会刷新该时间。
_Avoid_: 创建时间（只作缺失兜底，不是基准）、查看/浏览时间、重命名时间

**会话抽屉（Conversation Drawer）**:
**会话时间分组**中收纳默认区之外会话的可折叠分组（`details.session-history-group`），自上而下三档：「一天以内」「一周以内」「更早」；标题为「档位名 · N 个会话」，会话数为 0 的抽屉不渲染。抽屉收起时不渲染组内会话行、展开时补渲染。展开/折叠状态仅存内存：用户手动开合的选择在列表重渲染时优先沿用，未被用户动过的抽屉仅在当前选中会话落入其中时自动展开；不跨页面刷新记忆，也不提供全部展开/收起入口。
_Avoid_: 折叠分组、历史抽屉、时间抽屉

### Provider 级重试

**Provider 级重试（Provider-Level Retry）**：
在 Provider（来源）层配置的重试次数，是 Provider 级重试**唯一开放给用户的参数**；未配置时按默认次数生效，保存即生效、无需重启。它只重试可重试的错误（如限流、过载、服务端错误、网络中断）；已经吐出过内容的流不重发，配额、计费、鉴权类错误立即失败不重试。退避参数不开放配置。决策过程见 `docs/adr/0020-provider-level-retry-owned-by-pi-box.md`。
_Avoid_: 全局重试（平台层没有统一重试次数）、退避参数配置、请求重试开关（次数为 0 表示不额外重试，不是关闭功能）

**重试间隔（Retry Interval）**：
Provider 级重试相邻两次重试之间的等待：从 1 秒起步按指数递增，单次封顶 60 秒，并带 ±30% 抖动以避免同时重试。间隔由平台固定，不提供配置。
_Avoid_: 退避参数（用户只配次数，不配间隔）、固定间隔、立即重试

### 四栏布局与栏宽

**栏宽变量（Column Width Variables）**：
主布局四栏宽度的唯一来源：`--col-tree` / `--col-sessions` / `--col-view` / `--col-tasks` 四个 CSS 变量按「轨道槽位」命名（不是按面板命名）。`display:none` 的面板不产生盒子，可见面板按 DOM 顺序自动填充剩余槽位，因此某模式（默认 / 文件 / 报告）的面板显隐变化时，在该模式块里按槽位重设这四个变量即可。断点、拖宽记忆（`pi-box.col-widths.v1`）、收起（`pi-box.collapsed-panels.v1`）都只允许覆盖这四个变量，不新增硬编码列宽。决策过程见 `docs/adr/0024-column-widths-single-css-variable-source.md`。
_Avoid_: 硬编码列宽、按面板命名的宽度（如 --panel-tasks-width）、行内样式写死的宽度

**收起条（竖窄条，Collapse Strip）**：
「项目」「会话」栏被一键收起后的窄条形态（`--col-collapse-width`，量级 44px）：面板头与列表隐藏，只剩竖排标题，点击任意处展开还原。收起状态由 body class（`tree-collapsed` / `sessions-collapsed`）表达，写入带版本号的 localStorage 后刷新保持；收起只覆盖对应槽位的栏宽变量，省下的宽度全部由「对话」栏（1fr）吃掉，「任务图」栏宽不变。移动端（≤760px）不渲染折叠按钮与收起条，单栏 tab 行为不受收起状态影响。
_Avoid_: 侧栏抽屉（drawer，是另一概念）、隐藏（收起可一键还原，不是消失）、折叠面板（accordion）

### 会话来源与待读结果

**会话来源（Conversation Source）**:
一个会话是从哪里来的，共四类：**项目主会话**（项目自带的主会话，人类在项目里直接对话的入口）、**手动新建**（人类通过「＋ 新建会话」创建的会话）、**上级派发**（父 Agent 派发给子 Agent 的会话）、**定时任务**（定时任务到点运行时创建的会话）。来源是会话的固有属性，创建即确定、终身不变。
_Avoid_: 会话类型、来源渠道、创建方式（都不是分类学意义上的"类型"，来源只记录从哪来）

**待读结果（Unread Result）**:
面向人类的会话跑完后、人类尚未查看的那份结果。只有面向人类的会话才存在待读：面向人类 = 会话来源为项目主会话或手动新建，或人类在该会话里发过消息。上级派发与定时任务来源的会话跑完不产生待读结果。
_Avoid_: 未读消息（不是聊天消息维度）、新通知（待读不是提醒手段，通知只是待读的伴随表现）

### 提供商与模型

**提供商（Provider）**：
一个模型服务端点 + 凭据 + 其下模型集合的配置单元，存放在平台配置的 providers 下。provider 的中文统一叫「提供商」，界面与文档不再使用「来源」指代它（代码标识符 `source` / `cfgSource*` 等英文名保留，不受此约定影响）。
_Avoid_: 来源（provider 语境）、供应商、服务商

**模型（Model）**：
提供商下的某个模型 ID，以 `provider/modelId` 的形式被会话与 Agent 引用。
_Avoid_: 模型来源、型号

**默认模型（Default Model）**：
全局唯一的模型选择入口：未显式指定模型的新会话使用它；未设置时回退到「第一个有 key 的提供商」的可用模型。
_Avoid_: 全局模型、兜底模型（回退的是提供商可用性，不是单独的兜底模型概念）

**思考等级（Thinking Level）**：
模型思考到什么程度的单值枚举 `off | minimal | low | medium | high | xhigh | max`（与 pi-ai 的 `ModelThinkingLevel`、pi-durable 的 `AgentState.thinkingLevel` 同名同值）。`off` 即禁用思考——一个值同时承载「启用/禁用」与「等级」，不再另设独立的启用/禁用开关。配置分两层：模型级默认（系统设置 → 模型，平台配置里模型的 `thinkingLevel`，或内置来源给出的 `modelThinkingLevels`）与 Agent 级覆盖（Agent / 助理定义上的 `thinkingLevel` 字段）。解析顺序 = Agent 覆盖 → 模型默认 → `off`；写入会话前用 `clampThinkingLevel(model, level)` 钳到该模型支持的等级，等级候选值由 `getSupportedThinkingLevels(model)` 按模型能力动态给出。决策过程见 `docs/adr/0028-thinking-level-single-value-two-layer-config.md`。
_Avoid_: 思考强度、推理等级、思考开关（禁用就是 `off`，没有另一个开关）

**在线目录（Online Catalog）**：
在线取得的提供商模型条目集合：内置提供商的在线目录取自官方目录服务（公开、免鉴权，带 ETag / Last-Modified 条件缓存），自建提供商的在线目录取自提供商自身的列模型端点（仅 `openai-completions` 协议支持）。裁决关系：同 id 以在线目录为准、覆盖 SDK 内建目录；手写的模型定义优先于在线目录；拉取失败或在线结果整体为空时回退 SDK 内建目录。在线目录只决定可勾选的候选集，不自动改动用户勾选与默认模型。决策过程见 `docs/adr/0038-model-catalog-online-first.md`。
_Avoid_: 在线来源、远端目录、云端目录（目录不标注「来源」，provider 语境一律用「提供商」）

**SDK 内建目录（SDK Built-in Catalog）**：
随 SDK 依赖（@earendil-works/pi-ai）打包的静态模型目录，内容随 SDK 发版更新、运行时不变。它始终作为兜底：在线目录拉取失败或整体为空时只用 SDK 内建目录；同 id 的条目被在线目录覆盖。
_Avoid_: 静态目录、本地目录、内置模型（「内置」修饰的应是目录，不是模型）

**模型定义（Model Definition）**：
用户手写并保存的模型条目（含能力位与自定义 id）：属用户数据，优先于在线目录与 SDK 内建目录——在线目录只补充候选，不覆盖、不删除已有模型定义。
_Avoid_: 手填（指录入动作，不是条目）、自定义模型、用户模型

### UI 控件

**启用开关（Toggle Switch）**:
承担「开启 / 停用」切换的唯一控件：胶囊轨道 + 圆形滑块，不带文字——开 = 轨道填充、滑块靠右，关 = 浅色轨道、滑块靠左；永远位于所在行的最右端。
_Avoid_: 勾选框、徽标切换按钮、开 / 关文字标签（状态只由轨道与滑块表达，不配文字）

**帮助提示（Help Tip）**:
收纳静态长解释的低调小图标：点击才展开说明气泡，点外部或按 ESC 收起，同一时刻全站只展开一个；不承载状态、错误与空态文案。
_Avoid_: 原生悬停提示（短说明走原生悬停，两者判据见 UI 组件规范）、状态文案、弹窗

**禁用态（Disabled State）**:
控件当下不可操作的状态：全站统一一套灰化外观（同一透明度与前景色），且必须向用户说明为什么不可用；禁用不是隐藏——用户看得到它存在，只是现在不能点。
_Avoid_: 隐藏（禁用控件仍在原地）、假禁用（外观变灰但实际可点）、置灰（只描述了外观，没说明原因义务）

### 项目包与分享导出导入

**项目包（Project Package）**:
把项目打包成一个标准 ZIP（格式 `pi-box-project/v1`）用于分享或跨部署迁移的文件：含 `manifest.json`（格式、版本、项目名与各节清单）、项目元信息与助理定义、全部 Agent 定义（层级由 Agent 路径表达）、报告组定义（只有定义，不含报告正文），以及用户勾选的**额外文件**；**绝不含会话历史、报告正文与平台级配置**。决策过程见 `docs/adr/0033-project-package-format.md`。
_Avoid_: 备份文件（备份是数据目录快照，另一概念）、迁移包、压缩包（未指明格式与用途时）

**项目导出（Project Export）**:
把当前项目打包成**项目包**并直接下载的动作：服务端同步流式打包，请求-响应直接返回 ZIP 附件，不做后台任务、不做进度轮询。项目与助理、Agent 层级与配置、报告组定义默认带、不可单独取消；额外文件需手动勾选，默认一个都不带。
_Avoid_: 后台导出任务、导出队列、分享链接（导出是下载附件，不产生链接）

**项目导入（Project Import）**:
把**项目包**还原成一个新项目的动作：先全量校验（格式与版本、结构、包内路径），校验通过后才写入，校验不通过一个字节都不写；项目名与现有项目冲突即拒绝（409），不覆盖、不合并、不静默改名，可改名包内项目名后重试。
_Avoid_: 覆盖导入、合并导入、自动改名导入（冲突只拒绝，没有任何静默改写）

**额外文件（Extra Files）**:
项目根目录下的文件中，用户在文件树里手动多选、随**项目导出**一并带入包内的子集：默认一个都不选；包内落在 `files/` 下，完整保留它在项目内的相对层级；导入后按同样的相对路径落回新项目。
_Avoid_: 附件（会话附件是另一概念）、配置文件（额外文件不限于配置）、必带文件（必带的是三类定义，不是文件）

### 服务代理（/proxy 前缀）

**服务代理路由（Proxy Route）**:
把本机回环端口映射为一条公开路径的进程内存路由记录：包含目标回环端口、**代理令牌**、租约到期时间与所属会话身份（自定义路径形态另含 Basic 凭据哈希）。`/proxy/<token>/` 下的请求所有方法被原样转发到 `127.0.0.1:<端口>`。路由表只存在于进程内存，进程重启即清空，不做持久化。决策过程见 `docs/adr/0034-service-proxy-forwarding-and-lease-policy.md`。
_Avoid_: 反向代理（目标硬编码回环，不是通用反向代理）、端口映射、隧道（转发形态都不是本机制的样子）

**代理租约（Proxy Lease）**:
一条**服务代理路由**的存活时限：默认 300 秒；随机令牌形态上限 3600 秒（1 小时），自定义路径形态上限 604800 秒（7 天）。租约到期路由自动失效，对应 URL 返回 404；也可在到期前主动释放，所属会话删除时保底回收。租约是路由的属性，不是连接或登录的超时。
_Avoid_: 连接超时、会话超时、保活时长（租约定的是路由生命周期，不是连接/登录生命周期）

**代理令牌（Proxy Token）**:
`/proxy/` 前缀后的唯一路径段，即一条**服务代理路由**的寻址键，同时是随机令牌形态的全部凭据：随机形态为密码学随机源生成的 32 字符 base64url 令牌（拿到令牌即可用，无需另有凭据）；自定义路径形态为用户选定的短名（`[A-Za-z0-9_-]{3,32}` 单段，必须同时配 Basic 凭据）。
_Avoid_: 登录 token、MCP token、API Key、cookie（各属其他认证体系，不互通）

**自定义代理路径（Custom Proxy Path）**:
**服务代理路由**的两种形态之一：申请时显式指定令牌短名，必须同时提供 Basic Auth 用户名与强口令（长度 ≥12 且含上/小写字母、数字、符号四类中至少三类），转发层做 HTTP Basic 校验，路由表只存口令的 sha256 哈希、绝不存明文；租约上限 7 天。不指定短名的形态见「代理令牌」的随机形态。
_Avoid_: 自定义域名、路径重写（自定义的只是令牌段；`/proxy/` 前缀与剩余路径原样转发，不改写）

**代理路径前缀（/proxy 前缀）**:
平台 HTTP 服务上固定的转发入口路径 `/proxy/<token>/<剩余路径>`：带此前缀的请求豁免主站登录 cookie 认证与同源校验（授权口径由转发层自己承担），请求原样转发到路由目标的回环端口。前缀是写死的常量，不可配置、不可更换。
_Avoid_: 挂载点、可配置路由前缀（前缀固定；主站认证与 API 语义不受影响）

### 工件（blob）存储

**blob（工件）**:
平台级的持久文件对象：**内容**落 `DATA_DIR/blobs/<uuid>`，**元信息**（id、name、size、sha256、mime、kind、project、agentPath、createdAt）进 durable 文档、**按 conversationId 索引**。用 `blob://<uuid>` 引用（文本引用，**不做存在性校验**）。**无大小上限、不去重、不清理、不按项目隔离**（任何项目/会话凭 id 可取）。工具面三个：`blob_put`（把当前 cwd 的文件存进库）、`blob_cp`（把 blob 拷到当前 cwd，默认不覆盖，`overwrite:true` 才覆盖）、`blob_list`（列本会话产出）；**没有 `blob_get`**——读取 = `blob_cp` 拷出来再用 `read`/`bash`。**模型使用约定**（工具说明里写，不是强制）：用户会看到的、要给上游上报的、要给下游传递的东西才放 blob，否则放项目目录即可。决策过程见 `docs/adr/0036-blob-store.md`。**UI 入口**：用户侧入口为顶栏「工件库」按钮与弹窗（按 kind/project 筛选、会话 id 精确搜索、分页、可预览类型内联预览）；原系统设置「Blob 审计」页签已移除。
_Avoid_: 附件（那是用户上传的另一概念）、缓存、临时文件、对象存储（本项目不引入 S3）

### i18n（界面语言）

**界面语言（UI Language / Locale）**:
前端界面的显示语言，落在偏好 `prefs.uiLanguage`，取值只有 `"en" | "zh"`，无偏好时默认 `"en"`（不跟随浏览器语言），经 `/api/prefs` 跨端同步，渲染时写入 `<html lang>`。The UI language preference (`prefs.uiLanguage`): `"en" | "zh"`, defaulting to `"en"` without following the browser language, synchronized across devices via `/api/prefs`.
_Avoid_: 浏览器语言（从不检测 `navigator.language`）、语言包（没有该机制）、后端错误的按语言翻译（后端错误一律英文、原样展示，见 `AGENTS.md`）

**词典（Strings Dictionary）**:
中英各一份的大扁平对象（`pi-boxd/web/js/strings.zh.js` / `strings.en.js`），点分 key 命名空间，**不分模块拆文件**，且两份的 key 集合必须完全相等（有测试断言）。The two flat zh/en string dictionaries; their key sets must be identical (test-asserted), and strings are never split into per-module files.
_Avoid_: 按模块拆分的字典文件（明确不分）、消息码表（不做消息码）、第三方翻译平台数据（不引入）

**插值（Interpolation）**:
词典值里的 `{name}` 占位符机制：`t(key, vars)` 用变量值替换占位；缺变量时保留 `{name}` 占位并 console.warn，未知 key 时返回 key 本身并 console.warn——都不渲染空白或 undefined。`{name}` placeholders in dictionary values filled by `t(key, vars)`; missing variables and unknown keys degrade to the placeholder / the key itself with a console.warn.
_Avoid_: 位置参数格式化（只按名字替换）、模板引擎（手写正则替换，不引第三方库）、后端错误进字典翻译（后端错误不在翻译范围）

**消息 key（Key）**:
词典中寻址一条文案的点分小写命名空间 + camelCase 词段（如 `view.compact`、`session.sourceSubagentPath`、`settings.language`）；前端界面静态文案一律以 `t(key)` 取用，不硬编码中文（规则见 `AGENTS.md`）。A dotted lowercase-namespace key (camelCase segments) addressing one string in the dictionaries; all frontend static text goes through `t(key)`.
_Avoid_: 硬编码中文文案、数字/枚举消息码（明确不做）、后端错误消息的 key（后端错误一律英文，不进词典）

## 中英对照（Chinese–English Term Index）

> 本节是英文 README 与英文文档的译名基线：一个中文术语只有一个英文写法（与上面各词条标题里的英文括注一致）。新增术语时先在这里加一行，再在正文词条里使用。

| 中文术语 | English |
|---|---|
| 项目助理 | Assistant |
| 助理名 | Assistant Name |
| 项目 † | Project |
| Agent 定义 | Definition |
| Agent 会话 | Session |
| Agent 路径 | Path |
| 直属 Agent † | Direct Sub-agent |
| 后代 Agent † | Descendant Agent |
| 项目 Agent † | Project Agent |
| 元项目 | Meta Project |
| 元项目助理 † | Meta Project Assistant |
| 派发 | Dispatch |
| 会话模式 | Session Mode |
| 强制会话模式 | Forced Session Mode |
| 会话模式倾向 | Session Mode Preference |
| 遗传提示词 | Heredity |
| 项目定时任务 † | Project Schedule |
| 定时任务 † | Schedule |
| 会话 † | Conversation |
| 持久会话 † | Durable Session |
| 平台数据目录 | Platform Data Directory |
| 受保护面 | Protected Surface |
| 只读分析通道 | Read-Only Analysis Access |
| 豁免名单 | Exemption List |
| 降级会话 | Degraded Session |
| 模型并发上限 | Model Concurrency Limit |
| 并发额度 | Concurrency Quota |
| 排队中 | Queued |
| 模型组 | Model Group |
| 组内顺延 | Model Group Fallback |
| 模型不可用冷却 | Model Unavailable Cooldown |
| 登录会话 | Login Session |
| 登录页 | Login Page |
| 维护窗口 | Maintenance Window |
| 维护态快照 | Maintenance Snapshot |
| 会话详情 | Conversation Detail |
| 对话轮次 | Conversation Turn |
| 引导 | Steer |
| 引导队列 | Steer Queue |
| 合并引导 | Batched Steer |
| 自动压缩 | Auto Compaction |
| 活跃 Agent † | Active Agent |
| 活跃会话弹窗 | Active Sessions Modal |
| 启用开关 | Toggle Switch |
| 帮助提示 | Help Tip |
| 禁用态 | Disabled State |
| 文件浏览 † | File Browser |
| 能力地图 † | Capability Map |
| 系统设置 † | System Settings |
| 技能（Skill） † | Skill |
| MCP † | MCP |
| Durable † | Durable |
| 界面语言 | UI Language |
| 词典 | Strings Dictionary |
| 插值 | Interpolation |
| 消息 key | Key |
| 在线目录 | Online Catalog |
| SDK 内建目录 | SDK Built-in Catalog |
| 模型定义 | Model Definition |

† 标注行的英文由本票补定：既有词条无英文括注（直属 Agent、后代 Agent、项目 Agent、活跃 Agent），或该术语尚无独立词条（其余行）。后续如调整，以词条标题括注为准并同步本表。
