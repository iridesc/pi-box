// 在线目录层（票 #804，ADR 0038）：内置提供商的在线目录取自官方目录服务
// （公开、免鉴权），与 SDK 内建目录按「同键在线覆盖内建」合并；在线拉取失败
// 或整体为空时回退内建目录。在线目录只决定可勾选的候选集——本模块只读取与
// 合并，从不写配置（勾选 enabledModels 与默认模型不随目录变动）。
import { dirname, join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { DATA_DIR } from "./paths.mjs";
import { PROVIDERS } from "./providers.mjs";

// 官方目录服务：公开、免鉴权，支持 ETag / Last-Modified 条件请求。
export const CATALOG_SERVICE_BASE = "https://pi.dev/api/models/providers/";
// 上游目录更新节奏为小时级：窗口期内直接用缓存，不打外网。
export const CATALOG_WINDOW_MS = 4 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
// 失败后的短退避（内存态，重启即清空）：目录服务故障时避免每次目录请求
// 都拖满一次超时。force 刷新不受退避限制（用户显式要求才允许慢）。
const FAILURE_BACKOFF_MS = 60 * 1000;

// 缓存文件只存最近一次成功结果（内容 + 检查时间 + 条件请求校验器）；
// 失败不写入，回退判定一律以 SDK 内建目录为准。
const cacheFile = () => join(DATA_DIR, "model-catalog-cache.json");

/** 目录条目去重键：模型类型 + 模型 id（同键视为同一模型，在线覆盖内建）。 */
function entryKey(model) {
  return `${model.type ?? "chat"}:${model.id}`;
}

/** 归一条目为目录候选的形状：id / 显示名 / 能力位 / 来源标识（source: online|builtin）。 */
function catalogEntry(model, source) {
  const entry = {
    id: String(model.id),
    name: typeof model.name === "string" && model.name ? model.name : String(model.id),
    type: model.type ?? "chat",
    reasoning: model.reasoning === true,
    input: Array.isArray(model.input) && model.input.length ? [...model.input] : ["text"],
    source,
  };
  if (typeof model.api === "string") entry.api = model.api;
  if (Number.isFinite(model.contextWindow)) entry.contextWindow = model.contextWindow;
  if (Number.isFinite(model.maxTokens)) entry.maxTokens = model.maxTokens;
  if (model.thinkingLevelMap && typeof model.thinkingLevelMap === "object") {
    entry.thinkingLevelMap = model.thinkingLevelMap;
  }
  return entry;
}

/** 在线目录响应校验：{ <id>: {...} } → 原始条目数组；形状非法返回 null（整体判为不可解析）。 */
function normalizeOnlineModels(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const models = [];
  for (const value of Object.values(body)) {
    if (!value || typeof value !== "object" || typeof value.id !== "string" || !value.id.trim()) return null;
    models.push(value);
  }
  return models;
}

async function readCache() {
  try {
    const raw = JSON.parse(await readFile(cacheFile(), "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

// 缓存只是加速手段而非事实来源：落盘失败忽略（下次请求重新拉取即可）。
async function writeCache(cache) {
  try {
    await mkdir(dirname(cacheFile()), { recursive: true });
    await writeFile(cacheFile(), JSON.stringify(cache));
  } catch {
    // 忽略：缓存写不进去不影响本次目录结果。
  }
}

// 失败短退避记账（内存态）：providerId → 最近一次失败时间。
const lastFailureAt = new Map();

/**
 * 拉取一个提供商的在线目录。
 * 返回 { ok: true, models, checkedAt, cached, notModified? } 或 { ok: false, reason }。
 * - 窗口期内（且非 force）直接返回缓存，不打网络；
 * - 窗口过期时发条件请求（If-None-Match / If-Modified-Since），304 不重复下载正文；
 * - 超时 / 非成功状态 / 无法解析 → ok:false，由调用方回退内建目录（绝不抛错阻断）。
 */
export async function fetchOnlineCatalog(providerId, { force = false, fetchImpl = fetch, now = Date.now } = {}) {
  const cache = await readCache();
  const cached = cache[providerId];
  const at = now();
  if (!force) {
    if (cached && Array.isArray(cached.models) && at - cached.checkedAt < CATALOG_WINDOW_MS) {
      return { ok: true, models: cached.models, checkedAt: cached.checkedAt, cached: true };
    }
    const failedAt = lastFailureAt.get(providerId);
    if (failedAt !== undefined && at - failedAt < FAILURE_BACKOFF_MS) {
      return { ok: false, reason: "unreachable" };
    }
  }
  const headers = {};
  if (cached?.etag) headers["If-None-Match"] = cached.etag;
  if (cached?.lastModified) headers["If-Modified-Since"] = cached.lastModified;
  let res;
  try {
    res = await fetchImpl(CATALOG_SERVICE_BASE + encodeURIComponent(providerId), {
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    lastFailureAt.set(providerId, now());
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    return { ok: false, reason: timedOut ? "timeout" : "network" };
  }
  if (res.status === 304 && cached && Array.isArray(cached.models)) {
    // 目录未变更：刷新检查时间、复用缓存内容，不重复下载正文。
    cached.checkedAt = now();
    cache[providerId] = cached;
    await writeCache(cache);
    return { ok: true, models: cached.models, checkedAt: cached.checkedAt, cached: false, notModified: true };
  }
  if (!res.ok) {
    lastFailureAt.set(providerId, now());
    return { ok: false, reason: `http-${res.status}` };
  }
  let body;
  try {
    body = await res.json();
  } catch {
    lastFailureAt.set(providerId, now());
    return { ok: false, reason: "invalid-response" };
  }
  const models = normalizeOnlineModels(body);
  if (models === null) {
    lastFailureAt.set(providerId, now());
    return { ok: false, reason: "invalid-response" };
  }
  lastFailureAt.delete(providerId);
  const entry = {
    checkedAt: now(),
    etag: res.headers?.get?.("etag") ?? null,
    lastModified: res.headers?.get?.("last-modified") ?? null,
    models: models.map((m) => catalogEntry(m, "online")),
  };
  cache[providerId] = entry;
  await writeCache(cache);
  return { ok: true, models: entry.models, checkedAt: entry.checkedAt, cached: false };
}

/**
 * 在线目录与内建目录合并（AC-2）：按「模型类型 + 模型 id」为键，
 * 在线条目覆盖同键内建条目的能力位；内建独有条目保留；结果无重复条目。
 * 在线不可用（ok:false）或整体为空时结果即内建目录。
 */
export function mergeCatalogEntries(builtinModels, online) {
  const byKey = new Map();
  for (const model of builtinModels ?? []) {
    byKey.set(entryKey(model), catalogEntry(model, "builtin"));
  }
  if (online?.ok) {
    for (const model of online.models) {
      byKey.set(entryKey(model), catalogEntry(model, "online"));
    }
  }
  return [...byKey.values()];
}

/** 读取一个提供商的 SDK 内建目录（chat 模型）；工厂加载失败返回 []。 */
async function builtinModelsFor(providerId) {
  const def = PROVIDERS[providerId];
  if (!def) return [];
  try {
    const provider = await def.load();
    return provider.getModels();
  } catch {
    return [];
  }
}

/**
 * 取一个内置提供商的合并目录（路由入口）：
 * entries 为候选条目（id / 显示名 / 能力位 / 来源），online 为在线目录状态
 * （status: ok | empty | unreachable）。本函数不写配置（AC-7/AC-8）。
 */
export async function getProviderModelCatalog(providerId, { force = false, fetchImpl, now } = {}) {
  const builtin = await builtinModelsFor(providerId);
  const online = await fetchOnlineCatalog(providerId, { force, fetchImpl, now });
  const entries = mergeCatalogEntries(builtin, online);
  return {
    provider: providerId,
    entries,
    online: online.ok
      ? {
          status: online.models.length ? "ok" : "empty",
          checkedAt: online.checkedAt,
          cached: online.cached === true,
          notModified: online.notModified === true,
        }
      : { status: "unreachable", reason: online.reason },
  };
}