// Agent 定义 .md 的 frontmatter 解析与序列化。从 agents.mjs 拆出（票 #484），
// 职责一句话：Agent 定义 frontmatter 的解析（读）与序列化（写）。
import { parseHeredityField } from "./agent-heredity-fields.mjs";
import { parseCompactionFields } from "./agent-compaction.mjs";

/** 解析 .md 的 frontmatter + 正文。frontmatter：model / tools / mcps / skills / agents / locked / sessionMode / heredity / 自动压缩四字段。
 *  旧配置里残留的 spawnSession 键（票 #284 已删除该字段）不在解析范围内，静默忽略。 */
export function parseAgentDef(md) {
  const m = md.match(/^---\r?\n([\s\S]*?)(?:\r?\n)?---(?:\r?\n)?([\s\S]*)$/);
  if (!m) return { model: null, tools: null, mcps: null, mcpTools: null, skills: null, agents: null, reports: null, sessionMode: null, thinkingLevel: null, heredity: null, icon: null, compaction: {}, instructions: md.trim() };
  const fm = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^(\w+):\s*(.+)$/);
    if (kv) fm[kv[1].trim()] = kv[2].trim();
  }
  const arr = (s) => {
    const a = s?.match(/\[([^\]]*)\]/);
    return a ? a[1].split(",").map((x) => x.trim()).filter(Boolean) : null;
  };
  return { model: fm.model || null, tools: arr(fm.tools), mcps: arr(fm.mcps), mcpTools: arr(fm.mcpTools), skills: arr(fm.skills), agents: arr(fm.agents), reports: arr(fm.reports), sessionMode: fm.sessionMode || null, thinkingLevel: fm.thinkingLevel || null, heredity: parseHeredityField(fm.heredity), locked: /^true$/i.test(fm.locked ?? ""), icon: fm.icon || null, compaction: parseCompactionFields(fm), instructions: m[2].trim() };
}

/** 序列化回 .md（保存到文件）
 * icon 是纯展示用的 emoji，放在 frontmatter 首行便于人工阅读与修改。 */
export function serializeAgentDef({ model: m, tools, mcps, mcpTools, skills, agents, reports, locked, icon, sessionMode, thinkingLevel, heredity, compaction, instructions }) {
  const fm = [];
  if (icon) fm.push(`icon: ${icon}`);
  if (m) fm.push(`model: ${m}`);
  // 自动压缩配置（票 #111）：只落盘明确设置过的字段（未设置 = 不落盘，默认语义见 DEFAULT_COMPACTION）。
  if (typeof compaction?.enabled === "boolean") fm.push(`autoCompaction: ${compaction.enabled ? "true" : "false"}`);
  if (Number.isInteger(compaction?.threshold)) fm.push(`compactionThreshold: ${compaction.threshold}`);
  if (Number.isInteger(compaction?.backgroundStart)) fm.push(`backgroundCompactionStart: ${compaction.backgroundStart}`);
  if (Number.isInteger(compaction?.keepRatio)) fm.push(`compactionKeepRatio: ${compaction.keepRatio}`);
  // 空数组也要落盘，否则会被解释成 null（继承全部默认工具）。
  if (tools !== null && tools !== undefined) fm.push(`tools: [${tools.join(", ")}]`);
  if (mcps !== null && mcps !== undefined) fm.push(`mcps: [${mcps.join(", ")}]`);
  // mcpTools 只在被收窄时落盘；空数组 = 不收窄（各 server 全部工具）。
  if (mcpTools?.length) fm.push(`mcpTools: [${mcpTools.join(", ")}]`);
  if (skills !== null && skills !== undefined) fm.push(`skills: [${skills.join(", ")}]`);
  if (agents?.length) fm.push(`agents: [${agents.join(", ")}]`);
  // 报告组白名单：空数组 / 未设置都不落盘（= 没有报告能力）。
  if (reports?.length) fm.push(`reports: [${reports.join(", ")}]`);
  // 遗传提示词（票 #89）：空 / 未设置不落盘。条目是自由短句，可能含逗号引号，
  // 用 JSON 数组落盘保证解析往返一致（parseHeredityField 优先按 JSON 解）。
  if (heredity?.length) fm.push(`heredity: ${JSON.stringify(heredity)}`);
  // 会话模式声明（票 #284）：未设置不落盘（= 未指定）。
  if (sessionMode) fm.push(`sessionMode: ${sessionMode}`);
  // 思考等级（票 #307）：未设置不落盘（= 跟随模型默认）。
  if (thinkingLevel) fm.push(`thinkingLevel: ${thinkingLevel}`);
  if (locked) fm.push(`locked: true`);
  const body = (instructions ?? "").trim();
  return fm.length ? `---\n${fm.join("\n")}\n---\n\n${body}\n` : `${body}\n`;
}