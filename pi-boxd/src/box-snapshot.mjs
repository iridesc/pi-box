// 首屏快照（票 #324 从 harness.mjs 拆出）：boxSnapshot / boxSnapshotParts 的构造、
// 活跃状态聚合（aggregateActorStatus）、上下文占用摘要（summarizeContext /
// conversationContextSummary）与状态推导辅助。
// harness.mjs 只保留 Harness 生命周期与会话管理；本模块只读 durable 文档并聚合，
// 不写会话数据。依赖单向下行：本模块属领域层，不 import harness.mjs / runtime.mjs，
// 闸门把手经 model-gate-handle.mjs 读取。
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, LiveDoc } from "@earendil-works/pi-durable";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { META_DIR, META_PROJECT, projectFromCwd } from "./paths.mjs";
import { listProjects } from "./agents.mjs";
import { pendingDestroyState } from "./project-destroy.mjs";
import { scanAllConversations } from "./conversation-scan.mjs";
import { directParentAgentPath } from "./agent-parent.mjs";
import { allSessionsOf } from "./subagent-extension.mjs";
import { ConversationMeta, Subagents } from "./extension.mjs";
import { getStaticBlocks } from "./snapshot-cache.mjs";
import { loadConfig } from "./io.mjs";
import { configSourceIdsFor, currentModel, getHasKey, models } from "./model.mjs";
import { buildModelRuns } from "./model-runs.mjs";
import { boundImages, imageBudgetLimits, sumInlineImages } from "./image-budget.mjs";
import { listDegraded, markDegraded, requestRecovery, repairGuidance } from "./resilience.mjs";
import { modelGateOf } from "./model-gate-handle.mjs";
import { toolWatchdogOf } from "./tool-watchdog-handle.mjs";
import { toolWatchdogSettings } from "./tool-watchdog.mjs";

const context = BACKGROUND_CONTEXT;

/**
 * 把 LiveState 折叠成前端可消费的 agent 状态字符串。
 *
 * 排队等额度（AC-10 / ADR 0015「排队中」一档）排在 running 之前：会话有活跃运行（`live.run`）
 * 但还没拿到模型并发额度 —— 它既不是运行中（尚未持有额度、还没真正开始），也不是
 * waiting-tool（还没跑到工具），也不是 idle。`queued` 这个值就是「排队中」的独立状态。
 *
 * 卡死（票 #381 AC-3）：watchdog 判定该会话有工具槽位长时间无进度 → `stuck`，
 * 与 running（模型慢）/ queued（排队）区分开：用户在界面上能直接看出「工具卡死」。
 */
export function deriveAgentStatus(live, { queued = false, stuck = false } = {}) {
  if (queued) return "queued";
  if (stuck) return "stuck";
  if (!live?.run) return "idle";
  const tools = live.tools ?? [];
  // 有工具正在跑（产生输出 / 等待 IO）→ running；其它工具都已结束但至少存在 → waiting-tool。
  if (tools.some((t) => t.status === "running")) return "running";
  if (tools.length > 0) return "waiting-tool";
  return "running";
}

/** 停放槽状态集合：槽已发起但还没在跑（pending / 挂起等待 / 定时停放）。 */
const PARKED_SLOT_STATUSES = new Set(["pending", "sleeping", "waiting"]);

/**
 * 票 #339 AC-3：`statusDetail` 判据（纯函数）。
 * run 活跃 + 没有任何 running 槽时按 parked 槽细分：
 *   存在停放的举手槽（await_human）→ "waiting-human"（票 #649：等人工裁决）；
 *   否则存在停放的 subagent 派发槽 → "waiting-subagent"（等子会话回流）；
 *   其余一律 null。
 * 只加派生字段，不改 status 取值与状态枚举。
 *
 * 优先级（票 #649 AC-2）：parked 举手槽与 parked subagent 槽**同时**成立时
 * waiting-human 优先——spec #646 的核心不变量「通知存在 ⟺ parked 的举手工具槽
 * ⟺ statusDetail === "waiting-human"」要求举手槽 parked 时必须表达为 waiting-human，
 * 不能被 waiting-subagent 截走（测试钉住此优先级）。
 * 工具名硬编码 "await_human"：与 awaiting-tools.mjs 的 AWAITING_HUMAN_TOOL 同名
 * （同一成例：waiting-subagent 判据硬编码 "subagent"），一致性由单测钉住。
 */
