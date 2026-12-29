// 项目 / 会话的领域变更操作（票 #593）。
//
// 把三条既有路由链路（POST /api/projects、/api/projects/rename、
// /api/conversation/rename）上提到本模块：HTTP 路由改为委托（行为与状态码
// 逐一保持不变），MCP 工具 create_project / rename_project / rename_conversation
// 复用同一份实现——满足 AC-2/AC-3 的「同一条链路 / 同口径」，不产生第二套实现。
//
// 错误口径：入口校验失败抛 ProjectMutationError（带机器可读 code）；
// 路由把 code 映射为原有 HTTP 状态码，MCP 侧经 executePiBoxTool 一律变 isError。

import { AgentDoc, configure } from "@earendil-works/pi-durable";
import {
  assistantInstructions, compactionForModel, listAgents, listProjects, loadAssistant,
  resolveAgentModelForCreate, resolveAssistantTools, resolveThinkingLevel,
} from "./agents.mjs";
import { setConversationMeta } from "./conversation-meta.mjs";
import { scanAllConversations } from "./conversation-scan.mjs";
import { ConversationMeta } from "./extension.mjs";
import { syncAfterConfigChange } from "./harness.mjs";
import { isConversationPendingDestroy } from "./project-destroy.mjs";
import { NAME_RE } from "./routes-shared.mjs";
import { META_PROJECT, PROJECTS_DIR } from "./paths.mjs";
import { isDegraded } from "./resilience.mjs";
import { invalidateStaticCache } from "./snapshot-cache.mjs";
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";

/** 会话标题上限（页面口径，120 字符；io.mjs 的 APP_TITLE_MAX 是应用偏好标题，
 *  这里是会话标题的独立口径，数值与 /api/conversation/rename 原实现一致）。 */
export const CONVERSATION_TITLE_MAX = 120;

/** 领域校验失败：code 供路由映射 HTTP 状态码（invalid_name/exists → 4xx，not_found → 404）。 */
export class ProjectMutationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ProjectMutationError";
    this.code = code;
  }
}

/** 新建项目：校验 → 建目录 → 主会话（助理定义 + 模型窗口换算压缩/思考等级）→ 元数据 → 静态缓存失效。
 *  与原 POST /api/projects handler 同一条链路（代码原样上提，含「不 trim 名字」的原口径：
 *  MCP 侧的 trim 由 callers 的 requireString 完成）。 */
export async function createProject(harness, context, rawName) {
  const name = typeof rawName === "string" ? rawName : "";
  if (!name || !NAME_RE.test(name)) {
    throw new ProjectMutationError("invalid_name", "Project name may only contain letters, digits, '-', '_'");
  }
  if (name === META_PROJECT) {
    throw new ProjectMutationError("reserved_name", `Project name "${META_PROJECT}" is reserved (system meta-project)`);
  }
  if ((await listProjects()).includes(name)) {
    throw new ProjectMutationError("exists", `Project "${name}" already exists`);
  }
  const cwd = join(PROJECTS_DIR, name);
  await mkdir(cwd, { recursive: true });
  const assistant = await loadAssistant(name);
  const agents = await listAgents(name);
  // 票 #667 F-1：可用性感知预选（组引用取第一个可用成员，避免首轮撞冷却成员）。
  const mainModel = await resolveAgentModelForCreate(assistant.model, harness);
  // 票 #112 AC-1：新建项目的主会话同样按助理定义 + 目标模型窗口换算压缩配置
  // （未声明 = 默认开启照常换算；仅模型窗口未知时不写，票 #530/#545）。
  const mainCompaction = compactionForModel(assistant, mainModel);
  // 票 #307：主会话创建时写入解析后的思考等级（定义 → 模型默认 → off，并钳位）。
  const mainThinkingLevel = await resolveThinkingLevel(assistant, mainModel);
  const conv = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: {
        model: mainModel,
        instructions: await assistantInstructions(name, assistant, agents),
        tools: resolveAssistantTools(assistant.tools, assistant.mcps),
        cwd,
        thinkingLevel: mainThinkingLevel,
        ...(mainCompaction ? { compaction: mainCompaction } : {}),
      },
      init: (tx, conversationId) => setConversationMeta(tx, conversationId, {
        project: name, actorType: "assistant", actorName: "助理", source: "main",
        title: "项目主会话", createdAt: new Date().toISOString(),
      }),
    },
    context,
  );
  console.log(`[project] 新建项目 ${name} → 会话 #${conv.id}`);
  invalidateStaticCache();
  return { ok: true, project: name, conversationId: conv.id };
}

