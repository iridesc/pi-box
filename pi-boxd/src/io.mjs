// 配置 IO + HTTP body 工具
import { readFile, writeFile, mkdir, chmod, rename } from "node:fs/promises";
import { DATA_DIR } from "./paths.mjs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { isBuiltinProvider } from "./provider-catalog.mjs";
import { parseMaxRetries } from "./retry-backoff.mjs";
import { getMcpConfigCached, invalidateMcpConfigCache, mcpConfigCacheStats } from "./mcp-config-cache.mjs";
import { DEFAULT_MCP_MAX_OUTPUT_BYTES, normalizeMcpMaxOutputBytes } from "./mcp-output.mjs";
import { PrefsDoc, McpOutputDoc, snapshotConfigDoc, writeSingletonDoc } from "./config-docs.mjs";

const configPath = join(DATA_DIR, "config.json");
// MCP server 配置保存在应用 HOME 下，随 agent-home 持久化。
// PI_BOX_MCP_CONFIG 仅供测试隔离：指向临时空配置，避免测试连真实 MCP server。
const mcpPath = process.env.PI_BOX_MCP_CONFIG || join(homedir(), ".pi", "agent", "mcp.json");
// UI 偏好与全局 MCP 输出上限已迁到 durable 文档（票 #528）：见 config-docs.mjs 的
// PrefsDoc / McpOutputDoc，这里不再保留文件路径。env 覆盖
// （PI_BOX_MCP_MAX_OUTPUT_BYTES）仍优先于存储值，便于测试/运维不改存储就调阈值。

// ── 配置结构（version 4）───────────────────────────────────────────────────────
// 概念只有两层：来源（provider）与模型（model）。端点不是一层，它只是来源的一个
// 属性（baseUrl）。所有来源放在同一个 map 里，key 即 providerId：
//
//   {
//     "version": 4,
//     "defaultModel": { "provider": "local-qwen", "modelId": "qwen3-35b-a3b" },
//     "providers": {
//       "deepseek": { "apiKey": "…", "baseUrl": "", "enabledModels": ["deepseek-flash"] },
//       "local-qwen": {
//         "name": "本地 Qwen3 35B", "baseUrl": "http://…/v1", "api": "openai-completions",
//         "apiKey": "$LOCAL_QWEN_KEY",
//         "models": [ { "id": "qwen3-35b-a3b", "reasoning": true, "input": ["text"], … } ],
//         "enabledModels": ["qwen3-35b-a3b"]
//       }
//     }
//   }
//
// 语义规则：
//   R1 单一 map：不再有 custom 段，id 天然唯一。
//   R2 id 决定类型：id 在内置目录里 = 修改该内置来源；否则 = 自建来源。
//   R3 models 是「模型定义」，enabledModels 是「启用白名单」，两者语义不同、不可混用。
//   R4 能力（reasoning / input / contextWindow / maxTokens）是模型级，不是来源级。
//   R5 defaultModel 全局唯一，取代旧的 activeProvider。
//   R6 未识别的字段原样保留（透传），避免 UI 保存时抹掉用户手写的高级配置。
//
// 顶层 modelLimits（票 #209 / ADR 0015）按模型配全局并发上限：
//   "modelLimits": { "local-qwen/qwen3-35b-a3b": { "maxConcurrency": 2 } }
// 键是 provider/modelId；未配置 = 不限并发；非法值（0 / 负数 / 非数字）按不限处理而不是报错。
// 归一化必须显式保留这个字段：v4 归一化只挑已知顶层字段，漏掉它会在下一次保存时被抹掉。
//
// 顶层 modelThinkingLevels（票 #307）与 modelLimits 同形，是内置来源启用模型的
// 「模型级默认思考等级」表（自建来源的默认写在 models[] 条目的 thinkingLevel 上）：
//   "modelThinkingLevels": { "openai/gpt-5": "high" }
// 取值必须是 THINKING_LEVELS 之一；未配置 = 未设置（解析层最终落 "off"）。
// 同样必须显式保留：漏掉它会在下一次保存时被抹掉。
//
// 顶层 modelGroups（票 #666 / ADR 0037）是平台级有序模型组列表：
//   "modelGroups": [{ "id": "main", "name": "主力组", "models": ["provider/modelId", …] }]
// 顺序即优先级；成员必须是已配置的模型（providers 的 enabledModels / 自建 models）。
// 同样必须显式保留，且归一化口径与 modelLimits 一致：非法项丢弃而不报错。
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const DEFAULT_CONFIG = { version: 4, defaultModel: null, providers: {}, modelLimits: {}, modelThinkingLevels: {}, modelGroups: [] };

