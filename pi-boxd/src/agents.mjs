// agent 定义 / 助理 / 项目扫描
// 配置形态（文件即真相）：
//   全局 agent 库   <WORKSPACE>/.pi-box/agents/<name>.md     —— 共享模板
//   项目覆盖        <PROJECTS_DIR>/<project>/.pi/agents/<name>.md
//   项目助理        <PROJECTS_DIR>/<project>/.pi/assistant.md   —— prompt + agents:[引用列表]
//   元项目（meta）   <META_DIR>/assistant.md + <META_DIR>/agents/<name>.md
//                   —— 平台管理员，身份特殊，业务项目助理看不到这里的直属 Agent
// 加载链：项目内同名优先 → 全局库兜底
import { readdir, readFile, writeFile, mkdir, unlink, rename, rm, stat, realpath } from "node:fs/promises";
import { join, dirname, resolve, sep } from "node:path";
import { PROJECTS_DIR, GLOBAL_AGENTS_DIR, META_PROJECT, META_DIR, META_AGENTS_DIR } from "./paths.mjs";
import { currentModel, models, resolveModelRef } from "./model.mjs";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { AgentPathError, assertDirectChild, canonicalAgentPath, normalizeAgentPath } from "./agent-paths.mjs";
import { buildHeredityChain, renderAgentHeredityPrompt } from "./heredity.mjs";

/** 内置工具（CodingTools）：名字允许写进 tools，且严格校验，写错即报错。 */
const BUILTIN_TOOL_BY_NAME = new Map((CodingTools.tools ?? []).map((tool) => [tool.name, tool]));

/** 运行时扩展工具目录（报告 / 系统 / 高级 / MCP），由 harness 装好扩展后注入。
 *  为什么必须注入而不是从 CodingTools 读：registry 是运行时的，本模块是纯逻辑模块。 */
let extensionToolByName = new Map();   // name → { tool, group }
let extensionGroups = [];              // [{ name, tools: [name...] }]，保持稳定顺序
let mcpToolsByServer = new Map();
let mcpSupportTools = [];
let assistantRequiredTools = [];

/** MCP 工具名一定是这个前缀；用于区分「动态工具暂时不在」和「名字写错」。 */
const MCP_PREFIX = "mcp__";

/** 扩展名 → 前端分组名。未知扩展回落到扩展名本身。 */
const GROUP_LABELS = {
  "pi-box": "系统",
  "pi-box-subagent": "系统",
  "pi-box-reports": "报告",
  codemode: "高级",
  "tool-search": "高级",
};

function groupOf(extensionName) {
  if (extensionName.startsWith("mcp:")) return `MCP: ${extensionName.slice(4)}`;
  return GROUP_LABELS[extensionName] ?? extensionName;
}

/** harness 装完所有扩展后调用（含 MCP reload），把 registry 快照注入本模块。
 *  builtinOnly=false 时把内置工具也算进目录（用于前端展示与校验）。 */
export function setToolCatalog(entries) {
  const byName = new Map();
  const groups = new Map();
  for (const { extension, tool } of entries) {
    if (tool.name.startsWith("mcp__")) continue;   // MCP 单独按 server 管理，不进 tools 白名单
    if (BUILTIN_TOOL_BY_NAME.has(tool.name)) continue;  // 内置工具单独成组，避免重复
    // 只给模型可调用的工具（codemode 内部工具 callers:["tools"]，勾了也没用）
    if (tool.callers !== undefined && !tool.callers.includes("model")) continue;
    const group = groupOf(extension.name);
    byName.set(tool.name, { tool, group, extension: extension.name });
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(tool.name);
  }
  extensionToolByName = byName;
  extensionGroups = [...groups].map(([name, tools]) => ({ name, tools }));
}

/** MCP bridge 热更新后替换工具目录；Agent 文件只持久化 MCP server 名。 */
export function setMcpToolsByServer(next, supportTools = mcpSupportTools) {
  mcpToolsByServer = new Map(next);
  mcpSupportTools = [...supportTools];
}

/** 项目助理必须保留的系统工具（当前为 subagent），不允许被页面配置关闭。 */
export function setAssistantRequiredTools(tools) {
  assistantRequiredTools = [...tools];
}

/** 可选工具名（内置 + 已注册的扩展工具）；用于报错信息与前端展示。 */
export function availableToolNames() {
  return [...BUILTIN_TOOL_BY_NAME.keys(), ...extensionToolByName.keys()];
}

/** 去重（保持首次出现的顺序）。 */
function dedupeTools(tools) {
  const seen = new Set();
  const out = [];
  for (const tool of tools) {
    if (!tool || seen.has(tool.name)) continue;
    seen.add(tool.name);
    out.push(tool);
  }
  return out;
}

function findMcpTool(name) {
  for (const tools of mcpToolsByServer.values()) {
    const hit = tools.find((tool) => tool.name === name);
    if (hit) return hit;
  }
  return null;
}

/** mcps + mcpTools → 具体 MCP 工具。
 *  收窄规则：某 server 的工具有出现在 mcpTools 里 → 只给列出的；没有出现 → 该 server 全部给。
 *  这样「整组勾 A + 单选 B 的一个工具」可以同时表达。 */
function resolveMcpTools(mcpNames, mcpToolNames) {
  const servers = Array.isArray(mcpNames) ? [...new Set(mcpNames)] : [];
  // 运行时宽松：MCP 可能只是临时掉线，不能因此让整个 agent 配置失效。
  // 严格校验在保存路径的 validateAgentConfig 里（人操作时 fail fast）。
  const missing = servers.filter((name) => !mcpToolsByServer.has(name));
  if (missing.length > 0) {
    console.error(`[tools] MCP 未连接，已跳过其工具：${missing.join(", ")}`);
  }
  const available = servers.filter((name) => mcpToolsByServer.has(name));
  const narrowed = Array.isArray(mcpToolNames) && mcpToolNames.length > 0
    ? new Set(mcpToolNames.map(String))
    : null;
  const out = [];
  for (const server of available) {
    const all = mcpToolsByServer.get(server) ?? [];
    if (narrowed === null) {
      out.push(...all);
      continue;
    }
    const chosen = all.filter((tool) => narrowed.has(tool.name));
    out.push(...(chosen.length > 0 ? chosen : all));
  }
  return out;
}

/** tools / mcps / mcpTools → registry 中的真实工具定义。
 *
 *  显式模型，没有隐式默认：
 *    - tools 缺失或空数组 = 没有任何内置/扩展工具（不再「继承全部」）
 *    - mcps 列出的 server = 该 server 全部工具，mcpTools 非空时按 server 收窄
 *    - 助理额外强制注入 assistantRequiredTools（subagent），其他角色没有
 *    - codemode / tool_search 仅在 MCP 工具需要时追加（不写 tools 也不会白送）
 */
export function resolveAgentTools(toolNames, mcpNames = [], mcpToolNames = null, { role = "agent" } = {}) {
  if (toolNames !== null && toolNames !== undefined && !Array.isArray(toolNames)) {
    throw new Error("tools 必须是工具名数组");
  }
  const picked = Array.isArray(toolNames) ? [...new Set(toolNames.map(String))] : [];
  const resolved = [];
  const staleMcpNames = [];
  for (const name of picked) {
    const builtin = BUILTIN_TOOL_BY_NAME.get(name);
    if (builtin) {
      resolved.push(builtin);
      continue;
    }
    const ext = extensionToolByName.get(name);
    if (ext) {
      resolved.push(ext.tool);
      continue;
    }
    // MCP 工具名是动态的（server 可能临时掉线）。写错名字必须报错，掉线不能阻止启动。
    if (name.startsWith(MCP_PREFIX)) {
      staleMcpNames.push(name);
      continue;
    }
    throw new Error(`未知工具：${name}；可用工具：${availableToolNames().join("、")}`);
  }

  const mcpTools = resolveMcpTools(mcpNames, mcpToolNames);
  // 老配置兼容：MCP 工具名直接写在 tools 里
  for (const name of staleMcpNames) {
    const found = findMcpTool(name);
    if (found) {
      mcpTools.push(found);
      continue;
    }
    console.error(`[tools] MCP 工具当前不可用，已跳过：${name}`);
  }

  const needsCodemode = mcpTools.some((tool) => tool.callers?.includes("tools"));
  const needsSearch = mcpTools.some((tool) => tool.deferred === true);
  const support = mcpSupportTools.filter((tool) =>
    (needsCodemode && tool.name === "codemode") || (needsSearch && tool.name === "tool_search"));

  const required = role === "assistant" ? assistantRequiredTools : [];
  return dedupeTools([...resolved, ...mcpTools, ...support, ...required]);
}

/** 助理工具 = 显式选择 + 系统强制工具（subagent）。 */
export function resolveAssistantTools(toolNames, mcpNames = [], mcpToolNames = null) {
  return resolveAgentTools(toolNames, mcpNames, mcpToolNames, { role: "assistant" });
}

/** 保存前的配置一致性校验：配置错当场失败，不要留到运行时让模型发懵。
 *  这是 fail fast 的主落点 —— 运行时的模型不该为配置错误买单。 */
