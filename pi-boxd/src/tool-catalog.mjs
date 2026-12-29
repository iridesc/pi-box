// 工具目录（进程级运行时可变状态的唯一落点，票 #325）
//
// 承载 5 项运行时状态：扩展工具目录、扩展分组、MCP 工具表、
// MCP 支持工具、助理必需工具。由启动装配（harness）与 MCP 桥
// 通过显式 setter 注入；工具解析与目录构造是本模块的纯消费逻辑。
//
// 为什么状态必须注入而不是从 CodingTools / registry 直接读：
// registry 是运行时的，MCP 重连等时机会整体替换工具目录。
import { CodingTools } from "@earendil-works/pi-durable/tools";

/** 内置工具（CodingTools）：名字允许写进 tools，且严格校验，写错即报错。 */
const BUILTIN_TOOL_BY_NAME = new Map((CodingTools.tools ?? []).map((tool) => [tool.name, tool]));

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
  "pi-box-proxy": "代理",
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

/** 查询单个已注册扩展工具条目（name → { tool, group, extension } | undefined）。
 *  会话装配 subagent 派发工具时用（票 #325 前 agents.mjs 直接读内部 Map）。 */
export function extensionTool(name) {
  return extensionToolByName.get(name);
}

/** 当前已连接的 MCP server → 工具表快照（复制品，改它不影响目录）。
 *  供保存路径的一致性校验（validateAgentConfig）读取。 */
export function connectedMcpServers() {
  return new Map(mcpToolsByServer);
}

/** 去重（保持首次出现的顺序）。 */
export function dedupeTools(tools) {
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
    throw new Error("tools must be an array of tool names");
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
    throw new Error(`Unknown tool: ${name}; available tools: ${availableToolNames().join(", ")}`);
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
  throw new Error("Enabling a skill requires also enabling the read tool: the model reads SKILL.md via read.");
}