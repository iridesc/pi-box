// 遗传提示词（父 spec #86 / 票 #89）：沿 Agent 树「外 → 内」继承的约定链。
//
// 事实来源：
//   - 各层条目写在定义文件的 frontmatter `heredity` 字段里（项目助理 assistant.md
//     与各 Agent 定义，解析/校验在 agents.mjs）；
//   - 系统级一份，独立于任何项目，存 DATA_DIR/heredity.json（JSON 字符串数组）。
//
// 拼接规则（AC-4/AC-5）：按「系统 → 项目根（助理）→ 祖先链 → 自己」从外到内排列；
// 一条 heredity 只出现在「自己 + 自己的后代」的链里 —— 链由当前会话的层级身份
// （ConversationMeta.agentPath）向上推导，天然不会泄漏到兄弟或祖先分支（AC-6）。
// 任一层缺失/读不到就跳过该层（AC-7）；所有层都为空时不渲染该段。
import { readFile, writeFile, mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { DATA_DIR } from "./paths.mjs";
import { loadAgentDef, loadAssistant, normalizeHeredity } from "./agents.mjs";

/** 系统级遗传提示词的存储文件（平台配置，独立于项目）。 */
export const SYSTEM_HEREDITY_FILE = join(DATA_DIR, "heredity.json");

/** 读系统级遗传提示词。文件不存在 / 内容为空 / 结构非法 → null（不参与拼接，不阻断）。 */
export async function loadSystemHeredity() {
  let raw;
  try {
    raw = JSON.parse(await readFile(SYSTEM_HEREDITY_FILE, "utf-8"));
  } catch {
    return null;
  }
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const entries = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) return null;
    entries.push(item.trim());
  }
  return entries;
}

/** 保存系统级遗传提示词。取值校验与 Agent 定义同规则（非数组/空项报错）；
 *  null / 空数组 = 清空（删除文件）。返回落盘后的条目数组或 null。 */
export async function saveSystemHeredity(value) {
  const normalized = normalizeHeredity(value === undefined ? null : value);
  if (normalized === null) {
    await unlink(SYSTEM_HEREDITY_FILE).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
    return null;
  }
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(SYSTEM_HEREDITY_FILE, `${JSON.stringify(normalized, null, 2)}\n`, "utf-8");
  return normalized;
}

/** 安全读一层的 heredity：定义缺失 / 读取失败 / 无条目 → null（跳过该层，AC-7）。 */
async function layerHeredity(load) {
  try {
    const entries = await load();
    return Array.isArray(entries) && entries.length > 0 ? entries : null;
  } catch {
    return null;
  }
}

/**
 * 按会话的层级身份推导 heredity 链（外 → 内）。
 *
 * @param {object} options
 * @param {string|null} options.projectName 项目名
 * @param {string|null} options.agentPath   Agent 路径（助理会话为 null）
 * @param {object} [options.assistant]      已加载的助理定义（可选；不传则自行 loadAssistant）
 * @returns {Promise<Array<{source: string, entries: string[], self: boolean}>>}
 *          只含有条目的层；全空时返回 []（调用方据此不渲染该段）。
 */
export async function buildHeredityChain({ projectName, agentPath = null, assistant: assistantDef } = {}) {
  const layers = [];
  if (!projectName) return layers;

  const system = await layerHeredity(loadSystemHeredity);
  if (system) layers.push({ source: "系统", entries: system, self: false });

  // 项目根 = 项目助理。文件缺失时 loadAssistant 返回默认定义（heredity=null），自然跳过。
  const assistantHeredity = await layerHeredity(async () => {
    const def = assistantDef ?? await loadAssistant(projectName);
    return def?.heredity ?? null;
  });
  if (assistantHeredity) {
    layers.push({ source: "项目助理", entries: assistantHeredity, self: !agentPath });
  }

  if (agentPath) {
    const segments = String(agentPath).split("/").filter(Boolean);
    // 祖先链：不含助理（上面已注入），也不含自己（最后单独注入）。
    for (let depth = 1; depth < segments.length; depth++) {
      const ancestorPath = segments.slice(0, depth).join("/");
      const entries = await layerHeredity(async () => (await loadAgentDef(projectName, ancestorPath))?.heredity ?? null);
      if (entries) layers.push({ source: ancestorPath, entries, self: false });
    }
    const own = await layerHeredity(async () => (await loadAgentDef(projectName, segments.join("/"))).heredity ?? null);
    if (own) layers.push({ source: segments.join("/"), entries: own, self: true });
  }
  return layers;
}

/**
 * 渲染 heredity 注入段。链为空返回 undefined（不渲染该段，不占上下文，AC-7）。
 * 顺序即数组顺序（外 → 内），自己这一层在最后并标注。
 */
export function renderAgentHeredityPrompt(chain) {
  if (!Array.isArray(chain) || chain.length === 0) return undefined;
  const lines = chain.map((layer) => {
    const selfMark = layer.self ? "（你自己这一层）" : "";
    return `- [${layer.source}] ${layer.entries.join("；")}${selfMark}`;
  });
  return `<agent_heredity>\n以下遗传约定按层级从外到内继承，越靠内越贴近当前任务：\n${lines.join("\n")}\n</agent_heredity>`;
}