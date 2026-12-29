// Agent 配置一致性校验与保存候选校验。从 agents.mjs 拆出（票 #484），
// 职责一句话：保存前对 Agent 配置一致性与候选字段做 fail-fast 校验。
import { META_PROJECT } from "./paths.mjs";
import { AGENT_SEGMENT_RE, normalizeAgentPath } from "./agent-paths.mjs";
import { loadMcpConfig } from "./io.mjs";
import { resolveSkills } from "./skills.mjs";
import { listGroups as listReportGroups } from "./reports.mjs";
import { resolveAgentTools, ensureSkillReadTool, connectedMcpServers } from "./tool-catalog.mjs";
import { normalizeSessionMode } from "./agent-session-mode.mjs";
import { normalizeHeredity } from "./agent-heredity-fields.mjs";
import { normalizeThinkingLevel } from "./agent-thinking-level.mjs";
import { normalizeCompactionInput } from "./agent-compaction.mjs";
import { validateModelRef } from "./agent-model-ref.mjs";
import { normalizeIcon } from "./entity-icons.mjs";
import { listAgentTree } from "./agent-tree.mjs";

/** 保存前的配置一致性校验：配置错当场失败，不要留到运行时让模型发懵。
 *  这是 fail fast 的主落点 —— 运行时的模型不该为配置错误买单。
 *  MCP 连接状态从工具目录模块查询（票 #325），本模块不再持有目录状态。 */
export function validateAgentConfig({ tools, mcps, mcpTools, reports, skills, role = "agent" } = {}) {
  const picked = Array.isArray(tools) ? tools.map(String) : [];
  const has = (name) => picked.includes(name);

  if (Array.isArray(reports) && reports.length > 0 && !has("report_publish")) {
    throw new Error("Report group is bound but report_publish is not enabled: enable the report tool, or unbind the report group");
  }
  if (Array.isArray(skills) && skills.length > 0 && !has("read") && !has("bash")) {
    throw new Error("Skill is enabled but read/bash tool is missing: Skill content can only be read via read");
  }
  const connected = connectedMcpServers();
  if (Array.isArray(mcpTools) && mcpTools.length > 0) {
    const known = new Set([...connected.values()].flat().map((tool) => tool.name));
    const unknown = mcpTools.filter((name) => !known.has(name));
    // server 掉线时名字会暂时查不到，这里只提示不阻断。
    if (unknown.length > 0) console.error(`[tools] mcpTools 里有当前不可用的工具：${unknown.join(", ")}`);
  }
  if (Array.isArray(mcps) && mcps.length > 0) {
    const missing = mcps.filter((name) => !connected.has(name));
    if (missing.length > 0) throw new Error(`MCP not connected or not found: ${missing.join(", ")}`);
  }
}

/**
 * 「Agent 定义候选校验」的单一入口（票 #323）：接受一次保存/创建所需的原始输入
 * （POST /api/agents 请求体的原始字段），校验全部规则并返回解析后的字段；
 * 任何一条不满足都抛出带用户可读消息的错误，由路由层映射成 400。
 * 校验规则与保存动作分离：本函数只读（树查询 / 配置读取），不落盘，
 * 保证失败时不会留下半提交状态。
 */
