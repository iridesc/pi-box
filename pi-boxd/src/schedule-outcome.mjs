// 定时任务的最终判定。故意独立成一个模块：
//   schedules.mjs 已经 import extension.mjs（拿 ScheduleCommandTask），
//   如果 extension.mjs 再静态 import schedules.mjs 就成环。这个纯函数两边都要用，
//   放这里谁都能引，不制造循环依赖，也方便单测。

/**
 * 命令段退出码 + LLM 段状态 → "completed" / "failed"。
 *
 * 纯 LLM 任务（kind=llm）没有命令段，`command` 是 undefined。若直接拿
 * `command.exitCode === 0` 判，undefined !== 0 会让判定恒为失败 ——
 * LLM 明明跑完了也记成 failed。只有真的跑过命令才比退出码。
 */
export function scheduleOutcome({ command, llmStatus } = {}) {
  const cmd = command ?? {};
  const hasCommand = cmd.exitCode !== undefined || cmd.timedOut !== undefined;
  const commandOk = !hasCommand || (cmd.exitCode === 0 && !cmd.timedOut);
  const llmOk = llmStatus !== "failed" && llmStatus !== "aborted";
  return commandOk && llmOk ? "completed" : "failed";
}

/**
 * 空跳（noop）信号：命令段退出码 3。
 *
 * 契约（ADR 0005 / 票 #48）：命令段以约定退出码 3 结束表示「本轮正常完成但无内容」。
 * 配置了 LLM 段时跳过 LLM 段并记为 skipped（空跳）；纯命令任务记为 completed + noop 标记。
 * 不标失败、不回流主会话。这是逐任务的信号约定，不是全局退出码约定——
 * 其余退出码保持原有失败语义（见 scheduleOutcome / commandExitOutcome）。
 */
export const NOOP_EXIT_CODE = 3;

/**
 * 命令段退出状态（纯函数）：
 * - "ok"：退出码 0 且未超时；
 * - "noop"：退出码 3 且未超时（空跳）；
 * - "failed"：其余非零退出码或超时。
 * 中断/abort（exitCode null / 信号中止）由调用方在 abort 分支判定，不走这里。
 */
export function commandExitOutcome({ exitCode, timedOut } = {}) {
  if (timedOut) return "failed";
  if (exitCode === 0) return "ok";
  if (exitCode === NOOP_EXIT_CODE) return "noop";
  return "failed";
}

/**
 * 命令段结束后是否进入 LLM 段（纯函数）：
 * - 未配置 LLM 段 → 否；
 * - 空跳（退出码 3）→ 否（无条件，不论 onCommandFailure）；
 * - 退出码 0 → 是；
 * - 其余非零 → 按 onCommandFailure：“skip” 不进入，否则进入（让 LLM 处置失败输出）。
 */
export function shouldRunLlmAfterCommand({ hasLlm, exitState, onCommandFailure }) {
  if (!hasLlm) return false;
  if (exitState === "noop") return false;
  if (exitState === "ok") return true;
  return onCommandFailure !== "skip";
}

/**
 * 命令段提前终止时的运行记录 / 任务 outcome 状态（纯函数）：
 * - 空跳 + 配置了 LLM 段 → "skipped"（空跳：跳过 LLM 段）；
 * - 空跳 + 无 LLM 段 → "completed"（成功空终止，另带 noop 标记）；
 * - 退出码 0 → "completed"；其余非零 → "failed"。
 */
export function commandTerminalStatus({ exitState, hasLlm }) {
  if (exitState === "noop") return hasLlm ? "skipped" : "completed";
  return exitState === "ok" ? "completed" : "failed";
}
