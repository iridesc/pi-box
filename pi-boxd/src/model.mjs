// 全局 model 状态：把所有已配置来源（内置 + 自建）及其模型都加载进 pi-ai 的 Models 集合，
// 让 agent 可以按 provider/modelId 自由选择模型；无任何可用来源时回退 faux。
//
// 概念只有两层：来源（provider）与模型（model）。端点不是一层，它只是来源的 baseUrl 属性。
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  loadConfig,
  providerConfig,
  configuredProviders,
  customProviders,
  customProviderConfig,
  enabledModelIds,
} from "./io.mjs";
import {
  PROVIDERS,
  makeAuthContext,
  buildCustomProvider,
  resolveApiKey,
  isBuiltinProvider,
} from "./providers.mjs";

const models = createModels({ authContext: makeAuthContext() });

let model = { provider: "openai", modelId: "gpt-4o" };
let useFaux = true;
let faux = null;
let hasKey = false;
// config 里的来源 id → 实际 provider 实例 id（两者可能不同；历史上
// minimax-cn 误用国际工厂时实例是 "minimax"，票 #803 已改成中国区工厂）。
const instanceByConfig = new Map();

export { models, model as currentModel };

/** 从来源目录里挑一个确实存在的 modelId（找不到就回退第一个，再不行用默认）。 */
function pickAvailableModel(providerInstance, preferredIds, def) {
  let available = [];
  try {
    available = (providerInstance.getModels?.() ?? []).map((m) => m.id);
  } catch {
    available = [];
  }
  const candidates = (Array.isArray(preferredIds) ? preferredIds : [preferredIds]).map(String).filter(Boolean);
  for (const id of candidates) {
    if (available.length === 0 || available.includes(id)) return id;
  }
  if (available.length > 0) return available[0];
  return def?.defaultModel;
}

/** 加载单个内置来源：创建 provider 实例、应用 baseUrl 覆盖、注册进 models。 */
async function loadProvider(providerId, saved) {
  const def = PROVIDERS[providerId];
  if (!def) return null;
  const p = await def.load();
  if (saved.baseUrl) {
    p.baseUrl = saved.baseUrl;
    // pi-ai 用 model.baseUrl（不是 provider.baseUrl），所以改模型定义
    const all = typeof p.getAllModels === "function" ? p.getAllModels() : [];
    for (const m of all) m.baseUrl = saved.baseUrl;
  }
  models.setProvider(p);
  return { instance: p, def };
}

/** 把「来源 id + modelId」解析成 durable 可用的模型引用（实际实例 id）。找不到返回 null。 */
export function resolveModelRef(providerId, modelId) {
  if (!providerId || !modelId) return null;
  const instanceId = instanceByConfig.get(providerId) ?? providerId;
  if (models.getModel(instanceId, modelId)) return { provider: instanceId, modelId };
  if (instanceId !== providerId && models.getModel(providerId, modelId)) return { provider: providerId, modelId };
  return null;
}

/**
 * 运行时 provider 实例 id → 配置来源 id 候选列表（票 #219 AC-3）。
 * 配置 id 与实例 id 可能不同（历史上 minimax-cn 误用国际工厂时实例是 minimax，
 * 票 #803 已修正；展开机制保留，防 SDK 工厂 id 变动或共享实例），
 * 而 config.json 的 modelLimits 键恒为配置来源 id。执行侧与显示侧拿到
 * 实例 id 后都用本函数展开候选，再交给 io.modelLimitOf 取上限，保证键口径统一。
 * 返回列表首项恒为实例 id 本身（历史直接命中的情况），后面是共享同一实例的其它配置来源 id。
 * initProvider 之前（候选表为空）只返回 [instanceId]。
 */
export function configSourceIdsFor(instanceId) {
  const out = [];
  if (instanceId) out.push(String(instanceId));
  for (const [configId, inst] of instanceByConfig) {
    if (inst === instanceId && !out.includes(configId)) out.push(configId);
  }
  return out;
}

/**
 * 初始化来源（读 config.json）：加载所有有 key 的内置来源 + 全部有效的自建来源；
 * 都没有时用 faux。
 *
 * 统一数据源：来源 id → { instance, enabled（启用/定义的模型 id）, def }，
 * 内置与自建同构，默认模型的选择才能用同一套逻辑。
 */