export function validateAgentConfig({ tools, mcps, mcpTools, reports, skills, role = "agent" } = {}) {
  const picked = Array.isArray(tools) ? tools.map(String) : [];
  const has = (name) => picked.includes(name);

  if (Array.isArray(reports) && reports.length > 0 && !has("report_publish")) {
    throw new Error("绑定了报告组但没有勾选 report_publish：请在工具里勾上报告工具，或解除报告组绑定");
  }
  if (Array.isArray(skills) && skills.length > 0 && !has("read") && !has("bash")) {
    throw new Error("启用了 Skill 但没有 read/bash 工具：Skill 正文只能靠 read 读取");
  }
  if (Array.isArray(mcpTools) && mcpTools.length > 0) {
    const known = new Set([...mcpToolsByServer.values()].flat().map((tool) => tool.name));
    const unknown = mcpTools.filter((name) => !known.has(name));
    // server 掉线时名字会暂时查不到，这里只提示不阻断。
    if (unknown.length > 0) console.error(`[tools] mcpTools 里有当前不可用的工具：${unknown.join(", ")}`);
  }
  if (Array.isArray(mcps) && mcps.length > 0) {
    const missing = mcps.filter((name) => !mcpToolsByServer.has(name));
    if (missing.length > 0) throw new Error(`MCP 未连接或不存在：${missing.join(", ")}`);
  }
}

/** 前端工具目录：分组 + 可用性 + 锁定原因。
 *  派发工具按「有无直属 Agent」判定（票 #8）：
 *  助理与有直属 Agent 的 Agent 自动获得且锁定；没有直属 Agent 的 Agent 不可用。 */
export function toolCatalog({ role = "agent", required = [], hasChildren = false } = {}) {
  const isAssistant = role === "assistant";
  const dispatchAllowed = isAssistant || hasChildren;
  const requiredSet = new Set(required);
  const groups = [];

  const builtin = [...BUILTIN_TOOL_BY_NAME.keys()].map((name) => ({
    name, label: name, available: true, locked: requiredSet.has(name), reason: null,
  }));
  if (builtin.length > 0) groups.push({ name: "内置", tools: builtin });

  for (const group of extensionGroups) {
    const tools = group.tools.map((name) => {
      const isSubagent = name === "subagent";
      return {
        name,
        label: name,
        available: isSubagent ? dispatchAllowed : true,
        locked: isSubagent ? dispatchAllowed : false,
        reason: isSubagent && !dispatchAllowed ? "该 Agent 没有直属 Agent，不装配派发工具" : null,
      };
    });
    groups.push({ name: group.name, tools });
  }

  return groups;
}

/** 一个 MCP 工具在前端目录里的样子（名字 / 短标签 / 暴露方式）。 */
export function mcpToolEntry(server, tool) {
  return {
    name: tool.name,
    label: tool.name.slice(`mcp__${server}__`.length) || tool.name,
    exposure: tool.deferred === true ? "deferred" : tool.callers?.includes("tools") ? "codemode" : "direct",
  };
}

/** 前端 MCP 目录：按 server 分组，供「整组勾 + 单勾」界面使用。
 *  只含**已连接**的 server —— 目录来自运行时连接状态，不是配置文件。 */
export function mcpCatalog() {
  return [...mcpToolsByServer].map(([server, tools]) => ({
    server,
    tools: tools.map((tool) => mcpToolEntry(server, tool)),
  }));
}

/** 启用 skill 时必须有读取手段：SKILL.md 正文只能靠 read 工具加载。
 *  显式模型下 tools 缺失/空 = 没有工具（不含 read），同样报错；undefined 分支仅作防御保留。 */
export function ensureSkillReadTool(resolvedTools, skillCount) {
  if (!skillCount) return;
  if (resolvedTools === undefined) return;
  if (resolvedTools.some((tool) => tool.name === "read")) return;
  throw new Error("启用 Skill 必须同时启用 read 工具：Skill 正文由模型用 read 读取 SKILL.md。");
}

/** 强制子会话模式（票 #61 / ADR 0008）：写在发起派发一方（项目助理或上级 Agent）的定义上。
 *  取值只有两个：reuse（沿用当前会话）/ new（每次新建独立子会话）。 */
export const SPAWN_SESSIONS = ["reuse", "new"];

/** 规范化 spawnSession 取值：
 *  - undefined = 未传（调用方据此保留旧值，见 saveAgentFile / saveAssistantFile）；
 *  - null / 空串 = 清空（不强制）；
 *  - 合法取值 = 归一化后原样返回；
 *  - 其它 = 报错并说明合法取值。 */
export function normalizeSpawnSession(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (!SPAWN_SESSIONS.includes(raw)) {
    throw new Error(`spawnSession 取值非法：“${raw}”。合法取值：reuse、new（或留空表示不强制）`);
  }
  return raw;
}

/** 解析 frontmatter 里的 heredity 字段（遗传提示词，票 #89）。
 *  落盘格式是 JSON 数组（serializeAgentDef 保证），条目可含逗号/引号也能往返；
 *  同时兼容手写的裸数组写法（`heredity: [约定A, 约定B]`，按逗号分隔、去首尾引号）。
 *  加载路径宽松：形态非法（非 `[...]`、JSON 与裸写法都解不出）→ null，跳过该层不阻断会话（AC-7）；
 *  严格校验在保存路径 normalizeHeredity（AC-2）。 */
export function parseHeredityField(raw) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text.startsWith("[") || !text.endsWith("]")) return null;
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed.map((item) => String(item));
  } catch {
    // 手写裸数组形态：按逗号分隔。
  }
  const inner = text.slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(",")
    .map((item) => item.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
}

/** 校验并规范化 heredity 取值（保存路径，AC-2）：
 *  - undefined = 未传（调用方据此保留旧值，见 saveAgentFile / saveAssistantFile）；
 *  - null = 清空；
 *  - 数组：逐项 trim，出现非字符串或空项 → 报错；全空数组 = 清空（返回 null）。
 *  系统级配置的保存也走这里，两边规则一致。 */
export function normalizeHeredity(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!Array.isArray(value)) {
    throw new Error("heredity 必须是短句数组，如 heredity: [约定A, 约定B]");
  }
  const out = [];
  for (const item of value) {
    if (typeof item !== "string") throw new Error("heredity 条目必须是字符串短句");
    const text = item.trim();
    if (!text) throw new Error("heredity 条目不能为空");
    out.push(text);
  }
  return out.length > 0 ? out : null;
}

// ── 自动压缩配置（票 #111 / spec #109） ─────────────────────────────────────
// frontmatter 字段（四个，均为可选；未声明 = 默认 禁用 / 90 / 80 / 30）：
//   autoCompaction: true|false   自动压缩开关（durable settings.compaction.enabled）
//   compactionThreshold: 90      压缩阈值（%）：上下文占用超过窗口的这个百分比就阻塞压缩
//   backgroundCompactionStart: 80 后台压缩起点（%）：占用到这个百分比时在后台提前压（0 或 ≥ 阈值 = 不启用后台压缩）
//   compactionKeepRatio: 30      压缩保留比例（%）：摘要后原样保留的最近上下文占**窗口**的百分比

export const DEFAULT_COMPACTION = Object.freeze({
  enabled: false,
  threshold: 90,
  backgroundStart: 80,
  keepRatio: 30,
});

/** 自动压缩百分比的**唯一**合法区间：整数 1~99（不含 0 与 100 两个端点）。
 *  保存路径（normalizeCompaction / normalizeCompactionInput）、解析路径（parseCompactionPercent）、
 *  换算层（resolveCompactionSettings）共用同一口径（票 #113 返工 F-1：两层口径必须一致，
 *  否则「存得进、读不回」：端点落盘后被解析层静默丢弃，下一次保存还会把它从文件抹掉）。
 *  端点为什么非法（没有合法的 token 换算语义）：
 *  - 0：语义退化（阈值 0 = 一有上下文就压；起点 0 = 后台压缩永不启用；保留 0 = 压完什么都不留）
 *  - 100：阈值 100 = reserveTokens 0（不留回答余量）；保留比例 100 = 压完仍留满窗口（压了等于没压）；
 *  - >100 / 负数：换算出的 token 数为负，durable 会以 RangeError 拒绝
 *  三层只在「遇到非法值怎么办」上不同（保存路径明确拒绝 / 手写文件解析宽松回落默认值 / 换算层抛 RangeError），
 *  不是「什么算合法」不同。 */
export const COMPACTION_PERCENT_RANGE = Object.freeze({ min: 1, max: 99 });

/** 解析 frontmatter 里的一个百分比字段（加载路径，宽松）：
 *  - 未声明 / 空白 → 默认值；
 *  - 合法整数 1~99（COMPACTION_PERCENT_RANGE）→ 该值；
 *  - 其它（0 / 100 / 越界 / 小数 / 非数字）→ 回落默认值（不让一个手写笔误让整个 Agent 配置失效）。
 *  注：保存路径不接受这些值（normalizeCompaction / normalizeCompactionInput 明确拒绝），
 *  所以「保存成功」与「解析读回」对同一份文件永远一致（票 #113 AC-4）。 */
function parseCompactionPercent(raw, fallback) {
  if (raw === undefined || raw === null) return fallback;
  const text = String(raw).trim();
  if (!text) return fallback;
  if (!/^[+-]?\d+$/.test(text)) return fallback;
  const value = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(value)) return fallback;
  if (value < COMPACTION_PERCENT_RANGE.min || value > COMPACTION_PERCENT_RANGE.max) return fallback;
  return value;
}

/** 解析 frontmatter 里自动压缩相关的四个字段（AC-1）。
 *  只读当前文件声明的值；「未声明时 = 禁用、阈值 90、起点 80、保留 30」的默认语义由
 *  normalizeCompaction / resolveCompactionSettings 统一补齐（未设置字段不落盘，AC-2 / AC-5）。 */