/** 值是否是合法思考等级（trim 后判枚举；非字符串一律 false）。 */
export function isThinkingLevel(value) {
  return typeof value === "string" && THINKING_LEVELS.includes(value.trim());
}

/** 自定义端点支持的协议（与 pi-ai 的 createProvider API 实现一一对应）。 */
export const CUSTOM_APIS = ["openai-completions", "anthropic-messages"];

/** 正整数归一化：非法值回落到默认值。 */
function positiveInt(value, def) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 ? n : def;
}

/**
 * modelLimits 归一化（票 #209 AC-1）：键 provider/modelId → `{ maxConcurrency: 正整数 }`。
 * 非法值（0 / 负数 / 非数字 / 缺字段）一律丢弃（= 按不限处理），不报错。
 */
function normalizeModelLimits(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [rawKey, entry] of Object.entries(raw)) {
    const key = String(rawKey ?? "").trim();
    if (!key || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const value = Number(entry.maxConcurrency);
    if (!Number.isInteger(value) || value <= 0) continue;
    out[key] = { maxConcurrency: value };
  }
  return out;
}

/**
 * 模型定义归一化。字段名对齐 pi 官方 models.json：
 * reasoning / input(["text","image"]) / contextWindow / maxTokens。
 * 未识别字段透传保留。
 */
function normalizeModelDef(raw) {
  if (typeof raw === "string") raw = { id: raw };
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id ?? "").trim();
  if (!id) return null;
  const input = Array.isArray(raw.input)
    ? [...new Set(raw.input.filter((x) => x === "text" || x === "image"))]
    : ["text"];
  const def = {
    ...raw,
    id,
    name: typeof raw.name === "string" ? raw.name : "",
    reasoning: !!raw.reasoning,
    input: input.length ? input : ["text"],
    contextWindow: positiveInt(raw.contextWindow, 128000),
    maxTokens: positiveInt(raw.maxTokens, 16384),
  };
  // thinkingLevel（票 #307 AC-1）：合法则归一化保留，未配置不落值；
  // 读取路径非法值丢弃（= 未设置，与 modelLimits 同口径），
  // 保存路径的严格校验（400 + 合法取值列表）在路由层。
  if (def.thinkingLevel !== undefined) {
    if (isThinkingLevel(def.thinkingLevel)) def.thinkingLevel = def.thinkingLevel.trim();
    else delete def.thinkingLevel;
  }
  return def;
}

/**
 * modelThinkingLevels 归一化（票 #307 AC-1）：键 provider/modelId → 合法思考等级。
 * 与 normalizeModelLimits 同口径：非法 / 空值丢弃（= 未设置），不报错。
 */
function normalizeModelThinkingLevels(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = String(rawKey ?? "").trim();
    if (!key || !isThinkingLevel(value)) continue;
    out[key] = value.trim();
  }
  return out;
}

/**
 * 来源条目归一化。内置来源与自建来源用同一结构，靠 id 区分语义：
 * 内置来源的 models 一般留空（目录来自 SDK），只填 enabledModels 白名单。
 *
 * retry 字段（票 #203）：`retry = { maxRetries }` 是唯一开放配置项，
 * 写进 config.json 后读回等价；非法 maxRetries（负数/小数/非数字/NaN/>100）
 * 整体丢弃（等价于未配置，读取端回落默认 8）——严格抛错路径由
 * parseMaxRetries 提供给未来的 /api/settings 写入校验（错误消息带完整路径）。
 * providerId 仅用于报错/丢弃时的路径说明。
 */
