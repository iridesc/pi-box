// 模型不可用冷却账本（票 #667 / 父 spec #664 / ADR 0037）。
//
// 语义（ADR 0037 定死的事）：
// - 真不可用 = provider 返回配额 / 计费 / 鉴权类错误；只有这类错误才进账本；
//   并发满不算不可用（那由闸门排队处理，不碰这里）；
// - 指数退避：首次不可用 → 冷却 1 分钟；再次被撞仍不可用 → 2 → 4 → 8 → 16 分钟（封顶 16）；
// - 成功使用一次（一次模型请求正常返回）→ 计数清零 + 刷新「最后可用时间」；
// - 账本全局共享一份（跨项目 / 跨会话 / 跨 Agent）、只在内存、重启清零（AC-5）；
// - 冷却到期 = 重新「可被尝试」，不是「肯定好了」。
//
// 本模块是**纯逻辑**（不碰 durable、不碰文件系统、不设定时器），时间靠注入 `now()`：
// 单测可以直接驱动退避档位，不需要真等。

/** 退避档位（毫秒）：1 / 2 / 4 / 8 / 16 分钟，封顶 16 分钟（ADR 0037 决策 6）。 */
export const COOLDOWN_STEPS_MS = Object.freeze([60_000, 120_000, 240_000, 480_000, 960_000]);

/**
 * 第 n 次连续不可用（1-based）对应的冷却时长：按档位取，超出档位封顶 16 分钟。
 * 纯函数：cooldownMs(1)=1 分钟，cooldownMs(2)=2 分钟 … cooldownMs(5)=cooldownMs(6)=16 分钟。
 */
export function cooldownMs(failureCount) {
  const step = Math.max(1, Math.trunc(failureCount) || 1);
  return COOLDOWN_STEPS_MS[Math.min(step, COOLDOWN_STEPS_MS.length) - 1];
}

/**
 * 「配额 / 计费 / 鉴权类」错误的判定（ADR 0037 决策 3 的 `model_error` 子类）。
 * 文案口径与 pi-ai 的不可重试限额错误同族（insufficient_quota / billing / usage limit /
 * available balance / allowance …），外加鉴权类（unauthorized / invalid api key /
 * expired token / forbidden …）。其它错误（过载、5xx、网络、上下文溢出）不算不可用：
 * 它们走既有 Provider 级重试，不进冷却（判据见 ADR 0037「备选方案 c」的反面）。
 */
const UNAVAILABLE_PROVIDER_ERROR_PATTERN = new RegExp([
  // 配额 / 预算 / 计费耗尽
  "insufficient[_ ]quota",
  "quota[_ ]?(exceeded|exhausted|limited)",
  "exceeded.*quota",
  "out of budget",
  "billing",
  "usage[_ ]?limit",
  "available balance",
  "allowance",
  "insufficient credit",
  // 鉴权 / 凭据
  "unauthorized",
  "forbidden",
  "permission denied",
  "access denied",
  "invalid[_ ]?api[_ ]?key",
  "invalid[_ ]?key",
  "invalid[_ ]?token",
  "api[_ ]?key.{0,24}(invalid|expired|revoked)",
  "(expired|revoked|invalid).{0,24}(api[_ ]?key|token|credential)",
  "authentication",
  "token expired",
].join("|"), "i");

/** provider 错误文本是否属于「配额 / 计费 / 鉴权」类（进冷却的唯一判据，AC-3）。 */
export function isUnavailableProviderError(errorMessage) {
  return typeof errorMessage === "string" && errorMessage.length > 0
    && UNAVAILABLE_PROVIDER_ERROR_PATTERN.test(errorMessage);
}

/**
 * 创建冷却账本。依赖只有时钟（`now`），没有别的副作用。
 *
 * 条目结构：key → { failures, cooldownUntil, lastError, lastAvailableAt }
 * - failures：连续不可用次数（成功清零）；
 * - cooldownUntil：冷却到期时刻（epoch ms；0 = 不在冷却）；
 * - lastError：最后一次判不可用的报错文本；
 * - lastAvailableAt：最后一次成功使用的时刻（epoch ms；null = 无记录，界面显示「—」）。
 */
export function createModelCooldown({ now = () => Date.now() } = {}) {
  const entries = new Map();

  const entryOf = (key) => {
    let entry = entries.get(key);
    if (!entry) {
      entry = { failures: 0, cooldownUntil: 0, lastError: null, lastAvailableAt: null };
      entries.set(key, entry);
    }
    return entry;
  };

  return {
    /** 记一次真不可用：次数 +1、冷却时长按档位推进、记录报错文本（AC-3 / AC-4）。 */
    markUnavailable(key, errorText) {
      const entry = entryOf(key);
      entry.failures += 1;
      entry.cooldownUntil = now() + cooldownMs(entry.failures);
      entry.lastError = typeof errorText === "string" && errorText ? errorText : null;
    },
    /** 记一次成功使用：计数清零、退出冷却、刷新最后可用时间（AC-4）。 */
    markAvailable(key) {
      const entry = entryOf(key);
      entry.failures = 0;
      entry.cooldownUntil = 0;
      entry.lastAvailableAt = now();
    },
    /** 是否处于不可用冷却中（到期 = 可被尝试，AC-4）。 */
    isCooling(key) {
      const entry = entries.get(key);
      return Boolean(entry && entry.cooldownUntil > 0 && now() < entry.cooldownUntil);
    },
    /** 冷却到期时刻（epoch ms）；不在冷却 → null。 */
    cooldownUntilOf(key) {
      const entry = entries.get(key);
      if (!entry || entry.cooldownUntil <= 0 || now() >= entry.cooldownUntil) return null;
      return entry.cooldownUntil;
    },
    /** 全部条目的快照（状态接口 / UI 标红用，AC-9）：只读，不改账本。 */
    snapshot() {
      return [...entries.entries()].map(([key, entry]) => ({
        key,
        failures: entry.failures,
        unavailable: entry.cooldownUntil > 0 && now() < entry.cooldownUntil,
        cooldownUntil: entry.cooldownUntil > 0 ? entry.cooldownUntil : null,
        lastError: entry.lastError,
        lastAvailableAt: entry.lastAvailableAt,
      }));
    },
  };
}