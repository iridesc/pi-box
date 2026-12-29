// Harness 创建 + 项目主会话管理 + 配置同步（首屏快照已拆到 box-snapshot.mjs，票 #324）
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createRegistry, defineExtension, Harness, configure, LiveDoc } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { CodemodeSandboxWithDefaultTimeout } from "./codemode-sandbox.mjs";
import { AgentDoc } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { initAgentDefStore, migrateAgentDefinitionsFromFileLayer } from "./agent-def-store.mjs";
import { ensurePiBoxSelfMcpRecord, ensureMetaAssistantSelfMcp } from "./mcp-self-default.mjs";
import { bindConfigDocs, migrateLegacyConfigFiles } from "./config-docs.mjs";
import { bindBlobStore } from "./blob.mjs";
import { MODEL_GATE } from "./model-gate-handle.mjs";
import { TOOL_WATCHDOG } from "./tool-watchdog-handle.mjs";
import { createToolWatchdogRunner } from "./tool-watchdog.mjs";
import { scanAllConversations } from "./conversation-scan.mjs";
import { createProjectConversation } from "./project-conversation.mjs";

import { DATA_DIR, META_PROJECT, projectCwd } from "./paths.mjs";
import { acquireDataDirLock } from "./data-dir-lock.mjs";
import { models } from "./model.mjs";
import { loadPrefs, steerBatchMode } from "./io.mjs";
import { withProviderRetry } from "./model-retry.mjs";
import {
  listProjects,
  listAgents,
  listAgentTree,
  loadAssistant,
  assistantDisplayName,
  loadRoleAgentDef,
  assistantInstructions,
  resolveAgentModel,
  resolveAgentModelForCreate,
  loadAgentDef,
  resolveAssistantTools,
  resolveSessionToolsForAgent,
  compactionForModel,
  resolveThinkingLevel,
} from "./agents.mjs";
import { setAssistantRequiredTools, setMcpToolsByServer, setToolCatalog } from "./tool-catalog.mjs";
import { exclusionReason, pendingDestroyState } from "./project-destroy.mjs";
import { AnchorTask, ConversationMeta, ScheduleTasks, Subagents, setConversationMeta, setPiBoxExtensionGetter, setPiBoxHarnessGetter } from "./extension.mjs";
import { allSessionsOf, createSubagentExtension } from "./subagent-extension.mjs";
import { ReportExtension } from "./report-tools.mjs";
import { BlobExtension } from "./blob-tools.mjs";
import { ProxyExtension } from "./proxy-tools.mjs";
import { AwaitingHumanExtension } from "./awaiting-tools.mjs";
import { McpDurableBridge } from "./mcp-bridge.mjs";
import { createImageBudgetExtension, imageBudgetLimits } from "./image-budget.mjs";
import { createImageSliceExtension } from "./image-slices.mjs";
import { SkillsExtension } from "./skills-extension.mjs";
import { ToolGuardExtension } from "./tool-guard-extension.mjs";
import { createModelGateExtension } from "./model-gate-hook.mjs";
import { createGroupRuntime } from "./model-group-runtime.mjs";
import { PathGuardExtension } from "./path-guard-extension.mjs";
import { invalidateStaticCache } from "./snapshot-cache.mjs";
import { ensureSandbox, conversationSandboxScope, sandboxDirFor, sandboxEnv } from "./runtime-guard.mjs";
import { isDegraded, listDegraded, markDegraded } from "./resilience.mjs";

const context = BACKGROUND_CONTEXT;
export { context };

/** 会话的自动压缩配置（票 #112）：按该会话当前目标模型的 contextWindow 换算 Agent 定义上的百分比配置；
 *  显式禁用 → { enabled: false }（会话级显式关压过全局开关，票 #530 AC-4）；
 *  模型窗口未知 → null（configure 不传 compaction = 不改动会话既有配置）。 */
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
 * - 自动压缩默认开启（票 #530，与上游一致）：durable 的阈值压缩与溢出恢复压缩都受这个开关控制，
 *   Agent 定义用 autoCompaction: false 显式关掉（会话级 enabled:false 会压过这个全局开关）。
 * - keepRecentTokens（票 #547 口径）只是**兜底**：带 Agent 配置的会话在创建/同步时
 *   已按「窗口 × keepRatio（默认 30%）」换算出会话级 keepRecentTokens 写进 AgentDoc.compaction
 *   （票 #112），手动与自动压缩都用那一份；只有没有按 keepRatio 算出值的会话（旧会话、
 *   模型窗口未知等）才落到这里的环境变量 PI_BOX_COMPACT_KEEP_TOKENS / 默认 8000。
 *   它不是默认会话的实际保留量（durable 内置默认是 20k，这里显式覆盖成兜底值）。
 * - steeringMode 由偏好 steerBatchMode 驱动（票 #312）：每次使用时现读，
 *   /api/prefs 切换后下一次边界即生效，不需重启进程。followUpMode 不动，
 *   保持 durable 默认（AC-6）。
 */
