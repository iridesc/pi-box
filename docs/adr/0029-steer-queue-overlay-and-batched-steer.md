# 引导以服务端 durable 队列为真相，悬浮展示且多条默认合并、可撤回

> **修订注记（票 #625 / spec #623）**：本文「维护提示」中「本 ADR 不触碰 `followUp` 的可见性」已被修订：后续（followUp）也进入悬浮队列、可撤回，但消费时机仍在轮末。主体决策仍有效，被取代的条款见文末「修订注记」。**原决策文本保留不删。**

引导（steer）发出后不再从 UI 上消失：状态以**服务端 durable 队列**为唯一真相，前端用贴着输入区的**引导悬浮框**展示尚未 placed 的 steer；多条引导默认在同一阶段边界**合并发出**（`steeringMode: "all"`），可切换为逐条；悬浮中的 steer 可**撤回**。违反任一约束（前端另造内存队列状态、placed 后仍挂在悬浮框里、撤回不区分 `queued`）视为回退。

（编号：main 现有最大为 0028，顺延取 0029。）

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

## 修订注记（票 #625 / spec #623：双队列——后续也进悬浮队列）

spec #623（引导/后续双队列）修订了本 ADR 关于 followUp 可见性的边界：后续（followUp）现在也在悬浮队列中可见、可撤回；消费时机不变，仍在轮末被 placed。这是交互与可见性范围的扩展，属不可逆决策变更，按惯例记录于此。

本注记取代的条款：

- 「维护提示」中「本 ADR 不触碰 `followUp` 的发送/排队语义」里的**可见性边界**：#625 起，服务端只读队列接口并列返回 `kind:"followUp"` 条目，悬浮框同时展示引导与后续两组（颜色与标识区分），撤回对 queued 的 followUp 同样生效。引导队列（steer queue）仍只含 steer、不含 followUp。

保留不变的条款：

- **消费时机不变**：followUp 只在轮末（final）边界被 placed，`followUpMode` 不改；引导落点的 durable 语义（entry kind 仍为 `pi.user`）不改，`steeringMode` / `followUpMode` 均不受本修订影响。
- 引导侧全部决策照旧有效：服务端 durable 队列为唯一真相、placed 即插入会话流并播过渡动画、多条默认合并发出、撤回只对 `queued` 有效。

交互决策变更记录：执行中回车默认发**引导（Steer）**；「发送」按钮在执行中文案显示为「后续」，点击发 followUp；空闲时回车/发送仍是普通发送。旧的「执行中回车=普通发送（followUp）」行为是被刻意取代的对象，不当回退修回。
