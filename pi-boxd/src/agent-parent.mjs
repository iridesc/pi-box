// 直接上级 Agent 路径推导的**唯一实现**（票 #34）。
//
// 为什么单独成模块：会话快照（boxSnapshot）与前端来源文案都要回答同一个问题
// ——「这个会话的直接上级 Agent 是谁」。规则一旦有两份，后端回填与前端推导
// 就会漂移（快照说 lead、前端说 助理）。这里定一份规则，双方都从这里取。
//
// 规则：
//   1. 会话元数据里已经记了直接上级路径（parentAgentPath）→ 直接用它。
//      这是 spawn 当时写下的最权威来源（上级 Agent 的自身路径）。
//   2. 没有记录时，从会话自身的 Agent 路径推导：嵌套路径的最后一段是自身，
//      去掉最后一段就是直接上级（lead/web → lead；a/b/web → a/b）。
//   3. 自身路径不含层级分隔符（根层 Agent，父是助理）→ 没有上级 Agent 路径，
//      返回 null（来源文案据此显示「由助理会话派发」）。

/**
 * 直接上级 Agent 路径（相对助理根，如 "lead" / "a/b"）。
 * 返回 null 表示直接上级不是 Agent（根层 Agent 的上级是助理）。
 */
export function directParentAgentPath({ actorType, actorName, agentPath, parentAgentPath } = {}) {
  if (typeof parentAgentPath === "string" && parentAgentPath) return parentAgentPath;
  const own = agentPath ?? (actorType === "agent" ? actorName : null);
  if (typeof own !== "string" || !own.includes("/")) return null;
  return own.slice(0, own.lastIndexOf("/"));
}
