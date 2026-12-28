// 模型组的运行期接线（票 #667 / 父 spec #664 / ADR 0037）。
//
// 闸门 hook 需要一个「会话 → 模型组」的解析口和一个「把选中模型写回会话」的写口；
// 两者都要读 durable / 配置 / Agent 定义，闸门内核（model-gate-hook.mjs）不直接依赖
// 它们，由这里组装后 attach 进去（与 liveRunProbe 同一注入模式）。
//
// 绑定判定：会话的 ConversationMeta 指出项目与角色 → 读助理 / Agent 定义的 model
// 字段 → 以 `group:` 开头即模型组绑定 → 按组序解析成运行时模型引用
// （resolveGroupModels，成员映射到实例 id，与 #666 同一口径）。

import { AgentDoc, configure } from "@earendil-works/pi-durable";
import { ConversationMeta } from "./conversation-meta.mjs";
import { loadConfig } from "./io.mjs";
import { loadAssistant, loadAgentDef } from "./agents.mjs";
import { MODEL_GROUP_PREFIX, resolveGroupModels } from "./agent-model-ref.mjs";

/**
 * 从会话元数据读出该会话角色定义里的原始 model 字段（未解析的 `group:` 引用原样返回）。
 * 无项目归属 / 角色不明 → null（不按组处理）。
 */
async function defModelOf(meta) {
  if (!meta?.project) return null;
  if (meta.actorType === "assistant") {
    return (await loadAssistant(meta.project))?.model ?? null;
  }
  if (meta.actorType === "agent" && meta.agentPath) {
    return (await loadAgentDef(meta.project, meta.agentPath))?.model ?? null;
  }
  return null;
}

/**
 * 建模型组的运行期接线。options（测试可注入桩）：
 * - harness / context：durable 读写通道；
 * - readDefModel(meta) → 定义里的原始 model 字段（默认按 ConversationMeta 的角色读定义）；
 * - readConfig() → 读配置（默认 loadConfig）。
 *
 * 返回：
 * - bindingOf(conversationId) → { groupId, members: [{provider, modelId}] } | null。
 *   非组会话 / 组不存在 / 成员解析不到 / 任何读失败 → null（走单模型路径，AC-8）。
 * - writeModel(conversationId, modelRef) → 把选中模型写回会话（durable commit）。
 *   失败只记日志不抛（选模已生效于内存账本，不能让写失败拖垮 hook）。
 * - readModel(conversationId) → 会话当前的模型引用（预选时对比用）；读不到 → null。
 */
export function createGroupRuntime({
  harness,
  context,
  readDefModel = defModelOf,
  readConfig = loadConfig,
} = {}) {
  return {
    async bindingOf(conversationId) {
      try {
        const meta = await harness.snapshot(ConversationMeta, Number(conversationId), context);
        const raw = await readDefModel(meta);
        if (typeof raw !== "string" || !raw.startsWith(MODEL_GROUP_PREFIX)) return null;
        const groupId = raw.slice(MODEL_GROUP_PREFIX.length).trim();
        if (!groupId) return null;
        const members = resolveGroupModels(await readConfig(), groupId);
        return members.length ? { groupId, members } : null;
      } catch {
        // 判据：绑定解析失败（库忙 / 定义缺失）→ 按非组处理，不让选模成为故障源。
        return null;
      }
    },
    async writeModel(conversationId, modelRef) {
      try {
        await harness.commit(
          (tx) => configure(tx, Number(conversationId), { model: { provider: modelRef.provider, modelId: modelRef.modelId } }),
          context,
        );
      } catch (error) {
        console.error(`[model-group] 会话 #${conversationId} 写入选中模型失败：`, error?.message ?? error);
      }
    },
    async readModel(conversationId) {
      try {
        const agent = await harness.snapshot(AgentDoc, Number(conversationId), context);
        const ref = agent?.model;
        return ref?.provider && ref?.modelId ? { provider: String(ref.provider), modelId: String(ref.modelId) } : null;
      } catch {
        return null;
      }
    },
  };
}