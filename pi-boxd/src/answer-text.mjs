// 从 AssistantMessage 提取纯文本。从 agents.mjs 拆出（票 #484），
// 职责一句话：AssistantMessage 正文纯文本提取（给 Reporter / 扩展用）。

/** 从 AssistantMessage 提取纯文本（给 Reporter 用） */
export function answerText(message) {
  if (!message?.content) return "";
  return message.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
}