function normalizeSourceEntry(raw, providerId = "<id>") {
  if (!raw || typeof raw !== "object") return null;
  // id 就是 map 的键，不在条目里重复存（透传时也剔掉）；retry 单独归一化（见下）。
  const { id: _ignoredId, retry: _rawRetry, ...rest } = raw;
  const entry = { ...rest }; // 透传未知字段
  entry.name = typeof raw.name === "string" ? raw.name.trim() : "";
  entry.baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "";
  entry.apiKey = typeof raw.apiKey === "string" ? raw.apiKey : "";
  entry.api = typeof raw.api === "string" ? raw.api : "";
  entry.models = Array.isArray(raw.models)
    ? raw.models.map(normalizeModelDef).filter(Boolean)
    : [];
  entry.enabledModels = Array.isArray(raw.enabledModels)
    ? [...new Set(raw.enabledModels.map((m) => String(m).trim()).filter(Boolean))]
    : [];
  // retry（票 #203）：合法则归一化保留（内部未知字段照旧透传），非法则整体丢弃。
  if (_rawRetry && typeof _rawRetry === "object" && !Array.isArray(_rawRetry)) {
    const retry = { ..._rawRetry };
    if (retry.maxRetries !== undefined) {
      try {
        retry.maxRetries = parseMaxRetries(retry.maxRetries, providerId);
      } catch {
        delete retry.maxRetries; // 非法值不入库：读取端按缺省 8 处理（AC-3 口径）
      }
    }
    if (Object.keys(retry).length > 0) entry.retry = retry;
  }
  return entry;
}

/**
 * v3 → v4 迁移。v3 有两段：providers（内置厂商，models 是启用白名单）
 * 与 custom（自建来源，models 是模型 id 列表，能力是端点级）。
 * 同一个 id 同时出现在两段时（历史遗留的重复配置），以 custom 为主定义，
 * legacy providers 段的 apiKey/baseUrl 在缺失时补入，白名单取并集。
 */
function migrateV3(raw) {
  const providers = {};
  // version 1：只有单个 provider + modelId（还没有 providers map）。
  if (raw.provider && !raw.providers) {
    providers[raw.provider] = {
      apiKey: raw.apiKey ?? "",
      baseUrl: raw.baseUrl ?? "",
      enabledModels: raw.modelId ? [String(raw.modelId)] : [],
    };
  }
  for (const [id, value] of Object.entries(raw.providers ?? {})) {
    if (!value || typeof value !== "object") continue;
    const legacyModels = Array.isArray(value.models) && value.models.length > 0
      ? value.models.map(String).filter(Boolean)
      : (value.modelId ? [String(value.modelId)] : []);
    providers[id] = {
      apiKey: value.apiKey ?? "",
      baseUrl: value.baseUrl ?? "",
      enabledModels: [...new Set(legacyModels)],
    };
  }
  for (const [id, value] of Object.entries(raw.custom ?? {})) {
    if (!value || typeof value !== "object") continue;
    const ids = (Array.isArray(value.models) ? value.models : []).map(String).filter(Boolean);
    const legacy = providers[id] ?? {};
    providers[id] = {
      ...legacy,
      name: value.name ?? "",
      baseUrl: value.baseUrl || legacy.baseUrl || "",
      apiKey: value.apiKey || legacy.apiKey || "",
      api: value.api ?? "openai-completions",
      // v3 的能力是端点级：迁移时作为该端点每个模型的初值（v4 才是模型级）。
      models: ids.map((mid) => ({
        id: mid,
        reasoning: !!value.reasoning,
        input: value.vision ? ["text", "image"] : ["text"],
        contextWindow: positiveInt(value.contextWindow, 131072),
        maxTokens: positiveInt(value.maxTokens, 8192),
      })),
      enabledModels: [...new Set([...(legacy.enabledModels ?? []), ...ids])],
    };
  }
  const active = raw.activeProvider ?? raw.provider ?? "openai";
  const entry = providers[active];
  const modelId = entry?.enabledModels?.[0] ?? entry?.models?.[0]?.id ?? null;
  const migrated = {
    version: 4,
    defaultModel: entry && modelId ? { provider: active, modelId } : null,
    providers,
  };
  // 迁移结果再走一次 v4 归一化，保证字段形状与直接写的 v4 配置一致。
  return {
    version: 4,
    defaultModel: migrated.defaultModel,
    providers: Object.fromEntries(
      Object.entries(migrated.providers).map(([id, e]) => [id, normalizeSourceEntry(e, id)]),
    ),
  };
}

/**
 * modelGroups 归一化（票 #666 AC-1/AC-3，口径与 modelLimits 一致）：
 * 有序数组，项 `{ id, name, models }`；顺序即优先级，成员恒为 `provider/modelId`。
 * 非法项丢弃而不报错：缺 id / models 非数组 / 成员不是已配置的模型
 * （providers 的 enabledModels / 自建 models）→ 丢该成员；成员清空 / 非数组 →
 * 丢整组。重复 id 保留首个。providers 用归一化后的表（成员校验的基准）。
 */
