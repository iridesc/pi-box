// 票 #203（父 spec #202）：provider 级重试的「配置读写入口 + 退避纯函数」。
//
// 本模块是重试链路参数与解析的单一事实源：
// - `providers.<id>.retry.maxRetries` 是唯一开放给用户配置的重试参数
//   （0~100 的整数；**0 是合法值**，含义是「不额外重试」，≠ 缺省）；
// - 缺省 8 次的判据（test/retry-backoff.test.mjs 固定）：8 次重试的累计等待
//   在最好抖动（0.7×）下也有 128.1s > 120s；7 次最坏 159.9s 但最好只有 86.1s。
//
// 退避口径：base(n) = min(1000 × 2^(n-1), 60000)，n ≥ 1（1-based 重试次数）；
// 带抖动版本在 [0.7d, 1.3d] 内，随机源可注入以便测试固定。
// 重试循环消费方见 model-retry.mjs（票 #204）；/api/settings 的写入校验
// （票 #206 起）复用 parseMaxRetries 的抛错路径。

/** 退避基数：第 n 次重试的基准延迟 = BASE × FACTOR^(n-1)（抖动前）。 */
export const RETRY_BACKOFF_BASE_MS = 1000;
/** 指数底数。 */
export const RETRY_BACKOFF_FACTOR = 2;
/** 单次延迟封顶（抖动前）。 */
export const RETRY_BACKOFF_CAP_MS = 60000;
/** 抖动幅度：延迟落在 [0.7d, 1.3d]。 */
export const RETRY_JITTER_RATIO = 0.3;
/** 未配置 retry 时的默认额外重试次数。 */
export const DEFAULT_MAX_RETRIES = 8;
/** maxRetries 允许的最大值（>100 视为非法输入，AC-3）。 */
export const MAX_MAX_RETRIES = 100;

/**
 * 第 attempt 次重试（1-based）的**抖动前**基准退避：min(1000×2^(n-1), 60000)。
 * attempt < 1 / 非正数按 1 处理；纯函数，无副作用。
 */
export function baseRetryDelayMs(attempt) {
  const n = Math.max(1, Math.floor(attempt));
  return Math.min(RETRY_BACKOFF_BASE_MS * RETRY_BACKOFF_FACTOR ** (n - 1), RETRY_BACKOFF_CAP_MS);
}

/**
 * 第 attempt 次重试的带抖动退避：基准值 × [0.7, 1.3] 抖动。
 * 随机源可注入（测试传 () => 0 / () => 1 固定到区间端点）。
 */
export function retryDelayMs(attempt, random = Math.random) {
  const base = baseRetryDelayMs(attempt);
  return Math.round(base * ((1 - RETRY_JITTER_RATIO) + random() * 2 * RETRY_JITTER_RATIO));
}

/**
 * 严格解析用户输入的 maxRetries（供未来的 /api/settings 写入路径用，AC-3）：
 * 非法（负数、小数、非数字、NaN、>100、空串、非 number/string）一律抛错，
 * 错误消息里带完整配置路径 `providers.<id>.retry.maxRetries`。
 * 数字字符串（界面输入框的值，如 "5"）按数字解析。
 */
export function parseMaxRetries(value, providerId = "<id>") {
  const path = `providers.${providerId}.retry.maxRetries`;
  const show = () => (typeof value === "string" ? JSON.stringify(value) : String(value));
  if (typeof value !== "number" && typeof value !== "string") {
    throw new TypeError(`${path} is invalid: expected an integer in 0..${MAX_MAX_RETRIES}, got type ${value === null ? "null" : typeof value}`);
  }
  const text = String(value).trim();
  if (!text) throw new TypeError(`${path} is invalid: value is empty`);
  const n = Number(text);
  if (!Number.isFinite(n)) throw new RangeError(`${path} is invalid: not a valid number (${show()})`);
  if (!Number.isInteger(n)) throw new RangeError(`${path} is invalid: must be an integer (${show()})`);
  if (n < 0) throw new RangeError(`${path} is invalid: must not be negative (${show()})`);
  if (n > MAX_MAX_RETRIES) throw new RangeError(`${path} is invalid: must not exceed ${MAX_MAX_RETRIES} (${show()})`);
  return n;
}

/**
 * 从 config.json 形状里取某 provider 的额外重试次数：
 * providers.<id>.retry.maxRetries 为合法值（0~100 整数）时按配置（**0 按 0**），
 * retry 缺失 / maxRetries 缺失 / 非法 → 默认 DEFAULT_MAX_RETRIES（8）。
 */
export function maxRetriesFromConfig(cfg, providerId) {
  const value = cfg?.providers?.[providerId]?.retry?.maxRetries;
  if (value === undefined) return DEFAULT_MAX_RETRIES;
  try {
    return parseMaxRetries(value, providerId);
  } catch {
    return DEFAULT_MAX_RETRIES;
  }
}