function parseCompactionFields(fm) {
  const out = {};
  if (fm.autoCompaction !== undefined) {
    const raw = String(fm.autoCompaction).trim();
    if (/^(true|1|yes|on)$/i.test(raw)) out.enabled = true;
    else if (/^(false|0|no|off)$/i.test(raw)) out.enabled = false;
    // 其它写法视为未声明（宽松加载，不阻断会话）。
  }
  if (fm.compactionThreshold !== undefined) {
    const value = parseCompactionPercent(fm.compactionThreshold, undefined);
    if (value !== undefined) out.threshold = value;
  }
  if (fm.backgroundCompactionStart !== undefined) {
    const value = parseCompactionPercent(fm.backgroundCompactionStart, undefined);
    if (value !== undefined) out.backgroundStart = value;
  }
  if (fm.compactionKeepRatio !== undefined) {
    const value = parseCompactionPercent(fm.compactionKeepRatio, undefined);
    if (value !== undefined) out.keepRatio = value;
  }
  return out;
}

const COMPACTION_PERCENT_KEYS = Object.freeze(["threshold", "backgroundStart", "keepRatio"]);

/** 把一个百分比入参转成整数（或抛错）。
 *  - number：必须是整数；
 *  - 非空字符串：只接受纯十进制整数写法（/^[+-]?\d+$/），"" / " " / "0x10" / "1e2" 一律拒绝（票 #113 F-2：
 *    Number("") === 0、Number("0x10") === 16 会把非法输入悄悄变成合法数字）；
 *  - 其它类型（布尔、对象、数组、NaN…）→ 拒绝。
 *  区间必须落在 COMPACTION_PERCENT_RANGE（1~99）：保存层与解析层/换算层同一口径。 */
function parsePercentInput(key, raw) {
  let number;
  if (typeof raw === "number") {
    number = raw;
  } else if (typeof raw === "string" && /^[+-]?\d+$/.test(raw.trim())) {
    number = Number(raw.trim());
  } else {
    number = NaN;
  }
  if (!Number.isSafeInteger(number) || number < COMPACTION_PERCENT_RANGE.min || number > COMPACTION_PERCENT_RANGE.max) {
    throw new Error(
      `compaction.${key} 必须是 ${COMPACTION_PERCENT_RANGE.min}~${COMPACTION_PERCENT_RANGE.max} 的整数（百分比），收到：${JSON.stringify(raw)}`
    );
  }
  return number;
}

/** 校验并规范化路由层（POST /api/agents、/api/assistant）提交的自动压缩配置（票 #113 AC-1）。
 *  - undefined / null = 未传（调用方据此保留文件里已有的值，AC-3 的旧客户端兼容）；
 *  - 对象 = 逐字段校验：enabled 必须是布尔；三个百分比必须是 1~99 的整数（COMPACTION_PERCENT_RANGE，
 *    与解析层/换算层同一口径；0 / 100 端点没有合法换算语义 → 拒绝并在错误正文写明合法区间 1~99）；
 *    其它键 / 非对象 → 报错；
 *  - 只返回明确给出的字段（未给出的字段不出现 → 落盘时与文件里已有的值合并，AC-3 的「改一个不影响其它」）；
 *  - 不补默认值：默认语义（禁用 / 90 / 80 / 30）由 DEFAULT_COMPACTION 与换算时补齐。 */
export function normalizeCompactionInput(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("compaction 必须是对象，如 { enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 }（或留空表示不设置）");
  }
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === "enabled") {
      if (typeof value.enabled !== "boolean") {
        throw new Error(`compaction.enabled 必须是布尔值（true / false），收到：${JSON.stringify(value.enabled)}`);
      }
      out.enabled = value.enabled;
      continue;
    }
    if (COMPACTION_PERCENT_KEYS.includes(key)) {
      const raw = value[key];
      if (raw === undefined || raw === null) continue;
      out[key] = parsePercentInput(key, raw);
      continue;
    }
    throw new Error(`compaction 不认识的字段：${key}（合法字段：enabled / threshold / backgroundStart / keepRatio）`);
  }
  return out;
}

/** 校验并规范化自动压缩配置（保存路径，AC-4 的「明确拒绝」）。
 *  - undefined / null = 未传（调用方据此保留文件里已有的值，见 saveAgentFile / saveAssistantFile）；
 *  - 对象 = 逐字段校验：enabled 必须是布尔；三个百分比必须是整数；其它键 / 非对象 → 报错；
 *  - 只返回明确给出的字段（未给出的字段不出现，也不落盘）。
 *  百分比区间 = COMPACTION_PERCENT_RANGE（整数 1~99）：与解析层（parseCompactionPercent）、
 *  换算层（resolveCompactionSettings）同一口径，端点 0 / 100 一律拒绝（票 #113 返工 F-1）。
 *  这里不补默认值：默认语义由 resolveCompactionSettings 在换算时补齐。 */
export function normalizeCompaction(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("compaction 必须是对象，如 { enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 }（或留空表示不设置）");
  }
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === "enabled") {
      if (typeof value.enabled !== "boolean") {
        throw new Error(`compaction.enabled 必须是布尔值（true / false），收到：${JSON.stringify(value.enabled)}`);
      }
      out.enabled = value.enabled;
      continue;
    }
    if (COMPACTION_PERCENT_KEYS.includes(key)) {
      const raw = value[key];
      if (raw === undefined || raw === null) continue;
      out[key] = parsePercentInput(key, raw);
      continue;
    }
    throw new Error(`compaction 不认识的字段：${key}（合法字段：enabled / threshold / backgroundStart / keepRatio）`);
  }
  return out;
}

/** 路由层 PUT 语义的合并（票 #113 AC-3）：部分更新不抹掉文件里已有的其它压缩字段。
 *  - patch 为 undefined / null → 原样返回（未传压缩字段 = 保留现有配置）；
 *  - 否则 = { ...existing, ...patch }（patch 里明确给出的字段覆盖，其它字段沿用现有值）。 */
function mergeCompactionForSave(existing, patch) {
  if (patch === undefined || patch === null) return existing ?? null;
  const base = existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
  return { ...base, ...patch };
}

/** 取 def 上的自动压缩配置（def 可以是 parseAgentDef / loadAgentDef / loadAssistant 的结果）。
 *  两种形态：`{ compaction: { enabled, threshold, backgroundStart, keepRatio } }`（解析结果），
 *  或 frontmatter 字段名直接平铺在 def 上（手写/外部调用）。
 *  - 未声明的字段（undefined / null）才用默认值；
 *  - 明确给出的非法值原样透传，由 resolveCompactionSettings 抛 RangeError（不静默回落）。 */
function compactionOf(def) {
  const source = def?.compaction && typeof def.compaction === "object" ? def.compaction : def ?? {};
  const pick = (...keys) => {
    for (const key of keys) {
      const value = source?.[key];
      if (value !== undefined && value !== null) return value;
    }
    return undefined;
  };
  const percent = (...keys) => {
    const value = pick(...keys);
    if (value !== undefined) return value;
    // 默认值键名与 frontmatter 字段名不同：按先到先得的第一把键反推。
    const name = keys[0];
    return name === "threshold" ? DEFAULT_COMPACTION.threshold
      : name === "backgroundStart" ? DEFAULT_COMPACTION.backgroundStart
      : DEFAULT_COMPACTION.keepRatio;
  };
  const enabled = pick("enabled");
  return {
    enabled: typeof enabled === "boolean" ? enabled : DEFAULT_COMPACTION.enabled,
    threshold: percent("threshold", "compactionThreshold"),
    backgroundStart: percent("backgroundStart", "backgroundCompactionStart"),
    keepRatio: percent("keepRatio", "compactionKeepRatio"),
  };
}

/** 百分比 → durable 的 CompactionPolicy（AC-3，按人类决策 A 修正符号）。
 *  W = contextWindow（该会话当前模型的窗口大小，单位 token）：
 *    reserveTokens      = round(W × (1 − 阈值%))            —— 留给回答的空档；生成阻塞在 contextWindow − reserveTokens 以上
 *    keepRecentTokens   = round(W × 保留比例%)              —— 摘要后原样保留的最近上下文，基数是窗口（不是 reserveTokens）
 *    backgroundTokens   = max(0, round(W × (1 − 起点%)) − reserveTokens)
 *                         —— 后台压缩提前量：后台起点 = blocking − backgroundTokens = 窗口×起点%；
 *                            起点 ≥ 阈值时该值 ≤ 0，按 0 处理（durable 契约：0 = 该会话禁用后台压缩）
 *  未启用（enabled=false）时返回 null：调用方据此「不覆盖会话的压缩配置」（AC-5：默认行为不变）；
 *  配置非法（百分比越界、contextWindow 非正整数）直接抛 RangeError，不静默回落。
 *  纯函数：不读文件、不碰运行时。 */