export function normalizeModelGroups(raw, providers) {
  if (!Array.isArray(raw)) return [];
  const configured = new Set();
  for (const [providerId, entry] of Object.entries(providers ?? {})) {
    for (const m of entry?.models ?? []) configured.add(`${providerId}/${m?.id}`);
    for (const id of entry?.enabledModels ?? []) configured.add(`${providerId}/${id}`);
  }
  const out = [];
  const seenIds = new Set();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = String(item.id ?? "").trim();
    if (!id || seenIds.has(id)) continue;
    if (!Array.isArray(item.models)) continue;
    const models = [];
    const seenMembers = new Set();
    for (const member of item.models) {
      const key = String(member ?? "").trim();
      const slash = key.indexOf("/");
      if (slash <= 0 || slash === key.length - 1) continue;
      if (!configured.has(key) || seenMembers.has(key)) continue;
      seenMembers.add(key);
      models.push(key);
    }
    if (!models.length) continue; // 成员清空（本来就空 / 全部未配置）→ 丢弃该组
    seenIds.add(id);
    out.push({ id, name: typeof item.name === "string" ? item.name.trim() : "", models });
  }
  return out;
}

function normalizeConfig(raw) {
  if (raw?.version === 4 && raw.providers && typeof raw.providers === "object") {
    const providers = Object.fromEntries(
      Object.entries(raw.providers).map(([id, entry]) => [id, normalizeSourceEntry(entry, id)]).filter(([, e]) => e),
    );
    return {
      version: 4,
      defaultModel: raw.defaultModel && typeof raw.defaultModel === "object"
        ? { provider: String(raw.defaultModel.provider ?? ""), modelId: String(raw.defaultModel.modelId ?? "") }
        : null,
      providers,
      // 模型并发上限（票 #209 AC-1）：显式保留，非法值按不限（丢弃）。
      modelLimits: normalizeModelLimits(raw.modelLimits),
      // 模型级默认思考等级（票 #307 AC-1）：显式保留，非法值按未设置（丢弃）。
      modelThinkingLevels: normalizeModelThinkingLevels(raw.modelThinkingLevels),
      // 模型组（票 #666 AC-1/AC-2）：显式保留，非法项丢弃（与 modelLimits 同口径）。
      modelGroups: normalizeModelGroups(raw.modelGroups, providers),
    };
  }
  // version 3 / 2 / 1：一律按 v3 结构解释后迁移。
  if (raw && typeof raw === "object" && (raw.providers || raw.provider || raw.custom)) {
    const migrated = migrateV3(raw);
    return {
      ...migrated,
      modelLimits: normalizeModelLimits(raw.modelLimits),
      modelThinkingLevels: normalizeModelThinkingLevels(raw.modelThinkingLevels),
      modelGroups: normalizeModelGroups(raw.modelGroups, migrated.providers),
    };
  }
  return structuredClone(DEFAULT_CONFIG);
}

/**
 * 取某模型的并发上限：未配置 / 非法值 → null（不限）。
 *
 * 键口径（票 #219 AC-2/AC-3）：modelLimits 的键恒为「配置里的来源 id + 模型 id」。
 * 调用方手上的 provider 可能是运行时 provider 实例 id（与配置来源 id 不一定相同），
 * 这时把该实例对应的全部配置来源 id（model.configSourceIdsFor）作为
 * `candidateProviders` 传进来，按顺序取第一个
 * 命中的合法上限；不传则只查 `provider/modelId` 本身（与历史行为一致）。
 * 执行侧（闸门）与显示侧（模型运行快照）必须走这同一个函数，保证三处同一个数。
 */
export function modelLimitOf(cfg, provider, modelId, candidateProviders = null) {
  const limits = cfg?.modelLimits;
  if (!limits || typeof limits !== "object") return null;
  const providers = Array.isArray(candidateProviders) && candidateProviders.length > 0
    ? candidateProviders
    : [provider];
  for (const candidate of providers) {
    const entry = limits[`${candidate ?? ""}/${modelId ?? ""}`];
    const value = Number(entry?.maxConcurrency);
    if (Number.isInteger(value) && value > 0) return value;
  }
  return null;
}

/**
 * 把某来源的并发上限设置合并进 modelLimits 表（票 #210）。
 * 口径：先去掉该来源的全部既有条目，再按「该来源最终可见的模型列表」写入合法新值：
 * - 值为正整数 → 写入；空 / 非法（0、负数、非数字）→ 不写（= 不限，AC-1）；
 * - 模型已从来源移除 → 它的条目自然消失（AC-5：失效配置自动清理）。
 * raw 形状是来源作用域的 `{ 模型ID: 值 }`（值可以是字符串，界面上输入框的值）。
 * 返回新的 modelLimits 表（不改入参）。
 */
