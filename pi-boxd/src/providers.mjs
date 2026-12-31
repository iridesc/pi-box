// provider 层：内置来源的加载（按需动态 import factory）+ 自建来源的构建与校验。
//
// 概念只有两层：来源（provider）与模型（model）。端点不是一层，它只是来源的一个属性。
// 无论内置还是自建，最终都变成一个 pi-ai 的 provider 实例，模型按 provider/modelId 引用。
import { createProvider } from "@earendil-works/pi-ai";
import {
  PROVIDERS as CATALOG,
  PROVIDER_LIST,
  CUSTOM_API_LIST,
  isBuiltinProvider,
  builtinProvider,
} from "./provider-catalog.mjs";
import { isThinkingLevel } from "./io.mjs";

export { PROVIDER_LIST, CUSTOM_API_LIST, isBuiltinProvider, builtinProvider };

// 内置来源的 factory（动态 import，避免启动时加载全部 SDK）
const LOADERS = {
  openai: () => import("@earendil-works/pi-ai/providers/openai").then((m) => m.openaiProvider()),
  deepseek: () => import("@earendil-works/pi-ai/providers/deepseek").then((m) => m.deepseekProvider()),
  moonshotai: () => import("@earendil-works/pi-ai/providers/moonshotai").then((m) => m.moonshotaiProvider()),
  google: () => import("@earendil-works/pi-ai/providers/google").then((m) => m.googleProvider()),
  groq: () => import("@earendil-works/pi-ai/providers/groq").then((m) => m.groqProvider()),
  openrouter: () => import("@earendil-works/pi-ai/providers/openrouter").then((m) => m.openrouterProvider()),
  mistral: () => import("@earendil-works/pi-ai/providers/mistral").then((m) => m.mistralProvider()),
  xai: () => import("@earendil-works/pi-ai/providers/xai").then((m) => m.xaiProvider()),
  anthropic: () => import("@earendil-works/pi-ai/providers/anthropic").then((m) => m.anthropicProvider()),
  minimax: () => import("@earendil-works/pi-ai/providers/minimax").then((m) => m.minimaxProvider()),
  // 票 #803：中国区必须用 SDK 自己的 minimaxCnProvider——它的实例 id 是 "minimax-cn"、
  // 模型 baseUrl 指向 api.minimaxi.com、凭证查 MINIMAX_CN_API_KEY。
  // 之前复用国际工厂会让「MiniMax (中国)」实际打到国际站（除非用户恰好手填中国区 baseUrl）。
  "minimax-cn": () => import("@earendil-works/pi-ai/providers/minimax-cn").then((m) => m.minimaxCnProvider()),
};

/** 内置来源定义（元数据 + 动态 factory）。 */
export const PROVIDERS = Object.fromEntries(
  Object.entries(CATALOG).map(([id, meta]) => [id, { ...meta, load: LOADERS[id] }]),
);

// 自建来源用的 API 实现（协议二选一）
const CUSTOM_API_LOADERS = {
  "openai-completions": () => import("@earendil-works/pi-ai/api/openai-completions.lazy").then((m) => m.openAICompletionsApi()),
  "anthropic-messages": () => import("@earendil-works/pi-ai/api/anthropic-messages.lazy").then((m) => m.anthropicMessagesApi()),
};

/**
 * API Key 解析：字面量原样返回；"$NAME" / "${NAME}" 走环境变量插值
 * （对齐 pi 官方 models.json 的 $NAME 语义，便于容器里用 env 放密钥）。
 * 不支持 "!command"：那会在服务端执行任意命令，风险与收益不成比例。
 */
export function resolveApiKey(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return "";
  const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$|^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(raw);
  if (!m) return raw;
  return process.env[m[1] ?? m[2]] ?? "";
}

/** apiKey 是否是环境变量引用（前端据此提示「来自环境变量」而不是显示为空）。 */
export function apiKeyEnvName(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$|^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(raw);
  return m ? (m[1] ?? m[2]) : null;
}

const ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

/** providerId 规则：小写字母开头，仅小写字母/数字/_/-，最长 32 字符。 */
export function isValidProviderId(id) {
  return ID_PATTERN.test(String(id ?? "").trim());
}

function positiveInt(value, def) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 ? n : def;
}

/** 模型定义归一化（字段名对齐 pi 官方 models.json）。 */
function normalizeModelDef(raw) {
  const id = String(raw?.id ?? "").trim();
  if (!id) throw new Error("Model is missing an ID");
  const input = Array.isArray(raw?.input)
    ? [...new Set(raw.input.filter((x) => x === "text" || x === "image"))]
    : ["text"];
  const def = {
    ...(raw && typeof raw === "object" ? raw : {}),
    id,
    name: typeof raw?.name === "string" ? raw.name : "",
    reasoning: raw?.reasoning === true || raw?.reasoning === "true" || raw?.reasoning === 1,
    input: input.length ? input : ["text"],
    contextWindow: positiveInt(raw?.contextWindow, 128000),
    maxTokens: positiveInt(raw?.maxTokens, 16384),
  };
  // thinkingLevel（follow-up #413）：保存路径与读取路径（io.mjs normalizeModelDef）
  // 统一 trim 口径——合法枚举 trim 后保留，非法值丢弃（= 未设置）。
  // 否则 " high " 会带空格落盘、读回时又被 trim，同一输入两条路径结果不同。
  // 保存路径的严格校验（400 + 合法取值列表，agents.mjs normalizeThinkingLevel）在路由层。
  if (def.thinkingLevel !== undefined) {
    if (isThinkingLevel(def.thinkingLevel)) def.thinkingLevel = def.thinkingLevel.trim();
    else delete def.thinkingLevel;
  }
  return def;
}

