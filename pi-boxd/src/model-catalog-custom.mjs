// 自建提供商的在线目录（票 #805，ADR 0038）：
// openai-completions 协议走 GET {baseUrl}/models 取候选模型 id；
// anthropic-messages 协议没有标准列模型端点，显式返回「不支持」。
// 本模块只读：结果只是候选集合，从不写配置——已保存的模型定义
// （含能力位与显示名）优先于在线候选，在线只补充、不覆盖、不删除。
import { resolveApiKey } from "./providers.mjs";
import { CUSTOM_API_LIST } from "./provider-catalog.mjs";

// 与内置在线目录层（model-catalog-online.mjs）同口径：拉取超时 8 秒。
const FETCH_TIMEOUT_MS = 8000;

/**
 * 拉取 openai-completions 协议的列模型端点并解析标准 OpenAI 形状（data[].id）。
 * 返回 { ok: true, ids }（按响应顺序去重）或 { ok: false, reason, error }（英文消息）。
 */
async function listOpenAICompletionsModelIds({ baseUrl, apiKey, fetchImpl }) {
  const url = `${String(baseUrl).replace(/\/+$/, "")}/models`;
  let res;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      headers: {
        // 凭据为空时用占位 key「unused」——与 buildCustomProvider 的占位约定一致：
        // 本地服务（Ollama/vLLM/自建网关）忽略 Bearer，但部分中转要求带上该头。
        Authorization: `Bearer ${resolveApiKey(apiKey) || "unused"}`,
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    return {
      ok: false,
      reason: timedOut ? "timeout" : "network",
      error: timedOut
        ? `Model list request to ${url} timed out`
        : `Could not reach the model list endpoint: ${error?.message ?? String(error)}`,
    };
  }
  if (!res.ok) {
    return {
      ok: false,
      reason: `http-${res.status}`,
      error: `Model list request failed with HTTP ${res.status}`,
    };
  }
  let body;
  try {
    body = await res.json();
  } catch {
    return { ok: false, reason: "invalid-response", error: "Model list response is not valid JSON" };
  }
  if (!body || typeof body !== "object" || !Array.isArray(body.data)) {
    return {
      ok: false,
      reason: "invalid-response",
      error: "Model list response does not match the OpenAI shape (missing data[] array)",
    };
  }
  const ids = [];
  for (const item of body.data) {
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id.trim()) {
      return {
        ok: false,
        reason: "invalid-response",
        error: "Model list response contains an entry without a usable id",
      };
    }
    ids.push(item.id.trim());
  }
  return { ok: true, ids: [...new Set(ids)] };
}

/**
 * 已保存模型定义与在线候选合并（AC-5/AC-6）：
 * 已保存条目原样保留（能力位与显示名不变）并标记 source:"saved"；
 * 在线独有条目只带 id 与显示名，不携带任何能力位臆测值（留白由用户填写）。
 */
export function mergeCustomCatalog(savedModels, candidateIds) {
  const entries = (savedModels ?? []).map((m) => ({ ...m, source: "saved" }));
  const savedIds = new Set(entries.map((m) => m.id));
  for (const id of candidateIds) {
    if (savedIds.has(id)) continue;
    entries.push({ id, name: id, source: "online" });
  }
  return entries;
}

/**
 * 取一个自建提供商的在线候选目录（路由入口）。
 *
 * form 携带界面表单当前值（可未保存，AC-2）：baseUrl / apiKey / api 均优先于
 * 已保存条目；协议缺省按现有自建来源约定回落 openai-completions
 * （与 testCustomProviderConnection 同口径）。
 *
 * 返回（判别联合，界面据此提示）：
 * - { ok:true, supported:false, reason:"protocol_not_supported", message }——AC-3，
 *   未发起任何列模型请求；
 * - { ok:true, provider, supported:true, models, entries, source:"custom-online" }——成功；
 * - { ok:false, reason, error }——AC-4，error 为英文消息（timeout / network /
 *   http-<status> / invalid-response / missing-base-url / unknown-protocol）。
 */
export async function getCustomProviderCatalog(provider, { saved = null, form = {}, fetchImpl = fetch } = {}) {
  const api = String(form.api || saved?.api || "openai-completions").trim();
  if (api === "anthropic-messages") {
    // 无标准列模型端点，显式不支持（ADR 0038 决策 2），不发请求。
    return {
      ok: true,
      provider,
      supported: false,
      reason: "protocol_not_supported",
      message: "Online model listing is not supported for the anthropic-messages protocol (no standard model-list endpoint); enter model ids manually",
    };
  }
  if (api !== "openai-completions") {
    return {
      ok: false,
      reason: "unknown-protocol",
      error: `Unknown protocol: ${api} (supported: ${CUSTOM_API_LIST.join(", ")})`,
    };
  }
  const baseUrl = String(form.baseUrl || saved?.baseUrl || "").trim();
  if (!baseUrl) {
    return { ok: false, reason: "missing-base-url", error: "Fill in the Base URL first" };
  }
  const listed = await listOpenAICompletionsModelIds({
    baseUrl,
    apiKey: form.apiKey || saved?.apiKey || "",
    fetchImpl,
  });
  if (!listed.ok) return listed;
  const entries = mergeCustomCatalog(saved?.models ?? [], listed.ids);
  return {
    ok: true,
    provider,
    supported: true,
    models: entries.map((m) => m.id),
    entries,
    source: "custom-online",
  };
}