export function resolveCompactionSettings(def, contextWindow) {
  const config = compactionOf(def);
  if (!config.enabled) return null;
  if (!(Number.isSafeInteger(contextWindow) && contextWindow > 0)) {
    throw new RangeError(`contextWindow 必须是正整数（token 数），收到：${JSON.stringify(contextWindow)}`);
  }
  for (const [key, value] of [["threshold", config.threshold], ["backgroundStart", config.backgroundStart], ["keepRatio", config.keepRatio]]) {
    if (!Number.isInteger(value) || value < COMPACTION_PERCENT_RANGE.min || value > COMPACTION_PERCENT_RANGE.max) {
      throw new RangeError(`compaction.${key} 必须是 ${COMPACTION_PERCENT_RANGE.min}~${COMPACTION_PERCENT_RANGE.max} 的整数（百分比），收到：${JSON.stringify(value)}`);
    }
  }
  const reserveTokens = Math.round(contextWindow * (1 - config.threshold / 100));
  const keepRecentTokens = Math.round(contextWindow * (config.keepRatio / 100));
  const backgroundTokens = Math.max(0, Math.round(contextWindow * (1 - config.backgroundStart / 100)) - reserveTokens);
  return { enabled: true, reserveTokens, keepRecentTokens, backgroundTokens };
}

/** 模型引用（{ provider, modelId }）→ contextWindow（token 数）。
 *  引用缺失 / 格式不对 / 模型未注册 / contextWindow 非正数 → 返回 null（调用方据此不写压缩配置，不阻断会话）。 */
export function contextWindowOfModel(ref) {
  if (!ref || typeof ref !== "object") return null;
  if (!ref.provider || !ref.modelId) return null;
  let model;
  try {
    model = models.getModel(ref.provider, ref.modelId);
  } catch {
    return null;
  }
  const window = model?.contextWindow;
  return Number.isSafeInteger(window) && window > 0 ? window : null;
}

/** 会话的自动压缩配置（票 #112 接线，父 spec #109）。
 *  把 Agent 定义上的百分比配置按该会话「当前模型的 contextWindow」换算成 durable 的 CompactionPolicy，
 *  供 configure 写入 per-conversation compaction：
 *  - 定义未启用（resolveCompactionSettings 返回 null）→ 返回 null：调用方不传 compaction（configure 对
 *    undefined 不改动该字段，保持会话既有配置不变 = AC-5 的「未配置的会话不受影响」）；
 *  - 定义启用了压缩但模型窗口未知（模型未注册等）→ 也返回 null（不能换算：宁可保持现状，也不写错 token 数，
 *    更要避免 resolveCompactionSettings 的 RangeError 把会话创建/同步整体打断）；
 *  - 定义里的百分比非法（手写越界，如 threshold: 0 / 100）→ resolveCompactionSettings 抛 RangeError，原样向上抛。
 *  纯函数（除读 models 的模型目录外不碰运行时）。 */
export function compactionForModel(def, modelRef) {
  const contextWindow = contextWindowOfModel(modelRef);
  if (contextWindow === null) return null;
  return resolveCompactionSettings(def, contextWindow);
}

/** 解析 .md 的 frontmatter + 正文。frontmatter：model / tools / mcps / skills / agents / locked / spawnSession / heredity / 自动压缩四字段 */
export function parseAgentDef(md) {
  const m = md.match(/^---\r?\n([\s\S]*?)(?:\r?\n)?---(?:\r?\n)?([\s\S]*)$/);
  if (!m) return { model: null, tools: null, mcps: null, mcpTools: null, skills: null, agents: null, reports: null, spawnSession: null, heredity: null, icon: null, compaction: {}, instructions: md.trim() };
  const fm = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^(\w+):\s*(.+)$/);
    if (kv) fm[kv[1].trim()] = kv[2].trim();
  }
  const arr = (s) => {
    const a = s?.match(/\[([^\]]*)\]/);
    return a ? a[1].split(",").map((x) => x.trim()).filter(Boolean) : null;
  };
  return { model: fm.model || null, tools: arr(fm.tools), mcps: arr(fm.mcps), mcpTools: arr(fm.mcpTools), skills: arr(fm.skills), agents: arr(fm.agents), reports: arr(fm.reports), spawnSession: fm.spawnSession || null, heredity: parseHeredityField(fm.heredity), locked: /^true$/i.test(fm.locked ?? ""), icon: fm.icon || null, compaction: parseCompactionFields(fm), instructions: m[2].trim() };
}

/** 序列化回 .md（保存到文件）
 * icon 是纯展示用的 emoji，放在 frontmatter 首行便于人工阅读与修改。 */
export function serializeAgentDef({ model: m, tools, mcps, mcpTools, skills, agents, reports, locked, icon, spawnSession, heredity, compaction, instructions }) {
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
  // 强制子会话模式（票 #61）：未设置不落盘（= 不强制）。
  if (spawnSession) fm.push(`spawnSession: ${spawnSession}`);
  if (locked) fm.push(`locked: true`);
  const body = (instructions ?? "").trim();
  return fm.length ? `---\n${fm.join("\n")}\n---\n\n${body}\n` : `${body}\n`;
}

/** agent 定义路径候选：项目优先、全局兜底。
 *  元项目（meta）复用完全相同的嵌套规则（票 #13）：定义在 META_AGENTS_DIR 下。
 *  含路径分隔符的路径（嵌套）只查项目/元项目目录 —— 全局库是平铺的，不会有嵌套定义。 */
function agentDefCandidates(projectName, agentPath) {
  const list = [];
  const nested = String(agentPath).includes("/");
  if (projectName) {
    const scope = projectName === META_PROJECT ? "meta" : "project";
    list.push(agentFilePath(projectName, agentPath, scope));
  }
  if (!nested) list.push(agentFilePath(projectName, agentPath, "global"));
  return list;
}

/** 读 agent 定义（项目优先 → 全局兜底）。找不到返回 null。
 *  路径规范化与写入路径完全一致（都走 agentFilePath）。 */
export async function loadAgentDef(projectName, agentPath) {
  const canonical = canonicalAgentPath(agentPath);
  for (const p of agentDefCandidates(projectName, canonical)) {
    try {
      return {
        name: canonical.split("/").pop(),
        path: canonical,
        source: p,
        scope: p.startsWith(GLOBAL_AGENTS_DIR) ? "global" : "project",
        ...parseAgentDef(await readFile(p, "utf-8")),
      };
    } catch {
      /* try next */
    }
  }
  return null;
}