/**
 * 校验并归一化一个来源条目。
 *
 * id 决定语义：
 *   - id 在内置目录里 → 修改该内置来源（只需 apiKey / baseUrl 覆盖 / enabledModels 白名单）
 *   - id 不在内置目录 → 自建来源（必须 baseUrl + api；模型可为空，票 #440）
 *
 * id 不允许改（它被 agent frontmatter 与存量会话的 provider/modelId 引用）。
 */
export function validateSourceEntry(id, input, { existing = null } = {}) {
  const cleanId = String(id ?? "").trim();
  if (!isValidProviderId(cleanId)) {
    throw new Error("ID must start with a lowercase letter and contain only lowercase letters/digits/_/-, max 32 characters");
  }
  if (existing && existing.id && existing.id !== cleanId) {
    throw new Error("ID cannot be changed (it is referenced by existing conversations and agents); only the display name can be changed");
  }
  const base = existing ?? {};
  const { id: _ignoredId, ...baseRest } = base;
  const raw = input && typeof input === "object" ? input : {};
  const name = typeof raw.name === "string" ? raw.name.trim() : (base.name ?? "");
  const baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : (base.baseUrl ?? "");
  const apiKey = typeof raw.apiKey === "string" ? raw.apiKey : (base.apiKey ?? "");
  const api = typeof raw.api === "string" ? raw.api : (base.api ?? "");
  const enabledModels = Array.isArray(raw.enabledModels)
    ? [...new Set(raw.enabledModels.map((m) => String(m).trim()).filter(Boolean))]
    : (base.enabledModels ?? []);

  // 内置来源：目录来自 SDK，不接受模型定义，只保存差异。
  if (isBuiltinProvider(cleanId)) {
    return {
      ...baseRest,
      name,
      baseUrl,
      apiKey,
      enabledModels,
    };
  }

  // 自建来源：必须自带 baseUrl 与协议；模型允许为空（票 #440：
  // 空壳提供商可以先保存，之后再添加模型）。
  if (!/^https?:\/\/.+/i.test(baseUrl)) throw new Error("Base URL must start with http:// or https://");
  if (!CUSTOM_API_LOADERS[api]) throw new Error(`Unknown protocol: ${api} (supported: ${CUSTOM_API_LIST.join(", ")})`);
  const rawModels = Array.isArray(raw.models)
    ? raw.models
    : (base.models ? base.models.map((m) => ({ id: m })) : []);
  const models = [...new Map(rawModels.map((m) => {
    const def = normalizeModelDef(m);
    return [def.id, def];
  })).values()];
  return {
    ...baseRest,
    name,
    baseUrl,
    apiKey,
    api,
    models,
    enabledModels: enabledModels.length ? enabledModels.filter((id) => models.some((m) => m.id === id)) : [],
  };
}

/**
 * 按配置构建自建来源的 pi-ai provider 实例（provider.id === 配置里的来源 id）。
 * 能力字段（reasoning / input / contextWindow / maxTokens）是模型级的。
 */
export async function buildCustomProvider(id, entry) {
  const apiImpl = await CUSTOM_API_LOADERS[entry.api]();
  const apiKey = resolveApiKey(entry.apiKey);
  const modelDefs = entry.models.map((m) => ({
    id: m.id,
    name: m.name || `${entry.name || id} / ${m.id}`,
    api: entry.api,
    provider: id,
    baseUrl: entry.baseUrl,
    reasoning: !!m.reasoning,
    input: Array.isArray(m.input) && m.input.length ? m.input : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    // 本地服务（Ollama/vLLM/自建网关）普遍不认 reasoning_effort，默认关掉。
    ...(entry.api === "openai-completions" ? { compat: { supportsReasoningEffort: false } } : {}),
  }));
  return createProvider({
    id,
    name: entry.name || id,
    baseUrl: entry.baseUrl,
    auth: {
      apiKey: {
        name: entry.name || id,
        // 无 key 的本地服务：pi-ai 请求层（getClientApiKey）对空凭证会直接报错，
        // 所以下发占位 key「unused」当 Bearer——Ollama/vLLM/自建网关都会忽略它。
        resolve: async () => ({ auth: { apiKey: apiKey || "unused" } }),
      },
    },
    models: modelDefs,
    api: apiImpl,
  });
}

// 懒加载 + 缓存所有内置来源的真实模型列表
let providerModelsCache = null;
export async function getAllProviderModels() {
  if (providerModelsCache) return providerModelsCache;
  const result = {};
  for (const [id, def] of Object.entries(PROVIDERS)) {
    try {
      const p = await def.load();
      result[id] = (await p.getModels()).map((m) => m.id);
    } catch {
      result[id] = [];
    }
  }
  providerModelsCache = result;
  return result;
}

// 构造 pi-ai 的 authContext：让 auth resolve 从 config.json 读 key（回退到 process.env）
import { loadConfig, providerConfig, configuredProviders } from "./io.mjs";

export function makeAuthContext() {
  return {
    async env(name) {
      const cfg = await loadConfig();
      // 多个来源可以同时存在：按 env 名匹配各自保存的 key（回退 process.env）。
      for (const id of configuredProviders(cfg)) {
        const saved = providerConfig(cfg, id);
        const key = resolveApiKey(saved.apiKey);
        if (!key) continue;
        const def = PROVIDERS[id];
        if (!def) continue;
        if (name === def.keyEnv) return key;
        // anthropic 协议还可能查 ANTHROPIC_AUTH_TOKEN
        if (def.keyEnv === "ANTHROPIC_API_KEY" && name === "ANTHROPIC_AUTH_TOKEN") return key;
      }
      return undefined;
    },
    async fileExists() {
      return false;
    },
  };
}
