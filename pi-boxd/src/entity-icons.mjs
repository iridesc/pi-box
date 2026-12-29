// 实体图标（助理 / Agent）的规范化与写入。从 agents.mjs 拆出（票 #484），
// 职责一句话：实体（助理 / Agent）emoji 图标的校验与单字段更新。
// 项目图标存 project.json，走 project-meta.mjs；元项目图标固定，不提供读写入口。
import { canonicalAgentPath } from "./agent-paths.mjs";
import { getAgentDef, createAgentDef, updateAgentDef } from "./agent-def-store.mjs";

const ICON_MAX_CODE_POINTS = 8;

/** 校验并规范化 emoji 图标。返回 null 表示“恢复默认”（删除自定义）。 */
export function normalizeIcon(value) {
  if (value === null || value === undefined) return null;
  const raw = String(value).replace(/[\r\n\t]/g, "").trim();
  if (!raw) return null;
  const points = Array.from(raw);
  if (points.length > ICON_MAX_CODE_POINTS) {
    throw new Error(`Icon must not exceed ${ICON_MAX_CODE_POINTS} characters`);
  }
  return raw;
}

/** 只改助理图标：只更新 icon 字段，其余字段（模型/工具/提示词）原样保留。
 * 单独提供而不复用 saveAssistantFile，是为了避免「改个图标」也要经过
 * skills/tools 校验链，或因为前端拿着旧快照而把助理配置写回旧版本。
 * 元项目图标不再固定（票 #156）：助理定义是数据库文档，API 一律可改。 */
export async function setAssistantIcon(projectName, icon) {
  const saved = normalizeIcon(icon);
  const existing = await getAgentDef(projectName, null);
  if (existing === null) await createAgentDef(projectName, null, { icon: saved });
  else await updateAgentDef(projectName, null, { icon: saved });
  return saved;
}

/** 只改 Agent 图标；同理保留其余定义字段。元项目 Agent 图标同样可改（票 #156）。 */
export async function setAgentIcon(projectName, name, scope, icon) {
  // name 可能是嵌套路径（如 "research/web"）：路径规范化与其它入口同一处实现。
  const target = canonicalAgentPath(name);
  const saved = normalizeIcon(icon);
  const existing = await getAgentDef(projectName, target);
  if (!existing) throw new Error(`Agent definition not found: ${name}`);
  await updateAgentDef(projectName, target, { icon: saved });
  return saved;
}