export async function initProvider() {
  const cfg = await loadConfig();
  for (const p of models.getProviders()) models.deleteProvider(p.id);
  instanceByConfig.clear();
  const sources = new Map();

  // 内置来源：有 API Key 才加载。
  for (const id of configuredProviders(cfg)) {
    const saved = providerConfig(cfg, id);
    const result = await loadProvider(id, saved);
    if (result) {
      sources.set(id, { instance: result.instance, enabled: enabledModelIds(cfg, id), def: result.def });
      instanceByConfig.set(id, result.instance.id);
    }
  }
  // 自建来源：不要求 API Key，只要 baseUrl + 模型定义有效就加载。
  // 票 #440：0 模型的空壳来源可合法保存，但 customProviders 只返回
  // models 非空的来源 → 空壳不会进入 sources，不会解析出无 modelId 的默认模型。
  for (const id of customProviders(cfg)) {
    try {
      const entry = customProviderConfig(cfg, id);
      const p = await buildCustomProvider(id, entry);
      models.setProvider(p);
      sources.set(id, { instance: p, enabled: enabledModelIds(cfg, id), def: null });
      instanceByConfig.set(id, id);
    } catch (error) {
      console.error(`[model] 自建来源 ${id} 加载失败：`, error?.message ?? error);
    }
  }
  hasKey = sources.size > 0;

  if (hasKey) {
    // 全局默认模型：优先 config.defaultModel，其次第一个有 key 的来源。
    const preferred = cfg.defaultModel;
    let chosen = null;
    if (preferred?.provider && sources.has(preferred.provider)) {
      const src = sources.get(preferred.provider);
      const modelId = pickAvailableModel(src.instance, [preferred.modelId, ...src.enabled], src.def ?? { defaultModel: preferred.modelId });
      if (modelId) chosen = { provider: src.instance.id, modelId };
    }
    if (!chosen) {
      const [id, src] = [...sources.entries()][0];
      const modelId = pickAvailableModel(src.instance, src.enabled, src.def ?? { defaultModel: src.enabled[0] });
      chosen = { provider: src.instance.id, modelId };
    }
    // durable 用 models.getModel(provider, modelId) 解析，provider 必须是实际实例 id。
    model = { provider: chosen.provider, modelId: chosen.modelId };
    useFaux = false;
  } else {
    useFaux = true;
    // 调试用：本地没有真实模型时，让 faux 按固定速度吐字，
    // 这样「运行中 → 完成」的状态跃迁能持续足够久（便于验证 UI 状态与未读标记）。
    const fauxRate = Number(process.env.PI_BOX_FAUX_TOKENS_PER_SEC ?? "");
    faux = fauxProvider(Number.isFinite(fauxRate) && fauxRate > 0 ? { tokensPerSecond: fauxRate } : {});
    model = { provider: "faux", modelId: "faux-1" };
    models.setProvider(faux.provider);
  }
  return hasKey;
}

/** 用未保存或已保存的单个内置来源配置发起最小真实请求。 */
export async function testProviderConnection({ provider, modelId, apiKey, baseUrl }) {
  const def = PROVIDERS[provider];
  if (!def) throw new Error(`Unknown provider: ${provider}`);
  const key = resolveApiKey(apiKey);
  if (!key) throw new Error("Fill in or save the API key first");
  const testModels = createModels({
    authContext: {
      async env(name) {
        if (name === def.keyEnv || (def.keyEnv === "ANTHROPIC_API_KEY" && name === "ANTHROPIC_AUTH_TOKEN")) return key;
        return undefined;
      },
      async fileExists() { return false; },
    },
  });
  const p = await def.load();
  if (baseUrl) {
    p.baseUrl = baseUrl;
    for (const m of typeof p.getAllModels === "function" ? p.getAllModels() : []) m.baseUrl = baseUrl;
  }
  testModels.setProvider(p);
  const available = (await p.getModels()).map((m) => m.id);
  const selected = modelId || available[0] || def.defaultModel;
  const candidate = testModels.getModel(p.id, selected);
  if (!candidate) throw new Error(`Model not found: ${selected}`);
  const started = Date.now();
  const reply = await testModels.completeSimple(candidate, {
    messages: [{ role: "user", content: "Reply with OK only.", timestamp: Date.now() }],
  });
  if (reply.stopReason === "error") throw new Error(reply.errorMessage || "Model request failed");
  return { ok: true, provider: p.id, modelId: selected, latencyMs: Date.now() - started };
}

/**
 * 自建来源的连接测试：未保存的表单也能测（input 覆盖 saved）。
 * 与内置来源不同：API Key 可空。
 */
export async function testCustomProviderConnection(input) {
  const cfg = await loadConfig();
  const id = String(input.id ?? input.provider ?? "").trim();
  const saved = customProviderConfig(cfg, id) ?? {};
  const entry = {
    name: saved.name ?? "",
    baseUrl: input.baseUrl || saved.baseUrl || "",
    apiKey: input.apiKey || saved.apiKey || "",
    api: input.api || saved.api || "openai-completions",
    models: Array.isArray(input.models) && input.models.length
      ? input.models
      : (saved.models ?? []),
  };
  if (!entry.baseUrl) throw new Error("Fill in the Base URL first");
  const modelsList = entry.models.length ? entry.models : (input.modelId ? [{ id: String(input.modelId) }] : []);
  if (modelsList.length === 0) throw new Error("Fill in the model ID first");
  const p = await buildCustomProvider(id, { ...entry, models: modelsList });
  const testModels = createModels({ authContext: makeAuthContext() });
  testModels.setProvider(p);
  const selected = input.modelId || modelsList[0].id;
  const candidate = testModels.getModel(id, selected);
  if (!candidate) throw new Error(`Model not found: ${selected}`);
  const started = Date.now();
  const reply = await testModels.completeSimple(candidate, {
    messages: [{ role: "user", content: "Reply with OK only.", timestamp: Date.now() }],
  });
  if (reply.stopReason === "error") throw new Error(reply.errorMessage || "Model request failed");
  return { ok: true, provider: id, modelId: selected, latencyMs: Date.now() - started };
}

export async function refreshProvider() {
  hasKey = await initProvider();
  return hasKey;
}

export function getHasKey() {
  return hasKey;
}

export function getUseFaux() {
  return useFaux;
}

export function getFaux() {
  return faux;
}

export { isBuiltinProvider };