async function listAgentsInDir(dir, scope, projectName) {
  const names = [];
  try {
    for (const f of await readdir(dir)) if (f.endsWith(".md")) names.push(f.replace(/\.md$/, ""));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const source = join(dir, `${name}.md`);
    const def = parseAgentDef(await readFile(source, "utf-8"));
    out.push({
      name,
      source,
      scope,
      model: def.model ?? null,
      tools: def.tools ?? null,
      mcps: def.mcps ?? null,
      mcpTools: def.mcpTools ?? null,
      skills: def.skills ?? null,
      reports: def.reports ?? null,
      spawnSession: def.spawnSession ?? null,
      heredity: def.heredity ?? null,
      compaction: def.compaction ?? {},
      locked: !!def.locked,
      icon: def.icon ?? null,
      instructions: def.instructions ?? "",
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** 全局 Agent 模板库；不会自动出现在任何项目中。 */
export async function listGlobalAgents() {
  return listAgentsInDir(GLOBAL_AGENTS_DIR, "global", null);
}

// ── 层级树（目录结构 = 层级的唯一事实来源，见 ADR-0001） ────────────────────
//
// 布局：<agents>/<name>.md 是助理的直属 Agent；<agents>/<name>/<child>.md 是
// <name> 的直属 Agent；依此类推。目录名 = 上级 Agent 的路径末段。
//
// 身份 = 相对路径（path）：根层 path 就是名字，嵌套 path 是 "上级/自己"。
// 同名不同路径是两个不同的 Agent，互不覆盖。
//
// 目录扫描只认真实目录（readdir 的 dirent 对符号链接给 isSymbolicLink 而不是
// isDirectory），所以符号链接目录不会被跟进 —— 层级边界不能被链接绕过。

/** 路径段数 = 深度；根层直属 Agent 深度为 1。 */
function depthOfPath(path) {
  return path.split("/").length;
}

/**
 * 递归扫描 Agent 目录，返回带层级信息的节点（扁平数组，按路径排序）。
 *
 * parentPath = null 表示是助理的直属 Agent。子目录 X 里的定义属于 Agent X，
 * 但 X 自己可能没有对应的 .md（上级被删）—— 此时它的直属 Agent 标记
 * parentMissing，界面据此提示"上级已失效"而不是静默当作项目根。
 */
async function readAgentTree(dir, scope, parentPath = null) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const nodes = [];
  const childDirs = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isFile() && entry.name.endsWith(".md")) {
      const name = entry.name.replace(/\.md$/, "");
      const source = join(dir, entry.name);
      let def;
      try {
        def = parseAgentDef(await readFile(source, "utf-8"));
      } catch {
        continue;
      }
      const path = parentPath ? `${parentPath}/${name}` : name;
      nodes.push({
        name,
        path,
        parentPath,
        depth: depthOfPath(path),
        parentMissing: false,
        children: [],
        source,
        scope,
        model: def.model ?? null,
        tools: def.tools ?? null,
        mcps: def.mcps ?? null,
        mcpTools: def.mcpTools ?? null,
        skills: def.skills ?? null,
        reports: def.reports ?? null,
        spawnSession: def.spawnSession ?? null,
        heredity: def.heredity ?? null,
        compaction: def.compaction ?? {},
        locked: !!def.locked,
        icon: def.icon ?? null,
        instructions: def.instructions ?? "",
      });
    } else if (entry.isDirectory()) {
      childDirs.push(entry.name);
    }
  }
  for (const dirName of childDirs.sort()) {
    const childParentPath = parentPath ? `${parentPath}/${dirName}` : dirName;
    const children = await readAgentTree(join(dir, dirName), scope, childParentPath);
    // 上级 Agent 的定义文件不在了 → 它的直属 Agent 是孤儿。
    const parentExists = nodes.some((node) => node.path === childParentPath);
    for (const child of children) {
      if (!parentExists) child.parentMissing = true;
    }
    nodes.push(...children);
  }
  return nodes.sort((a, b) => a.path.localeCompare(b.path));
}

/** 把扁平节点补上 children（直属 Agent 的 path 列表）。 */
function withChildren(nodes) {
  const known = new Set(nodes.map((node) => node.path));
  const globalPaths = new Set(nodes.filter((node) => node.scope === "global").map((node) => node.path));
  for (const node of nodes) {
    if (node.scope === "global") {
      // 全局库保持扁平（ADR-0002）：全局 Agent 永远没有直属 Agent，
      // 也不抳项目里同名的孤儿目录。
      node.children = [];
      node.parentMissing = false;
      continue;
    }
    node.children = nodes
      .filter((other) => other.parentPath === node.path)
      .map((other) => other.path)
      .sort();
    node.parentMissing = node.parentPath !== null
      && (!known.has(node.parentPath) || globalPaths.has(node.parentPath));
  }
  return nodes;
}

/**
 * Agent 列表接口返回整棵树（含嵌套）；每个条目带 path / parentPath / depth / children。
 *
 * 全局 Agent 库保持扁平（ADR-0002）：被启用的全局 Agent 表现为助理的直属 Agent，
 * 但自身没有直属 Agent。
 */
export async function listAgentTree(projectName) {
  if (projectName === META_PROJECT) {
    return withChildren(await readAgentTree(META_AGENTS_DIR, "meta"));
  }
  const projectNodes = await readAgentTree(
    join(PROJECTS_DIR, projectName, ".pi", "agents"),
    "project",
  );
  const assistant = await loadAssistant(projectName);
  const enabledGlobals = new Set(assistant.agents ?? []);
  // 全局 Agent 表现为助理的直属 Agent → 只有根层同名才算冲突；
  // 嵌套里的同名 Agent 路径不同，是另一个 Agent。
  const rootNames = new Set(projectNodes.filter((node) => node.parentPath === null).map((node) => node.name));
  // 同名时项目定义优先，且明确标记被遮蔽的全局 Agent 启用项。
  for (const node of projectNodes) {
    if (node.parentPath === null && enabledGlobals.has(node.name)) node.shadowsGlobal = true;
  }
  const globalNodes = (await listGlobalAgents())
    .filter((agent) => enabledGlobals.has(agent.name) && !rootNames.has(agent.name))
    .map((agent) => ({
      ...agent,
      path: agent.name,
      parentPath: null,
      depth: 1,
      parentMissing: false,
      children: [],
    }));
  return withChildren([...projectNodes, ...globalNodes]);
}

/** 元项目助理的强制工具：平台管理员要读项目源码、写项目配置、跑脚本、调后端 API。
 *  这四个**不可关闭**：
 *   - 文件 chmod 444 只防误改，宿主机仍可改写；
 *   - UI 与 API 都不允许改写元项目助理；
 *   - 所以运行时再强制合并一次，文件被清空 / 改坏也补得回来。
 *  放这里而不是只写在 seed 里，是为了保证「不可关闭」是运行时语义，不是文件约定。 */
export const META_ASSISTANT_REQUIRED_TOOLS = ["read", "write", "edit", "bash"];

/**
 * 助理的直属 Agent = 项目根层定义 + 助理显式启用的全局 Agent。
 * 派发只认这一层（嵌套 Agent 由它自己的上级去派），所以运行时解析走这里。
 * 元项目：返回它自己目录下的根层定义（业务项目不会调用元项目助理，无需"授权"概念）。
 */
export async function listDirectAgents(projectName) {
  const tree = await listAgentTree(projectName);
  return tree
    .filter((node) => node.parentPath === null)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 助理当前可派发的 Agent 集合（= 直属 Agent）。
 * 保留旧名 listAgents：调用方（助理提示词、技能引用、定时任务角色）关心的都是
 * "助理能派发谁"，而不是整棵树。
 */
export async function listAgents(projectName) {
  return await listDirectAgents(projectName);
}

/** 助理配置页所需的完整目录，区分项目内置与全局可选项。
 *  业务项目查不到 meta agent；元项目只看到自己的直属 Agent。
 *  project 只含项目内定义（scope=project/meta）：启用的全局 agent 在 global 侧单列。 */
export async function listAgentCatalog(projectName) {
  if (projectName === META_PROJECT) {
    return { project: await listAgentTree(META_PROJECT), global: [] };
  }
  const tree = await listAgentTree(projectName);
  return {
    project: tree.filter((node) => node.scope === "project"),
    global: await listGlobalAgents(),
  };
}

/** 后端派发时再次检查授权，避免仅靠前端隐藏全局 Agent。
 * 业务项目永远不能加载 meta 目录下的 agent；元项目只能加载自己目录下的直属 Agent。 */
/**
 * 后端派发时再次检查授权，避免仅靠前端隐藏全局 Agent。
 * 业务项目永远不能加载 meta 目录下的 agent；元项目只能加载自己目录下的 Agent。
 *
 * 入参是**路径**（根层就是名字）。只允许助理的直属 Agent —— 嵌套 Agent
 * 由它自己的上级去派（跨层派发由 assertDirectChild 拒绝）。
 */
export async function loadEnabledAgentDef(projectName, agentPath) {
  const canonical = canonicalAgentPath(agentPath);
  const tree = await listAgentTree(projectName);
  const node = tree.find((item) => item.path === canonical);
  if (!node) return null;
  // 元项目与业务项目统一：可直接作为会话/定时任务角色的只有助理直属 Agent。
  if (node.parentPath !== null) return null;
  if (projectName !== META_PROJECT && node.scope === "global") {
    const assistant = await loadAssistant(projectName);
    if (!(assistant.agents ?? []).includes(node.name)) return null;
  }
  return node;
}

/** 按会话的层级身份（ConversationMeta）加载这个会话所属 Agent 的定义。
 *  助理（无 agentPath / actorType 不是 agent）返回 null。
 *  嵌套 Agent 按 path 查，根层全局 Agent 仍需助理显式启用。 */
export async function loadActorAgentDef(projectName, meta) {
  if (!meta) return null;
  const path = meta.agentPath ?? (meta.actorType === "agent" ? meta.actorName : null);
  if (!path) return null;
  let canonical;
  try {
    canonical = canonicalAgentPath(path);
  } catch {
    return null;
  }
  const tree = await listAgentTree(projectName);
  const node = tree.find((item) => item.path === canonical);
  if (!node || node.parentMissing) return null;
  if (projectName !== META_PROJECT && node.scope === "global") {
    const assistant = await loadAssistant(projectName);
    if (!(assistant.agents ?? []).includes(node.name)) return null;
  }
  return node;
}

/** 解析某 Agent 的直属 Agent 定义（给派发用）。
 *  parentPath = null 表示助理：直属 Agent = 根层（全局 Agent 需已启用）。
 *  嵌套层只认项目/元项目内的真实定义，且上级必须存在（无孤儿）。 */
export async function loadDirectChildDef(projectName, parentPath, name) {
  let childPath;
  try {
    let parent = null;
    if (parentPath) parent = canonicalAgentPath(parentPath);
    const candidate = parent ? `${parent}/${String(name).trim()}` : name;
    const directName = assertDirectChild(parent, candidate);
    childPath = parent ? `${parent}/${directName}` : directName;
  } catch {
    return null;
  }
  const tree = await listAgentTree(projectName);
  const node = tree.find((item) => item.path === childPath);
  if (!node) return null;
  if (node.parentMissing) return null;
  if (parentPath === null) {
    if (projectName !== META_PROJECT && node.scope === "global") {
      const assistant = await loadAssistant(projectName);
      if (!(assistant.agents ?? []).includes(node.name)) return null;
    }
    return node;
  }
  // 嵌套层：全局库扁平，不会有嵌套定义。
  return node.scope === "global" ? null : node;
}

/** 某个 Agent 会话应该装配的工具。
 *  角色自身声明的工具 + 有直属 Agent 时系统注入 subagent（否则它无法派发）。
 *  派发工具是系统按层级装配的，不从角色配置里读（写进配置也会被忽略）。 */
export async function resolveSessionToolsForAgent(projectName, agentPath, def = null) {
  const resolved = def ?? await loadAgentDef(projectName, agentPath);
  if (!resolved) return [];
  const declared = resolveAgentTools(resolved.tools, resolved.mcps, resolved.mcpTools, { role: "agent" })
    .filter((tool) => tool.name !== "subagent");
  // 全局 Agent 永远没有直属 Agent，不获得派发工具（ADR-0002）。
  if (resolved.scope === "global") return declared;
  const tree = await listAgentTree(projectName);
  const path = resolved.path ?? canonicalAgentPath(agentPath);
  const hasChildren = tree.some((node) => node.parentPath === path);
  if (!hasChildren) return declared;
  const subagentTool = extensionToolByName.get("subagent")?.tool;
  return subagentTool ? dedupeTools([...declared, subagentTool]) : declared;
}

/** 助理在「配置文件根本不存在」时的默认工具集。
 *  注意与「字段缺失」区分：字段缺失是显式行为（人删掉了，就是没有），
 *  文件不存在是从未配置过 —— 新建项目不该一上来就是个哑巴助理。 */
const DEFAULT_ASSISTANT_TOOLS = ["read", "write", "edit", "bash"];

/** 读助理定义。元项目读 <META_DIR>/assistant.md；业务项目读 .pi/assistant.md。 */
export async function loadAssistant(projectName) {
  const p = projectName === META_PROJECT
    ? join(META_DIR, "assistant.md")
    : join(PROJECTS_DIR, projectName, ".pi", "assistant.md");
  try {
    const def = parseAgentDef(await readFile(p, "utf-8"));
    return {
      model: def.model,
      // 元项目助理：强制工具不可关闭（见 META_ASSISTANT_REQUIRED_TOOLS）。
      tools: projectName === META_PROJECT
        ? [...new Set([...META_ASSISTANT_REQUIRED_TOOLS, ...(def.tools ?? [])])]
        : def.tools,
      mcps: def.mcps,
      mcpTools: def.mcpTools ?? null,
      skills: def.skills ?? null,
      agents: def.agents ?? [],
      reports: def.reports ?? null,
      spawnSession: def.spawnSession ?? null,
      heredity: def.heredity ?? null,
      compaction: def.compaction ?? {},
      icon: def.icon ?? null,
      instructions: def.instructions,
    };
  } catch {
    // 文件不存在（而非字段缺失）：给默认内置工具，保证助理至少能读写文件。
    return {
      model: null,
      tools: projectName === META_PROJECT
        ? [...new Set([...META_ASSISTANT_REQUIRED_TOOLS, ...DEFAULT_ASSISTANT_TOOLS])]
        : [...DEFAULT_ASSISTANT_TOOLS],
      mcps: null,
      mcpTools: null,
      skills: null,
      agents: [],
      reports: null,
      spawnSession: null,
      heredity: null,
      compaction: {},
      icon: null,
      instructions: "",
    };
  }
}

/** 票 #85（AC-6/AC-7）：强制子会话模式的注入行文案（助理 instructions 与 agent-hierarchy 注入段共用）。
 *  只认 reuse / new；其它值（手写文件的非法值等）视为未配置，返回 null（该行不出现）。 */
export function describeForcedSpawnSession(mode) {
  if (mode !== "reuse" && mode !== "new") return null;
  return mode === "reuse"
    ? "强制子会话模式（spawnSession=reuse）：只约束 subagent 工具的 spawn——每次 spawn 都必须带 conversation=<id> 指明复用哪一场会话（须为该 Agent 名下的既有会话）；不约束 send / stop / status。"
    : "强制子会话模式（spawnSession=new）：只约束 subagent 工具的 spawn——每次 spawn 都新建独立会话；不约束 send / stop / status。";
}

/** 拼出主会话（助理）的 instructions：用户 prompt + 可派发直属 Agent 清单（用真实定义）
 *  + 强制子会话模式行（票 #85 AC-6）+ 遗传提示词链（系统 → 助理自己，票 #89 AC-5）。 */
export async function assistantInstructions(projectName, assistant, agents) {
  const isMeta = projectName === META_PROJECT;
  const parts = [
    assistant.instructions?.trim() ||
      (isMeta
        ? `你是 pi-box 元项目助理。管理所有业务项目、Agent、调度与配置；不允许修改业务项目会话，只能读写它们的文件。`
        : `你是项目「${projectName}」的助理。理解客户意图，必要时用 subagent 工具把任务派发给合适的直属 Agent，并汇总结果。`),
  ];
  // agents 传的是直属 Agent 集合（listDirectAgents）；名字即派发时的目标名。
  const available = agents.map((a) => a.name);
  if (available.length > 0) {
    const lines = available.map((n) => {
      const a = agents.find((x) => x.name === n);
      const lock = a?.locked ? " 🔒(不可删)" : "";
      return `- ${n}${lock}：${(a?.instructions || "（无描述）").replace(/\n/g, " ").slice(0, 80)}`;
    });
    parts.push(`\n你可派发的直属 Agent：\n${lines.join("\n")}\n用 subagent 工具（spawn/send/stop/status）管理它们。`);
  } else if (isMeta) {
    parts.push(`\n当前还没有元项目私有 Agent。可在 /home/agent/.pi/agent/meta/agents/ 下添加定义。`);
  } else {
    parts.push(`\n当前项目还没有可派发的直属 Agent。可在 .pi/agents/ 下添加定义。`);
  }
  // 票 #85（AC-6）：助理自己的强制子会话模式也注入上下文（未配置时该行不出现）。
  const forcedLine = describeForcedSpawnSession(assistant?.spawnSession);
  if (forcedLine) parts.push(`\n${forcedLine}`);
  // 遗传提示词（票 #89）：助理会话的链 = 系统 → 助理自己；全空时不渲染该段。
  const heredityText = renderAgentHeredityPrompt(
    await buildHeredityChain({ projectName, agentPath: null, assistant }),
  );
  if (heredityText) parts.push(`\n${heredityText}`);
  return parts.join("\n");
}

/** 校验模型引用格式：只接受精确的 `provider/modelId`，不支持只写 modelId 的简写。
 * 空值 / null / undefined 返回 null，表示跟随全局默认模型。 */
export function validateModelRef(ref) {
  if (ref === undefined || ref === null) return null;
  const raw = String(ref).trim();
  if (!raw) return null;
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1) {
    throw new Error(`模型必须写成 provider/modelId（不支持简写）：${raw}`);
  }
  return raw;
}

/** 解析 agent 定义里的 model 字段，跟当前全局 model 派生实际配置。
 * 只支持精确写法：
 *   model: openai/gpt-4o     （provider/modelId；modelId 自身可含 /）
 * 简写、格式错误或解析不到可用模型，一律回退到全局 model。 */
export function resolveAgentModel(defModel) {
  const fallback = currentModel;
  if (!defModel) return fallback;
  const raw = String(defModel).trim();
  if (!raw) return fallback;
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1) return fallback;
  const provider = raw.slice(0, slash);
  const modelId = raw.slice(slash + 1);
  return resolveModelRef(provider, modelId) ?? fallback;
}

