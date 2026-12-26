# 待人工介入（awaiting-human）：举手 = park 在信号上、通知 ⟺ parked 槽、答案 = signal、「已阅」只在前端

Agent 遇到必须由人裁决的事时，调用 `await_human` 工具 park 在信号上：挂起 = 上游 `ToolPark`（`{kind:"sleep", signals}`，不写 `until` = 无超时），不占 invocation、不占模型并发额度；「待人工」通知的存在**直接由 durable 事实推出**（会话里 parked 的举手槽），不建 document、不建请求存储、不做对账；人不新增 `status` 枚举，只加派生字段 `statusDetail: "waiting-human"`；人答 = signal，**人在会话里发消息也是答案**（同投 signal）；「已阅」是纯前端显示状态（`localStorage`），不是服务端状态；不引入 watchdog / `stuck`，不新增外部推送。

（编号：main 现有最大为 0034，顺延取 0035。结论依据：spec #646 冻结的 Implementation Decisions；实现由票 #647（举手工具）/ #649（statusDetail）/ #650（答案路径）/ #651（信箱）落地，本 ADR 由票 #652 落档，不新增、不改写结论。）

## 状态

Accepted（2026-12-26）。实现已合入 main（`awaiting-tools.mjs` / `box-snapshot.mjs` / `routes-conversation.mjs` / `web/js/awaiting-inbox.js`），本 ADR 为落档载体。

## 背景

Agent 运行中经常遇到必须由人裁决的事（权限、方向选择、外部凭据）。此前没有任何一条正式通道：Agent 只能把问题写进回复里等运气，人看到时上下文早已过期；也没有「人欠着的事」的聚合入口。设计上有几个不可逆的取舍必须先定死：挂起用什么机制、通知的状态存在哪里、人从哪里答复、「看过没有」记在哪。

## 决策

### 挂起 = 上游 `ToolPark`（`{kind:"sleep", signals}`），不写 `until` = 无超时

`await_human`（`awaiting-tools.mjs`）的 `execute()` 返回 `{ kind: "sleep", checkpoint: { requestId }, signals: [key(requestId)] }`，**不写 `until`**——上游 `checkSleep` 要求 `until` 或非空 `signals` 至少一个，`signals` 单挂合法，即**无超时**。park 后会话 `sleeping`、**不占 invocation、不占模型并发额度**（模型并发额度的口径见 ADR 0015：额度在一轮会话运行期间持有，park 期间模型不跑、不持有额度）。

**为什么**：这是 pi-durable 的既有 park 语义，不是新做的机制；复用现成语义意味着重启重放、信号唤醒、槽位检查全都不需要新代码。「无超时」是刻意的——等人裁决本来就没有合理时限，人为设一个超时只会制造需要兜底的僵尸态（见「被否决的替代方案 (d)」）。

### 通知 ⟺ parked 槽位：不建 document、不建请求存储、不做对账、不做僵尸清理

「待人工」通知的存在**直接由 durable 事实推出**：`live.tools` 里有 parked 的 `await_human` 槽（`statusDetail === "waiting-human"`，`box-snapshot.mjs` 从同一份 live 提取 `awaiting` 详情随快照下发）。通知的问题 / 选项 / 上下文来自该槽的 `details`（`api.details` 写入），不另存。

**为什么**：不重复造轮子、没有第二份真相要同步。任何「另存一份请求记录」的方案都要回答「两份不一致时信谁」「进程崩在两笔写之间怎么办」——parked 槽位方案里这些问题根本不存在：**会话状态就是答案**。durable 事实只落在平台会话库（平台数据目录由平台进程独占，访问边界见 ADR 0009），本决策不新增任何持久化面。

### `statusDetail: "waiting-human"`：不新增 `status` 枚举

照 `waiting-subagent` 的成例（票 #339）：`deriveStatusDetail` 只加派生字段，`deriveAgentStatus` 的 `status` 枚举不变。判据与 `waiting-subagent` 同源硬编码工具名 `"await_human"`，parked 举手槽存在且无 running 槽时成立；两者同时成立时 `waiting-human` 优先（单测钉住优先级）。

**为什么**：`status` 枚举是全前端、全接口、全测试都消费的公共契约，加一个值的传播面远大于加一个派生字段；「等人」和「等子会话」一样是**在忙**的细分，不是新的运行状态。

### 人答 = signal；人在会话里发消息 = 也是答案（也投 signal）

唤醒只有一条机制：投递 `pibox.awaiting.human` 信号（`deliverAwaitingAnswer()`，照 `ConcludedSignal` 成例，值可先到）。两个入口都调它：信箱点选项（答题路由 `/api/awaiting/answer`，#650）与**人在会话里直接发消息**（`/api/send` 等待人工时同投 signal，#650）。