export function mergeSourceModelLimits(limits, provider, modelIds, raw) {
  const out = {};
  const prefix = `${provider ?? ""}/`;
  for (const [key, entry] of Object.entries(limits ?? {})) {
    if (!key.startsWith(prefix)) out[key] = entry;
  }
  for (const modelId of modelIds ?? []) {
    const id = String(modelId ?? "").trim();
    if (!id) continue;
    const value = Number(String(raw?.[id] ?? "").trim());
    if (!Number.isInteger(value) || value <= 0) continue; // 空 / 非法 → 不限（不写）
    out[`${prefix}${id}`] = { maxConcurrency: value };
  }
  return out;
}

/** 删掉某来源的全部并发上限条目（删除来源时用，票 #210 AC-5）。 */
export function dropSourceModelLimits(limits, provider) {
  const prefix = `${provider ?? ""}/`;
  const out = {};
  for (const [key, entry] of Object.entries(limits ?? {})) {
    if (!key.startsWith(prefix)) out[key] = entry;
  }
  return out;
}

/**
 * 取某模型的模型级默认思考等级（票 #307）：未配置 → null。
 * 键口径与 modelLimitOf 相同（候选来源 id 展开由调用方经 configSourceIdsFor 提供）。
 */
export function modelThinkingLevelOf(cfg, provider, modelId, candidateProviders = null) {
  const table = cfg?.modelThinkingLevels;
  if (!table || typeof table !== "object") return null;
  const providers = Array.isArray(candidateProviders) && candidateProviders.length > 0
    ? candidateProviders
    : [provider];
  for (const candidate of providers) {
    const value = table[`${candidate ?? ""}/${modelId ?? ""}`];
    if (isThinkingLevel(value)) return String(value).trim();
  }
  return null;
}

/**
 * 把某来源的思考等级设置合并进 modelThinkingLevels 表（票 #307，与
 * mergeSourceModelLimits 同形）：先去掉该来源的既有条目，再按最终可见模型列表
 * 写入合法新值；空 / 非法 → 不写（= 未设置）；模型被移除 → 旧条目自然消失。
 * raw 形状是来源作用域的 `{ 模型ID: 等级 }`。
 */
export function mergeSourceModelThinkingLevels(table, provider, modelIds, raw) {
  const out = {};
  const prefix = `${provider ?? ""}/`;
  for (const [key, level] of Object.entries(table ?? {})) {
    if (!key.startsWith(prefix)) out[key] = level;
  }
  for (const modelId of modelIds ?? []) {
    const id = String(modelId ?? "").trim();
    if (!id) continue;
    const value = typeof raw?.[id] === "string" ? raw[id].trim() : raw?.[id];
    if (!isThinkingLevel(value)) continue; // 空 / 非法 → 未设置（不写）；严格校验在路由层
    out[`${prefix}${id}`] = String(value).trim();
  }
  return out;
}

/** 删掉某来源的全部思考等级条目（删除来源时用，票 #307）。 */
export function dropSourceModelThinkingLevels(table, provider) {
  const prefix = `${provider ?? ""}/`;
  const out = {};
  for (const [key, level] of Object.entries(table ?? {})) {
    if (!key.startsWith(prefix)) out[key] = level;
  }
  return out;
}