/** 从 AssistantMessage 提取纯文本（给 Reporter 用） */
export function answerText(message) {
  if (!message?.content) return "";
  return message.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
}

/** 扫描项目列表（PROJECTS_DIR 直接子目录，排除 . 开头的隐藏目录 + 元项目 meta 始终在内） */
export async function listProjects() {
  const projects = new Set();
  try {
    const entries = await readdir(PROJECTS_DIR, { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".")) projects.add(e.name);
    }
  } catch {
    /* PROJECTS_DIR 还不存在时也允许 */
  }
  // 元项目独立于 PROJECTS_DIR：当 META_DIR 存在时把 "meta" 加入项目列表
  try {
    const metaStat = await stat(META_DIR).catch(() => null);
    if (metaStat?.isDirectory()) projects.add(META_PROJECT);
  } catch {
    /* ignore */
  }
  return [...projects].sort((a, b) => {
    if (a === META_PROJECT) return -1;
    if (b === META_PROJECT) return 1;
    return a.localeCompare(b);
  });
}

/** agent 根目录（某个 scope 下所有 Agent 定义所在目录）。 */
export function agentRootDir(projectName, scope) {
  if (scope === "meta") return META_AGENTS_DIR;
  if (scope === "global") return GLOBAL_AGENTS_DIR;
  return join(PROJECTS_DIR, projectName, ".pi", "agents");
}

/**
 * agent 定义文件路径（按 scope）—— **路径解析的唯一实现**。
 *
 * 身份 = 路径：项目内用相对路径（如 "research/web"），落在
 * <project>/.pi/agents/research/web.md。全局库与元项目同规则。
 *
 * 路径规范化统一走 agent-paths.mjs：拒绝 ..、绝对路径、空段、非法字符。
 * 读定义、写定义、派发查找三条路径都调这里 → 答案必然一致。
 */
export function agentFilePath(projectName, agentPath, scope) {
  const segments = normalizeAgentPath(agentPath);
  // 全局 Agent 库保持扁平（ADR-0002）：不参与嵌套。
  if (scope === "global" && segments.length > 1) {
    throw new AgentPathError(`全局 Agent 库保持扁平，不支持嵌套路径：${segments.join("/")}`);
  }
  const file = `${segments.pop()}.md`;
  return join(agentRootDir(projectName, scope), ...segments, file);
}

/**
 * 解析后的真实路径必须落在 agent 根目录内（防符号链接逃逸）。
 *
 * 为什么需要：目录树是层级边界；一个指向外部的符号链接会让"层级"变成谎言
 * —— 模型能通过派发读到根目录之外的文件。检查的是 realpath（解引用后），
 * 不是字面路径。
 *
 * 文件不存在时 realpath 会失败 → 退回到字面路径的规范化检查
 * （新建文件走这条路）。
 */
export async function assertWithinAgentRoot(rootDir, filePath) {
  const root = await realpath(rootDir).catch(() => resolve(rootDir));
  let target;
  try {
    target = await realpath(filePath);
  } catch {
    // 还不存在：检查将要创建的父目录（最近的已存在祖先）。
    let dir = dirname(filePath);
    for (;;) {
      try {
        target = await realpath(dir);
        break;
      } catch {
        const parent = dirname(dir);
        if (parent === dir) {
          target = resolve(dir);
          break;
        }
        dir = parent;
      }
    }
  }
  const normalizedRoot = root.endsWith(sep) ? root : root + sep;
  if (target !== root && !target.startsWith(normalizedRoot)) {
    throw new AgentPathError(
      `Agent 路径越出了 Agent 根目录（可能是符号链接指向外部）：${filePath}`,
    );
  }
  return target;
}