export function deriveStatusDetail(live) {
  if (!live?.run) return null;
  const tools = live.tools ?? [];
  if (tools.some((t) => t.status === "running")) return null;
  const parked = (name) => tools.some((t) => t.name === name && PARKED_SLOT_STATUSES.has(t.status));
  if (parked("await_human")) return "waiting-human";
  if (parked("subagent")) return "waiting-subagent";
  return null;
}

/** 信箱详情的 context 上限（票 #662 AC-1）：超过则截断加省略标记，
 *  全文让人去会话里看——快照是每次 SSE 推送的载体，不能被长文撑爆。 */
const AWAITING_CONTEXT_MAX_CHARS = 1000;

/**
 * 票 #651 AC-3：提取 parked 举手槽（await_human）的通知详情 → 随快照下发。
 * live 是当前快照 tick 已读到的 LiveDoc——不产生额外扫描/读取（AC-2）。
 * 判据与 deriveStatusDetail 的 waiting-human 分支同源（同工具名、同停放状态集）：
 * 返回非 null ⟺ deriveStatusDetail === "waiting-human"。
 * 取 requestId / question / options / context 四个字段（票 #662：context 进快照，
 * 上限 1000 字，超出截断加省略标记；非字符串 → null）；details 缺失/形状异常
 * 时各字段按空退化，不抛错（快照装配不因单条坏数据中断）。
 */
export function parkedAwaitingSlotInfo(live) {
  if (!live?.run) return null;
  const tools = live.tools ?? [];
  const slot = tools.find((t) => t.name === "await_human" && PARKED_SLOT_STATUSES.has(t.status));
  if (!slot) return null;
  const details = slot.details && typeof slot.details === "object" ? slot.details : {};
  return {
    requestId: typeof details.requestId === "string" ? details.requestId : null,
    question: typeof details.question === "string" ? details.question : "",
    options: (Array.isArray(details.options) ? details.options : []).filter((o) => typeof o === "string"),
    context: awaitingContextOf(details),
  };
}

/** context 截断（票 #662 AC-1）：非字符串 → null；≤1000 字原样；超出截到 1000 字加省略标记。 */
function awaitingContextOf(details) {
  if (typeof details.context !== "string") return null;
  return details.context.length > AWAITING_CONTEXT_MAX_CHARS
    ? `${details.context.slice(0, AWAITING_CONTEXT_MAX_CHARS)}…`
    : details.context;
}

// 票 #339 AC-2：statusSince 的内存账本（conversationId → {status, since}）。
// 进程重启后账本为空，首轮回落 now；持久化不在本票范围（已知语义，留 follow-up）。
const statusSinceLedger = new Map();

/** 会话当前状态的起始时刻：与账本里上一轮状态不同（或账本无记录）则记 now，相同则沿用旧值。 */
export function statusSinceOf(conversationId, status, now = Date.now()) {
  const key = String(conversationId);
  const prev = statusSinceLedger.get(key);
  if (prev && prev.status === status) return prev.since;
  statusSinceLedger.set(key, { status, since: now });
  return now;
}

/** 状态活跃度排序：取「最活跃的那个会话」代表一个 Agent / 助理。
 *  票 #741 AC-4：删 pending（会话状态已无该档）；queued 不压过
 *  running/waiting-tool，error 只在无活跃会话时才显示红。
 *  与前端 conversation-tree.js 的 ACTOR_STATUS_RANK 同一张表。 */
