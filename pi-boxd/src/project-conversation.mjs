// 项目主会话（项目助理会话）的查找与创建：ownerless、cwd = 项目目录、source: "main"。
// - 启动不自动补建（主会话被删就是没有）：boot 的对账只查坏会话 + 同步配置，见 harness.reconcileOnBoot。
// - 按需新建：定时任务触发、页面给角色建会话、POST /api/projects（新建项目）。
import { mkdir } from "node:fs/promises";
import { AgentDoc } from "@earendil-works/pi-durable";
import { META_PROJECT, projectCwd } from "./paths.mjs";
import {
  listProjects,
  listAgents,
  loadAssistant,
  assistantInstructions,
  resolveAgentModelForCreate,
  resolveAssistantTools,
  compactionForModel,
  resolveThinkingLevel,
  assistantDisplayName,
} from "./agents.mjs";
import { ConversationMeta, setConversationMeta } from "./conversation-meta.mjs";
import { exclusionReason, pendingDestroyState } from "./project-destroy.mjs";
import { scanAllConversations } from "./conversation-scan.mjs";
import { isDegraded } from "./resilience.mjs";

/** 找项目助理会话（ownerless、cwd 命中，排除降级 / 待销毁 / 孤儿）；找不到返回 undefined。只查找、不创建。 */
export async function findProjectConversation(harness, project, context) {
  const cwd = projectCwd(project);
  // 归属判定收口（AC-10）：排除已标记待销毁与孤儿会话，不只依赖工作目录路径。
  const existing = new Set(await listProjects());
  const state = await pendingDestroyState();
  const items = await scanAllConversations(harness, context);
  for (const record of items) {
    if (record.owner != null) continue;
    if (isDegraded(record.id)) continue; // 降级会话不读它的文档（会把 durable 会话再打 failed）
    const meta = await harness.snapshot(ConversationMeta, record.id, context);
    if (exclusionReason(record.id, meta, existing, state)) continue;
    const agent = await harness.snapshot(AgentDoc, record.id, context);
    if (agent?.cwd === cwd) return harness.conversation(record.id, context);
  }
  return undefined;
}

/** 找项目助理会话，找不到就按需新建一个（新会话空上下文）。 */
export async function ensureProjectConversation(harness, project, context) {
  return (await findProjectConversation(harness, project, context)) ?? createProjectConversation(harness, project, context);
}

/** 按项目当前配置新建一个项目主会话（ownerless），返回 harness.createConversation 的结果（含 id）。 */
export async function createProjectConversation(harness, name, context) {
  const cwd = projectCwd(name);
  if (name !== META_PROJECT) await mkdir(cwd, { recursive: true });
  const assistant = await loadAssistant(name);
  const agents = await listAgents(name);
  // 票 #667 F-1：可用性感知预选——组引用时取第一个可用成员（durable prepare
  // 阶段就定死本轮模型，创建时不预选，首选在冷却时新会话第一轮会撞冷却成员）。
  const mainModel = await resolveAgentModelForCreate(assistant.model, harness);
  // 票 #112 AC-1：新建项目主会话按该模型的窗口换算压缩配置写入（未启用时 null = 不写）。
  const mainCompaction = compactionForModel(assistant, mainModel);
  // 票 #307：主会话创建时写入解析后的思考等级（定义 → 模型默认 → off，并钳位）。
  const mainThinkingLevel = await resolveThinkingLevel(assistant, mainModel);
  const conv = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: {
        model: mainModel,
        instructions: await assistantInstructions(name, assistant, agents),
        tools: resolveAssistantTools(assistant.tools, assistant.mcps, assistant.mcpTools),
        cwd,
        thinkingLevel: mainThinkingLevel,
        ...(mainCompaction ? { compaction: mainCompaction } : {}),
      },
      init: (tx, conversationId) => setConversationMeta(tx, conversationId, {
        // 票 #179 AC-7：actorName 写助理当前生效的名字（不再是字面量「助理」）。
        project: name, actorType: "assistant", actorName: assistantDisplayName(name, assistant), agentPath: null, agentDepth: 0,
        source: "main", title: "项目主会话", createdAt: new Date().toISOString(),
      }),
    },
    context,
  );
  const tag = name === META_PROJECT ? "元项目" : "项目";
  console.log(`[project] 新建${tag}会话 #${conv.id} → ${name}`);
  return conv;
}