export async function validateAgentCandidate(raw) {
  const {
    project: rawProject,
    name,
    oldName = null,
    oldPath = null,
    path: agentPath,
    scope = "project",
    model: m,
    tools: rawTools,
    mcps,
    mcpTools,
    skills,
    reports,
    instructions,
    icon,
    sessionMode: rawSessionMode,
    heredity: rawHeredity,
    thinkingLevel: rawThinkingLevel,
    compaction: rawCompaction,
  } = raw ?? {};

  // 票 #156：元项目与业务项目走同一套 API，scope=meta 时项目固定为元项目。
  const project = scope === "meta" ? META_PROJECT : rawProject;
  // 派发工具由系统自动装配（票 #8），不写进角色配置；
  // 旧文件/前端锁定项里带 subagent 时校验前统一剔除。
  const tools = Array.isArray(rawTools) ? rawTools.filter((toolName) => toolName !== "subagent") : rawTools;

  // 名字：单段，字符集与路径片段同一处定义（agent-paths.mjs）。
  if (!name || !AGENT_SEGMENT_RE.test(name)) {
    throw new Error("Agent name may only contain letters (any language), digits, '-', '_'");
  }
  // 路径合法性统一走 agent-paths.mjs（与读/写/派发同一处实现）。
  if (agentPath !== undefined && agentPath !== null) {
    normalizeAgentPath(agentPath);
  }
  if (scope === "project" && !project) {
    throw new Error("Project-level agent requires the project parameter");
  }
  // 上级必须真实存在：定义 key 的路径是层级的唯一事实来源，写进一个不存在的上级
  // 只会造出孤儿定义（树会标 parentMissing）。新建嵌套 Agent 时当场拒绝。
  // 票 #156：元项目与业务项目同一规则（不再有 scope=meta 禁写特例）。
  if (scope !== "global" && agentPath?.includes("/")) {
    const parentPath = agentPath.slice(0, agentPath.lastIndexOf("/"));
    const tree = await listAgentTree(project);
    const parent = tree.find((node) => node.path === parentPath);
    if (!parent || parent.parentMissing) {
      throw new Error(`Parent agent "${parentPath}" does not exist; create it first or choose another parent`);
    }
  }
  if (!instructions?.trim()) {
    throw new Error("Prompt must not be empty");
  }

  // 模型引用 / 工具与角色匹配 / 配置一致性 / 会话模式 / 压缩配置。
  validateModelRef(m);
  resolveAgentTools(tools, [], null, { role: "agent" });
  validateAgentConfig({ tools, mcps, mcpTools, reports, skills, role: "agent" });
  // 会话模式声明（票 #284）：非法取值当场报错并说明合法取值。
  const sessionMode = normalizeSessionMode(rawSessionMode);
  // 遗传提示词（票 #387 AC-4）：非法输入当场报错；undefined 透传，由存储层保留旧值。
  const heredity = normalizeHeredity(rawHeredity);
  // 思考等级（票 #307 AC-2）：undefined = 保留原值；null / 空串 = 清除；
  // 合法枚举 = 显式值；非法取值当场报错并列出合法取值。
  const thinkingLevel = normalizeThinkingLevel(rawThinkingLevel);
  // 自动压缩配置（票 #113 AC-1）：开关 + 三个百分比，百分比必须是 1~99 的整数。
  const compaction = normalizeCompactionInput(rawCompaction);

  // MCP 必须存在于配置文件且未停用。
  const mcpConfig = await loadMcpConfig();
  const availableMcps = new Set(
    Object.entries(mcpConfig.mcpServers ?? {})
      .filter(([, config]) => config.enabled !== false)
      .map(([mcpName]) => mcpName),
  );
  const invalidMcps = Array.isArray(mcps) ? mcps.filter((mcp) => !availableMcps.has(mcp)) : [];
  if (invalidMcps.length > 0) {
    throw new Error(`MCP not found or disabled: ${invalidMcps.join(", ")}`);
  }

  // skill 必须先解析成功；引用了不存在的定义直接拒绝，避免角色静默失效。
  const { skills: resolvedSkills, missing, invalid } = await resolveSkills(skills, project);
  if (missing.length > 0) {
    throw new Error(`Unknown skill: ${missing.join(", ")} (upload it in Settings → Skills first)`);
  }
  if (invalid.length > 0) {
    throw new Error(`Invalid skill definition: ${invalid.map((item) => `${item.name} (${item.error})`).join("; ")}`);
  }
  ensureSkillReadTool(
    resolveAgentTools(tools, Array.isArray(mcps) ? mcps : [], mcpTools, { role: "agent" }),
    resolvedSkills.length,
  );

  // 报告组绑定：必须是已存在的组，避免 agent 写了拼错的 slug 才发现。
  let resolvedReports = null;
  if (Array.isArray(reports)) {
    const known = new Set((await listReportGroups(project)).map((group) => group.slug));
    const unknown = reports.filter((slug) => !known.has(slug));
    if (unknown.length > 0) {
      throw new Error(`Report group not found: ${unknown.join(", ")} (create it under "Reports" in the sidebar first)`);
    }
    resolvedReports = reports;
  }

  return {
    project,
    scope,
    name,
    agentPath: agentPath ?? null,
    oldName,
    oldPath,
    fields: {
      model: m,
      // tools 缺失 → 空数组落盘（显式模型：没有就是没有）
      tools: Array.isArray(tools) ? tools : [],
      mcps: Array.isArray(mcps) ? mcps : [],
      mcpTools: Array.isArray(mcpTools) && mcpTools.length > 0 ? mcpTools : null,
      skills: Array.isArray(skills) ? skills : null,
      reports: resolvedReports,
      icon: icon === undefined ? undefined : normalizeIcon(icon),
      sessionMode,
      heredity,
      thinkingLevel,
      compaction,
      instructions,
    },
  };
}