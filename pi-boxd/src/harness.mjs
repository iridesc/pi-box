// Harness 创建 + 项目主会话管理 + 配置同步 + 快照
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createRegistry, defineExtension, Harness, configure, LiveDoc } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { AgentDoc } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { initAgentDefStore, migrateAgentDefinitionsFromFileLayer } from "./agent-def-store.mjs";

import { DATA_DIR, META_PROJECT, META_DIR, projectCwd, projectFromCwd } from "./paths.mjs";
import { acquireDataDirLock } from "./data-dir-lock.mjs";
import { models, currentModel, getHasKey, configSourceIdsFor } from "./model.mjs";
import { loadConfig } from "./io.mjs";
import { withProviderRetry } from "./model-retry.mjs";
import {
  listProjects,
  listAgents,
  listAgentTree,
  loadAssistant,
  assistantDisplayName,
  loadEnabledAgentDef,
  assistantInstructions,
  resolveAgentModel,
  loadAgentDef,
  resolveAssistantTools,
  resolveSessionToolsForAgent,
  compactionForModel,
  setAssistantRequiredTools,
  setMcpToolsByServer,
  setToolCatalog,
} from "./agents.mjs";
import { directParentAgentPath } from "./agent-parent.mjs";
import { exclusionReason, pendingDestroyState } from "./project-destroy.mjs";
import { AnchorTask, ConversationMeta, ScheduleTasks, Subagents, setConversationMeta, setPiBoxExtensionGetter } from "./extension.mjs";
import { allSessionsOf, createSubagentExtension } from "./subagent-extension.mjs";
import { ReportExtension } from "./report-tools.mjs";
import { McpDurableBridge } from "./mcp-bridge.mjs";
import { boundImages, createImageBudgetExtension, imageBudgetLimits, sumInlineImages } from "./image-budget.mjs";
import { createImageSliceExtension } from "./image-slices.mjs";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { SkillsExtension } from "./skills-extension.mjs";
import { ToolGuardExtension } from "./tool-guard-extension.mjs";
import { createModelGateExtension } from "./model-gate-hook.mjs";
import { buildModelRuns } from "./model-runs.mjs";
import { PathGuardExtension } from "./path-guard-extension.mjs";
import { getStaticBlocks, invalidateStaticCache } from "./snapshot-cache.mjs";
import { ensureSandbox, conversationSandboxScope, sandboxDirFor, sandboxEnv } from "./runtime-guard.mjs";
import { isDegraded, listDegraded, markDegraded, requestRecovery, repairGuidance } from "./resilience.mjs";

const context = BACKGROUND_CONTEXT;
export { context };

/**
 * 挂在 harness 对象上的闸门（非枚举 symbol 属性，AC-10 / 票 #209）。
 * 生产路径（index.mjs → routes / boxSnapshot）拿到的是 runtime.mjs 的 forwardProxy
 * 转发代理：代理的 get trap 把属性读取（含 symbol）转发给裸 harness，所以闸门
 * 必须挂在 harness 本身上；旧实现用 WeakMap（以裸 harness 为键），代理键永远
 * 查不到 → 排队状态在生产 /api/state 路径恒为 running（tester 定位的缺陷）。
 */
const MODEL_GATE = Symbol("pi-box-model-gate");

/** 会话的自动压缩配置（票 #112）：按该会话当前目标模型的 contextWindow 换算 Agent 定义上的百分比配置；
 *  未启用 / 模型窗口未知 → null（configure 不传 compaction = 不改动会话既有配置）。 */
function compactionFor(def, modelRef) {
  return compactionForModel(def, modelRef);
}

