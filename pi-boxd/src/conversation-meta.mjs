// 会话元数据：这个会话属于哪个项目 / 哪个角色 / 在 Agent 树里的哪一层。
import { defineDoc } from "@earendil-works/pi-durable";

// 会话属于哪个逻辑角色。UI 用它把“角色配置”和“一次会话实例”分开。
// agentPath / agentDepth 是层级身份（ADR-0001）：助理为 null / 0，根层 Agent 深度 1。
export const ConversationMeta = defineDoc({
  kind: "pibox.conversation-meta",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  checkpointWhen: () => false,
  initial: () => ({
    project: null,
    actorType: null,
    actorName: null,
    agentPath: null,
    agentDepth: null,
    source: null,
    title: null,
    parentConversationId: null,
    parentAgentPath: null,
    scheduleId: null,
    scheduleRunId: null,
    createdAt: null,
    // 覆盖语义（票 #149 引入字段，票 #152 改语义）：**最后一次往这个会话写东西的是不是人类**。
    // 人类经 /api/send 发消息覆盖写 true；非人类写入（定时任务 persistent 复用、
    // 派发、回流，经 refreshLastActivity）覆盖写 false。前端「面向人类的待读通知」
    // 只以此字段判定（web/app.js isHumanFacingConversation，不再看 source）。
    // 旧会话缺该字段时按 false 读（见读取侧 ?? false，视为「不需要通知」）。
    humanIntervened: false,
    // 票 #362：最后活跃时间（ISO 字符串）。会话产生新 entry（人类发消息、派发/回流、
    // 定时任务回流）时经 setConversationMeta 刷新；「点开查看 / 重命名 / 仅变为 running」不刷新。
    // 初始为 null；老会话缺该字段时读取侧回落到 createdAt（见 harness.mjs 快照装配 ?? 回落）。
    lastActivityAt: null,
  }),
});

export async function setConversationMeta(tx, conversationId, value) {
  const meta = await tx.doc(ConversationMeta, conversationId);
  Object.assign(meta, value);
}

/** 票 #362：非人类写入（定时任务提示词落库、派发、子会话回复回流）产生新 entry 后
 * 刷新最后活跃时间；票 #152 覆盖语义：同一次写入把 humanIntervened 覆盖为 false
 * （最后一次写入非人类 → 跑完不标待读）。人类写入（/api/send）不走这里，单独覆盖写 true。
 * 写失败不影响主流程（消息投递/任务执行），只记日志。 */
export async function refreshLastActivity(runtime, conversationId, ctx) {
  try {
    await runtime.commit(
      (tx) => setConversationMeta(tx, conversationId, {
        lastActivityAt: new Date().toISOString(),
        humanIntervened: false,
      }),
      ctx,
    );
  } catch (error) {
    console.error(`[conversation-meta] 刷新会话 #${conversationId} 最后活跃时间失败：`, error);
  }
}
