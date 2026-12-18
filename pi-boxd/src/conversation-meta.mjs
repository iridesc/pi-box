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
    // 票 #149：人类是否经「发送消息」入口发过消息。只有 /api/send 打标；
    // 派发 / 定时任务 / 平台自身写入不打标。旧会话缺该字段时按 false 读（见读取侧 ?? false）。
    humanIntervened: false,
  }),
});

export async function setConversationMeta(tx, conversationId, value) {
  const meta = await tx.doc(ConversationMeta, conversationId);
  Object.assign(meta, value);
}