export function harnessSettings() {
  return {
    retry: { maxRetries: 0 },
    compaction: { enabled: true, keepRecentTokens: envTokens("PI_BOX_COMPACT_KEEP_TOKENS", 8000) },
    steeringMode: steerBatchMode(),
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
  const { tool: SubagentTool, extension: SubagentExtension } = createSubagentExtension(() => piBoxExt, () => harness);
  setAssistantRequiredTools([SubagentTool]);
  piBoxExt = defineExtension({ name: "pi-box", tools: [], tasks: ScheduleTasks });
  setPiBoxExtensionGetter(() => piBoxExt);
  // 票 #667 F-1：定时任务新建会话的可用性预选需要闸门账本（挂在 harness 上）。
  setPiBoxHarnessGetter(() => harness);
  registry.install(piBoxExt);
  // 派发能力单独一个扩展：Agent 会话只移除 pi-box 主扩展，自身仍能派发给直属 Agent。
  registry.install(SubagentExtension);
  // 报告工具单独一个扩展：Agent 会话创建时会 remove pi-box 主扩展，
  // 而写报告的主力正是 Agent，挂在 pi-box 上会让它们失去报告能力。
  registry.install(ReportExtension);
  // blob（工件）工具单独一个扩展（票 #689 / spec #686）：与 ReportExtension 同一模式——
  // Agent 会话移除 pi-box 主扩展后仍能 put / cp / list blob。
  registry.install(BlobExtension);
  // 服务代理工具单独一个扩展（票 #610）：与 ReportExtension 同一模式——Agent 会话
  // 移除 pi-box 主扩展后仍能看到/使用；路由表是 proxy-tools 里的进程内单例，
  // 与 index.mjs 的 /proxy/* 转发层共享同一张表。
  registry.install(ProxyExtension);
  // 举手工具单独一个扩展（票 #647 / spec #646）：与 ReportExtension 同一模式——
  // Agent 会话移除 pi-box 主扩展后仍能举手；谁能举手由 agent 定义的 tools 白名单决定。
  registry.install(AwaitingHumanExtension);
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
  // getPiBoxRuntime 延迟绑定（票 #506）：内部 server（url: internal://pi-box）的工具执行时
  // 才解析 harness，此处 harness 尚未创建，闭包在调用时已初始化。
  // 票 #703 AC-1/AC-2：启动补齐 pi-box 自身的 MCP 记录（幂等；用户停用/删除过则跳过）。
  // 必须在 bridge 创建之前——reload 读的就是这份 mcp.json。
  await ensurePiBoxSelfMcpRecord();
  const mcpBridge = new McpDurableBridge(registry, { getPiBoxRuntime: () => ({ harness, context }) });
  await mcpBridge.reload();
  // 票 #380：用带默认超时的沙箱——生产 codemode 走 start() 确定性路径，上游对
  // 未声明 timeout_ms 的脚本没有超时，busy loop 会让 worker 无限空转、额度不释放。
  const codemodeExtension = createCodemodeExtension({ sandbox: new CodemodeSandboxWithDefaultTimeout() });
  const toolSearchExtension = createToolSearchExtension();
  registry.install(codemodeExtension);
  registry.install(toolSearchExtension);
  setMcpToolsByServer(mcpBridge.toolsByServer, [codemodeExtension.tools[0], toolSearchExtension.tools[0]]);
  // 把 registry 里除 MCP 之外的扩展工具注入工具目录模块（它是纯逻辑模块，拿不到 registry）。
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
      // 完整 settings（关掉 durable 全局重试 + 自动压缩全局开关，见 harnessSettings 注释，票 #204 / #530）。
      // 函数式传入：durable 每次使用时现读，steerBatchMode 切换即时生效（票 #312 AC-5）。
      settings: () => harnessSettings(),
    },
    context,
  );

  // 配置文档存储绑定（票 #528）：Harness 打开后立即绑定，随后做旧 JSON 文件
  // 的一次性导入迁移；再把 prefs 读进内存（steerBatchMode 的同步副本，
  // harnessSettings 每次使用时现读，绑定前的默认值窗口不会漏到流量上）。
  bindConfigDocs({ harness, context });
  // blob（工件）存储层的文档绑定（票 #688 / ADR 0036）：与 config-docs 同一时机。
  bindBlobStore({ harness, context });
  try {
    const { imported } = await migrateLegacyConfigFiles();
    if (imported.length > 0) {
      console.log(`[config-docs] 已把 ${imported.length} 份旧 JSON 配置导入 durable 文档（旧文件保留）`);
    }
  } catch (error) {
    // 判据：迁移失败不阻断启动——旧文件保留在原地（数据没丢），下次启动重试。
    console.error("[config-docs] 旧 JSON 配置导入失败（旧文件保留，下次启动重试）:", error?.message ?? error);
  }
  await loadPrefs();

  // 闸门挂在 harness 本身上（非枚举 symbol）：转发代理也能读到（AC-10，见 MODEL_GATE 注释）。
  Object.defineProperty(harness, MODEL_GATE, { value: modelGate });
  // 闸门对账探针：读某会话的 durable 活跃情况 —— generation 运行（LiveDoc.run）或
  // 压缩任务（LiveDoc.compactions，压缩从不写 run，评审 finding F-1）任一活跃就续租，
  // 都没了就归还额度（AC-4 的失败 / 中止归还路径 + AC-5 的租约心跳）。
  modelGate.attachLiveRunProbe(async (conversationId) => {
    const live = await harness.snapshot(LiveDoc, Number(conversationId), context);
    return { run: Boolean(live?.run), compaction: (live?.compactions?.length ?? 0) > 0 };
  });
  // 模型组运行期接线（票 #667 / ADR 0037）：组绑定解析 + 选中模型写回会话。
  modelGate.attachGroupRuntime(createGroupRuntime({ harness, context }));
  // 闸门心跳：对账 + 租约过期回收（AC-4 / AC-5）。harness 关闭时由 closeModelGate 停掉。
  modelGate.startHeartbeat();

  // tool 任务 watchdog（票 #381）：周期扫描活跃运行的工具槽位，卡死的 tool task
  // 被判定异常并中止（先 tool task、后升级会话），释放模型并发额度。
  // 挂在 harness 上（symbol），快照 / 路由经 tool-watchdog-handle.mjs 读取。
  const toolWatchdog = createToolWatchdogRunner({ harness, context });
  Object.defineProperty(harness, TOOL_WATCHDOG, { value: toolWatchdog });
  toolWatchdog.start();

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
    throw new Error(`Agent definition file-layer import migration failed (old files remain on disk; fix and restart): ${error.message}`, { cause: error });
  }

  // 票 #703 AC-3：元项目助理默认接上 pi-box 自身 MCP（幂等；用户在 UI 上
  // 配置过 mcps——含取消勾选后的空数组——则不再改）。放在迁移之后：
  // 种子文件先导入成数据库定义，这里补的才是最终生效的那份。
  await ensureMetaAssistantSelfMcp();

  return { harness, context, PiBoxExtension: piBoxExt, SubagentExtension, mcpBridge, modelGate, toolWatchdog };
}

