# 引导以服务端 durable 队列为真相，悬浮展示且多条默认合并、可撤回

引导（steer）发出后不再从 UI 上消失：状态以**服务端 durable 队列**为唯一真相，前端用贴着输入区的**引导悬浮框**展示尚未 placed 的 steer；多条引导默认在同一阶段边界**合并发出**（`steeringMode: "all"`），可切换为逐条；悬浮中的 steer 可**撤回**。违反任一约束（前端另造内存队列状态、placed 后仍挂在悬浮框里、撤回不区分 `queued`）视为回退。

（编号：main 现有最大为 0026，顺延取 0027；当前无开放 PR 预定该编号。）

## 背景

旧行为下点「引导」后引导消息立刻从 UI 消失（进入 durable 的 `pi.inbox` 排队），要等 Agent 完成一个阶段、消息被 placed 进会话流后才能再看到。期间用户不知道引导是否送达、也无法追加第二条或撤回；而会话中 Agent 正在执行时，引导是唯一能实时纠偏的手段，这一体验等于不可用。

## 决策

- **状态以服务端 durable 队列为真相**：引导走现有 `/api/send` `whenBusy:"steer"`，排队条目落在 durable `pi.inbox`；新增服务端只读查询暴露排队 steer（submissionId、文本、附件、顺序、状态 `queued|placed`、placed 后的 entryId）。**前端不造内存状态**：悬浮框渲染的是服务端队列的投影，刷新、多客户端看到的是同一份真相。
- **placed 即从悬浮队列消失并插入会话流**：悬浮项只在 `queued` 状态显示；一条从 `queued` 变 `placed`（durable 已把它 append 为 transcript entry，entryId 即会话流里那条消息的 id）时，前端把该悬浮框播放「插入到会话流」的过渡动画，插入会话流对应位置后从悬浮队列移除。悬浮框贴在输入区上边缘（非 modal），输入区仍可继续输入并再次点引导叠加。
- **多条引导默认合并发出**：同一 `postTools` 阶段边界把队列中全部 steer 按 ID 序一并落进 transcript，即 durable `steeringMode: "all"`（durable 默认是 `one-at-a-time`，需显式设为 `all`）。`followUpMode` 不变。
- **可配置且运行期即时生效**：`prefs.json` 新增 `steerBatchMode: "all" | "one-at-a-time"`（默认 `all`），设置页暴露开关；`HarnessOptions.settings` 支持函数式读取，切换后同一阶段立即按新模式落多条，**不重启生效**。
- **撤回只对有 `queued` 的执行**：撤回调 durable `abortSubmission`。返回 `aborted` → 内容放回输入框继续编辑（不自动重发）；对已 placed 的 steer 撤回返回 `already_placed` → 视为已发出，悬浮框照常播插入动画；`settled` / `not_found` → 只从悬浮队列移除。

## 后果

- 好：引导发出即可见、可叠加、可撤回，忙碌期纠偏体验闭环；多条意图能在一个阶段里一次全部生效，Agent 不被一条条打断；前端刷新或多端打开不丢队列视图（真相在服务端）。
- 代价：悬浮框的渲染依赖服务端只读查询而非本地状态，前端多一次队列读取；`steeringMode` 需要在平台层显式覆盖 durable 默认值，合并发出与逐条发出两种行为都要维护测试。

## 被否决的替代方案

- **前端内存排队**：把 steer 列表存在前端内存里展示。刷新即丢、多客户端各看各的、与 durable `pi.inbox` 的真实状态可能对不上——队列状态出现两份真相。否决：真相只在服务端 durable 队列。
- **固定逐条发出**（维持 durable 默认 `one-at-a-time`）：多条引导被一条条打断式落地，与「一口气发多条意图、Agent 在一个阶段看到全部补充」的诉求相悖。否决：默认合并（`all`），逐条作为可配置项保留。
- **不提供撤回**：写错的引导只能眼看它被 placed 进会话流，用户没有挽回手段。否决：悬浮中的 steer 可撤回，撤回内容回填输入框。

## 维护提示

- 不要把「引导发出后从 UI 消失」当 bug 修回来——旧行为正是本决策取代的对象；悬浮框 + 插入动画是新口径。
- 悬浮队列的显示判据只认服务端队列的 `queued` 状态；前端不得自行推断 placed（例如靠轮询会话流猜），placed 以服务端状态为准。
- 撤回语义只对 `queued` 有效；`already_placed` 不是错误，走插入动画分支。
- 本 ADR 不触碰 `followUp` 的发送/排队语义与 `followUpMode`，也不改引导落点的 durable 语义（entry kind 仍为 `pi.user`）。