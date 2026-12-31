// 内置 provider 目录（纯数据，无副作用）。
// 单独成模块，是为了让 io.mjs（配置归一化/迁移）也能判断「某个 id 是否内置」，
// 而不必反向依赖 providers.mjs（providers.mjs 依赖 io.mjs，会形成循环）。
//
// 字段：name 展示名、defaultModel 默认模型、defaultBaseUrl 默认地址、
// keyEnv pi-ai 取凭证时查的环境变量名。
export const PROVIDERS = {
  openai: { name: "OpenAI", defaultModel: "gpt-4o", defaultBaseUrl: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY" },
  deepseek: { name: "DeepSeek", defaultModel: "deepseek-flash", defaultBaseUrl: "https://api.deepseek.com/v1", keyEnv: "DEEPSEEK_API_KEY" },
  moonshotai: { name: "Moonshot (Kimi)", defaultModel: "kimi-k2.6", defaultBaseUrl: "https://api.moonshot.cn/v1", keyEnv: "MOONSHOT_API_KEY" },
  google: { name: "Google Gemini", defaultModel: "gemini-2.5-flash", defaultBaseUrl: "", keyEnv: "GEMINI_API_KEY" },
  groq: { name: "Groq", defaultModel: "llama-3.3-70b-versatile", defaultBaseUrl: "https://api.groq.com/openai/v1", keyEnv: "GROQ_API_KEY" },
  openrouter: { name: "OpenRouter", defaultModel: "openai/gpt-4o", defaultBaseUrl: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY" },
  mistral: { name: "Mistral", defaultModel: "codestral-latest", defaultBaseUrl: "https://api.mistral.ai/v1", keyEnv: "MISTRAL_API_KEY" },
  xai: { name: "xAI (Grok)", defaultModel: "grok-4.3", defaultBaseUrl: "https://api.x.ai/v1", keyEnv: "XAI_API_KEY" },
  anthropic: { name: "Anthropic Claude", defaultModel: "claude-fable-5", defaultBaseUrl: "https://api.anthropic.com", keyEnv: "ANTHROPIC_API_KEY" },
  minimax: { name: "MiniMax (国际)", defaultModel: "MiniMax-M2.7", defaultBaseUrl: "https://api.minimax.io/anthropic", keyEnv: "MINIMAX_API_KEY" },
  // 票 #803：keyEnv 必须与 SDK 中国区工厂查的环境变量名一致（minimaxCnProvider 用
  // MINIMAX_CN_API_KEY），否则 makeAuthContext 匹配不上，中国区来源取不到已存的 key。
  "minimax-cn": { name: "MiniMax (中国)", defaultModel: "MiniMax-M2.7", defaultBaseUrl: "https://api.minimaxi.com/anthropic", keyEnv: "MINIMAX_CN_API_KEY" },
};

// 给前端用的元数据列表（不含凭证环境变量名）
export const PROVIDER_LIST = Object.entries(PROVIDERS).map(([id, p]) => ({
  id,
  name: p.name,
  defaultModel: p.defaultModel,
  defaultBaseUrl: p.defaultBaseUrl,
}));

/** 自建来源支持的协议（与 pi-ai 的 api 实现一一对应）。 */
export const CUSTOM_API_LIST = ["openai-completions", "anthropic-messages"];

/** 该 id 是否是内置来源（内置 id 的语义是「修改内置来源」，非内置 id 是「新增来源」）。 */
export function isBuiltinProvider(id) {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, String(id ?? ""));
}

/** 内置来源的元数据；非内置 id 返回 null。 */
export function builtinProvider(id) {
  return isBuiltinProvider(id) ? PROVIDERS[id] : null;
}
