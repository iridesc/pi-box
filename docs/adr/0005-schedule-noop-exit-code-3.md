# 定时任务命令段以退出码 3 表达空跳

定时任务的命令段可以用约定退出码 3 表达「本轮正常完成但无内容」（空跳）：配置了 LLM 段的任务跳过 LLM 段并记为 skipped，纯命令任务记为 completed 并带 noop 标记。不标失败、不回流主会话。

## 背景

定时任务常见形态是「巡检/轮询」：命令段检查外部状态，有内容才交给 LLM 段处理。空轮询（无内容）时如果命令段以失败退出，会白白触发 LLM 段烧 token、污染助理主会话；如果以 0 退出，LLM 段又必须处理「没有输入」的提示词。平台缺一个「本轮正常但无内容」的信号，脚本只能在失败与假成功之间二选一。

## 决策

- **信号**：命令段退出码 `3` = 空跳（noop）。判定收敛在纯函数模块（`schedule-outcome.mjs` 的 `commandExitOutcome` / `shouldRunLlmAfterCommand` / `commandTerminalStatus`），可单测。
- **command+llm 任务**：退出码 3 时无条件跳过 LLM 段（不论 onCommandFailure 取值），不创建 LLM 会话、不调用模型、reportTo 不回流；运行记录终态 `status="skipped"`，run 日志写入一行跳过原因。
- **纯 command 任务**：退出码 3 记为 `completed` 并带 `noop: true` 标记，不记 failed。
- **durable task 终态枚举不变**：空跳以 `completed` outcome + `result.status="skipped"`（纯命令为 `result.status="completed"` + noop 标记）表达，task outcome 与 run 记录状态可对照。
- **锁语义不变**：空跳是 command 段的终态出口之一，沿用既有的「先释放锁再 commit」路径；skipped-running（抢锁失败）与 duplicate-skip 路径不受影响。
- **其余退出码语义不变**：非 0 非 3 仍按 onCommandFailure 的 run/skip 决定 LLM 段与失败路径。

## 备选方案（否决记录）

- **stdout 配置规则**（如输出首行匹配 `SKIP:` 或 JSON 里带 `{"skip":true}` 才跳过）：否决。把控制信号耦合进数据通道——巡检脚本的 stdout 往往直接是下一环节的输入（`{{stdout}}` 模板），加规则会污染数据、且解析规则随脚本形态漂移（编码/本地化/多行输出），维护成本高于收益。
- **标记行**（日志或输出中写标记行由平台扫描）：否决。与 stdout 规则同一类问题：扫描器要理解输出格式，且「后写的标记被前文掩盖」之类边界难以收敛；退出码是进程生命周期里天然的结构化通道。
- **全局退出码约定**（如约定 2–127 中某段保留为「跳过」、或所有退出码重新解释）：否决。退出码是通用失败通道，第三方命令与既有脚本依赖「非 0 = 失败」的直觉；全局重定义会让任何 `exit 1..127` 的脚本行为漂移，破坏面远大于收益。只保留一个逐任务、显式、文档化的约定码（3），信号意图明确，旧行为零影响。

## 影响

- 运行记录新增终态 `skipped`（空跳），与 `skipped-running`（上一轮仍在运行）在 UI 与数据上均区分展示
- run 记录与 task outcome 带 `noop: true` 标记，可统计空跳轮次（统计/报表不在本次范围）
- 脚本侧启用空跳是逐项目的配置选择（`.pi/scripts/` 的修改与启用不在本次范围）
- 内容型跳过（如 `skipLlmWhen` 按输出内容决定）不在本次范围；退出码 3 是其最小实现