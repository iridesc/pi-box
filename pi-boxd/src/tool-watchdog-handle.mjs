// tool 任务 watchdog 的「把手」：watchdog 运行器的存放位置与读取。
// 与 model-gate-handle.mjs 同一模式：挂在 harness 本身上（非枚举 symbol），
// 生产路径经 runtime.mjs 的 forwardProxy 也能读到（代理 get trap 转发 symbol）。

export const TOOL_WATCHDOG = Symbol("pi-box-tool-watchdog");

/** 取某个 harness 的 tool watchdog 运行器（没装 / 已关 → null；转发代理穿透到裸 harness）。 */
export function toolWatchdogOf(harness) {
  try {
    return harness?.[TOOL_WATCHDOG] ?? null;
  } catch {
    return null;
  }
}