export async function loadConfig() {
  try {
    return normalizeConfig(JSON.parse(await readFile(configPath, "utf-8")));
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

export async function saveConfig(cfg) {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(configPath, JSON.stringify(cfg, null, 2), "utf-8");
  await chmod(configPath, 0o600);
}

/**
 * 启动时把旧版配置落盘成当前版本（幂等）。
 * 只在版本不是 4 时写一次：迁移后磁盘上就是新结构，之后不再反复解析旧格式。
 */
export async function ensureConfigMigrated() {
  let raw;
  try {
    raw = JSON.parse(await readFile(configPath, "utf-8"));
  } catch {
    return { migrated: false, version: null };
  }
  if (raw?.version === 4) return { migrated: false, version: 4 };
  await saveConfig(normalizeConfig(raw));
  return { migrated: true, version: 4 };
}

/** 某个厂商的完整配置：provider + apiKey/baseUrl/models + 兼容的 modelId（首个模型）。 */
export function providerConfig(cfg, providerId) {
  const entry = cfg?.providers?.[providerId] ?? {};
  const models = Array.isArray(entry.models) ? entry.models.filter(Boolean) : [];
  return { provider: providerId, apiKey: entry.apiKey ?? "", baseUrl: entry.baseUrl ?? "", models, modelId: models[0] ?? "" };
}

/** 当前默认厂商的配置（全局模型的回退来源）。 */
export function activeProviderConfig(cfg) {
  return providerConfig(cfg, cfg.defaultModel?.provider ?? "openai");
}

/**
 * 某个来源「启用」的模型 id 列表：
 * 自建来源用 models 定义（未显式给 enabledModels 时全部启用），
 * 内置来源用 enabledModels 白名单（目录来自 SDK）。
 */
export function enabledModelIds(cfg, providerId) {
  const entry = cfg?.providers?.[providerId];
  if (!entry) return [];
  if (Array.isArray(entry.enabledModels) && entry.enabledModels.length > 0) return entry.enabledModels;
  return (entry.models ?? []).map((m) => m.id);
}

/** 所有已配置 API Key 的内置来源。自建来源不要求 key，另走 customProviders。 */
export function configuredProviders(cfg) {
  return Object.keys(cfg?.providers ?? {}).filter(
    (id) => isBuiltinProvider(id) && !!cfg.providers[id]?.apiKey,
  );
}

/** 所有可加载的自建来源 id（baseUrl 与模型列表都非空；票 #440 后空壳
 * 来源可合法保存，但没有模型可注册，运行时不加载）。 */
export function customProviders(cfg) {
  return Object.keys(cfg?.providers ?? {}).filter((id) => {
    if (isBuiltinProvider(id)) return false;
    const entry = cfg.providers[id];
    return !!entry?.baseUrl && Array.isArray(entry.models) && entry.models.length > 0;
  });
}

/** 单个来源的完整配置；未配置返回 null。 */
export function customProviderConfig(cfg, id) {
  return cfg?.providers?.[id] ?? null;
}

/** 所有来源 id（内置 + 自建），按配置里的顺序。 */
export function sourceIds(cfg) {
  return Object.keys(cfg?.providers ?? {});
}

/** 读取 HTTP 请求体并 JSON 解析；可选 maxBytes 限制（超出时抛 code=PAYLOAD_TOO_LARGE） */
export async function readBody(req, maxBytes = 0) {
  let body = "";
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (maxBytes > 0 && size > maxBytes) {
      const error = new Error(`Request body exceeds ${maxBytes} bytes`);
      error.code = "PAYLOAD_TOO_LARGE";
      throw error;
    }
    body += chunk;
  }
  if (!body.trim()) return {};
  try {
    const value = JSON.parse(body);
    return value && typeof value === "object" ? value : {};
  } catch {
    // 非法 JSON 不应打死整个进程：当成空对象，由各 handler 的必填校验返回 400。
    console.warn("[io] 请求体不是合法 JSON，已忽略：", body.slice(0, 200));
    return {};
  }
}

// ── MCP server 配置 ──────────────────────────────────────────────────────
export async function loadMcpConfig() {
  try {
    const raw = JSON.parse(await readFile(mcpPath, "utf-8"));
    if (raw && typeof raw === "object" && raw.mcpServers && typeof raw.mcpServers === "object") return raw;
    return { mcpServers: {} };
  } catch {
    return { mcpServers: {} };
  }
}

export async function saveMcpConfig(cfg) {
  await mkdir(dirname(mcpPath), { recursive: true });
  await writeFile(mcpPath, JSON.stringify(cfg, null, 2), "utf-8");
  await chmod(mcpPath, 0o600);
  // 写入成功后缓存立即失效：下一次读取必读新配置（票 #129 AC-3）。
  invalidateMcpConfigCache();
}

/**
 * 带 TTL 缓存的 MCP 配置读取（票 #129）：GET /api/mcp 用它，避免每次请求都读盘解析。
 * 写入路径（saveMcpConfig）成功后立即失效，TTL 过期后自动重读，
 * TTL 可由 PI_BOX_MCP_CACHE_TTL_MS 覆盖（与 snapshot-cache 的既有约定同口径）。
 */
export async function loadMcpConfigCached(options) {
  return getMcpConfigCached(loadMcpConfig, options);
}

export { invalidateMcpConfigCache, mcpConfigCacheStats };

// ── UI 偏好 ─────────────────────────────────────────────────────────────
/** 会话树时间窗口默认值（分钟）（票 #556 AC-2 / spec #555）：
 *  lastActivityAt 在窗口内的会话进入活跃树种子。 */
export const CONVERSATION_TREE_WINDOW_DEFAULT_MINUTES = 60;

export const DEFAULT_PREFS = {
  theme: "dark",
  density: "comfortable",
  // 浏览器标签页标题
  appTitle: "pi-box · 多 Agent 平台",
  // 标签页图标：default（内置 svg）| emoji | upload（用户上传到 DATA_DIR/branding/）
  appIcon: { type: "default" },
  // 完成后是否弹浏览器系统通知（"off" | "always"，票 #424 AC-3 二态化）。
  // 旧三态值 "hidden" 在读取时归一化为 "off"（见 normalizePrefs）。
  browserNotify: "always",
  // 会话跑完进入未读时是否合成一声提示音（票 #424 AC-1，前端 WebAudio）。
  completionSound: true,
  // 标签页标题是否带 `(N) ` 未读数字前缀（票 #424 AC-2；关闭时标题文本保留）。
  unreadTitleBadge: true,
  // 引导（steer）批量模式（票 #312）："all" = 同一阶段边界把队列里全部 steer 一并落进
  // transcript；"one-at-a-time" = 每边界只落一条。驱动 durable 的 steeringMode。
  steerBatchMode: "all",
  // 会话树时间窗口（分钟，票 #556）：种子会话的最近活跃窗口，非法值读取时回落默认。
  conversationWindowMinutes: CONVERSATION_TREE_WINDOW_DEFAULT_MINUTES,
  // 大图切块策略：tileEdge = 缩放后图片的长边（也是切块时的正方形块边长），
  // overlapRatio = 相邻块重叠比例。宽高比 > 1.85 才切，否则直接缩放（见 image-slices.mjs）。
  imageTiles: { tileEdge: 1568, overlapRatio: 0.15 },
  // 界面语言（票 #732 AC-3）："en" | "zh"，默认 English；非法值读取时回落 "en"（见 normalizePrefs）。
  uiLanguage: "en",
};
export const APP_TITLE_MAX = 120;
export const APP_ICON_EXTS = ["png", "jpg", "webp", "svg", "ico"];

/** 图标合法扩展名 → MIME */
export const APP_ICON_MIME = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
};

