// 工具级路径守卫的接入层（票 #74）：挂在 pi-durable 内置 ToolTask 的 beforeTool 钩子上，
// 在任何文件类/命令类工具真正执行之前做访问判定。判定逻辑全在 tool-path-guard.mjs
// （纯函数 + 文件系统辅助），本文件只负责：
// - 从会话元数据取项目归属（ConversationMeta.project，AC-6：不靠工作目录猜测、不靠提示词）；
// - 从 AgentDoc 取会话 cwd（相对路径的解析基准，与工具实际执行口径一致）；
// - 拒绝时把带原因与替代路径的文本作为 block 返回（模型看到的是可读说明，不是一句笼统错误）。
//
// 为什么独立扩展（而不是塞进 pi-box 主扩展）：Agent 会话创建时会 remove pi-box 主扩展，
// 路径守卫恰恰不能在那类会话里失效（与 ToolGuardExtension 同一理由）。
import { AgentDoc, ToolTask, defineExtension, hook } from "@earendil-works/pi-durable";
import { ConversationMeta } from "./conversation-meta.mjs";
import { evaluateToolCall } from "./tool-path-guard.mjs";

export function createPathGuardExtension() {
  return defineExtension({
    name: "pi-box-path-guard",
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          const conversationId = api.conversationId;
          let meta;
          try {
            meta = await api.snapshot(ConversationMeta, conversationId, context);
          } catch {
            meta = undefined;
          }
          let agent;
          try {
            agent = await api.snapshot(AgentDoc, conversationId, context);
          } catch {
            agent = undefined;
          }
          // project 为 null（历史会话/无元数据）→ 按最严格的业务项目处理（AC-6 的保守面）。
          const project = typeof meta?.project === "string" ? meta.project : null;
          const cwd = typeof agent?.cwd === "string" && agent.cwd ? agent.cwd : process.cwd();
          const verdict = await evaluateToolCall({
            tool: call.name,
            args: call.arguments,
            project,
            cwd,
            conversationId,
          });
          if (verdict.allow) return undefined;
          return { block: verdict.block };
        },
      }),
    ],
  });
}

export const PathGuardExtension = createPathGuardExtension();