/** 保存 agent 定义到文件。agentPath 是相对路径（如 "research/web"）；未传时用 name。
 *  未传 icon / reports / mcpTools / spawnSession / heredity 时保留文件里已有的值，避免在编辑器里改配置时把它们冲掉。 */
export async function saveAgentFile(projectName, name, scope, def, agentPath = null) {
  const file = agentFilePath(projectName, agentPath ?? name, scope);
  // 先建目录（根目录本身可能还不存在），再确认落点仍在 agent 根目录内
  // （防符号链接把写操作引到外部）。
  await mkdir(dirname(file), { recursive: true });
  await assertWithinAgentRoot(agentRootDir(projectName, scope), file);
  let icon = def.icon;
  let reports = def.reports;
  let mcpTools = def.mcpTools;
  // spawnSession 先过校验（非法值当场报错，说明合法取值）；heredity 同理（非数组/空项报错）；
  // compaction（票 #111）同理：百分比越界/类型不对当场报错，未传则保留文件里已有的值。
  let spawnSession = normalizeSpawnSession(def.spawnSession);
  let heredity = normalizeHeredity(def.heredity);
  // compaction 部分更新合并（票 #113 AC-3）：
  //   未传（undefined） → 保留文件里已有的压缩字段；
  //   只给部分字段     → 与文件里已有的压缩字段合并（改一个不影响其它）；
  //   显式 null        → 清空压缩配置（回到默认值）。
  const incomingCompaction = normalizeCompaction(def.compaction);
  const compactionNeedsExisting = incomingCompaction === undefined
    || (typeof incomingCompaction === "object" && incomingCompaction !== null);
  let compaction;
  if (icon === undefined || reports === undefined || mcpTools === undefined || spawnSession === undefined || heredity === undefined || compactionNeedsExisting) {
    const existing = await readFile(file, "utf-8")
      .then((md) => parseAgentDef(md))
      .catch(() => null);
    if (icon === undefined) icon = existing?.icon ?? null;
    if (reports === undefined) reports = existing?.reports ?? null;
    if (mcpTools === undefined) mcpTools = existing?.mcpTools ?? null;
    if (spawnSession === undefined) spawnSession = existing?.spawnSession ?? null;
    if (heredity === undefined) heredity = existing?.heredity ?? null;
    compaction = compactionNeedsExisting ? mergeCompactionForSave(existing?.compaction ?? null, incomingCompaction) : incomingCompaction;
  } else {
    compaction = incomingCompaction;
  }
  await writeFile(file, serializeAgentDef({ ...def, icon, reports, mcpTools, spawnSession, heredity, compaction }), "utf-8");
  return file;
}

/**
 * 保存 Agent 定义：可选地先做子树迁移与引用迁移，任何一步失败都回滚定义文件、下级目录、
 * 会话引用与旧内容，避免半提交。
 *
 * 回滚未完成时不再只打日志：抛出同时包含原始错误与回滚错误的错误，接口层可观测。
 */
export async function saveAgentWithRollback(projectName, {
  name,
  scope,
  fields,
  agentPath = null,
  oldName = null,
  oldPath = null,
  migrateReferences = null,
  sync = null,
  // 底层 rename 的可替换实现（默认 fs.rename）。子树迁移是多步操作，测试需要
  // 精确制造「文件已搬走、目录迁移失败」而不改磁盘语义；通过参数注入，不引入模块级可变状态。
  rename: renameFn = rename,
}) {
  const fromPath = oldPath ?? (oldName && oldName !== name ? oldName : null);
  const toPath = agentPath ?? (oldName && oldName !== name ? name : null);
  const targetPath = agentPath ?? name;
  const migration = fromPath && toPath && fromPath !== toPath ? { from: fromPath, to: toPath } : null;
  // 副作用阶段开始前备份旧定义内容：任一落盘/迁移/同步失败时恢复磁盘与会话引用。
  const originalFile = agentFilePath(projectName, migration ? migration.from : targetPath, scope);
  const backup = await readFile(originalFile, "utf-8").catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  // 只有迁移实际成功、或落盘阶段已开始，才需要/能够回滚对应副作用；
  // 不能靠「目标路径是否存在」推断，因为目标位置可能是迁移前就已有的无关文件。
  let migrationApplied = false;
  let saveAttempted = false;
  try {
    if (migration) {
      await renameAgentSubtree(projectName, migration.from, migration.to, scope, { rename: renameFn });
      migrationApplied = true;
      if (migrateReferences) await migrateReferences(migration.from, migration.to);
    }
    saveAttempted = true;
    const file = await saveAgentFile(projectName, name, scope, fields, agentPath);
    if (sync) await sync({ agentName: agentPath ?? name });
    return file;
  } catch (error) {
    let rollbackFailure = null;
    try {
      if (migrationApplied) {
        await renameAgentSubtree(projectName, migration.to, migration.from, scope, { rename: renameFn });
        if (migrateReferences) await migrateReferences(migration.to, migration.from);
      }
      if (saveAttempted) {
        if (backup !== null) {
          await writeFile(originalFile, backup, "utf-8");
        } else {
          await unlink(agentFilePath(projectName, targetPath, scope)).catch((unlinkError) => {
            if (unlinkError?.code !== "ENOENT") throw unlinkError;
          });
        }
      }
    } catch (rollbackError) {
      console.error(`[agents] 保存失败且回滚未完成 ${projectName}/${targetPath}: ${rollbackError.message}`);
      rollbackFailure = rollbackError;
    }
    if (rollbackFailure) {
      throw new Error(`保存失败且回滚未完成：${error.message}（回滚错误：${rollbackFailure.message}）`, { cause: error });
    }
    throw error;
  }
}