function normalizeAppIcon(icon) {
  if (icon && typeof icon === "object") {
    if (icon.type === "emoji" && typeof icon.emoji === "string" && icon.emoji.trim()) {
      // 只取前若干个字符，避免超长文本塞进 favicon
      return { type: "emoji", emoji: [...icon.emoji.trim()].slice(0, 8).join("") };
    }
    if (icon.type === "upload" && APP_ICON_EXTS.includes(icon.ext) && Number.isFinite(icon.version)) {
      return { type: "upload", ext: icon.ext, version: Number(icon.version) };
    }
  }
  return { type: "default" };
}

/** 大图切块参数的取值范围。越界的一律夹回区间，不让手改的偏好存储写坏切片逻辑。 */
const IMAGE_TILE_LIMITS = Object.freeze({
  tileEdge: { min: 128, max: 8192 },
  overlapRatio: { min: 0, max: 0.5 },
});

/** 切块参数：补齐默认值 + 夹范围 + 取整。 */
function normalizeImageTiles(raw) {
  const defaults = DEFAULT_PREFS.imageTiles;
  const merged = { ...defaults, ...(raw && typeof raw === "object" ? raw : {}) };
  const clamp = (value, key) => {
    const range = IMAGE_TILE_LIMITS[key];
    const number = Number(value);
    if (!Number.isFinite(number)) return defaults[key];
    return Math.min(range.max, Math.max(range.min, number));
  };
  return {
    tileEdge: Math.round(clamp(merged.tileEdge, "tileEdge")),
    overlapRatio: Math.round(clamp(merged.overlapRatio, "overlapRatio") * 1000) / 1000,
  };
}

