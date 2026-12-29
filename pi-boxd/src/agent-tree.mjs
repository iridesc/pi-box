// Agent 层级树（路径层级 = 层级的唯一事实来源，ADR-0001 语义不变，票 #156 起介质是 family key）。
// 从 agents.mjs 拆出（票 #484），职责一句话：Agent 定义层级树的读取与派发授权查询。
import { META_PROJECT } from "./paths.mjs";
import { assertDirectChild, canonicalAgentPath } from "./agent-paths.mjs";
import { isAgentDefStoreBound, listProjectAgentDefs } from "./agent-def-store.mjs";

/** 路径段数 = 深度；根层直属 Agent 深度为 1。 */
function depthOfPath(path) {
  return path.split("/").length;
}

/** 把扁平节点补上 children（直属 Agent 的 path 列表）。 */
function withChildren(nodes) {
  const known = new Set(nodes.map((node) => node.path));
  for (const node of nodes) {
    node.children = nodes
      .filter((other) => other.parentPath === node.path)
      .map((other) => other.path)
      .sort();
    node.parentMissing = node.parentPath !== null && !known.has(node.parentPath);
  }
  return nodes;
}

/**
 * Agent 列表接口返回整棵树（含嵌套）；每个条目带 path / parentPath / depth / children。
 *
 * 全局 Agent 库已废除（票 #156 / spec #153）：不再合并全局节点，不再有
 * shadowsGlobal；层级完全由定义 key 的路径决定。
 */
export async function listAgentTree(projectName) {
  if (!isAgentDefStoreBound()) return []; // 纯逻辑场景：存储层未绑定 = 没有定义
  const defs = await listProjectAgentDefs(projectName);
  const nodes = [];
  for (const { agentPath, def } of defs) {
    if (agentPath === null) continue; // 助理保留 key 不进树
    const path = agentPath;
    nodes.push({
      name: path.split("/").pop(),
      path,
      parentPath: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : null,
      depth: depthOfPath(path),
      parentMissing: false,
      children: [],
      scope: projectName === META_PROJECT ? "meta" : "project",
      model: def.model ?? null,
      tools: def.tools ?? null,
      mcps: def.mcps ?? null,
      mcpTools: def.mcpTools ?? null,
      skills: def.skills ?? null,
      reports: def.reports ?? null,
      sessionMode: def.sessionMode ?? null,
      thinkingLevel: def.thinkingLevel ?? null,
      heredity: def.heredity ?? null,
      compaction: def.compaction ?? {},
      locked: !!def.locked,
      icon: def.icon ?? null,
      instructions: def.instructions ?? "",
    });
  }
  return withChildren(nodes.sort((a, b) => a.path.localeCompare(b.path)));
}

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

/** 助理配置页所需的完整目录。
 *  全局库已废除（票 #156）：global 字段保留为空数组，响应形状与旧版兼容。 */
export async function listAgentCatalog(projectName) {
  return { project: await listAgentTree(projectName), global: [] };
}

/** 按「角色」口径加载定义：会话角色（人工新建会话）/ 定时任务角色 / extension 角色。
 *  树内存在的任意 Agent 都能当角色，含嵌套 Agent（票 #708）——「只能派直属子 Agent」
 *  是派发纪律，由 assertDirectChild / loadDirectChildDef 承担，与能否当角色无关。
 *  孤儿定义（上级已删）与 loadActorAgentDef 同口径拒绝：没有能派发它的上级。 */
export async function loadRoleAgentDef(projectName, agentPath) {
  const canonical = canonicalAgentPath(agentPath);
  const tree = await listAgentTree(projectName);
  const node = tree.find((item) => item.path === canonical);
  if (!node || node.parentMissing) return null;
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
  // 全局库已废除（票 #156）：所有层级的定义一视同仁。
  return node;
}