/** 路径是否存在（文件或目录）。 */
async function pathExists(target) {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

/** 全局 Agent 改名后，迁移各项目助理里的授权引用。 */
async function migrateGlobalAgentReferences(oldName, newName) {
  for (const project of await listProjects()) {
    if (project === META_PROJECT) continue;
    const assistant = await loadAssistant(project);
    if (!(assistant.agents ?? []).includes(oldName)) continue;
    const agents = assistant.agents.map((name) => name === oldName ? newName : name);
    await saveAssistantFile(project, { ...assistant, agents: [...new Set(agents)] });
  }
}

/** 重命名 / 移动一个 Agent：定义文件与整个下级目录一起搬家（层级关系不变，票 #11）。
 *  目标位置已存在（文件或下级目录）→ 拒绝，不覆盖别人的配置。
 *  不能移到自己或自己的后代之下（会造环）。全局库保持扁平，同时迁移各项目助理引用。 */
export async function renameAgentSubtree(projectName, oldPath, newPath, scope, { rename: renameFn = rename } = {}) {
  const oldCanonical = canonicalAgentPath(oldPath);
  const newCanonical = canonicalAgentPath(newPath);
  if (oldCanonical === newCanonical) return agentFilePath(projectName, newCanonical, scope);
  if (newCanonical.startsWith(`${oldCanonical}/`)) {
    throw new Error(`不能把 Agent 移到自己或自己的后代之下：${oldCanonical} → ${newCanonical}`);
  }
  const rootDir = agentRootDir(projectName, scope);
  const oldFile = agentFilePath(projectName, oldCanonical, scope);
  const newFile = agentFilePath(projectName, newCanonical, scope);
  await assertWithinAgentRoot(rootDir, oldFile);
  await assertWithinAgentRoot(rootDir, newFile);
  if (await pathExists(newFile)) throw new Error(`目标位置已存在 Agent “${newCanonical}”`);
  const newChildDir = newFile.replace(/\.md$/, "");
  if (await pathExists(newChildDir)) throw new Error(`目标位置已存在 Agent 目录 “${newCanonical}”`);
  const oldChildDir = oldFile.replace(/\.md$/, "");
  let hasChildDir = false;
  try {
    hasChildDir = (await stat(oldChildDir)).isDirectory();
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (hasChildDir) await assertWithinAgentRoot(rootDir, newChildDir);
  await mkdir(dirname(newFile), { recursive: true });
  let fileMoved = false;
  let dirMoved = false;
  try {
    await renameFn(oldFile, newFile);
    fileMoved = true;
    if (hasChildDir) {
      await renameFn(oldChildDir, newChildDir);
      dirMoved = true;
    }
    if (scope === "global") await migrateGlobalAgentReferences(oldCanonical, newCanonical);
  } catch (error) {
    // 迁移自身分多步（定义文件 → 下级目录 → 全局授权引用）；任一步失败立即逆序回滚，
    // 避免留下「文件已搬、目录还在原地」的半提交状态。
    try {
      if (scope === "global") await migrateGlobalAgentReferences(newCanonical, oldCanonical);
      if (dirMoved) await renameFn(newChildDir, oldChildDir);
      if (fileMoved) await renameFn(newFile, oldFile);
    } catch (rollbackError) {
      console.error(`[agents] Agent 迁移失败且回滚未完成 ${projectName || scope}/${oldCanonical} → ${newCanonical}: ${rollbackError.message}`);
      throw new Error(`Agent 迁移失败且回滚未完成：${error.message}（回滚错误：${rollbackError.message}）`, { cause: error });
    }
    throw error;
  }
  return newFile;
}

/** 删除前的只读影响面：目标本体 + 它的整棵子树（不修改任何文件）。
 *  locked 列出子树（含目标自身）里被锁定的节点，上层据此拒绝整次删除。 */
export async function planAgentDeletion(projectName, agentPath, scope) {
  const canonical = canonicalAgentPath(agentPath);
  const targets = [];
  if (scope === "project") {
    const tree = await listAgentTree(projectName);
    for (const node of tree) {
      if (node.path === canonical || node.path.startsWith(`${canonical}/`)) {
        targets.push({ path: node.path, name: node.name, depth: node.depth, locked: !!node.locked });
      }
    }
  }
  if (targets.length === 0) {
    // 全局/元项目库是扁平的；或项目树里没有（例如定义文件已被移走）→ 只看目标自身。
    const file = agentFilePath(projectName, canonical, scope);
    await assertWithinAgentRoot(agentRootDir(projectName, scope), file);
    try {
      const def = parseAgentDef(await readFile(file, "utf-8"));
      targets.push({
        path: canonical,
        name: canonical.split("/").pop(),
        depth: canonical.split("/").length,
        locked: !!def.locked,
      });
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  targets.sort((a, b) => a.path.localeCompare(b.path));
  return { path: canonical, targets, locked: targets.filter((t) => t.locked).map((t) => t.path) };
}

/** 递归删除 Agent 及其整棵子树（先确认无 locked 后代）。
 *  磁盘上不留孤儿目录；符号链接跑出根目录会被 assertWithinAgentRoot 拒绝。 */
export async function deleteAgentSubtree(projectName, agentPath, scope) {
  const canonical = canonicalAgentPath(agentPath);
  const plan = await planAgentDeletion(projectName, canonical, scope);
  if (plan.locked.length > 0) {
    throw new Error(`删除被拒绝：子树中存在被锁定的 Agent（locked=true）：${plan.locked.join("、")}。可通过 tools:[] 软停用。`);
  }
  const rootDir = agentRootDir(projectName, scope);
  const file = agentFilePath(projectName, canonical, scope);
  await assertWithinAgentRoot(rootDir, file);
  try {
    await unlink(file);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const childDir = file.replace(/\.md$/, "");
  await assertWithinAgentRoot(rootDir, childDir);
  await rm(childDir, { recursive: true, force: true });
  return plan.targets.map((t) => t.path);
}

/** 删除 agent 定义文件。locked=true 拒绝。
 *  agentPath 给出时按路径定位（嵌套 Agent 的身份是路径）。
 *  只删单个定义文件；带后代的递归删除走 deleteAgentSubtree（票 #10）。 */
export async function deleteAgentFile(projectName, name, scope, agentPath = null) {
  const file = agentFilePath(projectName, agentPath ?? name, scope);
  // 删除同样要确认落点在 agent 根目录内（防符号链接把删除引到外部）。
  await assertWithinAgentRoot(agentRootDir(projectName, scope), file);
  let current;
  try {
    current = parseAgentDef(await readFile(file, "utf-8"));
  } catch (error) {
    if (error?.code === "ENOENT") return; // 不存在也算成功
    throw error;
  }
  if (current.locked) throw new Error(`Agent “${name}” 已锁定（locked=true），不可删除。可通过 tools:[] 软停用。`);
  try {
    await unlink(file);
  } catch {
    /* 不存在也算成功 */
  }
}

/** 保存助理定义到 .pi/assistant.md。
 * 元项目：只允许首启 force 写入；后续通过 API 改写会被拒（文件 chmod 444 + UI 隐藏）。 */
export async function saveAssistantFile(projectName, def, { force = false } = {}) {
  if (projectName === META_PROJECT && !force) {
    throw new Error(`元项目助理文件受保护，不能通过 API 改写。请在宿主机直接编辑 ${META_DIR}/assistant.md。`);
  }
  const file = projectName === META_PROJECT
    ? join(META_DIR, "assistant.md")
    : join(PROJECTS_DIR, projectName, ".pi", "assistant.md");
  // 未传 icon / reports / mcpTools / spawnSession / heredity / compaction 时保留现有值，避免改模型或工具时把它们冲掉。
  let icon = def.icon;
  let reports = def.reports;
  let mcpTools = def.mcpTools;
  // spawnSession 先过校验（非法值当场报错，说明合法取值）；heredity 同理（非数组/空项报错）；
  // compaction（票 #111）同理：百分比越界/类型不对当场报错，未传则保留文件里已有的值。
  let spawnSession = normalizeSpawnSession(def.spawnSession);
  let heredity = normalizeHeredity(def.heredity);
  // compaction 部分更新合并（票 #113 AC-3）：未传 → 保留现有；只给部分字段 → 与现有合并；显式 null → 清空。
  const incomingCompaction = normalizeCompaction(def.compaction);
  const compactionNeedsExisting = incomingCompaction === undefined
    || (typeof incomingCompaction === "object" && incomingCompaction !== null);
  let compaction;
  if (icon === undefined || reports === undefined || mcpTools === undefined || spawnSession === undefined || heredity === undefined || compactionNeedsExisting) {
    const existing = await readFile(file, "utf-8")
      .then((md) => parseAgentDef(md))
      .catch(() => null);
    if (icon === undefined) icon = existing?.icon ?? null;
    if (reports === undefined) reports = existing?.reports ?? null;
    if (mcpTools === undefined) mcpTools = existing?.mcpTools ?? null;
    if (spawnSession === undefined) spawnSession = existing?.spawnSession ?? null;
    if (heredity === undefined) heredity = existing?.heredity ?? null;
    compaction = compactionNeedsExisting ? mergeCompactionForSave(existing?.compaction ?? null, incomingCompaction) : incomingCompaction;
  } else {
    compaction = incomingCompaction;
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, serializeAgentDef({ ...def, icon, reports, mcpTools, spawnSession, heredity, compaction }), "utf-8");
  return file;
}

// ─── 实体图标（项目 / 助理 / Agent） ──────────────────────────────
// 图标是纯展示用的 emoji：项目存 <project>/.pi/project.json，助理与 Agent
// 存各自 .md 的 frontmatter。元项目图标固定，不提供读写入口。
const ICON_MAX_CODE_POINTS = 8;

/** 校验并规范化 emoji 图标。返回 null 表示“恢复默认”（删除自定义）。 */
export function normalizeIcon(value) {
  if (value === null || value === undefined) return null;
  const raw = String(value).replace(/[\r\n\t]/g, "").trim();
  if (!raw) return null;
  const points = Array.from(raw);
  if (points.length > ICON_MAX_CODE_POINTS) {
    throw new Error(`图标最多 ${ICON_MAX_CODE_POINTS} 个字符`);
  }
  return raw;
}

function projectMetaPath(projectName) {
  return join(PROJECTS_DIR, projectName, ".pi", "project.json");
}

/** 读项目图标；无自定义时返回 null（前端回落到 📁）。 */
export async function loadProjectIcon(projectName) {
  if (projectName === META_PROJECT) return null;
  try {
    const meta = JSON.parse(await readFile(projectMetaPath(projectName), "utf-8"));
    return normalizeIcon(meta?.icon) ?? null;
  } catch {
    return null;
  }
}

/** 保存项目图标；null 表示删除自定义图标。 */
export async function saveProjectIcon(projectName, icon) {
  if (projectName === META_PROJECT) {
    throw new Error("元项目图标固定，不可修改");
  }
  const file = projectMetaPath(projectName);
  const normalized = normalizeIcon(icon);
  if (normalized === null) {
    await unlink(file).catch(() => {});
    return null;
  }
  let meta = {};
  try {
    meta = JSON.parse(await readFile(file, "utf-8")) ?? {};
  } catch {
    meta = {};
  }
  meta.icon = normalized;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(meta, null, 2)}\n`, "utf-8");
  return normalized;
}

/** 只改助理图标：原地重写 frontmatter，其余字段（模型/工具/提示词）原样保留。
 * 单独提供而不复用 saveAssistantFile，是为了避免「改个图标」也要经过
 * skills/tools 校验链，或因为前端拿着旧快照而把助理配置写回旧版本。 */
export async function setAssistantIcon(projectName, icon) {
  if (projectName === META_PROJECT) throw new Error("元项目图标固定，不可修改");
  const file = join(PROJECTS_DIR, projectName, ".pi", "assistant.md");
  const def = await readFile(file, "utf-8")
    .then((md) => parseAgentDef(md))
    .catch(() => ({ model: null, tools: null, mcps: null, skills: null, agents: null, instructions: "" }));
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, serializeAgentDef({ ...def, icon: normalizeIcon(icon) }), "utf-8");
  return normalizeIcon(icon);
}

/** 只改 Agent 图标；同理保留其余 frontmatter 字段。 */
export async function setAgentIcon(projectName, name, scope, icon) {
  if (scope === "meta") throw new Error("元项目 Agent 图标固定，不可修改");
  // name 可能是嵌套路径（如 "research/web"）：路径规范化与其它入口同一处实现。
  const file = agentFilePath(projectName, name, scope);
  await assertWithinAgentRoot(agentRootDir(projectName, scope), file);
  const def = await readFile(file, "utf-8").then((md) => parseAgentDef(md)).catch(() => null);
  if (!def) throw new Error(`Agent 定义不存在：${name}`);
  await writeFile(file, serializeAgentDef({ ...def, icon: normalizeIcon(icon) }), "utf-8");
  return normalizeIcon(icon);
}