/** 补齐默认值并做字段校验（写入与读取都走这里，保证 prefs 结构稳定） */
function normalizePrefs(raw) {
  const merged = { ...DEFAULT_PREFS, ...(raw && typeof raw === "object" ? raw : {}) };
  const title = typeof merged.appTitle === "string" ? merged.appTitle.trim() : "";
  merged.appTitle = title ? title.slice(0, APP_TITLE_MAX) : DEFAULT_PREFS.appTitle;
  merged.appIcon = normalizeAppIcon(merged.appIcon);
  // 票 #424 AC-3 迁移：旧三态值 "hidden" 归一化为 "off"（不回落到新默认 "always"），
  // 其余非法值才落回默认。
  if (merged.browserNotify === "hidden") merged.browserNotify = "off";
  else if (!["off", "always"].includes(merged.browserNotify)) merged.browserNotify = DEFAULT_PREFS.browserNotify;
  // 票 #424 两个新布尔开关：缺字段由上面的 spread 补默认，非布尔值归一化为默认。
  if (typeof merged.completionSound !== "boolean") merged.completionSound = DEFAULT_PREFS.completionSound;
  if (typeof merged.unreadTitleBadge !== "boolean") merged.unreadTitleBadge = DEFAULT_PREFS.unreadTitleBadge;
  if (!["all", "one-at-a-time"].includes(merged.steerBatchMode)) merged.steerBatchMode = DEFAULT_PREFS.steerBatchMode;
  // 会话树窗口（票 #556 AC-2）：正整数才有效；缺失/非法（含手改存储的字符串、负数、小数）回落默认。
  const windowMinutes = Number(merged.conversationWindowMinutes);
  merged.conversationWindowMinutes = Number.isSafeInteger(windowMinutes) && windowMinutes > 0
    ? windowMinutes
    : DEFAULT_PREFS.conversationWindowMinutes;
  merged.imageTiles = normalizeImageTiles(merged.imageTiles);
  // 界面语言（票 #732 AC-3）：只认 "en"/"zh"；缺失/非法（含手改存储的其它值）回落默认 "en"。
  if (!["en", "zh"].includes(merged.uiLanguage)) merged.uiLanguage = DEFAULT_PREFS.uiLanguage;
  return merged;
}

// steerBatchMode 的同步内存副本：durable 的 HarnessOptions.settings 函数是同步调用的，
// 读不到异步存储；loadPrefs / savePrefs 是唯一写入口，进程内始终与 durable 文档一致。
let steerBatchModeCache = DEFAULT_PREFS.steerBatchMode;

/** 当前 steerBatchMode（同步）；loadPrefs / savePrefs 未跑过时是默认值 "all"。 */
export function steerBatchMode() {
  return steerBatchModeCache;
}

export async function loadPrefs() {
  const prefs = normalizePrefs((await snapshotConfigDoc(PrefsDoc)) ?? {});
  steerBatchModeCache = prefs.steerBatchMode;
  return prefs;
}
export async function savePrefs(p) {
  const normalized = normalizePrefs(p);
  await writeSingletonDoc(PrefsDoc, normalized);
  steerBatchModeCache = normalized.steerBatchMode;
  return normalized;
}

// ── 全局 MCP 输出最大长度（票 #467 AC-1）──────────────────────────────────
// 落 DATA_DIR/mcp-output.json：{ "maxOutputBytes": 32768 }。
// 读不到文件 / 坏 JSON → 默认值；非法值（0/负数/非数字）→ 默认值；超 pi-durable 上限的值夹回上限
// （normalizeMcpMaxOutputBytes 统一归一化，mcp-output.mjs 与这里共用同一口径）。
//
// env 覆盖：PI_BOX_MCP_MAX_OUTPUT_BYTES 优先于文件（便于测试/运维临时改阈值不改文件）。
export const MCP_MAX_OUTPUT_ENV = "PI_BOX_MCP_MAX_OUTPUT_BYTES";

/** 归一化全局 MCP 输出配置（写入与读取都走这里，保证结构稳定、阈值不超 pi-durable 上限）。 */
export function normalizeMcpOutputConfig(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return { maxOutputBytes: normalizeMcpMaxOutputBytes(source.maxOutputBytes) };
}

/** 读全局 MCP 输出配置（env 覆盖优先；文档无值 → 默认值）。 */
export async function loadMcpOutputConfig() {
  const fromEnv = process.env[MCP_MAX_OUTPUT_ENV];
  if (fromEnv !== undefined && fromEnv !== "") {
    return normalizeMcpOutputConfig({ maxOutputBytes: Number(fromEnv) });
  }
  return normalizeMcpOutputConfig((await snapshotConfigDoc(McpOutputDoc)) ?? {});
}

/** 保存全局 MCP 输出配置（归一化后写 durable 文档）。 */
export async function saveMcpOutputConfig(patch = {}) {
  const next = normalizeMcpOutputConfig(patch);
  await writeSingletonDoc(McpOutputDoc, next);
  return next;
}
