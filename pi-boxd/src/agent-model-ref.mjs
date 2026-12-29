// Agent 定义 model 字段的引用解析。从 agents.mjs 拆出（票 #484），
// 票 #666 扩展：模型引用二选一——精确模型 `provider/modelId` 或模型组 `group:<组 id>`。
import { currentModel, resolveModelRef } from "./model.mjs";
import { loadConfig } from "./io.mjs";
import { modelGateOf } from "./model-gate-handle.mjs";

/** 模型组引用的前缀（落进 Agent / 助理定义的 model 字段就是 `group:<组 id>`）。 */
export const MODEL_GROUP_PREFIX = "group:";

/** 校验模型引用格式：接受精确的 `provider/modelId` 或模型组 `group:<组 id>`，
 * 不支持只写 modelId 的简写。空值 / null / undefined 返回 null，表示跟随全局默认模型。
 * 组是否存在不在这里校验——解析层对不存在的组回落到全局默认模型（票 #666 AC-6）。 */
export function validateModelRef(ref) {
  if (ref === undefined || ref === null) return null;
  const raw = String(ref).trim();
  if (!raw) return null;
  if (raw.startsWith(MODEL_GROUP_PREFIX)) {
    if (!raw.slice(MODEL_GROUP_PREFIX.length).trim()) {
      throw new Error(`Model group reference must be written as group:<group id>: ${raw}`);
    }
    return raw;
  }
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1) {
    throw new Error(`Model must be written as provider/modelId (shorthand not supported): ${raw}`);
  }
  return raw;
}

/** 组 id 对应的可解析模型列表（保留组内顺序）：解析不到的成员（已删除等）跳过；
 * 组不存在 → 空数组。成员键是 `provider/modelId`（配置来源 id），经 resolveModelRef
 * 映射成运行时实例引用。 */
export function resolveGroupModels(cfg, groupId) {
  const group = (Array.isArray(cfg?.modelGroups) ? cfg.modelGroups : [])
    .find((g) => g?.id === groupId);
  if (!group) return [];
  const out = [];
  for (const member of group.models ?? []) {
    const slash = member.indexOf("/");
    if (slash <= 0 || slash === member.length - 1) continue;
    const ref = resolveModelRef(member.slice(0, slash), member.slice(slash + 1));
    if (ref) out.push(ref);
  }
  return out;
}

/** 解析 agent 定义里的 model 字段，跟当前全局 model 派生实际配置。
 * 支持两种写法：
 *   model: openai/gpt-4o     （provider/modelId；modelId 自身可含 /）
 *   model: group:<组 id>     （模型组；解析为组内第一个可解析成员，票 #666 AC-6）
 * 简写、格式错误、组不存在 / 解析不到可用模型，一律回退到全局 model。 */
export async function resolveAgentModel(defModel) {
  const fallback = currentModel;
  if (!defModel) return fallback;
  const raw = String(defModel).trim();
  if (!raw) return fallback;
  if (raw.startsWith(MODEL_GROUP_PREFIX)) {
    const cfg = await loadConfig();
    return resolveGroupModels(cfg, raw.slice(MODEL_GROUP_PREFIX.length).trim())[0] ?? fallback;
  }
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1) return fallback;
  const provider = raw.slice(0, slash);
  const modelId = raw.slice(slash + 1);
  return resolveModelRef(provider, modelId) ?? fallback;
}

/**
 * 新建会话创建路径的模型引用解析（票 #667 动态验证 F-1 修复）：
 * 定义是组引用 → 按组序取第一个「可用」成员（不在不可用冷却、并发未满）作为新会话的初始模型。
 * 为什么必须在创建时就预选：durable 在 prepare 阶段就把本轮请求的模型定死
 * （beforeRequest 里写回的选模只对下一个请求生效），创建时不预选，组首选在冷却时
 * 新会话第一轮会撞冷却成员（违反 AC-1「首个可用即使用」与 AC-7「还有可等成员就不直接失败」）。
 * 没有立即可用成员（如全组冷却）→ 组内第一个可解析成员（本轮 hook 兜底等待）；
 * 组解析不到 → 全局默认模型（与 resolveAgentModel 同一回落口径）；
 * harness / 闸门缺失 → 等价 resolveAgentModel（组内第一个可解析成员）。
 */
export async function resolveAgentModelForCreate(defModel, harness) {
  const raw = typeof defModel === "string" ? defModel.trim() : "";
  if (!raw.startsWith(MODEL_GROUP_PREFIX)) return resolveAgentModel(defModel);
  const cfg = await loadConfig();
  const members = resolveGroupModels(cfg, raw.slice(MODEL_GROUP_PREFIX.length).trim());
  const picked = (await modelGateOf(harness)?.preselectMember?.(members)) ?? null;
  return picked ?? members[0] ?? currentModel;
}