const ACTOR_STATUS_RANK = { stuck: 6, running: 5, "waiting-tool": 4, queued: 3, error: 2, idle: 1 };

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
  // 票 #381 AC-3：watchdog 判定卡死的会话要有可判定的独立状态值（stuck）。
  const watchdog = toolWatchdogOf(harness);
  const stuckEntries = watchdog?.watchdog?.snapshot?.() ?? [];
  const stuckIds = new Set(stuckEntries.map((entry) => String(entry.conversationId)));
  const scanned = await scanAllConversations(harness, context);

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
        // 票 #381 AC-3：watchdog 判定卡死的会话是独立一档状态（stuck）。
        status: deriveAgentStatus(live, { queued: gate?.isQueued(id) === true, stuck: stuckIds.has(id) }),
        // 票 #339 AC-3：等待细分（等子会话 vs 等工具）在 live 还在手上时算好。
        statusDetail: deriveStatusDetail(live),
        // 票 #651 AC-3：「人类信箱」的通知详情（requestId / question / options /
        // context，context 上限 1000 字，票 #662）从同一份 live 提取，
        // 随快照下发（非 waiting-human 的会话恒为 null）。
        awaiting: parkedAwaitingSlotInfo(live),
        // 票 #211「模型运行」视图需要的字段：目标模型 / 活跃运行 / 活跃压缩 /
        // 运行记录关联键。都放在内部 info 里，不进会话摘要（快照瘦身守卫）。
        model: agent?.model?.provider && agent?.model?.modelId
          ? `${agent.model.provider}/${agent.model.modelId}` : null,
        // 票 #667 AC-9：组会话的模型组状态（当前锁定的组内模型 + 各成员不可用
        // 状态与冷却到期时刻）；非组会话 / 未锁定 → null，不带进会话摘要。
        modelGroup: gate?.groupStateOf?.(id) ?? null,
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
      // 票 #362 AC-3：最后活跃时间随快照 / SSE 下发；老会话缺字段时回落到
      // createdAt（再缺则 null），读取侧不会因缺字段显示异常或丢会话。
      lastActivityAt: meta.lastActivityAt ?? meta.createdAt ?? null,
      status: info.status ?? "idle",
      // 票 #339 AC-1：模型（"provider/modelId" 或 null）与状态起始时刻 / 等待细分，
      // 供活跃会话弹窗气泡显示。statusSince 走内存账本（AC-2），每轮算完 status 后维护。
      model: info.model ?? null,
      statusSince: statusSinceOf(c.id, info.status ?? "idle"),
      statusDetail: info.statusDetail ?? null,
      // 票 #651 AC-3：人类信箱详情只在有 parked 举手槽时下发（其余会话
      // 不带此键，保持会话摘要瘦身）。
      ...(info.awaiting ? { awaiting: info.awaiting } : {}),
      // 票 #667 AC-9：组会话随摘要下发模型组状态（供 UI 标红与排障）；
      // 非组会话不带此键，保持摘要瘦身。
      ...(info.modelGroup ? { modelGroup: info.modelGroup } : {}),
    };
  });
  // 票 #349：statusSinceLedger 只写不删会随历史会话数无界增长。每轮装配后按本轮
  // 出现的会话 id 集合修剪：被删除（含物理销毁）或长期离开快照窗口的会话，其条目
  // 在下一轮装配时被清掉；存活会话的 since 不受影响。
  const aliveIds = new Set(conversations.map((c) => c.id));
  for (const key of statusSinceLedger.keys()) {
    if (!aliveIds.has(key)) statusSinceLedger.delete(key);
  }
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
    // 票 #667 AC-9：模型不可用冷却账本（全局一份，内存）：每个被记过不可用
    // 的模型的不可用状态 / 冷却到期时刻 / 最后报错 / 最后可用时间。
    modelCooldown: gate?.cooldownSnapshot?.() ?? [],
    // 票 #381 AC-3：tool watchdog 的卡死账本与阈值（会话详情可见：
    // 哪个会话的哪个工具卡了多久、已执行过什么动作）。
    toolWatchdog: {
      stuckAfterMs: toolWatchdogSettings().stuckAfterMs,
      stuck: stuckEntries,
    },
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
const ACTIVE_CONVERSATION_STATUSES = new Set(["running", "waiting-tool", "queued", "stuck"]);

/** createdAt 统一解析口径（票 #385）：落库的是 ISO 字符串（harness.mjs
 *  `new Date().toISOString()`），旧写法 `Number(createdAt)` 对它恒得 NaN，
 *  「最近 N 条」退化为按 id 比较。这里 ISO 字符串与毫秒数都解析成毫秒
 *  时间戳，缺失/非法 → 0（视为最旧）；与前端 conversationCreatedAtMs
 *  （web/app.js，同为 new Date(...).getTime()）口径一致，保证两端选中同一批。 */
function conversationCreatedAtMs(value) {
  const time = new Date(value ?? 0).getTime();
  return Number.isFinite(time) ? time : 0;
}