/** 停掉某个运行时里闸门的心跳（harness 关闭 / 运行时重建时调用；幂等）。 */
export function closeModelGate(runtime) {
  // 判据：关停路径不得抛——拆除中的运行时内部状态异常不应阻断 harness 关闭；
  // 未持有任何资源，泄落一个心跳定时器无实际后果（进程随后退出/重建）。
  try { runtime?.modelGate?.close(); } catch { /* 关停不抛，见上方判据 */ }
}

/** 停掉某个运行时里 tool watchdog 的扫描（harness 关闭 / 运行时重建时调用；幂等）。 */
export function closeToolWatchdog(runtime) {
  // 判据：同 closeModelGate——关停路径不得抛，拆除异常不阻断关闭。
  try { runtime?.toolWatchdog?.stop(); } catch { /* 关停不抛，见上方判据 */ }
}

/** 启动对账：扫一遍 ownerless 会话的文档（撞到坏会话就标降级并让 boot 重建 harness 重试），
 *  最后同步一次定义到会话配置。
 *  不补建缺失的项目主会话（user 裁决）：主会话被人工删掉就是没有，重启也不补；
 *  需要时按需新建（定时任务触发 / 角色会话 / 新建项目）。 */
export async function reconcileOnBoot(harness) {
  const projects = await listProjects();
  const existing = new Set(projects);
  const state = await pendingDestroyState();
  const records = await scanAllConversations(harness, context);
  // 已降级的会话不再读它的文档（一去读就 again failed）：启动对账时直接跳过。
  const degradedIds = new Set(listDegraded().map((item) => String(item.id)));
  for (const rec of records) {
    if (rec.owner !== null && rec.owner !== undefined) continue;
    if (degradedIds.has(String(rec.id))) continue;
    try {
      const meta = await harness.snapshot(ConversationMeta, rec.id, context);
      if (exclusionReason(rec.id, meta, existing, state)) continue;
      await harness.snapshot(AgentDoc, rec.id, context);
    } catch (error) {
      // 会话级故障隔离（票 #75）：这个会话的文档读不出来 → 标成降级；但 durable 会话已被这一下
      // 打 failed，后续读取都会失败 —— 抛一个带 code 的错误，让 runtime.boot() 重建 harness 后重试。
      const record = await markDegraded(rec.id, error);
      console.error(`[snapshot] 启动对账时会话 #${rec.id} 已降级：${record.error}`);
      const failure = new Error(`Conversation #${rec.id} document is corrupted; marked as degraded`);
      failure.code = "CONVERSATION_DEGRADED";
      failure.conversationId = String(rec.id);
      failure.cause = error;
      throw failure;
    }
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
  const records = await scanAllConversations(harness, context);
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
  if (mainId == null) {
    // 主会话可能被人工删掉（ADR 0013）：按需就地新建一个同 cwd 的主会话，不让整条链路抛错卡住。
    mainId = (await createProjectConversation(harness, projectName, context)).id;
  }

  let config;
  let resolvedActorName;
  let agentPath = null;
  let agentDepth = 0;
  if (actorType === "assistant") {
    const assistant = await loadAssistant(projectName);
    const agents = await listAgents(projectName);
    // 票 #667 F-1：可用性感知预选——组引用时新会话从第一个可用成员起轮。
    const assistantModel = await resolveAgentModelForCreate(assistant.model, harness);
    const assistantCompaction = compactionFor(assistant, assistantModel);
    // 票 #307：思考等级按「定义 → 模型默认 → off」解析并钳位后写进会话。
    const assistantThinking = await resolveThinkingLevel(assistant, assistantModel);
    config = {
      model: assistantModel,
      instructions: await assistantInstructions(projectName, assistant, agents),
      tools: resolveAssistantTools(assistant.tools, assistant.mcps, assistant.mcpTools),
      cwd,
      thinkingLevel: assistantThinking,
      ...(assistantCompaction ? { compaction: assistantCompaction } : {}),
    };
    // 票 #179 AC-7：助理角色的 actorName 同样取定义里的当前名字。
    resolvedActorName = assistantDisplayName(projectName, assistant);
  } else if (actorType === "agent") {
    // 票 #708：嵌套 Agent 也可以作为会话角色（派发层级纪律不变）。
    const def = await loadRoleAgentDef(projectName, actorName);
    if (!def) throw new Error(`Agent "${actorName || ""}" does not exist or is not enabled in the current project`);
    const agentModel = await resolveAgentModelForCreate(def.model, harness);
    const agentCompaction = compactionFor(def, agentModel);
    // 票 #307：同助理分支，解析后的思考等级写进会话。
    const agentThinking = await resolveThinkingLevel(def, agentModel);
    config = {
      model: agentModel,
      instructions: def.instructions,
      tools: await resolveSessionToolsForAgent(projectName, def.path, def),
      cwd,
      thinkingLevel: agentThinking,
      ...(agentCompaction ? { compaction: agentCompaction } : {}),
    };
    resolvedActorName = def.name;
    agentPath = def.path ?? def.name;
    agentDepth = agentPath.split("/").length;
  } else {
    throw new Error("Conversation role must be assistant or agent");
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
      this.records = await scanAllConversations(this.harness, context);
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
  const assistantModel = await resolveAgentModel(assistant.model);
  const assistantTools = resolveAssistantTools(assistant.tools, assistant.mcps, assistant.mcpTools);
  const assistantCompaction = compactionFor(assistant, assistantModel);
  // 票 #307 AC-5：同步时重算思考等级，已有会话立即按新解析值生效。
  const assistantThinking = await resolveThinkingLevel(assistant, assistantModel);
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
      // 票 #307 AC-5：思考等级随同步写入（解析层兜底 "off"，总能给出确定值）。
      thinkingLevel: assistantThinking,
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
  const agentModel = await resolveAgentModel(def.model);
  const agentCompaction = compactionFor(def, agentModel);
  // 票 #307 AC-5：同步时重算思考等级，已有会话立即按新解析值生效。
  const agentThinking = await resolveThinkingLevel(def, agentModel);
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
        // 票 #307 AC-5：思考等级随同步写入（解析层兜底 "off"，总能给出确定值）。
        thinkingLevel: agentThinking,
        // 票 #112 AC-2 / AC-5：同步时重算并写入压缩配置；未启用时不传（不改动会话既有配置）。
        ...(agentCompaction ? { compaction: agentCompaction } : {}),
      }),
      context,
    );
    if (resetContext) {
      const conversation = await harness.conversation(conversationId, context);
      if (!conversation) throw new Error(`Conversation #${conversationId} of agent ${agentName} not found`);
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
        // 票 #307：思考等级同理（null = 清除，回到 configure 的「未设置」默认 off）。
        thinkingLevel: agent.thinkingLevel ?? null,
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
      throw new Error(`Config sync failed and rollback of conversation config did not complete: ${error.message} (rollback error: ${rollbackError.message})`, { cause: error });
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
          throw new Error(`A running agent "${nextKey}" already exists`);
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