**为什么（死路论证）**：park 中不占 invocation → 会话 `sleeping`、模型不跑 → 人在会话里打字**没人消费**。如果「在会话里说话」不是唤醒口，它就是死路——人最自然的第一反应恰恰是在会话里说话，所以这条路径必须是唤醒口。人觉得答案没解决 → Agent 可再次调用 `await_human` **重新 park**（新 `requestId`、新通知），不需要任何额外机制。

### 「已阅」是前端的（`localStorage`），不是服务端状态

信箱条目的「已阅」（`web/js/awaiting-inbox.js`，`pi-box.awaiting-read.v1` 按 `requestId` 记）只表达「人点过打开会话」这一显示状态：「通知还在不在」由 durable（parked 槽）决定，「是不是新」才看已阅账本。与 ADR 0023 的待读口径一致——localStorage 换浏览器 / 清缓存会丢，这是已知边界，沿用现状。

**为什么**：把「看过没有」做成服务端状态就需要第二份按人聚合的账本，与「通知 ⟺ parked 槽」的唯一真相冲突；而显示层面的新旧提示丢了的代价是零（顶多多看一次），不值得为此开一份持久化。

### 不引入 watchdog / `stuck`

本决策与 watchdog（`tool-watchdog.mjs`）无关：watchdog 的判据是**时长**（running 槽 30 分钟无进度），且**只看 `running` 槽**——sleeping 槽不进判定，等人工的会话不会被误杀。不需要为「等人」加任何看门狗或 `stuck` 态。

（顺带记一句：watchdog 的「无进度 = 卡死」判据漏掉了「按设计静止」这一类——那是它自己的问题，不在本决策范围，若将来要修应另开决策。）

### 不新增外部推送

不引入邮件 / IM / webhook，「待人工」只做系统内通知（信箱 + 会话 `statusDetail`）。

**为什么**：外部推送会把「凭据管理、通知渠道路由、送达失败兜底」一整套问题拖进来，而「等人裁决」的使用者本来就在管理台上；真要外部触达，待读 / 信箱的既有边界足够先跑一段时间再议。

## 后果 / 代价

- 等人裁决的会话**永不到期**：人一直不答，槽就一直 parked（这正是「无超时」的代价，接受它——兜底见「被否决的替代方案 (d)/(e)」，都是更坏的选择）。
- 「已阅」换浏览器 / 清缓存会丢：与 ADR 0023 的待读同一已知边界，显示层损失为零。
- 通知详情的生命周期跟随槽位：槽完成后（人答了）通知即消失，没有历史通知列表；要看历史去会话详情里看。
- 人在会话里发消息会同时产生「会话里的普通消息」与「signal 唤醒」两个效果：这是刻意的（说话必须既被记录又被消费），`/api/send` 回传 `awaitingSignal` 字段供调用方判断投递结果。

## 备选方案（否决记录）

- **(a) 建 document 存请求 + 对账**：另建一份「待人工请求」存储（durable 文档或表），与槽位状态互相同步。否决：两份真相必须对账，进程崩在两笔写之间就产生「有通知没有槽」或「有槽没通知」的僵尸态，得再加清理器——而 parked 槽方案里这些状态**在定义上不存在**。
- **(b) 新增 `status` 枚举值**：给 `deriveAgentStatus` 加 `waiting-human`。否决：`status` 是全栈公共契约，加值的传播面远大于派生字段；且「等人」语义上是「在忙」的细分（`waiting-subagent` 成例已证明派生字段足够）。
- **(c) 通知在「打开会话」时就当作已处理 / 消失**：点「打开会话」即清掉槽或通知。否决：人打开会话 ≠ 人答了题——答案没投 signal，Agent 还睡着，通知就没了这条求助就丢了；「打开会话」只配记前端的「已阅」，通知存在只由 parked 槽决定。
- **(d) 给等待人工加超时**：park 带 `until`，超时自动放弃。否决：等人裁决没有合理时限（一晚、一周都正常）；超时制造「请求悄悄死了而人以为还在等」的状态，比永不到期更坏，还得再加超时后的通知兜底。
- **(e) 用 watchdog 的时长判据兜底**：让等人会话也进 watchdog，超时长判 `stuck`。否决：watchdog 只看 running 槽、判的是「卡死」，等人是**按设计静止**，语义完全不同；把等人塞进卡死判定要么误杀、要么得给 watchdog 开特例，两边都脏。

## 受影响文档

- `GLOSSARY.md`：「待人工介入（awaiting-human）」小节四条词条（待人工 / 举手 / 待人工信箱 / 已阅）。
- `docs/ARCHITECTURE.md`：第 4 节模块表加 `awaiting-tools.mjs` 一行；第 9 节改动索引加「改举手 / 待人工机制」一行。