/** 环境变量里的正整数 token 数（PI_BOX_COMPACT_KEEP_TOKENS 等）；无效或未设时用默认值。 */
function envTokens(name, fallback) {
  const value = Number(process.env[name] ?? "");
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * 传给 Harness.open 的 settings（票 #204）：
 * - retry: { maxRetries: 0 } 显式关掉 durable 的全局重试（durable 默认 3 次），
 *   重试改由 withProviderRetry 包装按 provider 配置执行；
 * - 关掉自动压缩：durable 的阈值压缩与溢出恢复压缩都受这个开关控制，pi-box 只用
 *   「会话顶部手动压缩」这一条路。上下文超限时宁可让请求直接报错，也不悄悄改历史。
 *   keepRecentTokens 决定手动压缩保留多少最近上下文（默认 8k，durable 默认是 20k）：
 *   用户主动点压缩多半是为了让请求体真的小下来，留 20k 等于白点。
 */
export function harnessSettings() {
  return {
    retry: { maxRetries: 0 },
    compaction: { enabled: false, keepRecentTokens: envTokens("PI_BOX_COMPACT_KEEP_TOKENS", 8000) },
  };
}

/** 装好 pi-box 扩展的 Harness + 全局对象。返回时 PiBoxExtension 已注册。 */
export async function createHarness() {
  await mkdir(DATA_DIR, { recursive: true });
  // 数据目录的跨进程独占（票 #73 / ADR 0009）：第二个进程打开同一目录立即失败并报出占用者。
  // 同一进程内重复获取（维护窗口关掉 harness 再重建）是幂等的，不误判成被他人占用。
  await acquireDataDirLock(DATA_DIR);
  const storage = await openNodeSqliteStorage(join(DATA_DIR, "session.sqlite"));

  const registry = createRegistry();
  // 装图片处理器：`read` 读图时按模型尺寸上限（inputLimits.images.resize）缩放重编码，
  // 而不是把 2MB 原图原样塞进上下文。没有处理器时上游只做「≤2000px 且 ≤4.5MB 就放行」。
  registry.install(createCodingTools({ images: await createNodePhotonImages() }));
  // 大图处理：改装成 read 的包装——宽高比 > 1.85 的长条图切成正方形块（重叠 15%），
  // 形状正常的图整图缩放；长边统一缩到边长阈值（默认 1568，与服务端上限一致）。
  registry.install(createImageSliceExtension());
  // 图片预算：历史图片每轮都要重发，超字节阈值就从最老的开始换成占位文本（只影响这一次请求）。
  registry.install(
    createImageBudgetExtension(imageBudgetLimits()),
  );

  // 先建一个占位主扩展，派发扩展通过 getter 拿到它（解决循环引用）
  let piBoxExt = defineExtension({ name: "pi-box", tools: [], tasks: ScheduleTasks });
  const { tool: SubagentTool, extension: SubagentExtension } = createSubagentExtension(() => piBoxExt);
  setAssistantRequiredTools([SubagentTool]);
  piBoxExt = defineExtension({ name: "pi-box", tools: [], tasks: ScheduleTasks });
  setPiBoxExtensionGetter(() => piBoxExt);
  registry.install(piBoxExt);
  // 派发能力单独一个扩展：Agent 会话只移除 pi-box 主扩展，自身仍能派发给直属 Agent。
  registry.install(SubagentExtension);
  // 报告工具单独一个扩展：Agent 会话创建时会 remove pi-box 主扩展，
  // 而写报告的主力正是 Agent，挂在 pi-box 上会让它们失去报告能力。
  registry.install(ReportExtension);
  // skill 注入单独一个扩展：Agent 会话创建时只 remove pi-box 主扩展，skill 能力得以保留。
  registry.install(SkillsExtension);
  // 缺工具必须报错的硬约束；同样不能挂在 pi-box 扩展上，否则Agent 拿不到。
  registry.install(ToolGuardExtension);
  // 工具级路径守卫（票 #74）：按会话项目归属判定受保护面的读/写访问，同样独立于 pi-box 主扩展。
  registry.install(PathGuardExtension);
  // 模型并发闸门（票 #209 / ADR 0015）：generation.beforeRequest 取额度、afterRun 还额度、
  // compaction.beforeCompact 走同一个闸门函数。同样独立于 pi-box 主扩展：Agent 会话
  // （会 remove pi-box 主扩展）也要受同一闸门约束。账本只在内存，随 harness 生命周期。
  const modelGate = createModelGateExtension();
  registry.install(modelGate.extension);

  // MCP 工具先注册为独立 extension（每个 server 自己声明 codemode namespace，连不上的由
  // bridge 以 pending namespace 声明）；codemode/tool_search 使用 Durable 的嵌套工具机制调用它们。
  const mcpBridge = new McpDurableBridge(registry);
  await mcpBridge.reload();
  const codemodeExtension = createCodemodeExtension({ sandbox: new CodemodeSandbox() });
  const toolSearchExtension = createToolSearchExtension();
  registry.install(codemodeExtension);
  registry.install(toolSearchExtension);
  setMcpToolsByServer(mcpBridge.toolsByServer, [codemodeExtension.tools[0], toolSearchExtension.tools[0]]);
  // 把 registry 里除 MCP 之外的扩展工具注入 agents.mjs（它是纯逻辑模块，拿不到 registry）。
  // MCP 工具按 server 单独管理，不进 tools 白名单。
  setToolCatalog(registry.snapshot().tools());

  const harness = await Harness.open(
    storage,
    {
      // 票 #204：按 provider 配置的重试包装（每次请求前读 config.json，
      // 只对可重试错误重发；durable 自身重试已由 harnessSettings 关掉）。
      models: withProviderRetry(models),
      registry,
      // agent 的 shell 子进程环境：走 runtime-guard 的沙箱隔离（票 #72）。
      // 平台数据目录相关变量指向该会话的一次性沙箱，平台内部令牌被摘掉；
      // 与定时任务命令段用同一份变量清单（sandboxEnv）。建沙箱失败时仍把路径指到
      // 沙箱根下（目录可能不存在），绝不回落到继承平台数据目录。
      env: async (target) => {
        const scope = conversationSandboxScope(target.conversationId);
        const sandbox = await ensureSandbox(scope).catch(() => sandboxDirFor(scope));
        return new NodeExecutionEnv({ cwd: target.cwd ?? process.cwd(), shellEnv: sandboxEnv(sandbox) });
      },
      onReport: (report) => {
        // 1.5.0 起入参是 tagged Report：{ kind, error, ...ReportInfo }。
        const error = report?.error;
        console.error(`[harness report] ${report?.kind ?? "unknown"}`,
          error instanceof Error ? (error.stack ?? error.message) : (error ?? ""));
      },
      // 完整 settings（关掉 durable 全局重试 + 关掉自动压缩，见 harnessSettings 注释，票 #204）。
      settings: harnessSettings(),
    },
    context,
  );

  // 闸门挂在 harness 本身上（非枚举 symbol）：转发代理也能读到（AC-10，见 MODEL_GATE 注释）。
  Object.defineProperty(harness, MODEL_GATE, { value: modelGate });
  // 闸门对账探针：读某会话的 durable 活跃情况 —— generation 运行（LiveDoc.run）或
  // 压缩任务（LiveDoc.compactions，压缩从不写 run，评审 finding F-1）任一活跃就续租，
  // 都没了就归还额度（AC-4 的失败 / 中止归还路径 + AC-5 的租约心跳）。
  modelGate.attachLiveRunProbe(async (conversationId) => {
    const live = await harness.snapshot(LiveDoc, Number(conversationId), context);
    return { run: Boolean(live?.run), compaction: (live?.compactions?.length ?? 0) > 0 };
  });
  // 闸门心跳：对账 + 租约过期回收（AC-4 / AC-5）。harness 关闭时由 closeModelGate 停掉。
  modelGate.startHeartbeat();

  // Agent 定义的真相已切到数据库（票 #156 / spec #153）：绑定存储层，并执行
  // 旧文件层的一次性导入迁移（幂等：已导入的 key 跳过，只清理残留旧文件）。
  // 迁移失败时旧文件仍在磁盘上（原子导入），但此时数据库为空 —— 继续启动会让
  // 所有助理/Agent 静默变成默认配置，所以如实报错阻止启动。
  initAgentDefStore({ harness, context });
  try {
    const result = await migrateAgentDefinitionsFromFileLayer();
    if (result.imported.length > 0) {
      console.log(`[agents] 已把 ${result.imported.length} 个旧 .md 定义导入数据库并清理旧文件`);
    }
  } catch (error) {
    throw new Error(`Agent 定义文件层导入迁移失败（旧文件仍在磁盘上，可修复后重启）：${error.message}`, { cause: error });
  }

  return { harness, context, PiBoxExtension: piBoxExt, SubagentExtension, mcpBridge, modelGate };
}

/** 停掉某个运行时里闸门的心跳（harness 关闭 / 运行时重建时调用；幂等）。 */
export function closeModelGate(runtime) {
  try { runtime?.modelGate?.close(); } catch { /* 关停不抛 */ }
}

/** 取某个 harness 的闸门（没装 / 已关 → null；转发代理穿透到裸 harness）。 */
export function modelGateOf(harness) {
  try {
    return harness?.[MODEL_GATE] ?? null;
  } catch {
    return null;
  }
}

/** 给定 harness，为项目目录里的每个项目确保有一个主会话（项目助理）。
 *  归属判定收口（AC-10）：已标记待销毁与孤儿会话不计入，重建同名项目不会把历史残留当主会话。 */
export async function ensureProjectConversations(harness) {
  const projects = await listProjects();
  const existing = new Set(projects);
  const state = await pendingDestroyState();
  const { items: records } = await harness.commit((tx) => tx.scanConversations({}, 1000, undefined), context);
  const cwdToId = new Map();
  // 已降级的会话不再读它的文档（一去读就 again failed）：启动对账时直接跳过。
  const degradedIds = new Set(listDegraded().map((item) => String(item.id)));
  for (const rec of records) {
    if (rec.owner !== null && rec.owner !== undefined) continue;
    if (degradedIds.has(String(rec.id))) continue;
    try {
      const meta = await harness.snapshot(ConversationMeta, rec.id, context);
      if (exclusionReason(rec.id, meta, existing, state)) continue;
      const agent = await harness.snapshot(AgentDoc, rec.id, context);
      if (agent?.cwd) cwdToId.set(agent.cwd, rec.id);
    } catch (error) {
      // 会话级故障隔离（票 #75）：这个会话的文档读不出来 → 标成降级；但 durable 会话已被这一下
      // 打 failed，后续读取都会失败 —— 抛一个带 code 的错误，让 runtime.boot() 重建 harness 后重试。
      const record = await markDegraded(rec.id, error);
      console.error(`[snapshot] 启动对账时会话 #${rec.id} 已降级：${record.error}`);
      const failure = new Error(`会话 #${rec.id} 的文档损坏，已标记为降级会话`);
      failure.code = "CONVERSATION_DEGRADED";
      failure.conversationId = String(rec.id);
      failure.cause = error;
      throw failure;
    }
  }
  for (const name of projects) {
    const cwd = projectCwd(name);
    if (cwdToId.has(cwd)) continue;
    if (name !== META_PROJECT) await mkdir(cwd, { recursive: true });
    const assistant = await loadAssistant(name);
    const agents = await listAgents(name);
    const mainModel = resolveAgentModel(assistant.model);
    const mainCompaction = compactionFor(assistant, mainModel);
    const conv = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: mainModel,
          instructions: await assistantInstructions(name, assistant, agents),
          tools: resolveAssistantTools(assistant.tools, assistant.mcps, assistant.mcpTools),
          cwd,
          // 票 #112 AC-1：新建项目主会话按该模型的窗口换算压缩配置写入（未启用时 null = 不写）。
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
    cwdToId.set(cwd, conv.id);
    const tag = name === META_PROJECT ? "元项目" : "项目";
    console.log(`[project] 新建${tag}会话 #${conv.id} → ${name}`);
  }
  // 定义以数据库为配置源（票 #156）；每次启动都对账，修复上次保存后、configure 前崩溃造成的漂移。
  await syncAllConfig(harness);
}

/** 从页面为某个角色创建独立持久会话；以项目主会话为根，但不读写主会话历史。
 *  找主会话时排除已标记待销毁与孤儿会话（AC-10）。 */
export async function createRoleConversation(harness, projectName, actorType, actorName = null) {
  const cwd = projectCwd(projectName);
  const existing = new Set(await listProjects());
  const state = await pendingDestroyState();
  const { items: records } = await harness.commit((tx) => tx.scanConversations({}, 1000, undefined), context);
  let mainId = null;
  for (const record of records) {
    if (record.owner != null) continue;
    if (isDegraded(record.id)) continue; // 降级会话不读文档（会把 durable 会话再打 failed）
    const meta = await harness.snapshot(ConversationMeta, record.id, context);
    if (exclusionReason(record.id, meta, existing, state)) continue;
    const agent = await harness.snapshot(AgentDoc, record.id, context);
    if (agent?.cwd === cwd) {
      mainId = record.id;
      break;
    }
  }
  if (mainId == null) throw new Error(`找不到项目“${projectName}”的主会话`);

  let config;
  let resolvedActorName;
  let agentPath = null;
  let agentDepth = 0;
  if (actorType === "assistant") {
    const assistant = await loadAssistant(projectName);
    const agents = await listAgents(projectName);
    const assistantModel = resolveAgentModel(assistant.model);
    const assistantCompaction = compactionFor(assistant, assistantModel);
    config = {
      model: assistantModel,
      instructions: await assistantInstructions(projectName, assistant, agents),
      tools: resolveAssistantTools(assistant.tools, assistant.mcps, assistant.mcpTools),
      cwd,
      ...(assistantCompaction ? { compaction: assistantCompaction } : {}),
    };
    // 票 #179 AC-7：助理角色的 actorName 同样取定义里的当前名字。
    resolvedActorName = assistantDisplayName(projectName, assistant);
  } else if (actorType === "agent") {
    const def = await loadEnabledAgentDef(projectName, actorName);
    if (!def) {
      // 区分两种失败：压根没这个 Agent，还是有但不在助理的直属层。
      const nested = (await listAgentTree(projectName)).find((node) => node.path === actorName);
      throw new Error(nested
        ? `Agent“${actorName}”是嵌套 Agent，暂不能直接作为会话角色；请等它的上级派发`
        : `Agent“${actorName || ""}”不存在或未在当前项目启用`);
    }
    const agentModel = resolveAgentModel(def.model);
    const agentCompaction = compactionFor(def, agentModel);
    config = {
      model: agentModel,
      instructions: def.instructions,
      tools: await resolveSessionToolsForAgent(projectName, def.path, def),
      cwd,
      ...(agentCompaction ? { compaction: agentCompaction } : {}),
    };
    resolvedActorName = def.name;
    agentPath = def.path ?? def.name;
    agentDepth = agentPath.split("/").length;
  } else {
    throw new Error("会话角色必须是 assistant 或 agent");
  }

  // Anchor 与 owned conversation 必须在同一个 transaction 内创建，避免 terminal owner 竞态。
  const conversationId = await harness.commit(async (tx) => {
    const anchor = await tx.createTask(AnchorTask, null, {
      ownership: { kind: "conversation" },
      conversationId: mainId,
      background: true,
    });
    const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
    await configure(tx, child.id, config);
    await setConversationMeta(tx, child.id, {
      project: projectName,
      actorType,
      actorName: resolvedActorName,
      agentPath,
      agentDepth,
      source: "manual",
      title: "手动会话",
      parentConversationId: String(mainId),
      createdAt: new Date().toISOString(),
    });
    return child.id;
  }, context);
  return String(conversationId);
}

/** 一次同步操作期间复用的「会话归属索引」（票 #131）。
 *  配置同步不再对每个会话都物化 AgentDoc 文档（那会随会话总数线性增长，且每次读都让 durable 刷新落盘）：
 *  先用一次全量会话列表扫出候选，再按 ConversationMeta.project 收窄到本项目，
 *  只有 meta 缺失的历史会话才回退读 AgentDoc 的 cwd 判定。
 *  索引在一次 syncAfterConfigChange 内共享：快照 / 助理刷新 / 子 Agent 刷新 / 改名迁移
 *  看到的是同一份候选集合与「每个会话的 AgentDoc 快照」，不会重复读文档。 */
class ConfigSyncScope {
  constructor(harness) {
    this.harness = harness;
    this.projects = null;
    this.state = null;
    this.records = null;
    this.metas = new Map();
    this.agentDocs = new Map();
  }

  /** 候选会话列表：只读一次 scan 记录（durable 不提供 cwd / project 过滤，见 #131 范围说明）。 */
  async candidates() {
    if (this.records === null) {
      const { items } = await this.harness.commit((tx) => tx.scanConversations({}, 1000, undefined), context);
      this.records = items;
    }
    return this.records;
  }

  async existingProjects() {
    if (this.projects === null) this.projects = new Set(await listProjects());
    return this.projects;
  }

  async destroyState() {
    if (this.state === null) this.state = await pendingDestroyState();
    return this.state;
  }

  /** 会话元数据（每个会话最多读一次）。 */
  async meta(conversationId) {
    const key = String(conversationId);
    if (!this.metas.has(key)) {
      this.metas.set(key, (await this.harness.snapshot(ConversationMeta, conversationId, context)) ?? null);
    }
    return this.metas.get(key);
  }

  /** 会话的 AgentDoc 快照（只对「需要 cwd 判定 / 需要回滚依据」的会话调用，每个会话最多读一次）。 */
  async agentDoc(conversationId) {
    const key = String(conversationId);
    if (!this.agentDocs.has(key)) {
      this.agentDocs.set(key, (await this.harness.snapshot(AgentDoc, conversationId, context)) ?? null);
    }
    return this.agentDocs.get(key);
  }

  /** 会话声明的项目名（ConversationMeta.project）；空 / 缺失 → null（历史会话，由 cwd 回退判定）。 */
  async declaredProject(conversationId) {
    const project = (await this.meta(conversationId))?.project;
    return typeof project === "string" && project !== "" ? project : null;
  }

  /** 归属过滤（AC-10）：返回 null 表示这个会话参与本项目同步，否则返回排除原因。 */
  async exclusion(rec) {
    const meta = await this.meta(rec.id);
    return exclusionReason(rec.id, meta, await this.existingProjects(), await this.destroyState());
  }
}

/** 同步：durable 的 instructions/model 持久化在会话上，改文件不会自动更新。保存配置后调用。 */
async function syncProjectAssistant(harness, projectName, scope = new ConfigSyncScope(harness)) {
  const cwd = projectCwd(projectName);
  const assistant = await loadAssistant(projectName);
  const agents = await listAgents(projectName);
  const instructions = await assistantInstructions(projectName, assistant, agents);
  const assistantModel = resolveAgentModel(assistant.model);
  const assistantTools = resolveAssistantTools(assistant.tools, assistant.mcps, assistant.mcpTools);
  const assistantCompaction = compactionFor(assistant, assistantModel);
  const records = await scope.candidates();
  let n = 0;
  for (const rec of records) {
    if (isDegraded(rec.id)) continue; // 降级会话不读文档（会把 durable 会话再打 failed）
    const meta = await scope.meta(rec.id);
    if (await scope.exclusion(rec)) continue;
    // 项目收窄（票 #131）：meta 指到别的项目 → 直接跳过，不为它读 AgentDoc。
    const declaredProject = await scope.declaredProject(rec.id);
    if (declaredProject && declaredProject !== projectName) continue;
    // meta 缺失的历史会话没有项目归属，只能回退读 AgentDoc 的 cwd 判定。
    if (!declaredProject) {
      const a = await scope.agentDoc(rec.id);
      if (a?.cwd !== cwd) continue;
    }
    const isLegacyMain = (rec.owner === null || rec.owner === undefined) && !meta?.actorType;
    if (!isLegacyMain && meta?.actorType !== "assistant") continue;
    await harness.commit((tx) => configure(tx, rec.id, {
      instructions,
      model: assistantModel,
      tools: assistantTools,
      // 票 #112 AC-2 / AC-5：定义改了压缩配置 → 同步时写入新换算值；未启用时不传（不改动会话既有配置）。
      ...(assistantCompaction ? { compaction: assistantCompaction } : {}),
    }), context);
    n++;
  }
  if (n > 0) console.log(`[sync] 刷新${projectName === META_PROJECT ? "元项目" : "项目"}助理会话（${projectName}）：${n} 个`);
}

export async function syncSubagentInstances(harness, projectName, agentName, { resetContext = false, scope = new ConfigSyncScope(harness) } = {}) {
  const def = await loadAgentDef(projectName, agentName);
  if (!def) return;
  const cwd = projectCwd(projectName);
  const tools = await resolveSessionToolsForAgent(projectName, agentName, def);
  const agentModel = resolveAgentModel(def.model);
  const agentCompaction = compactionFor(def, agentModel);
  const records = await scope.candidates();

  const targets = [];
  for (const rec of records) {
    if (isDegraded(rec.id)) continue; // 降级会话不读文档（会把 durable 会话再打 failed）
    // 情况一：会话本身就是这个 agent 角色（手动新建的会话、定时任务会话）。
    // 这类会话不在 Subagents 注册表里，以前两头都管不到 → 配置永远停在创建时的快照。
    const meta = await scope.meta(rec.id);
    if (await scope.exclusion(rec)) continue;
    const metaPath = meta?.agentPath ?? meta?.actorName;
    if (meta?.actorType === "agent" && metaPath === agentName && meta?.project === projectName) {
      targets.push(rec.id);
      continue;
    }
    // 情况二：主会话通过 subagent 工具 spawn 出来的子会话。
    if (rec.owner !== null && rec.owner !== undefined) continue;
    // 项目收窄（票 #131）：meta 指到别的项目 → 跳过，不为它读 AgentDoc / Subagents。
    const declaredProject = await scope.declaredProject(rec.id);
    if (declaredProject && declaredProject !== projectName) continue;
    // meta 缺失的历史会话只能回退读 AgentDoc 的 cwd 判定。
    if (!declaredProject) {
      const a = await scope.agentDoc(rec.id);
      if (a?.cwd !== cwd) continue;
    }
    const st = await harness.snapshot(Subagents, rec.id, context);
    const found = Object.entries(st?.agents ?? {}).find(([name, record]) => (record.path ?? name) === agentName);
    if (!found) continue;
    // 一名多会话（票 #59）：同一 Agent 名下的全部会话都要刷新配置。
    targets.push(...allSessionsOf(found[1]).map((session) => session.conversationId));
  }

  for (const conversationId of [...new Set(targets)]) {
    await harness.commit(
      (tx) => configure(tx, conversationId, {
        instructions: def.instructions,
        model: agentModel,
        tools,
        // 票 #112 AC-2 / AC-5：同步时重算并写入压缩配置；未启用时不传（不改动会话既有配置）。
        ...(agentCompaction ? { compaction: agentCompaction } : {}),
      }),
      context,
    );
    if (resetContext) {
      const conversation = await harness.conversation(conversationId, context);
      if (!conversation) throw new Error(`找不到Agent ${agentName} 的会话 #${conversationId}`);
      // Durable reset 只切换活跃模型上下文；历史条目仍保留供页面查看。
      // 如果会话正在执行，reset 会在当前运行边界安全落位，下一项任务使用新配置。
      await conversation.reset(undefined, context);
    }
    console.log(`[sync] 刷新Agent ${agentName} 会话 #${conversationId}${resetContext ? "，已重置活跃上下文" : ""}`);
  }
}

/** 配置同步前记录受影响会话的现有配置，失败时据此整体回滚，避免留下部分刷新的状态。
 *  票 #131：只对项目相关会话做快照——meta 指到本项目（或本次涉及的任一项目）才读 AgentDoc；
 *  meta 缺失的历史会话回退 cwd 判定；其它项目的会话连 AgentDoc 都不读。 */
async function snapshotConversationConfigs(harness, projects, scope = new ConfigSyncScope(harness)) {
  const cwds = new Set(projects.map(projectCwd));
  const projectNames = new Set(projects);
  const records = await scope.candidates();
  const snapshots = [];
  for (const rec of records) {
    if (isDegraded(rec.id)) continue; // 降级会话不读文档（会把 durable 会话再打 failed）
    const meta = await scope.meta(rec.id);
    if (await scope.exclusion(rec)) continue;
    // 项目收窄（票 #131）：meta 指到别的项目 → 跳过，不为它读 AgentDoc。
    const declaredProject = await scope.declaredProject(rec.id);
    if (declaredProject && !projectNames.has(declaredProject)) continue;
    // 没有项目归属的历史会话回退 AgentDoc 的 cwd 判定（与旧实现同口径），
    // 归属已确认（meta.project 命中本次涉及的项目）时也读一次快照，作为回滚依据。
    const agent = await scope.agentDoc(rec.id);
    if (!agent) continue;
    if (!declaredProject && !cwds.has(agent.cwd)) continue;
    snapshots.push({
      id: rec.id,
      config: {
        instructions: agent.instructions ?? null,
        model: agent.model ?? null,
        tools: agent.tools ?? null,
        // 票 #112：压缩配置也是会话配置的一部分，同步失败回滚时一并恢复（null = 清除持久化的 compaction）。
        compaction: agent.compaction ?? null,
      },
    });
  }
  return snapshots;
}

/** 把配置同步前记录下来的会话配置恢复回去。
 *  注意 AgentDoc 存的是工具名数组（或 { remove: 工具名[] }），configure 接收的是工具对象数组。 */
async function restoreConversationConfigs(harness, snapshots) {
  const toToolChange = (tools) => {
    if (tools === null || tools === undefined) return tools;
    if (Array.isArray(tools)) return tools.map((name) => ({ name }));
    if (Array.isArray(tools.remove)) return { remove: tools.remove.map((name) => ({ name })) };
    return tools;
  };
  for (const { id, config } of snapshots) {
    await harness.commit((tx) => configure(tx, id, {
      ...config,
      tools: toToolChange(config.tools),
    }), context);
  }
}


/** 保存 agent/assistant 后调用：刷新相关主会话 + 已 spawn 的直属 Agent */
export async function syncAfterConfigChange(harness, { scope, projectName, agentName }) {
  const projects = scope === "global" ? await listProjects() : [projectName];
  // 一次同步操作共享同一份会话归属索引与文档快照（票 #131）。
  const index = new ConfigSyncScope(harness);
  const snapshots = await snapshotConversationConfigs(harness, projects, index);
  try {
    for (const p of projects) {
      await syncProjectAssistant(harness, p, index);
      if (agentName) {
        try {
          await syncSubagentInstances(harness, p, agentName, { resetContext: true, scope: index });
        } catch (error) {
          // 配置先落盘；暂时不可达的 MCP 恢复后会在 reload/startup 时重新同步。
          console.error(`[sync] 暂未刷新Agent ${p}/${agentName}: ${error.message}`);
        }
      }
    }
  } catch (error) {
    try {
      await restoreConversationConfigs(harness, snapshots);
    } catch (rollbackError) {
      throw new Error(`配置同步失败且回滚会话配置未完成：${error.message}（回滚错误：${rollbackError.message}）`, { cause: error });
    }
    throw error;
  }
  // 配置已变 → 静态块缓存失效（票 #57）：Agent 树 / 助理提示词下次读取时重建。
  invalidateStaticCache();
}

/** Agent 改名 / 移动后迁移会话引用：ConversationMeta 的层级身份与各会话 Subagents 的
 *  直属 Agent 条目（key 与 record.path），保留原会话和历史（票 #11）。 */
export async function renameAgentReferences(harness, { scope, projectName, oldPath, newPath }) {
  const projects = scope === "global" ? await listProjects() : [projectName];
  const projectCwds = new Set(projects.map((name) => projectCwd(name)));
  const projectNames = new Set(projects);
  const inSubtree = (path) => path === oldPath || (typeof path === "string" && path.startsWith(`${oldPath}/`));
  const remap = (path) => newPath + path.slice(oldPath.length);
  const index = new ConfigSyncScope(harness);
  const records = await index.candidates();
  for (const record of records) {
    if (isDegraded(record.id)) continue; // 降级会话不读文档（会把 durable 会话再打 failed）
    const meta = await index.meta(record.id);
    if (await index.exclusion(record)) continue;
    // 项目收窄（票 #131）：别的项目的会话不读 AgentDoc，也不参与改名迁移。
    const declaredProject = await index.declaredProject(record.id);
    if (declaredProject && !projectNames.has(declaredProject)) continue;
    const agent = await index.agentDoc(record.id);
    if (!agent) continue;
    if (!declaredProject && !projectCwds.has(agent.cwd)) continue;
    await harness.commit(async (tx) => {
      // 1) 会话元数据里的层级身份。
      const meta = await tx.doc(ConversationMeta, record.id);
      if (meta?.actorType === "agent") {
        const path = meta.agentPath ?? meta.actorName;
        if (inSubtree(path)) {
          const next = remap(path);
          meta.agentPath = next;
          meta.actorName = next.split("/").pop();
          if (meta.title === path) meta.title = next;
        }
        if (typeof meta.parentAgentPath === "string" && inSubtree(meta.parentAgentPath)) {
          meta.parentAgentPath = remap(meta.parentAgentPath);
        }
      }
      // 2) 任意会话的 Subagents 引用（直属 Agent 用本地名做 key，record.path 带完整路径）。
      const state = await tx.doc(Subagents, record.id);
      const agents = state.agents ?? {};
      for (const [key, entry] of Object.entries({ ...agents })) {
        const path = entry?.path ?? key;
        if (!inSubtree(path)) continue;
        const nextPath = remap(path);
        const nextKey = nextPath.split("/").pop();
        if (nextKey !== key && Object.hasOwn(agents, nextKey)) {
          throw new Error(`已存在运行中的 Agent “${nextKey}”`);
        }
        if (nextKey !== key) delete agents[key];
        agents[nextKey] = { ...entry, path: nextPath };
      }
    }, context);
  }
}

/** 对账所有项目助理和已经创建的直属 Agent；启动及全局模型变更后调用。 */
export async function syncAllConfig(harness) {
  for (const projectName of await listProjects()) {
    await syncProjectAssistant(harness, projectName);
    // 整棵树：嵌套 Agent 也要同步配置（否则改了它的提示词不会生效）。
    for (const agent of await listAgentTree(projectName)) {
      try {
        await syncSubagentInstances(harness, projectName, agent.path ?? agent.name);
      } catch (error) {
        // 单个历史配置有误不应阻止守护进程启动；下一次保存时 API 会拒绝非法工具名。
        console.error(`[sync] 跳过无效 agent 配置 ${projectName}/${agent.path ?? agent.name}: ${error.message}`);
      }
    }
  }
  // 全量对账（启动 / MCP reload 后）静态块缓存失效（票 #57）：工具目录与 Agent 树可能已变。
  invalidateStaticCache();
}

/**
 * 把 LiveState 折叠成前端可消费的 agent 状态字符串。
 *
 * 排队等额度（AC-10 / ADR 0015「排队中」一档）排在 running 之前：会话有活跃运行（`live.run`）
 * 但还没拿到模型并发额度 —— 它既不是运行中（尚未持有额度、还没真正开始），也不是
 * waiting-tool（还没跑到工具），也不是 idle。`queued` 这个值就是「排队中」的独立状态。
 */
export function deriveAgentStatus(live, { queued = false } = {}) {
  if (queued) return "queued";
  if (!live?.run) return "idle";
  const tools = live.tools ?? [];
  // 有工具正在跑（产生输出 / 等待 IO）→ running；其它工具都已结束但至少存在 → waiting-tool。
  if (tools.some((t) => t.status === "running")) return "running";
  if (tools.length > 0) return "waiting-tool";
  return "running";
}

/** 状态活跃度排序：取「最活跃的那个会话」代表一个 Agent / 助理（排队中高于 running）。 */
const ACTOR_STATUS_RANK = { queued: 5, running: 4, "waiting-tool": 3, pending: 2, idle: 1 };

/**
 * 把某个项目的会话聚合成左栏要的两份状态：
 *   agents    —— { [agentPath]: { status, conversationId, conversationIds } }，只收 actorType=agent；
 *   assistant —— { status, conversationId, conversationIds }，收 actorType=assistant 的全部会话。
 * 助理不在 agents 目录里（那是Agent 的清单），但左栏「助理」行的 ⚙ 也要表达状态，所以单算一份。
 * 状态按 Agent 路径聚合，不同层级的同名 Agent 不互相串状态；同一路径多个会话取最活跃的，id 全留。
 */
export function aggregateActorStatus(projectConversations) {
  const agents = {};
  const assistant = { status: "idle", conversationId: null, conversationIds: [] };
  const bump = (entry, conv) => {
    entry.conversationIds.push(conv.id);
    if ((ACTOR_STATUS_RANK[conv.status] ?? 0) > (ACTOR_STATUS_RANK[entry.status] ?? 0)) {
      entry.status = conv.status ?? "idle";
      entry.conversationId = conv.id;
    }
  };
  for (const conv of projectConversations) {
    const identity = conv.agentPath ?? conv.actorName;
    if (conv.actorType === "agent" && identity) {
      const entry = agents[identity] ?? { status: "idle", conversationId: conv.id, conversationIds: [] };
      bump(entry, conv);
      agents[identity] = entry;
    } else if (conv.actorType === "assistant") {
      bump(assistant, conv);
    }
  }
  return { agents, assistant };
}

/**
 * 上下文占用摘要（纯函数，便于单测）。
 *
 * token 优先用实测：provider 会在 assistant 消息里报 usage，`calculateContextTokens` 就是那次请求的真实
 * 上下文大小；只有它之后的消息才需要估算。没有 usage（例如纯本地跑出来的历史）时全部按估算走。
 * `estimated` 恒给出：没有实测时它就是唯一答案；有实测时它≈实测+尾部长度的估算。
 * 图片单列字节数，因为 token 估算里一张图恒为 4800 chars，跟真实体积无关。
 */
export function summarizeContext({ messages, contextWindow, compactions = [], failure = null, limits = imageBudgetLimits() }) {
  // 请求级图片预算会先把老图换成占位，所以「实际发出去」的 token 和字节都要按裁剪后的算，
  // 同时保留裁剪前的存量数字，前端才能显示「309 张 232MB → 本轮 7.8MB」这种对比。
  const bounded = boundImages(messages, limits).messages;
  const stored = sumInlineImages(messages);
  const sending = sumInlineImages(bounded);

  let measured = null;
  for (let index = bounded.length - 1; index >= 0; index--) {
    const message = bounded[index];
    if (message?.role !== "assistant") continue;
    const tokens = calculateContextTokens(message.usage ?? {});
    if (tokens > 0) {
      measured = { index, tokens };
      break;
    }
  }
  const from = measured === null ? 0 : measured.index + 1;
  let estimated = measured?.tokens ?? 0;
  for (const message of bounded.slice(from)) estimated += estimateMessageTokens(message);
  const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : null;
  return {
    messages: messages.length,
    tokens: { measured: measured?.tokens ?? null, estimated },
    contextWindow: window,
    ratio: window === null ? null : estimated / window,
    images: { ...stored, sending },
    budget: { triggerBytes: limits.triggerBytes, targetBytes: limits.targetBytes },
    compactions,
    failure,
  };
}

/** 会话的压缩策略摘要（票 #114）：前端上下文占用的黄/红颜色要跟「该会话实际生效的自动压缩时刻」一致，
 *  所以这里把 durable 按同一套百分比（#111 换算 → #112 写进 AgentDoc.compaction）算出的 token 阈值原样透出。
 *  - enabled：该会话是否开着自动压缩（false 时前端沿用原有 0.8 / 0.95 提醒语义）；
 *  - reserveTokens / backgroundTokens：durable 的 CompactionPolicy 字段（生成阻塞 = contextWindow − reserveTokens，
 *    后台压缩起点 = 阻塞 − backgroundTokens，与 durable 的 thresholdCompaction 同一口径）；
 *  - 未配置（旧会话没有 AgentDoc.compaction）→ 仍返回同一形状 { enabled:false, reserveTokens:null, backgroundTokens:null }，
 *    前端据此回落原有提醒语义（不靠缺字段判断）。
 *  纯取值，不另算百分比：阈值就是后台已经换算并写入会话的那一份。 */
function contextCompactionOf(agent) {
  const compaction = agent?.compaction;
  const nonNegativeInt = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
  const reserveTokens = nonNegativeInt(compaction?.reserveTokens);
  const backgroundTokens = nonNegativeInt(compaction?.backgroundTokens);
  if (compaction?.enabled !== true || reserveTokens === null || backgroundTokens === null) {
    return { enabled: false, reserveTokens: null, backgroundTokens: null };
  }
  return { enabled: true, reserveTokens, backgroundTokens };
}

/** 某个会话的上下文占用：取当前活跃上下文 + 正在跑的压缩任务 + 该会话的压缩策略（#114）。 */
export async function conversationContextSummary(harness, conversation) {
  const conversationId = Number(conversation.id);
  const view = await conversation.context(context);
  const agent = await harness.snapshot(AgentDoc, conversationId, context);
  const ref = agent?.model;
  const model = ref === undefined ? undefined : models.getModel(ref.provider, ref.modelId);
  const live = await harness.snapshot(LiveDoc, conversationId, context);
  return {
    conversationId: String(conversationId),
    model: ref ? `${ref.provider}/${ref.modelId}` : null,
    ...summarizeContext({
      messages: view.messages ?? [],
      contextWindow: model?.contextWindow,
      compactions: live?.compactions ?? [],
      failure: live?.compactionFailure ?? null,
    }),
    // 票 #114 AC-2/AC-3：颜色阈值取自该会话的压缩配置（与后端换算同一份 token 数），不是前端硬编码。
    compaction: contextCompactionOf(agent),
  };
}

/** 给没有 ConversationMeta 的历史派发会话补齐归属（兼容旧数据；新会话由 spawn 直接写入元数据）。
 *  从助理会话出发沿 Subagents 文档逐层遍历，父在 Agent 层时一并记录直接上级的 Agent 路径。 */
export async function backfillLegacySpawnedSessions(conversations, project, loadSubagents) {
  const byId = new Map(conversations.map((item) => [item.id, item]));
  const queue = conversations.filter((item) => item.project === project && item.actorType === "assistant");
  const visited = new Set();
  while (queue.length > 0) {
    const parent = queue.shift();
    if (visited.has(parent.id)) continue;
    visited.add(parent.id);
    const spawned = (await loadSubagents(parent.id))?.agents ?? {};
    const parentPath = parent.actorType === "agent" ? (parent.agentPath ?? parent.actorName) : null;
    for (const [name, record] of Object.entries(spawned)) {
      // 一名多会话（票 #59）：一个 Agent 注册项下可能有多个会话，全部回填。
      for (const session of allSessionsOf(record)) {
        const child = byId.get(String(session.conversationId));
        if (!child) continue;
        if (!child.actorType) {
          const childPath = record.path ?? name;
          child.project = project;
          child.actorType = "agent";
          child.actorName = childPath.split("/").pop() || name;
          child.agentPath = childPath;
          child.agentDepth = childPath.split("/").length;
          child.parentAgentPath = parentPath;
          child.source = "subagent";
          child.title = childPath;
          child.parentConversationId = parent.id;
        } else if (child.actorType === "agent" && !child.parentAgentPath) {
          // 已有会话元数据但缺直接上级路径（本字段加入前产生的嵌套会话）：从父会话或自身路径补齐。
          child.parentAgentPath = parentPath ?? directParentAgentPath(child);
        }
        if (child.actorType === "agent") queue.push(child);
      }
    }
  }
  return conversations;
}

/** 会话扫描：分页取完全部会话（票 #57 AC-4）。
 *  旧实现写死 limit=1000，超出后静默截断（快照少显示会话）；
 *  这里按游标继续翻页直到没有下一页。其它调用点（项目删除 / 定时任务列表）
 *  不在本票范围内，保持原样。 */
const CONVERSATION_SCAN_PAGE = 1000;

async function scanAllConversations(harness) {
  return harness.commit(async (tx) => {
    const records = [];
    let cursor;
    for (;;) {
      const page = await tx.scanConversations({}, CONVERSATION_SCAN_PAGE, cursor);
      records.push(...page.items);
      if (page.next === undefined) break;
      cursor = page.next;
    }
    return records;
  }, context);
}

/** 读一个文档快照，失败就返回 undefined（容错路径上用来补项目归属，失败不影响主流程）。 */
async function safeSnapshot(harness, token, id) {
  try {
    return await harness.snapshot(token, id, context);
  } catch {
    return undefined;
  }
}

/** 会话元数据里的项目名（降级记录用来标出坏会话属于哪个项目）。 */
function metaProjectOf(meta) {
  return meta?.project ?? null;
}

/**
 * 快照的单轮实现（票 #57 的动静分离装配 + 票 #75 的逐会话容错体）。
 * 逐会话 try/catch：一个会话的文档物化失败只把那个会话标成降级，其余会话照常进快照。
 * 但 durable 的失败粒度是整个会话（storage_failed）：一旦某个文档抛错，这个 harness 之后
 * 的所有读取都会报 `SessionFailed`，所以命中后立刻停下（不再试后面的会话），把
 * `sessionFailed` 交给 boxSnapshotParts 去触发运行时恢复。
 * 会话扫描走 #57 的分页取全（scanAllConversations），不受容错影响。
 */
async function buildBoxSnapshotParts(harness, { staticFresh = false } = {}) {
  // AC-10：排队等额度的会话要有可判定的独立状态值（queued）。
  const gate = modelGateOf(harness);
  const scanned = await scanAllConversations(harness);

  // 1.5.0 移除了 harness.taskGraph()：改成取一次 watch 的当前值就停掉（旧代码从不 stop，本身就是泄漏）。
  const graphWatch = await harness.watchTaskGraph(context);
  const taskGraph = graphWatch.value;
  await graphWatch.stop();
  const infoById = new Map();
  let sessionFailed = false;
  let failedConversationId = null;
  // 已降级的会话不再快照它的文档（一去读就 again failed）：只留在降级列表里。
  const degradedIds = new Set(listDegraded().map((item) => String(item.id)));
  // 只保留这次能安全读的会话（降级的 / 撞上会话级故障之后的一律不进正常列表）。
  const records = [];
  for (const rec of scanned) {
    const id = String(rec.id);
    if (degradedIds.has(id)) continue;
    try {
      const agent = await harness.snapshot(AgentDoc, rec.id, context);
      const meta = await harness.snapshot(ConversationMeta, rec.id, context);
      const live = await harness.snapshot(LiveDoc, rec.id, context);
      records.push(rec);
      if (agent) infoById.set(id, {
        cwd: agent.cwd,
        instructions: agent.instructions,
        meta,
        // AC-10：排队等额度的会话是独立一档状态（queued），与 running / waiting-tool / idle 区分开。
        status: deriveAgentStatus(live, { queued: gate?.isQueued(id) === true }),
        // 票 #211「模型运行」视图需要的字段：目标模型 / 活跃运行 / 活跃压缩 /
        // 运行记录关联键。都放在内部 info 里，不进会话摘要（快照瘦身守卫）。
        model: agent?.model?.provider && agent?.model?.modelId
          ? `${agent.model.provider}/${agent.model.modelId}` : null,
        hasRun: Boolean(live?.run),
        scheduleRunId: meta?.scheduleRunId ?? null,
        compactions: (Array.isArray(live?.compactions) ? live.compactions : []).map((entry) => ({
          taskId: entry?.taskId ?? null,
          trigger: entry?.trigger ?? null,
          blocking: entry?.blocking === true,
          attempt: Number.isInteger(entry?.attempt) ? entry.attempt : null,
        })),
      });
    } catch (error) {
      // 这个会话的文档损坏 / 物化失败：标成降级（从正常列表隔离），并停下等运行时恢复。
      const project = metaProjectOf(await safeSnapshot(harness, ConversationMeta, rec.id)) ?? null;
      const record = await markDegraded(id, error, { project });
      console.error(`[snapshot] 会话 #${id} 已降级：${record.error}`);
      sessionFailed = true;
      failedConversationId = id;
      break;
    }
  }
  // SSE 只发送会话摘要；完整 entries 由 /api/conversation 在用户打开时按需读取。
  const conversations = records.map((record) => {
    // 只下发前端真正需要的字段。会话级 instructions（每个会话创建时快照的提示词）
    // 在真实数据里能占快照体积的 90%+，而前端展示用的是 assistantByProject 里的
    // 助理当前提示词，从不读这份历史快照——它只会把每次 SSE 推送撑到 MB 级。
    const c = {
      id: String(record.id),
      owner: record.owner ?? null,
    };
    const info = infoById.get(c.id) ?? {};
    const cwd = info.cwd ?? null;
    const project = projectFromCwd(cwd);
    const meta = info.meta ?? {};
    return {
      ...c,
      project: meta.project ?? project,
      actorType: meta.actorType ?? null,
      actorName: meta.actorName ?? null,
      agentPath: meta.agentPath ?? null,
      agentDepth: meta.agentDepth ?? null,
      source: meta.source ?? null,
      title: meta.title ?? null,
      parentConversationId: meta.parentConversationId ?? null,
      parentAgentPath: directParentAgentPath(meta),
      scheduleId: meta.scheduleId ?? null,
      createdAt: meta.createdAt ?? null,
      // 票 #149 AC-4：「人类介入过」标记随快照下发；旧会话缺字段按 false（未介入）读。
      humanIntervened: meta.humanIntervened ?? false,
      status: info.status ?? "idle",
    };
  });
  const projects = await listProjects();
  // AC-1/AC-10：已删项目（含待销毁账里的会话）与孤儿会话立即从快照隐藏；
  // 库里行的物理清理由离线维护窗口执行（cleanDestroyedProjects），不在请求路径上做。
  const destroyState = await pendingDestroyState();
  const projectSet = new Set(projects);
  const activeConversations = conversations.filter((c) =>
    !destroyState.conversationIds.has(Number(c.id)) && (c.project == null || projectSet.has(c.project)));
  // 静态块（缓存）：Agent 树 / 助理 / 图标 / 定时任务配置 / 工具目录。
  const staticParts = await getStaticBlocks({ fresh: staticFresh });
  const agentsStatus = {}; // { [project]: { [name]: { status, conversationId } } }
  const assistantStatus = {}; // { [project]: { status, conversationId, conversationIds } }
  for (const p of projects) {
    agentsStatus[p] = {};
    // 旧的独立定时会话没有 ConversationMeta；从持久化运行记录补齐归属。
    for (const run of staticParts.runsByProject[p] ?? []) {
      const conversation = activeConversations.find((item) => item.id === String(run.conversationId));
      // assistant 模式的运行记录也会指向 ownerless 主会话，不能把主会话误标成定时任务会话。
      if (!conversation?.owner || conversation.actorType) continue;
      conversation.project = p;
      conversation.actorType = "assistant";
      conversation.actorName = "助理";
      conversation.source = "schedule";
      conversation.title = run.scheduleName;
      conversation.scheduleId = run.scheduleId;
      conversation.scheduleRunId = run.id;
      conversation.createdAt = run.triggeredAt;
    }
    // 主会话：找到该项目主会话（ownerless 且 cwd 是该项目）。
    const mainConv = activeConversations.find((c) => c.project === p && !c.owner);
    if (mainConv && !mainConv.actorType) {
      mainConv.actorType = "assistant";
      mainConv.actorName = "助理";
      mainConv.source = "main";
      mainConv.title = "项目主会话";
    }
    // 历史派发会话没有 ConversationMeta：从助理/Agent 会话的 Subagents 文档逐层回填归属。
    await backfillLegacySpawnedSessions(
      activeConversations,
      p,
      (id) => harness.snapshot(Subagents, Number(id), context),
    );
    // 统一聚合（含手动创建、定时任务派生的 agent 会话，不只是 spawn 出来的）：
    // 同名 Agent 可能有多个会话，状态取最活跃的那个，并保留全部会话 id 供未读判断。
    const aggregated = aggregateActorStatus(activeConversations.filter((conv) => conv.project === p));
    agentsStatus[p] = aggregated.agents;
    assistantStatus[p] = aggregated.assistant;
  }
  // 票 #211「模型运行」视图：按模型分组列出正在吃模型的运行 + 排队等待。
  // 排队数据来自闸门账本（#209 的 queuedSnapshot）；定时任务运行记录来自静态块
  // （runsByProject，TTL 缓存 2s）；服务端不算已等待时长（前端用 enqueuedAt 现算，
  // 避免每秒快照都变化把「只推变化」的 SSE 打满）。
  // 票 #219：分组上限只从 config.json 的 modelLimits 取（与闸门执行同一个数据源），
  // 候选解析用 configSourceIdsFor（实例 id minimax → 配置来源 minimax-cn 也能命中）。
  // 读不到配置时按「全部不限」降级，不把快照变成故障源。
  const limitsCfg = await loadConfig().catch(() => null);
  const modelRuns = buildModelRuns(
    activeConversations.map((c) => {
      const info = infoById.get(c.id) ?? {};
      return {
        id: c.id,
        project: c.project ?? null,
        title: c.title ?? null,
        status: c.status ?? "idle",
        source: c.source ?? null,
        scheduleId: c.scheduleId ?? null,
        // 运行记录关联键（occurrenceId）在内部 info 里：会话摘要不下发该字段（快照瘦身守卫）。
        scheduleRunId: c.scheduleRunId ?? info.scheduleRunId ?? null,
        model: info.model ?? null,
        hasRun: info.hasRun === true,
        compactions: info.compactions ?? [],
      };
    }),
    {
      queued: gate?.queuedSnapshot?.() ?? [],
      scheduleRuns: Object.values(staticParts.runsByProject ?? {}).flat(),
      limits: limitsCfg?.modelLimits ?? {},
      candidatesOf: configSourceIdsFor,
    },
  );
  const snapshotConversations = selectSnapshotConversations(activeConversations);
  const dynamic = {
    // 票 #167 快照瘦身：conversations 不再无条件全量下发，只带「活跃会话 + 最近
    // SNAPSHOT_CONV_RECENT_LIMIT 条」；其余历史会话由客户端按当前选中 actor 通过
    // /api/conversations/query（游标 + 过滤条件）按需拉取。coverage 标记告诉客户端
    // 这份列表是不完整的（AC-2：客户端据此补拉，不得静默少显示）。
    conversations: snapshotConversations,
    convCoverage: conversationCoverage(activeConversations, snapshotConversations.length),
    // 交给 boxSnapshotParts：这次快照撞上了会话级故障（durable 会话已 failed），需要重建运行时后再快照。
    ...(sessionFailed ? { sessionFailed: true, failedConversationId } : {}),
    taskGraph,
    model: currentModel,
    hasKey: getHasKey(),
    projects,
    metaProject: META_PROJECT,
    metaDir: META_DIR,
    agentsStatus,
    assistantStatus,
    modelRuns,
  };
  // fullConversations：瘦身前的全量会话摘要（同一扫描/回填/销毁过滤口径），
  // 仅供 queryConversationSummaries 内部使用；boxSnapshotParts 会把它剥掉，
  // 不进任何对外通道（AC-4：两个对外通道的会话集合口径一致，都是瘦身后的集合）。
  return { dynamic, static: { blocks: staticParts.blocks, versions: staticParts.versions }, fullConversations: activeConversations };
}

// ── 票 #167：会话摘要按需下发（快照瘦身）──

/** 快照默认携带的「最近会话」条数（活跃会话不受此限，全部携带）。 */
export const SNAPSHOT_CONV_RECENT_LIMIT = 60;

/** 「活跃」状态集合：非 idle 的会话一律随快照下发（状态变化必须立即可见）。 */
const ACTIVE_CONVERSATION_STATUSES = new Set(["running", "waiting-tool", "queued"]);

/**
 * 从全量会话摘要里选出随快照下发的子集：活跃会话 ∪ 最近 recentLimit 条。
 * 排序口径与前端分桶一致（createdAt 降序，缺失视为最旧；同刻按 id 降序），
 * 保证两个客户端看到的「最近 N 条」是同一批。
 */
export function selectSnapshotConversations(conversations, { recentLimit = SNAPSHOT_CONV_RECENT_LIMIT } = {}) {
  const keep = new Set();
  for (const c of conversations) {
    if (ACTIVE_CONVERSATION_STATUSES.has(c.status)) keep.add(String(c.id));
  }
  const createdAtOf = (c) => (Number.isFinite(Number(c.createdAt)) ? Number(c.createdAt) : 0);
  const ranked = [...conversations].sort((a, b) =>
    createdAtOf(b) - createdAtOf(a) || String(b.id ?? "").localeCompare(String(a.id ?? "")));
  for (const c of ranked.slice(0, recentLimit)) keep.add(String(c.id));
  // 保持入参顺序（扫描序），只过滤不重排：减少 SSE 差量帧里的位置抖动。
  return conversations.filter((c) => keep.has(String(c.id)));
}

/** 瘦身标记：告诉客户端本次快照的会话列表是不完整子集，全量见 /api/conversations/query。 */
export function conversationCoverage(allConversations, selectedCount = null) {
  return {
    total: allConversations.length,
    rule: "active+recent",
    recentLimit: SNAPSHOT_CONV_RECENT_LIMIT,
    ...(selectedCount == null ? {} : { included: selectedCount }),
  };
}

/**
 * 历史会话按需查询（票 #167 AC-3 接口契约）：
 *   GET /api/conversations/query?project=&actorType=&agentPath=&cursor=&limit=
 *   → { conversations: [...], nextCursor: string|null, total }
 * 过滤口径与快照同一扫描管线（同一摘要形状、同一销毁/降级/归属回填过滤，AC-4）；
 * 游标 = 确定性排序（createdAt 升序、缺失视为 0；同刻按 id 升序）上的偏移量字符串；
 * 翻页期间若有新会话插入可能重复/漏项，客户端按 id 去重合并即可（契约如此声明）。
 */
export async function queryConversationSummaries(harness, {
  project = null, actorType = null, agentPath = null, cursor = null, limit = 200,
} = {}) {
  const built = await buildBoxSnapshotParts(harness, { staticFresh: false });
  let list = built.fullConversations;
  if (project) list = list.filter((c) => c.project === project);
  if (actorType) list = list.filter((c) => c.actorType === actorType);
  if (agentPath) list = list.filter((c) => (c.agentPath ?? c.actorName) === agentPath);
  const createdAtOf = (c) => (Number.isFinite(Number(c.createdAt)) ? Number(c.createdAt) : 0);
  const idOf = (c) => {
    const n = Number(c.id);
    return Number.isSafeInteger(n) ? n : Number.MAX_SAFE_INTEGER;
  };
  list = [...list].sort((a, b) => createdAtOf(a) - createdAtOf(b)
    || (idOf(a) - idOf(b) || String(a.id ?? "").localeCompare(String(b.id ?? ""))));
  const total = list.length;
  const maxLimit = Math.min(Math.max(Math.trunc(Number(limit)) || 200, 1), 500);
  let offset = 0;
  if (cursor !== null && cursor !== "") {
    const parsed = Number(cursor);
    if (Number.isInteger(parsed) && parsed >= 0) offset = parsed;
  }
  const page = list.slice(offset, offset + maxLimit);
  const nextOffset = offset + maxLimit;
  return {
    conversations: page,
    nextCursor: nextOffset < total ? String(nextOffset) : null,
    total,
  };
}

/** 快照动静分离装配（票 #57 + 票 #75）：
 *    dynamic —— 会话、任务图、模型、项目与状态聚合：每次推送都要重算；
 *    static  —— Agent 定义树 / 助理提示词 / 项目图标 / 定时任务配置 / 工具目录：
 *               经 snapshot-cache 缓存并带内容哈希版本号，SSE 只推变化块。
 *  返回 { dynamic, static: { blocks, versions } }。
 *
 *  会话级故障隔离（票 #75 / ADR 0010）：单个会话的文档物化失败不再让整个快照 / 状态接口失败。
 *  第一次遇到坏会话 → 它被标记为降级（从正常列表隔离）并触发运行时恢复（重建 harness，会话已
 *  failed 时只有重建才能继续读）；恢复完成后再跑一次，把其余会话补齐。
 *  降级会话（degradedConversations）与修复指引（repair）随 dynamic 一起下发（单独可查见 /api/degraded）。
 */
export async function boxSnapshotParts(harness, { staticFresh = false } = {}) {
  let parts = await buildBoxSnapshotParts(harness, { staticFresh });
  if (parts.dynamic.sessionFailed) {
    const failedId = parts.dynamic.failedConversationId ?? null;
    const pending = requestRecovery({ reason: "session-failed", conversationId: failedId });
    if (pending) {
      try {
        await pending;
        parts = await buildBoxSnapshotParts(harness, { staticFresh });
      } catch (error) {
        console.error("[snapshot] 恢复后重建快照失败:", error?.message ?? error);
      }
    }
  }
  // fullConversations 是查询端点的内部数据，不进对外通道（AC-4）。
  delete parts.fullConversations;
  delete parts.dynamic.sessionFailed;
  delete parts.dynamic.failedConversationId;
  // 降级会话：从正常会话列表隔离，单独列出来；可被单独查询（/api/degraded?id=）。
  parts.dynamic.degradedConversations = listDegraded();
  parts.dynamic.repair = repairGuidance();
  return parts;
}

/** 完整快照（/api/state 等一次性读取用）：动静两部分展平成旧字段布局 + staticVersions。
 *  staticFresh=true 时强制重建静态缓存（用户触发的读取不走缓存，保证保存后立即看到新配置）。 */
export async function boxSnapshot(harness, { staticFresh = false } = {}) {
  const { dynamic, static: staticParts } = await boxSnapshotParts(harness, { staticFresh });
  const { agents, assistants, icons, schedules, tools } = staticParts.blocks;
  return {
    ...dynamic,
    agentsByProject: agents.agentsByProject,
    projectIcons: icons.projectIcons,
    globalAgents: agents.globalAgents,
    metaAgents: agents.metaAgents,
    assistantByProject: assistants.assistantByProject,
    schedulesByProject: schedules.schedulesByProject,
    availableTools: tools.availableTools,
    toolCatalog: tools.toolCatalog,
    mcpCatalog: tools.mcpCatalog,
    staticVersions: staticParts.versions,
  };
}
