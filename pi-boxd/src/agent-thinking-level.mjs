// 思考等级（票 #307，父 spec #306）。从 agents.mjs 拆出（票 #484），职责一句话：
// Agent / 助理会话的思考等级解析。
// 单值枚举 THINKING_LEVELS（io.mjs 是唯一事实源，与 pi-ai 的取值一致）：
// 模型级默认写在 config.json（自建来源 models[] 条目的 thinkingLevel；内置来源
// 启用模型走顶层 modelThinkingLevels 表），Agent / 助理定义上的 thinkingLevel 覆盖它。
// 解析顺序：Agent 定义 → 目标模型默认 → "off"，再用 clampThinkingLevel 钳到模型支持的等级。
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import { loadConfig, THINKING_LEVELS, isThinkingLevel, modelThinkingLevelOf } from "./io.mjs";
import { models, configSourceIdsFor } from "./model.mjs";

/** 规范化思考等级取值（保存路径，与 normalizeSessionMode 同风格）：
 *  - undefined = 未传（调用方据此保留旧值，见 normalizeDefInput）；
 *  - null / 空串 = 清除（未设置 = 跟随模型默认）；
 *  - 合法枚举 = trim 后原样返回；
 *  - 其它 = 报错并列出合法取值。 */
export function normalizeThinkingLevel(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (!THINKING_LEVELS.includes(raw)) {
    throw new Error(`Invalid thinkingLevel: "${raw}". Valid values: ${THINKING_LEVELS.join(", ")} (or omit for unset)`);
  }
  return raw;
}

/** 目标模型的模型级默认思考等级（票 #307 AC-1/AC-3）：
 *  先查顶层 modelThinkingLevels 表，再查自建来源 models[] 条目的 thinkingLevel；
 *  都未配置 → null（解析层最终落 "off"）。 */
export async function modelDefaultThinkingLevel(modelRef) {
  if (!modelRef?.provider || !modelRef?.modelId) return null;
  const cfg = await loadConfig();
  const candidates = configSourceIdsFor(modelRef.provider);
  const tableLevel = modelThinkingLevelOf(cfg, modelRef.provider, modelRef.modelId, candidates);
  if (tableLevel !== null) return tableLevel;
  for (const candidate of candidates) {
    const entry = cfg.providers?.[candidate];
    const model = (entry?.models ?? []).find((m) => m?.id === modelRef.modelId);
    if (isThinkingLevel(model?.thinkingLevel)) return model.thinkingLevel.trim();
  }
  return null;
}

/** 解析会话的思考等级（票 #307 AC-3）：
 *  agent 定义 thinkingLevel → 目标模型默认 thinkingLevel → "off"，
 *  再用 clampThinkingLevel 钳到该模型支持的等级（模型不支持 reasoning 时只有 "off"）；
 *  取不到模型（未注册等）时回落 "off"。 */
export async function resolveThinkingLevel(def, modelRef) {
  let model = null;
  if (modelRef?.provider && modelRef?.modelId) {
    try {
      model = models.getModel(modelRef.provider, modelRef.modelId);
    } catch {
      model = null;
    }
  }
  if (!model) return "off";
  const level = isThinkingLevel(def?.thinkingLevel)
    ? def.thinkingLevel.trim()
    : (await modelDefaultThinkingLevel(modelRef)) ?? "off";
  return clampThinkingLevel(model, level);
}