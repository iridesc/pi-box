// 支持的 LLM provider 列表（按需动态 import factory）。
// 每个 entry 含：name（展示）、defaultModel/defaultBaseUrl（前端默认）、keyEnv（pi-ai auth 查的 env 名）、load（动态 import factory）。
export const PROVIDERS = {
  openai: { name: "OpenAI", defaultModel: "gpt-4o", defaultBaseUrl: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY", load: () => import("@earendil-works/pi-ai/providers/openai").then((m) => m.openaiProvider()) },
  deepseek: { name: "DeepSeek", defaultModel: "deepseek-flash", defaultBaseUrl: "https://api.deepseek.com/v1", keyEnv: "DEEPSEEK_API_KEY", load: () => import("@earendil-works/pi-ai/providers/deepseek").then((m) => m.deepseekProvider()) },
  moonshotai: { name: "Moonshot (Kimi)", defaultModel: "kimi-k2.6", defaultBaseUrl: "https://api.moonshot.cn/v1", keyEnv: "MOONSHOT_API_KEY", load: () => import("@earendil-works/pi-ai/providers/moonshotai").then((m) => m.moonshotaiProvider()) },
  google: { name: "Google Gemini", defaultModel: "gemini-2.5-flash", defaultBaseUrl: "", keyEnv: "GEMINI_API_KEY", load: () => import("@earendil-works/pi-ai/providers/google").then((m) => m.googleProvider()) },
  groq: { name: "Groq", defaultModel: "llama-3.3-70b-versatile", defaultBaseUrl: "https://api.groq.com/openai/v1", keyEnv: "GROQ_API_KEY", load: () => import("@earendil-works/pi-ai/providers/groq").then((m) => m.groqProvider()) },
  openrouter: { name: "OpenRouter", defaultModel: "openai/gpt-4o", defaultBaseUrl: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY", load: () => import("@earendil-works/pi-ai/providers/openrouter").then((m) => m.openrouterProvider()) },
  mistral: { name: "Mistral", defaultModel: "codestral-latest", defaultBaseUrl: "https://api.mistral.ai/v1", keyEnv: "MISTRAL_API_KEY", load: () => import("@earendil-works/pi-ai/providers/mistral").then((m) => m.mistralProvider()) },
  xai: { name: "xAI (Grok)", defaultModel: "grok-4.3", defaultBaseUrl: "https://api.x.ai/v1", keyEnv: "XAI_API_KEY", load: () => import("@earendil-works/pi-ai/providers/xai").then((m) => m.xaiProvider()) },
  anthropic: { name: "Anthropic Claude", defaultModel: "claude-fable-5", defaultBaseUrl: "https://api.anthropic.com", keyEnv: "ANTHROPIC_API_KEY", load: () => import("@earendil-works/pi-ai/providers/anthropic").then((m) => m.anthropicProvider()) },
  minimax: { name: "MiniMax (国际)", defaultModel: "MiniMax-M2.7", defaultBaseUrl: "https://api.minimax.io/anthropic", keyEnv: "MINIMAX_API_KEY", load: () => import("@earendil-works/pi-ai/providers/minimax").then((m) => m.minimaxProvider()) },
  "minimax-cn": { name: "MiniMax (中国)", defaultModel: "MiniMax-M2.7", defaultBaseUrl: "https://api.minimaxi.com/anthropic", keyEnv: "MINIMAX_API_KEY", load: () => import("@earendil-works/pi-ai/providers/minimax").then((m) => m.minimaxProvider()) },
};

// 给前端用的元数据列表（不含 load 函数）
export const PROVIDER_LIST = Object.entries(PROVIDERS).map(([id, p]) => ({
  id,
  name: p.name,
  defaultModel: p.defaultModel,
  defaultBaseUrl: p.defaultBaseUrl,
}));

// ── 自定义端点（本地推理服务 / OpenAI・Anthropic 兼容网关）────────────────────
// 用 pi-ai 官方的 createProvider() 扩展点：模型列表由用户手填（不拉目录），
// 协议二选一；key 可空（本地服务通常无鉴权），有 key 时作为凭证下发。
import { createProvider } from "@earendil-works/pi-ai";

const CUSTOM_API_LOADERS = {
  "openai-completions": () => import("@earendil-works/pi-ai/api/openai-completions.lazy").then((m) => m.openAICompletionsApi()),
  "anthropic-messages": () => import("@earendil-works/pi-ai/api/anthropic-messages.lazy").then((m) => m.anthropicMessagesApi()),
};

export const CUSTOM_API_LIST = Object.keys(CUSTOM_API_LOADERS);

/**
 * 校验并归一化自定义端点输入。id 是 config.custom 的键，也是 agent frontmatter
 * `model: <id>/<modelId>` 的 provider 段，不能与内置厂商撞名。校验失败抛 Error。
 */
export function validateCustomEntry(id, input) {
  const cleanId = String(id ?? "").trim();
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(cleanId)) {
    throw new Error("自定义 ID 需以小写字母开头，仅含小写字母/数字/_/-，最长 32 字符");
  }
  if (PROVIDERS[cleanId]) throw new Error(`ID 与内置厂商冲突：${cleanId}`);
  const baseUrl = String(input.baseUrl ?? "").trim();
  if (!/^https?:\/\/.+/i.test(baseUrl)) throw new Error("Base URL 必须以 http:// 或 https:// 开头");
  const api = String(input.api ?? "openai-completions");
  if (!CUSTOM_API_LOADERS[api]) throw new Error(`未知协议：${api}（支持：${CUSTOM_API_LIST.join("、")}）`);
  const models = [...new Set(
    (Array.isArray(input.models) ? input.models : String(input.models ?? "").split(/[,，\s]+/))
      .map((m) => String(m).trim()).filter(Boolean),
  )];
  if (models.length === 0) throw new Error("至少填写一个模型 ID");
  const positiveInt = (value, def) => {
    const n = Math.round(Number(value));
    return Number.isFinite(n) && n > 0 ? n : def;
  };
  return {
    name: String(input.name ?? "").trim(),
    baseUrl,
    apiKey: typeof input.apiKey === "string" ? input.apiKey : "",
    api,
    models,
    // 布尔字段宽容接受 true/"true"/1；默认关。
    reasoning: input.reasoning === true || input.reasoning === "true" || input.reasoning === 1,
    vision: input.vision === true || input.vision === "true" || input.vision === 1,
    contextWindow: positiveInt(input.contextWindow, 131072),
    maxTokens: positiveInt(input.maxTokens, 8192),
  };
}

/** 按配置构建 pi-ai 自定义 provider 实例（provider.id === 配置里的自定义 id）。 */
export async function buildCustomProvider(id, entry) {
  const apiImpl = await CUSTOM_API_LOADERS[entry.api]();
  const modelDefs = entry.models.map((modelId) => ({
    id: modelId,
    name: `${entry.name || id} / ${modelId}`,
    api: entry.api,
    provider: id,
    baseUrl: entry.baseUrl,
    reasoning: !!entry.reasoning,
    input: entry.vision ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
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
        resolve: async () => ({ auth: { apiKey: entry.apiKey || "unused" } }),
      },
    },
    models: modelDefs,
    api: apiImpl,
  });
}

// 懒加载 + 缓存所有 provider 的真实模型列表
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
import { stat } from "node:fs/promises";
import { loadConfig, providerConfig, configuredProviders } from "./io.mjs";

export function makeAuthContext() {
  return {
    async env(name) {
      const cfg = await loadConfig();
      // 多个厂商可以同时存在：按 env 名匹配各自保存的 key（回退 process.env）。
      for (const id of configuredProviders(cfg)) {
        const saved = providerConfig(cfg, id);
        if (!saved.apiKey) continue;
        const def = PROVIDERS[id];
        if (!def) continue;
        if (name === def.keyEnv) return saved.apiKey;
        // anthropic 协议还可能查 ANTHROPIC_AUTH_TOKEN
        if (def.keyEnv === "ANTHROPIC_API_KEY" && name === "ANTHROPIC_AUTH_TOKEN") return saved.apiKey;
      }
      return process.env[name];
    },
    async fileExists(path) {
      try {
        await stat(path.replace(/^~/, process.env.HOME ?? ""));
        return true;
      } catch {
        return false;
      }
    },
  };
}