/** 项目重命名：目录与所有相关会话 cwd / meta.project 一起更新（票 #201 归属两处都跟随）。
 *  与原 /api/projects/rename handler 同一条链路（代码原样上提）。 */
export async function renameProject(harness, context, rawOldName, rawNewName) {
  const oldName = typeof rawOldName === "string" ? rawOldName : "";
  const newName = typeof rawNewName === "string" ? rawNewName : "";
  if (!oldName || !newName || !NAME_RE.test(newName)) {
    throw new ProjectMutationError("invalid_name", "Project name may only contain letters, digits, '-', '_'");
  }
  const projects = await listProjects();
  if (!projects.includes(oldName)) {
    throw new ProjectMutationError("not_found", `Project "${oldName}" not found`);
  }
  if (oldName !== newName && projects.includes(newName)) {
    throw new ProjectMutationError("exists", `Project "${newName}" already exists`);
  }
  if (oldName === newName) {
    return { ok: true, project: newName, updatedConversations: 0 };
  }
  const oldCwd = join(PROJECTS_DIR, oldName);
  const newCwd = join(PROJECTS_DIR, newName);
  await rename(oldCwd, newCwd);
  try {
    const records = await scanAllConversations(harness, context);
    const affected = [];
    for (const record of records) {
      if (isDegraded(record.id)) continue; // 降级会话不读它的文档（会把 durable 会话再打 failed）
      const agent = await harness.snapshot(AgentDoc, record.id, context);
      const meta = await harness.snapshot(ConversationMeta, record.id, context);
      // 票 #201：归属数据两处都要跟随改名——AgentDoc.cwd 与 ConversationMeta.project。
      const cwdStale = agent?.cwd === oldCwd;
      const metaStale = meta?.project === oldName;
      if (!cwdStale && !metaStale) continue;
      affected.push({ id: record.id, cwd: cwdStale, meta: metaStale });
    }
    await harness.commit(async (tx) => {
      for (const item of affected) {
        if (item.cwd) await configure(tx, item.id, { cwd: newCwd });
        if (item.meta) await setConversationMeta(tx, item.id, { project: newName });
      }
    }, context);
    await syncAfterConfigChange(harness, { scope: "project", projectName: newName, agentName: null });
    return { ok: true, project: newName, updatedConversations: affected.length };
  } catch (error) {
    await rename(newCwd, oldCwd).catch(() => {
      // 判据：回滚失败不掩盖真实 error（error 照常上抛）；
      // 目录状态偏差由下次改名/维护窗口收敛。
    });
    throw error;
  }
}

/** 会话改名：校验口径与原 /api/conversation/rename 一致 —— id/标题缺失 → empty_title，
 *  超长 → title_too_long，非数字 id → invalid_id，Conversation not found/待销毁 → conversation_not_found；
 *  最后写元数据（只改 title，不刷 lastActivityAt / humanIntervened）。 */
export async function renameConversationTitle(harness, context, rawId, rawTitle) {
  const id = rawId ? String(rawId) : undefined;
  const value = String(rawTitle ?? "").trim();
  if (!id || !value) {
    throw new ProjectMutationError("empty_title", "Missing conversationId or title");
  }
  if (value.length > CONVERSATION_TITLE_MAX) {
    throw new ProjectMutationError("title_too_long", `Title too long (max ${CONVERSATION_TITLE_MAX} characters)`);
  }
  // 前端拿到的会话 id 是字符串（/api/conversations 返回 String(conv.id)），
  // 但存储层 document 的 owner 必须是 number —— 传字符串会被 pi-durable
  // 的 ownerId() 判为非法直接抛 TypeError。
  const numericId = Number(id);
  if (!Number.isSafeInteger(numericId) || numericId <= 0) {
    throw new ProjectMutationError("invalid_id", "Invalid conversationId");
  }
  const conversation = await harness.conversation(numericId, context);
  // ADR 0016（票 #184 AC-3）：待销毁会话不提供任何写入口（无恢复/复活路径）。
  if (!conversation || (await isConversationPendingDestroy(numericId))) {
    throw new ProjectMutationError("conversation_not_found", "Conversation not found");
  }
  await harness.commit((tx) => setConversationMeta(tx, numericId, { title: value }), context);
  return { ok: true, title: value };
}