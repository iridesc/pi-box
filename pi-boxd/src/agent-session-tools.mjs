// Agent 会话的工具装配。从 agents.mjs 拆出（票 #484），
// 职责一句话：装配某个 Agent 会话应该拿到的工具集。
import { canonicalAgentPath } from "./agent-paths.mjs";
import { resolveAgentTools, dedupeTools, extensionTool } from "./tool-catalog.mjs";
import { loadAgentDef } from "./agent-def-io.mjs";
import { listAgentTree } from "./agent-tree.mjs";

/** 某个 Agent 会话应该装配的工具。
 *  角色自身声明的工具 + 有直属 Agent 时系统注入 subagent（否则它无法派发）。
 *  派发工具是系统按层级装配的，不从角色配置里读（写进配置也会被忽略）。 */
export async function resolveSessionToolsForAgent(projectName, agentPath, def = null) {
  const resolved = def ?? await loadAgentDef(projectName, agentPath);
  if (!resolved) return [];
  const declared = resolveAgentTools(resolved.tools, resolved.mcps, resolved.mcpTools, { role: "agent" })
    .filter((tool) => tool.name !== "subagent");
  const tree = await listAgentTree(projectName);
  const path = resolved.path ?? canonicalAgentPath(agentPath);
  const hasChildren = tree.some((node) => node.parentPath === path);
  if (!hasChildren) return declared;
  const subagentTool = extensionTool("subagent")?.tool;
  return subagentTool ? dedupeTools([...declared, subagentTool]) : declared;
}