/** 最后活跃时间统一排序口径（票 #364）：lastActivityAt 优先，缺失/非法回落
 *  createdAt（老会话没有该字段，#362 起新写入才有）；两者都不可解析视为最旧（0）。
 *  快照「最近 N 条」与 /api/conversations/query 游标排序共用这一个口径；
 *  会话树种子窗口判定（票 #556 AC-2）也复用这一个口径。 */
export function conversationActivityMs(c) {
  if (c?.lastActivityAt != null) {
    const time = new Date(c.lastActivityAt).getTime();
    if (Number.isFinite(time)) return time;
  }
  return conversationCreatedAtMs(c?.createdAt);
}

/**
 * 从全量会话摘要里选出随快照下发的子集：活跃会话 ∪ 最近 recentLimit 条。
 * 排序口径与列表头一致（票 #364）：最后活跃时间降序，缺失回落 createdAt，
 * 同刻按 id 降序；活跃状态的入选规则不变。保证「最近 N 条」与列表头部的可见项是同一批。
 */
export function selectSnapshotConversations(conversations, { recentLimit = SNAPSHOT_CONV_RECENT_LIMIT } = {}) {
  const keep = new Set();
  for (const c of conversations) {
    if (ACTIVE_CONVERSATION_STATUSES.has(c.status)) keep.add(String(c.id));
  }
  const ranked = [...conversations].sort((a, b) =>
    conversationActivityMs(b) - conversationActivityMs(a)
    || String(b.id ?? "").localeCompare(String(a.id ?? "")));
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
 * 游标 = 确定性排序（票 #364：最后活跃时间升序、缺失回落 createdAt；同刻按 id 升序）
 * 上的偏移量字符串；翻页期间若有新会话插入可能重复/漏项，客户端按 id 去重合并即可（契约如此声明）。
 */
export async function queryConversationSummaries(harness, {
  project = null, actorType = null, agentPath = null, cursor = null, limit = 200,
} = {}) {
  const built = await buildBoxSnapshotParts(harness, { staticFresh: false });
  let list = built.fullConversations;
  if (project) list = list.filter((c) => c.project === project);
  if (actorType) list = list.filter((c) => c.actorType === actorType);
  if (agentPath) list = list.filter((c) => (c.agentPath ?? c.actorName) === agentPath);
  const idOf = (c) => {
    const n = Number(c.id);
    return Number.isSafeInteger(n) ? n : Number.MAX_SAFE_INTEGER;
  };
  list = [...list].sort((a, b) => conversationActivityMs(a) - conversationActivityMs(b)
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

/** 一轮快照装配 + 会话级故障恢复重试（票 #75 / ADR 0010）：撞上坏会话 →
 *  触发运行时恢复 → 恢复完成后再跑一次。boxSnapshotParts 与 fullConversationSummaries 共用。 */
async function resolvedSnapshotParts(harness, { staticFresh }) {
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
  return parts;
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
  const parts = await resolvedSnapshotParts(harness, { staticFresh });
  // fullConversations 是查询端点的内部数据，不进对外通道（AC-4）。
  delete parts.fullConversations;
  delete parts.dynamic.sessionFailed;
  delete parts.dynamic.failedConversationId;
  // 降级会话：从正常会话列表隔离，单独列出来；可被单独查询（/api/degraded?id=）。
  parts.dynamic.degradedConversations = listDegraded();
  parts.dynamic.repair = repairGuidance();
  return parts;
}

/** 全量会话摘要（瘦身前，票 #556 / spec #555）：与快照同一扫描/归属回填/销毁过滤口径，
 *  供 conversation-tree 做父子内存反查。不含降级会话（已被快照隔离），
 *  降级登记由 conversation-tree 自行合并（AC-4：降级会话保留节点）。 */
export async function fullConversationSummaries(harness) {
  const parts = await resolvedSnapshotParts(harness, { staticFresh: false });
  return parts.fullConversations;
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
    projectReportsEnabled: icons.projectReportsEnabled,
    assistantByProject: assistants.assistantByProject,
    schedulesByProject: schedules.schedulesByProject,
    availableTools: tools.availableTools,
    toolCatalog: tools.toolCatalog,
    mcpCatalog: tools.mcpCatalog,
    staticVersions: staticParts.versions,
  };
}