// 模型并发闸门的「把手」：闸门对象的存放位置与读取（票 #324 从 harness.mjs 拆出，
// 为了让快照模块 box-snapshot.mjs 能读闸门而不反向依赖 harness.mjs）。

/**
 * 挂在 harness 对象上的闸门（非枚举 symbol 属性，AC-10 / 票 #209）。
 * 生产路径（index.mjs → routes / boxSnapshot）拿到的是 runtime.mjs 的 forwardProxy
 * 转发代理：代理的 get trap 把属性读取（含 symbol）转发给裸 harness，所以闸门
 * 必须挂在 harness 本身上；旧实现用 WeakMap（以裸 harness 为键），代理键永远
 * 查不到 → 排队状态在生产 /api/state 路径恒为 running（tester 定位的缺陷）。
 */
export const MODEL_GATE = Symbol("pi-box-model-gate");

/** 取某个 harness 的闸门（没装 / 已关 → null；转发代理穿透到裸 harness）。 */
export function modelGateOf(harness) {
  try {
    return harness?.[MODEL_GATE] ?? null;
  } catch {
    return null;
  }
}