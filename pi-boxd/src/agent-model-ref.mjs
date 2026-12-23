// Agent 定义 model 字段的引用解析。从 agents.mjs 拆出（票 #484），
// 职责一句话：Agent 模型引用（provider/modelId）的校验与解析。
import { currentModel, resolveModelRef } from "./model.mjs";

/** 校验模型引用格式：只接受精确的 `provider/modelId`，不支持只写 modelId 的简写。
 * 空值 / null / undefined 返回 null，表示跟随全局默认模型。 */
export function validateModelRef(ref) {
  if (ref === undefined || ref === null) return null;
  const raw = String(ref).trim();
  if (!raw) return null;
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1) {
    throw new Error(`模型必须写成 provider/modelId（不支持简写）：${raw}`);
  }
  return raw;
}

/** 解析 agent 定义里的 model 字段，跟当前全局 model 派生实际配置。
 * 只支持精确写法：
 *   model: openai/gpt-4o     （provider/modelId；modelId 自身可含 /）
 * 简写、格式错误或解析不到可用模型，一律回退到全局 model。 */
export function resolveAgentModel(defModel) {
  const fallback = currentModel;
  if (!defModel) return fallback;
  const raw = String(defModel).trim();
  if (!raw) return fallback;
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1) return fallback;
  const provider = raw.slice(0, slash);
  const modelId = raw.slice(slash + 1);
  return resolveModelRef(provider, modelId) ?? fallback;
}