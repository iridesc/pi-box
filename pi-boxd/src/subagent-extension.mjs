// 派发能力（subagent 工具 + Anchor + Reporter）独立扩展。
//
// 为什么必须是独立扩展（而不是挂在 pi-box 主扩展上）：
//   Agent 会话创建时会 `extensions: { remove: [PiBoxExtension] }`（隔离定时任务等主会话能力），
//   派发能力若跟着主扩展一起被摘掉，Agent 就永远无法再派发给自己的直属 Agent（票 #6）。
//
// 层级纪律：每个会话通过 ConversationMeta.agentPath 知道自己是谁；
//   只能派发到自己的直属 Agent（assertDirectChild），答案经 Reporter 逐级回流。
import { bool, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { AssistantEntry, GenerationTask, LiveDoc, SubmissionSettled, configure, defineDoc, defineExtension, defineSignal, defineTask, defineTool, hook, section } from "@earendil-works/pi-durable";
import {
  answerText,
  forcedSessionModeBase,
  isForcedSessionMode,
  listAgentTree,
  listProjects,
  loadDirectChildDef,
  resolveAgentModelForCreate,
  resolveSessionToolsForAgent,
  sessionModeSummary,
  compactionForModel,
  resolveThinkingLevel,
} from "./agents.mjs";
import { AgentPathError, assertDirectChild } from "./agent-paths.mjs";
import { buildHeredityChain, renderAgentHeredityPrompt } from "./heredity.mjs";
import { ConversationMeta, setConversationMeta, refreshLastActivity } from "./conversation-meta.mjs";
import { trackIfQueued } from "./steering-queue.mjs";
import { pendingDestroyState } from "./project-destroy.mjs";
import { projectFromCwd } from "./paths.mjs";

// 票 #736：spawn 必传的会话标题长度上限（按 String.prototype.length，trim 后判定）。
const SPAWN_TITLE_MAX_LENGTH = 30;

// 每个会话用 document 记录“直属 Agent 名 → 会话”的派发注册表（同一会话的直属名互不重复）。
//
// v2（票 #59 / 一名多会话）：
//   agents[name] = {
//     path,                       // 完整 Agent 路径（lead/web）
//     current,                    // 当前会话 id（reuse 命中它；new 建出的成为新 current）
//     sessions: { [id]: { conversationId, reported } }   // 每个会话的已回流答案去重记录
//   }
// v1（一名一会话）：agents[name] = { conversationId, reported, path }。
// migrate 把 v1 升级为 v2：只有一个会话时语义完全不变（current 指向它，reported 保留）；
// v1 的顶级 reporters 键不受影响（它是平铺的，与 agents 无关）。
export function migrateSubagents(value, fromVersion) {
  if (fromVersion >= 2 || !value || typeof value !== "object") return value;
  const agents = {};
  for (const [name, entry] of Object.entries(value.agents ?? {})) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.sessions && typeof entry.sessions === "object") {
      agents[name] = entry; // 已经是新结构（防御：混写）
      continue;
    }
    const conversationId = entry.conversationId;
    const reported = Array.isArray(entry.reported) ? [...entry.reported] : [];
    const id = String(conversationId);
    agents[name] = {
      path: entry.path ?? name,
      current: conversationId,
      sessions: { [id]: { conversationId, reported } },
    };
  }
  return { ...value, agents, reporters: value.reporters ?? {} };
}

export const Subagents = defineDoc({
  kind: "pibox.subagents",
  version: 2,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  // 小状态文档，永远走 delta（1.4.0 起 checkpointWhen 必填；true 表示整值落盘）。
  checkpointWhen: () => false,
  initial: () => ({ agents: {}, reporters: {} }),
  migrate: migrateSubagents,
});

/** 取一个 Agent 注册项的当前会话（兼容 v1 形态的读取，防御式）。 */
export function currentSessionOf(entry) {
  if (!entry) return undefined;
  if (entry.sessions && typeof entry.sessions === "object") {
    const key = String(entry.current);
    return entry.sessions[key] ?? Object.values(entry.sessions)[0];
  }
  // v1 形态
  return typeof entry.conversationId === "number" ? entry : undefined;
}

/** 一个 Agent 注册项下的全部会话（v2 的 sessions；v1 退化为单个）。 */
export function allSessionsOf(entry) {
  if (!entry) return [];
  if (entry.sessions && typeof entry.sessions === "object") return Object.values(entry.sessions);
  return typeof entry.conversationId === "number" ? [entry] : [];
}

/**
 * 按会话标识（数字，回执/status/回流里的 `#id`）在一个 Agent 名下找指定会话。
 * 票 #60：send/stop 按会话寻址。找不到就是 undefined（调用方报错并列出可选会话）。
 */
export function sessionOf(entry, conversationId) {
  if (conversationId === undefined || conversationId === null) return undefined;
  const wanted = Number(conversationId);
  if (!Number.isInteger(wanted)) return undefined;
  return allSessionsOf(entry).find((session) => Number(session.conversationId) === wanted);
}

/** 把该 Agent 名下的会话标识列成一行（用于报错与回执：`#12、#34`）。 */
function sessionIdsHint(entry) {
  const ids = allSessionsOf(entry).map((session) => `#${session.conversationId}`);
  return ids.length === 0 ? "（无）" : ids.join("、");
}

// Anchor：背景 task，立即 terminal；Agent 会话归它所有，从而不阻塞主会话的 idle/Esc
export const AnchorTask = defineTask({
  name: "pibox.anchor",
  version: 1,
  initial: () => ({ phase: "done" }),
  phases: {
    done: (_t, runtime, ctx) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx),
  },
  abort: (_t, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

// Reporter：投递一条消息给Agent，等答案，把答案回流给主会话

/**
 * Reporter 等子 Agent 回答的上限（毫秒，Harness 时钟）：sleeping 的 until。
 * 兜底而非常态——信号先到就立即醒；到点还没回答，按「等待超时」文案回流。
 * 可用 PI_BOX_REPORTER_TIMEOUT_MS 覆盖（正整数毫秒）。
 */
const DEFAULT_REPORTER_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/** 读等待上限：未设置用默认常量；设置了但非法（如 "2h"）直接报错，不静默退回默认。 */
function reporterTimeoutMs() {
  const raw = process.env.PI_BOX_REPORTER_TIMEOUT_MS;
  if (raw === undefined || raw === "") return DEFAULT_REPORTER_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`PI_BOX_REPORTER_TIMEOUT_MS must be a positive integer number of milliseconds (got ${JSON.stringify(raw)})`);
  }
  return value;
}

export const ReporterTask = defineTask({
  name: "pibox.reporter",
  version: 2,
  initial: () => ({ phase: "deliver" }),
  /** v1 → v2（票 #552）：collect 的 checkpoint 增加 deadline（等待上限时刻）。
   *  旧任务缺 deadline 时置 0，hold 时按「现在 + 上限」兜底重算。 */
  migrate: (input, checkpoint, fromVersion) => (
    fromVersion >= 2 || checkpoint?.phase !== "collect"
      ? { input, checkpoint }
      : { input, checkpoint: { ...checkpoint, deadline: 0 } }
  ),
  phases: {
    /**
     * 票 #524：投递后**不占 invocation** 地等答案。
     * 做法：投递时带上 notify（结算时把 SubmissionSettled 信号直接投到本任务），
     * 随即把任务提交成 sleeping（睡在那个 key 上），子 Agent 回答了才唤醒。
     * key 与本 reporter 任务一一对应（`answered-<taskId>`）：上游一个 key 只能被一次
     * sleep 消费，重投又要给子 Agent 重发消息，所以这里一次投递一个 key、不换 key。
     * 票 #552：等待上限时刻存进 checkpoint（deadline），hold 阶段沿用它，总预算不因挂起重置。
     */
    deliver: async (reporter, runtime, ctx) => {
      const { conversationId, message, followUp } = reporter.input;
      const subagent = await runtime.conversation(conversationId, ctx);
      const request = { type: "input", content: message, whenBusy: followUp ? "followUp" : "steer" };
      const key = `answered-${reporter.id}`;
      const submission = await subagent.submit({
        ...request,
        requestId: `pibox-reporter:${reporter.id}`,
        notify: { taskId: runtime.taskId, key },
      }, ctx);
      // 票 #774 AC-1/AC-2：Agent 侧派发消息登记为 agent 来源。
      await trackIfQueued(runtime, ctx, conversationId, submission.id, {
        kind: request.whenBusy,
        source: "agent",
        text: message,
      });
      // 票 #362 AC-2：派发消息落库即产生新 entry → 刷新该子会话的最后活跃时间。
      await refreshLastActivity(runtime, conversationId, ctx);
      // sleeping：等待期间不占 invocation（上游 checkSleep：until 或非空 signals 至少一个）。
      const deadline = runtime.now() + reporterTimeoutMs();
      await runtime.commit(() => ({
        status: "sleeping",
        signals: [SubmissionSettled.key(key)],
        until: deadline,
        checkpoint: { phase: "collect", key, deadline },
      }), ctx);
    },
    /**
     * 醒来后读结算信号，三种情况都要有出路（票 #524 AC-4）：
     * - value：子 Agent 回答了（或回答失败），走回流逻辑；
     * - expired：等到了上限还没回答 → 按「等待超时」回流；
     * - undefined：信号没到（既没值也没过期）→ 按「等待结果丢失」回流，不静默丢。
     *
     * 票 #552（人工决策 2026-12-25）：答案到达时先判子会话的会话树——
     * 还有活跃下游说明这只是「已派发」回执，不是最终结论：回流被压住，
     * 转入 concluded 阶段继续等（结论信号唤醒或原 deadline 兜底）。
     */
    collect: async (reporter, runtime, ctx) => {
      const { name, conversationId } = reporter.input;
      const { key, deadline } = reporter.state.checkpoint;
      const signal = await runtime.readSignal(SubmissionSettled, key, ctx);
      // 判树要在事务外做：建树读 harness（可能排队等 Session 线），
      // 放进 commit 回调里会自锁死。
      const answered = signal !== undefined && signal.kind === "value"
        && signal.value.status === "done" && signal.value.type === "input";
      const hold = answered && await hasActiveDescendants(conversationId);
      await runtime.commit(async (tx) => {
        const next = (report) => ({ status: "running", checkpoint: { phase: "report", report } });
        if (signal?.kind === "expired") {
          return next(`[Agent ${name} wait timed out (conversation #${conversationId})]`);
        }
        if (signal === undefined) {
          return next(`[Agent ${name} failed (conversation #${conversationId}): wait result lost]`);
        }
        const settled = signal.value;
        if (settled.status === "unanswered") {
          return next(settled.reason === "aborted" ? undefined : `[Agent ${name} failed (conversation #${conversationId}): ${settled.reason}]`);
        }
        if (settled.type !== "input") return next();
        if (hold) {
          // 半成品回执：压住回流，睡在结论信号上；deadline 沿用投递时的上限（缺省重算）。
          const concludedKey = concludedSignalKey(reporter.id);
          return {
            status: "sleeping",
            signals: [ConcludedSignal.key(concludedKey)],
            until: deadline > 0 ? deadline : runtime.now() + reporterTimeoutMs(),
            checkpoint: { phase: "concluded", key: concludedKey, deadline },
          };
        }
        return next(await answerReport(tx, runtime.conversationId, name, conversationId, settled.answer));
      }, ctx);
    },
    /**
     * 票 #552：hold 期间的唤醒——
     * - value：子会话给出最终结论（afterRun 判树死 → ReportConclusionTask 送来）→ 走回流；
     * - expired：等到上限还没有结论 → 按「等待超时」回流（AC-5 兜底，不无限挂起）；
     * - undefined：按「等待结果丢失」回流，不静默丢。
     */
    concluded: async (reporter, runtime, ctx) => {
      const { name, conversationId } = reporter.input;
      const { key } = reporter.state.checkpoint;
      const signal = await runtime.readSignal(ConcludedSignal, key, ctx);
      await runtime.commit(async (tx) => {
        const next = (report) => ({ status: "running", checkpoint: { phase: "report", report } });
        if (signal?.kind === "expired") {
          return next(`[Agent ${name} wait timed out (conversation #${conversationId})]`);
        }
        if (signal === undefined) {
          return next(`[Agent ${name} failed (conversation #${conversationId}): wait result lost]`);
        }
        return next(await answerReport(tx, runtime.conversationId, name, conversationId, signal.value.answer));
      }, ctx);
    },
    report: async (reporter, runtime, ctx) => {
      const report = reporter.state.checkpoint.report;
      if (report !== undefined) {
        const main = await runtime.conversation(runtime.conversationId, ctx);
        // 票 #658：回流是新输入，统一走 steer——steer 在 postTools boundary 被 place
        // （one-at-a-time 逐条插入、不打断生成）；followUp 要等 final boundary，
        // park 的会话永远给不出 final，回流会卡死在 pi.inbox。
        const submission = await main.submit(
          { type: "input", content: report, whenBusy: "steer", requestId: `pibox-report:${reporter.id}` },
          ctx,
        );
        // 票 #774 AC-1/AC-2：子会话回复回流主会话登记为 agent 来源。
        await trackIfQueued(runtime, ctx, runtime.conversationId, submission.id, {
          kind: "steer",
          source: "agent",
          text: report,
        });
        // 票 #362 AC-2：子会话回复回流主会话落库 → 刷新主会话的最后活跃时间。
        await refreshLastActivity(runtime, runtime.conversationId, ctx);
      }
      await runtime.commit(async (tx) => {
        const state = await tx.doc(Subagents, runtime.conversationId);
        delete state.reporters?.[String(reporter.id)];
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, ctx);
    },
  },
  abort: (reporter, runtime, ctx) =>
    runtime.commit(async (tx) => {
      const state = await tx.doc(Subagents, runtime.conversationId);
      delete state.reporters?.[String(reporter.id)];
      return { status: "terminal", outcome: { status: "aborted" } };
    }, ctx),
});

/** 读答案 entry、按会话去重（票 #525 AC-5），生成回流文本。
 *  已回流过 / 找不到会话归属 → undefined（静默终局，不重复投递）。 */
async function answerReport(tx, reporterConversationId, name, childConversationId, answerEntryId) {
  const registry = await tx.doc(Subagents, reporterConversationId);
  const agent = registry.agents[name];
  // AC-5：已回流答案去重按会话计算（同名多会话不能互相吞掉回流）。
  const session = agent?.sessions?.[String(childConversationId)]
    ?? (agent?.conversationId === childConversationId ? agent : undefined);
  if (!session) return undefined;
  if (!Array.isArray(session.reported)) session.reported = [];
  if (session.reported.includes(answerEntryId)) return undefined;
  session.reported.push(answerEntryId);
  const answer = (await tx.entry(AssistantEntry, answerEntryId))?.model?.[0];
  // AC-4（票 #60）：回流文本带**来源会话标识**，父级能分辨同名 Agent 的多路并发会话。
  return `[Agent ${name} 回复（会话 #${childConversationId}）] ${answerText(answer)}`;
}

// ─── 票 #552：结论信号 + afterRun 判树上报 ───
//
// 机制（人工决策 2026-12-25，取代 #525 的 onYield continue 与本票曾评估的 onYield 挂起）：
// 半成品回执由上层 Reporter 判树压住（collect → concluded）；子会话每个已回答的
// run 在 afterRun 时判自己的会话树（#556 模块）：还有活跃下游 → 不报；树已死
//（下游都回流、本 run 给出结论）→ 起 ReportConclusionTask 给父会话里「正等本场会话」
// 的 Reporter 发结论信号，结论经 Reporter 既有 report 阶段去重回流。
// 失败/中止终局不打 afterRun，其逐级回流另开 follow-up（#562）。

/** 子会话 afterRun 判树后给「hold 中的上层 Reporter」发的结论信号：带最终结论的 answer entry id。 */
export const ConcludedSignal = defineSignal({
  name: "pibox.reporter.concluded",
  version: 1,
  schema: obj({ answer: int() }),
});

/** 结论信号的 key：与 reporter 任务一一对应（同 answered- 的前例，一个 key 一次 sleep）。 */
export function concludedSignalKey(reporterId) {
  return `concluded-${reporterId}`;
}

/** 票 #552：afterRun 的判定任务——本场会话已给出最终结论（树死），
 *  通知父会话注册表里所有「等这场会话」的 Reporter。
 *  睡在结论信号上的（concluded 阶段）会被唤醒走回流；其它阶段的任务不受影响
 *  （信号存着没人消费，任务终局后随记录丢弃）。同一父对同一子可能有多个
 *  Reporter（spawn+send 并发派发），全部唤醒；重复回路由 answerReport 的去重兜住。 */
export const ReportConclusionTask = defineTask({
  name: "pibox.reporter.conclude",
  version: 1,
  initial: () => ({ phase: "signal" }),
  phases: {
    signal: async (task, runtime, ctx) => {
      const { conversationId, parentConversationId, answer } = task.input;
      // 先把父会话注册表里的任务记录全部读完，再逐个发信号：
      // tx.signal 会写表，写在先再读任务会触发 ReadAfterWrite；且每个信号
      // 单独一个 commit（一个 commit 里第二个 tx.signal 同样撞 ReadAfterWrite）。
      const parentState = await runtime.snapshot(Subagents, parentConversationId, ctx);
      const targets = [];
      for (const reporterId of Object.values(parentState?.reporters ?? {})) {
        const record = await runtime.getTask(reporterId, ctx);
        if (record?.input?.conversationId === conversationId) targets.push(reporterId);
      }
      for (const reporterId of targets) {
        await runtime.commit(async (tx) => {
          await tx.signal(reporterId, ConcludedSignal, concludedSignalKey(reporterId), { answer });
        }, ctx);
      }
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
    },
  },
});

/** 子树「活跃下游」判据（纯函数，便于单测）：任一子孙 status 非 idle 即活跃。
 *  降级会话（status=null）观测不到，按不活跃处理——回落旧行为（回执放行），
 *  最坏由 Reporter 的等待上限兜底，不会无限挂起。 */
export function subtreeHasActiveDescendant(node) {
  const pending = [...(node?.children ?? [])];
  while (pending.length > 0) {
    const child = pending.pop();
    if (child.status !== "idle" && child.status !== null) return true;
    pending.push(...child.children);
  }
  return false;
}

/** harness 的晚绑定 getter（票 #506 同款模式）：会话树模块要 harness 实例，
 *  而派发扩展在 harness 创建之前构建。拿不到 harness（未绑定的环境）时按
 *  「没有活跃下游」处理：不压回执、保持旧行为，不误伤。 */
let getHarness = () => null;

/** 票 #552：会话是否还有活跃下游（fresh 建树，绕过 10s 缓存——判定必须看当下）。
 *  会话树模块走动态 import：静态引入会成环
 *  （subagent-extension → conversation-tree → box-snapshot → extension → subagent-extension，
 *  extension.mjs 的模块级 PiBoxTasks 会撞 TDZ）；动态 import 有缓存，无额外开销。 */
export async function hasActiveDescendants(conversationId) {
  const harness = getHarness();
  if (!harness) return false;
  const { buildConversationSubtree } = await import("./conversation-tree.mjs");
  const node = await buildConversationSubtree(harness, conversationId, { fresh: true });
  return subtreeHasActiveDescendant(node);
}

/** 目标 Agent 定义上的会话模式声明（票 #284）：只认合法取值；
 *  手写文件里的非法值（绕过保存校验）视为未指定（不阻断派发）。 */
function declaredSessionModeOf(def) {
  const mode = def?.sessionMode;
  return typeof mode === "string" && ["new", "reuse", "new!", "reuse!"].includes(mode) ? mode : null;
}

/** 构造 subagent 工具。getPiBoxExtension 用于 spawn 时继续移除主扩展（隔离定时任务能力）。 */
export function makeSubagentTool(getPiBoxExtension = () => null) {
  return defineTool({
    name: "subagent",
    description:
      "管理持久后台直属 Agent。action：spawn（创建并派首条消息）/ send（发消息，followUp=true 排在当前回答后）/ stop（中止当前工作）/ status（查状态）。spawn 必须声明 session（new 或 reuse）。子 Agent 的定义可以声明会话模式（sessionMode，注入在你的层级段里、直属 Agent 名单每条带声明摘要）：强制声明（new! / reuse!）与本次 session 冲突时报错；倾向声明（new / reuse）冲突时放行——你应当先看声明再决定传什么。声明只影响 spawn，不影响 send / stop / status。同一个 Agent 名下可有多个会话：用 conversation（回执/status/回流里的 #id）按会话寻址，不传则作用于当前会话（stop 不传时停止它名下全部会话及后代）。spawn/send 是异步的：调用立刻返回，子 Agent 的结果会自动回流到你的会话（作为新消息），不需要也不可能在同一次工具调用里等到结果。派完活就结束本轮回复；禁止用 sleep / 自旋 / 反复 status 轮询等待（会白占一个并发槽位）。",
    parameters: obj({
      action: union([lit("spawn"), lit("send"), lit("stop"), lit("status")]),
      name: opt(str({ description: "直属 Agent 名（对应 .pi/agents/ 下你这一层的直属定义）" })),
      message: opt(str({ description: "消息内容" })),
      followUp: opt(bool({ description: "true=排在当前回答后；false=插话" })),
      // 注：opt() 只接受 schema 一个参数；描述必须挂在 union 上才会进入工具 schema（票 #85 / AC-7）。
      session: opt(union([lit("reuse"), lit("new")], {
        description: "会话模式（spawn 必填；send 携带 session 会报错——它仅在 spawn 时有意义；stop / status 不需要）：new=新建独立子会话（不排队、立即开工，可与既有会话并发）；reuse=沿用该 Agent 当前的会话（没有则新建）。目标 Agent 定义上的声明（见层级段）：强制声明（new! / reuse!）冲突时报错；倾向声明（new / reuse）冲突时放行，应先读声明再决定传什么。",
      })),
      conversation: opt(int({ description: "会话标识（数字，即回执/status/回流里的 #id）。spawn：仅在 session=reuse 时可选，指明复用哪一场会话（须为该 Agent 名下的既有会话；不传则用当前会话）；send：不传=该 Agent 的当前会话；stop：不传=级联停止该 Agent 名下全部会话及后代，传了只停这一场会话；status：不传=列出全部会话，传了只看这一场。" })),
      // 票 #736：spawn 必传的会话标题；其它 action 携带报错（校验在 execute 入口）。
      title: opt(str({ description: `会话标题，几个字概括本次会话要做什么（例如「修复构建」「调研登录」）。spawn 必传；send / stop / status 携带会报错。长度上限 ${SPAWN_TITLE_MAX_LENGTH} 字符。` })),
    }),
    replay: "unsafe",
    execute: async (args, api, ctx) => {
      const { action, name, message, followUp, session, conversation, title } = args;
      const reply = (text, conversationId) => ({
        output: [{ type: "text", text }],
        ...(conversationId === undefined || name === undefined ? {} : { details: { name, conversationId } }),
      });
      // 票 #736（AC-3/AC-4/AC-5/AC-6）：title 校验在任何 action 执行、任何状态改动之前：
      // 非 spawn 携带 title 直接报错；spawn 缺省 / 空 / 纯空白 / 超长（trim 后）都报错，
      // 不创建会话、不执行该 action、不改任何状态。
      if (action !== "spawn" && title !== undefined) {
        return reply(`title 仅在 spawn 时可用（本次 action=${action} 携带了 title）。未执行该 action、未改动任何状态。`);
      }
      // spawn 的新建子会话统一用 trim 后的标题（新建才写；reuse 沿用既有会话不改 title）。
      const spawnTitle = action === "spawn" ? String(title ?? "").trim() : undefined;
      if (action === "spawn") {
        if (spawnTitle === "") {
          return reply(`spawn 必须传 title：几个字概括本次会话要做什么的会话标题（${SPAWN_TITLE_MAX_LENGTH} 字符内，例如「修复构建」）。未创建会话、未改动任何状态。`);
        }
        if (spawnTitle.length > SPAWN_TITLE_MAX_LENGTH) {
          return reply(`title 长度上限 ${SPAWN_TITLE_MAX_LENGTH} 字符（当前 ${spawnTitle.length}）。未创建会话、未改动任何状态。`);
        }
      }
      const state = (await api.snapshot(Subagents, api.conversationId, ctx)) ?? { agents: {} };
      const cwd = api.env?.cwd;
      const projectName = projectFromCwd(cwd);
      // AC-8：派发不再命中已删除项目的会话。项目不存在或已记账待销毁（含删除后同名重建）时拒绝。
      if (projectName) {
        const destroyState = await pendingDestroyState();
        if (destroyState.projects.has(projectName) || !(await listProjects()).includes(projectName)) {
          return reply(`Project "${projectName}" has been deleted or does not exist; dispatch unavailable`);
        }
      }
      // 当前会话在 Agent 树里的身份：助理为 null；历史 Agent 会话退回到 actorName（根层）。
      const meta = await api.snapshot(ConversationMeta, api.conversationId, ctx);
      const ownPath = meta?.agentPath
        ?? (meta?.actorType === "agent" ? meta.actorName : null)
        ?? null;

      const liveStatus = async (conversationId) => {
        const live = await api.snapshot(LiveDoc, conversationId, ctx);
        return live?.run !== undefined ? "工作中" : "空闲";
      };

      if (action === "status") {
        // 递归展示目标及其所有后代的忙闲状态；标签用路径以区分不同层级的同名 Agent。
        // 一名多会话（票 #59）：同一 Agent 名下逐会话列出（会话 #id 已标在每行）。
        // 票 #60：传了 conversation 就只看这一场会话（及其后代）。
        const wanted = conversation === undefined ? undefined : Number(conversation);
        const lines = [];
        const visit = async (key, record, depth) => {
          const prefix = "  ".repeat(depth);
          const label = record.path ?? key;
          for (const session of allSessionsOf(record)) {
            if (wanted !== undefined && Number(session.conversationId) !== wanted) continue;
            lines.push(`${prefix}${label}: ${await liveStatus(session.conversationId)}（会话 #${session.conversationId}）`);
            const childState = await api.snapshot(Subagents, session.conversationId, ctx);
            const children = Object.entries(childState?.agents ?? {}).sort(([a], [b]) => a.localeCompare(b));
            for (const [childName, childRecord] of children) {
              await visit(childName, childRecord, depth + 1);
            }
          }
        };
        const names = name === undefined ? Object.keys(state.agents).sort() : [name];
        for (const each of names) {
          const found = state.agents[each];
          if (!found) continue;
          await visit(each, found, 0);
        }
        if (lines.length === 0) {
          return reply(wanted === undefined ? "(no direct agents)" : `No conversation #${conversation}`);
        }
        return reply(lines.join("\n"));
      }
      if (!name) return reply(`${action} requires name`);
      // 层级纪律：只能派给自己的直属 Agent。跨层路径在这里就被拒，
      // 不给模型"拼一个 a/b 试试"的机会。
      let directName;
      let childPath;
      try {
        // 模型传的是直属 Agent 名（单段）；按当前会话的层级拼出完整路径再校验。
        const candidate = ownPath ? `${ownPath}/${String(name).trim()}` : name;
        directName = assertDirectChild(ownPath, candidate);
        childPath = ownPath ? `${ownPath}/${directName}` : directName;
      } catch (error) {
        return reply(error instanceof AgentPathError ? error.message : `Invalid agent path: ${name}`);
      }
      const enabledDef = action === "spawn" || action === "send"
        ? await loadDirectChildDef(projectName, ownPath, directName)
        : null;
      if ((action === "spawn" || action === "send") && !enabledDef) {
        return reply(`Agent "${directName}" is not enabled in the current project`);
      }
      const agent = Object.hasOwn(state.agents, directName) ? state.agents[directName] : undefined;
      if (action !== "spawn" && agent === undefined) return reply(`No direct agent named ${directName}`);

      // 票 #284（AC-2）：spawn 必须声明 session（new 或 reuse），没有降级回落；
      // send / stop / status 不需要 session。校验在创建会话之前：不满足就报错返回，
      // 不创建会话、不改派发注册表、不改任何状态。
      if (action === "spawn" && session === undefined) {
        return reply(
          `spawn must declare session (new or reuse): new = create a fresh independent subconversation; reuse = continue the agent's current conversation (create one if none). No conversation was created and no state was changed.`,
        );
      }
      // 票 #284（AC-3/AC-4）：对照**目标 Agent** 定义上的会话模式声明。
      // 强制声明（new! / reuse!）与本次 session 冲突 → 报错（写明目标名、声明值与建议值）；
      // 倾向声明（new / reuse）冲突 → 放行（按本次调用声明的 session 执行）；未指定 → 放行。
      // 全部在 commit 之前：不满足就报错返回，不创建会话、不改任何状态。
      if (action === "spawn") {
        const declared = declaredSessionModeOf(enabledDef);
        const forcedBase = forcedSessionModeBase(declared);
        if (forcedBase !== null && session !== forcedBase) {
          return reply(
            `Target agent "${directName}" declares session mode ${declared} (${sessionModeSummary(declared)}): ` +
            `the session=${session} declared by this call conflicts with it; use session=${forcedBase} instead. No conversation was created and no state was changed.`,
          );
        }
      }
      // 票 #284：spawn + session=reuse 可选带 conversation 指名复用哪一场会话（须为该 Agent 名下既有会话）。
      if (action === "spawn" && session === "reuse" && conversation !== undefined && conversation !== null) {
        if (!sessionOf(agent, conversation)) {
          return reply(
            `No conversation #${conversation} under agent ${directName} (existing: ${sessionIdsHint(agent)}). No conversation was created and no state was changed.`,
          );
        }
      }

      if (action === "stop") {
        // 级联停止：目标自身 + 后代中正在运行的会话（已结束的后代不受影响）。
        // 一名多会话：不指定会话时级联停止该 Agent 名下全部会话及其后代。
        // 票 #60：传了 conversation 就只停这一场会话（不动它名下其它会话）。
        const abortTree = async (conversationId, isTarget) => {
          const running = (await api.snapshot(LiveDoc, conversationId, ctx))?.run !== undefined;
          if (isTarget || running) {
            const handle = await api.conversation(conversationId, ctx);
            if (handle) await handle.abort(ctx);
          }
          const childState = await api.snapshot(Subagents, conversationId, ctx);
          for (const childRecord of Object.values(childState?.agents ?? {})) {
            for (const session of allSessionsOf(childRecord)) await abortTree(session.conversationId, false);
          }
        };
        if (conversation !== undefined) {
          const session = sessionOf(agent, conversation);
          if (!session) {
            return reply(`No conversation #${conversation} under agent ${directName} (existing: ${sessionIdsHint(agent)})`);
          }
          const handle = await api.conversation(session.conversationId, ctx);
          if (handle) await handle.abort(ctx);
          return reply(`已停止 ${directName} 的会话 #${session.conversationId}`, session.conversationId);
        }
        const targetIds = allSessionsOf(agent).map((session) => session.conversationId);
        for (const targetId of targetIds) await abortTree(targetId, true);
        // 票 #69（F-3）：结构化字段回该 Agent 的**当前会话**（与 #60 AC-1「不指定时作用于当前会话」
        // 口径一致），不再取 sessions 里的第一场（对象键序与语义无关）。
        return reply(`已停止 ${directName}`, currentSessionOf(agent).conversationId);
      }
      if (!message) return reply(`${action} requires message`);

      // 票 #69（F-1）：send 携带 session 不再静默丢弃声明（ADR 0008「本次派发所声明的模式」；
      // spec #58「不静默改写调用方的意图」）。明确报错并给出出路：要新建独立会话请用 spawn。
      // 校验在 commit 之前：不发送消息、不创建任务、不改任何状态。
      if (action === "send" && session !== undefined) {
        return reply(
          `session is only meaningful for spawn; send does not support declaring a session mode (this call carried session=${session}). ` +
          `To create a fresh conversation use spawn (session=${session}); otherwise drop session and send again. No message was sent and no state was changed.`,
        );
      }

      // 票 #60：send 按会话标识寻址（不传 = 该 Agent 的当前会话）。
      // 这里先校验目标会话存在（不存在就不动状态直接报错，并列出可选会话）。
      if (action === "send" && conversation !== undefined && !sessionOf(agent, conversation)) {
        return reply(`No conversation #${conversation} under agent ${directName} (existing: ${sessionIdsHint(agent)})`);
      }
      // 本次操作目标会话的标识（commit 内算出，回执与 details 用）。
      let targetConversationId;
      // 票 #667 F-1：新建子会话的模型在 commit 外做可用性预选（需读闸门冷却账本与
      // 并发快照，不适合在事务里读）：组引用时从第一个可用成员起轮，避免首轮撞冷却成员。
      const childModel = await resolveAgentModelForCreate(enabledDef.model, getHarness());
      const result = await api.commit(async (tx) => {
        const s = await tx.doc(Subagents, api.conversationId);
        const background = { ownership: { kind: "conversation" }, background: true };
        // 建一个新子会话并注册为新会话（成为该 Agent 的当前会话）：spawn 的两种新建路径共用。
        const createChildSession = async () => {
          const def = enabledDef;
          const anchor = await tx.createTask(AnchorTask, null, background);
          const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
          // Agent 从上级会话复制，再 configure 成该 agent 的角色。
          // 只移除 pi-box 主扩展（隔离定时任务等主会话能力）；派发扩展本身不是 pi-box，
          // 所以直属 Agent 自己的派发能力不会被摘掉。
          const piBoxExtension = getPiBoxExtension?.();
          const extensions = piBoxExtension ? { remove: [piBoxExtension] } : undefined;
          // 票 #112 AC-1：新子会话按该 Agent 定义 + 目标模型的 contextWindow 换算压缩配置；
          // 未启用（null）→ 不传（保留从上级会话复制来的旧配置，未配置的会话不受影响）。
          const childCompaction = compactionForModel(def, childModel);
          // 票 #307：spawn 的新子会话写入解析后的思考等级（定义 → 模型默认 → off，并钳位）。
          const childThinkingLevel = await resolveThinkingLevel(def, childModel);
          await configure(tx, child.id, {
            model: childModel,
            instructions: def.instructions,
            tools: await resolveSessionToolsForAgent(projectName, childPath),
            thinkingLevel: childThinkingLevel,
            ...(extensions ? { extensions } : {}),
            ...(childCompaction ? { compaction: childCompaction } : {}),
            cwd,
          });
          const depth = ownPath ? ownPath.split("/").length + 1 : 1;
          await setConversationMeta(tx, child.id, {
            project: projectName,
            actorType: "agent",
            actorName: directName,
            agentPath: childPath,
            agentDepth: depth,
            source: "subagent",
            // 票 #736：标题写 spawn 传入的 title（trim 后）；只有新建路径会写，
            // reuse 沿用既有会话不经过这里，既有会话 title 不受影响（AC-7）。
            title: spawnTitle,
            parentConversationId: String(api.conversationId),
            parentAgentPath: ownPath,
            createdAt: new Date().toISOString(),
          });
          const session = { conversationId: child.id, reported: [] };
          const entry = s.agents[directName] ?? { path: childPath, current: child.id, sessions: {} };
          if (!entry.sessions || typeof entry.sessions !== "object") {
            // 防御：v1 形态（一名一会话）的项直接进到写路径时，先把旧会话收进 sessions，不能丢归属。
            entry.sessions = {};
            if (typeof entry.conversationId === "number") {
              entry.sessions[String(entry.conversationId)] = {
                conversationId: entry.conversationId,
                reported: Array.isArray(entry.reported) ? [...entry.reported] : [],
              };
            }
          }
          entry.sessions[String(child.id)] = session;
          entry.current = child.id;
          if (entry.path === undefined) entry.path = childPath;
          delete entry.conversationId;
          delete entry.reported;
          s.agents[directName] = entry;
          return child.id;
        };
        let reused = false;
        let created = false;
        let spawnReuseTargetId; // 票 #284：spawn+reuse 显式带 conversation 时的复用目标会话（commit 前已校验）。
        if (action === "spawn") {
          // 票 #284（AC-2/AC-4）：spawn 必带 session（new / reuse），无回落。
          // - reused：沿用该 Agent 当前的会话（显式 conversation 则锁定到那一场）；
          // - created：新建一个独立会话（不与既有会话排队，成为新的当前会话）。
          const existing = Object.hasOwn(s.agents, directName) ? s.agents[directName] : undefined;
          const current = existing ? currentSessionOf(existing) : undefined;
          if (session === "reuse") {
            if (conversation !== undefined && conversation !== null) {
              // 显式指名复用目标：commit 前已校验属于该 Agent 名下；若注册表已变
              //（理论上不存在），这里直接抛错中止事务，不会错误地新建会话。
              const target = sessionOf(existing, conversation);
              if (!target) throw new Error(`No conversation #${conversation} under agent ${directName}; cannot reuse`);
              spawnReuseTargetId = target.conversationId;
              reused = true;
            } else if (current) {
              reused = true;
            } else {
              await createChildSession();
              created = true;
            }
          } else {
            await createChildSession();
            created = true;
          }
        }
        const agentEntry = s.agents[directName];
        // 一名多会话下，不传会话标识一律作用于该 Agent 的当前会话（send 与 spawn 同理）；
        // 传了就按会话标识销定到那一场会话（票 #60）；spawn+reuse 显式 conversation 锁定到指定会话（票 #284）。
        targetConversationId = (action === "send" ? sessionOf(agentEntry, conversation)?.conversationId : undefined)
          ?? spawnReuseTargetId
          ?? currentSessionOf(agentEntry).conversationId;
        const conversationId = targetConversationId;
        const input = { name: directName, conversationId, message, followUp: reused || (action === "send" && followUp === true) };
        s.reporters = s.reporters ?? {};
        const reporterId = await tx.createTask(ReporterTask, input, background);
        s.reporters[String(reporterId)] = reporterId;
        if (action === "send") return `已发送给 ${name}（会话 #${conversationId}）`;
        // AC-4：回执**正文文本**必须包含会话标识（模型只读得到正文）。
        return created
          ? `已启动 ${name}（新会话 #${conversationId}）`
          : `已复用 ${name} 的会话 #${conversationId} 并发送任务`;
      }, ctx);
      return reply(result, targetConversationId);
    },
  });
}

// ─── （票 #525 的 onYield 半成品拦截已移除，由票 #552 的 afterRun 判树上报取代，见上） ───

/** 直属 Agent 名单（名字 + 会话模式声明摘要 + 一句话说明），与服务端授权同一事实来源。
 *  票 #284（AC-6）：每条带该 Agent 的会话模式声明摘要（未指定也渲染）。 */
function describeChildren(children) {
  if (children.length === 0) return "（当前没有直属 Agent）";
  const lines = children.map((child) => {
    const desc = (child.instructions || "（无描述）").replace(/\n/g, " ").slice(0, 80);
    return `- ${child.name}（会话模式：${sessionModeSummary(child.sessionMode)}）：${desc}`;
  });
  return lines.join("\n");
}

/** 层级提示词：只给「自己 + 直接上级一层 + 直属 Agent 名单」。
 *  兄弟、祖先链、整棵树都不进模型视野（票 #7）。
 *  票 #284（AC-6）：名单每条带会话模式声明摘要；自己的声明单占一行，
 *  未配置也渲染「未指定」；不新增独立段落。 */
export function renderAgentHierarchyPrompt({ ownPath, parentName, children, sessionMode }) {
  const lines = [`你的身份：${ownPath}`];
  // 无上级（项目助理）不出现上级字段。
  if (parentName) lines.push(`直接上级：${parentName}`);
  lines.push(`你的直属 Agent：\n${describeChildren(children)}`);
  lines.push(`你的会话模式声明：${sessionModeSummary(sessionMode)}`);
  return `<agent_hierarchy>\n${lines.join("\n")}\n</agent_hierarchy>`;
}
/** 创建派发扩展（工具 + 派发相关任务 + 层级/遗传提示词），供 harness 安装。
 *  harnessGetter（票 #552）：晚绑定 harness 实例（判会话树用），harness 创建后才有。 */
export function createSubagentExtension(getPiBoxExtension = () => null, harnessGetter = () => null) {
  getHarness = harnessGetter;
  const tool = makeSubagentTool(getPiBoxExtension);
  const extension = defineExtension({
    name: "pi-box-subagent",
    tools: [tool],
    tasks: [AnchorTask, ReporterTask, ReportConclusionTask],
    // 票 #552：钩子挂在派发扩展上（不是 pi-box 主扩展）——Agent 会话创建时只 remove
    // 主扩展，派发扩展对子会话可见，钩子因此对所有会派发的会话生效。
    hooks: [hook(GenerationTask, {
      /** 票 #552：run 已回答（answer/terminate）后判会话树——树死（下游都回流完）才上报父。 */
      afterRun: async (run, api, context) => {
        const meta = await api.snapshot(ConversationMeta, api.conversationId, context);
        if (meta?.parentConversationId === undefined || meta?.parentConversationId === null) return undefined;
        const parentId = Number(meta.parentConversationId);
        // 便宜的前置门：父会话注册表里没有任何 Reporter，就没有上游在等本场会话的结论。
        const parentState = await api.snapshot(Subagents, parentId, context);
        if (Object.keys(parentState?.reporters ?? {}).length === 0) return undefined;
        // 判会话树：还有活跃下游 → 本回答不是最终结论；后续 run（下游回流触发）会再判。
        if (await hasActiveDescendants(api.conversationId)) return undefined;
        return {
          tasks: [{
            task: ReportConclusionTask,
            input: { conversationId: api.conversationId, parentConversationId: parentId, answer: run.answer },
          }],
        };
      },
    })],
    sections: [section("agent-hierarchy", async (input, context) => {
      const meta = await input.read.snapshot(ConversationMeta, input.conversationId, context);
      // 助理的提示词已由 assistantInstructions 注入直属 Agent 名单；
      // 这里只负责 Agent 会话自己的层级视野。
      if (meta?.actorType !== "agent") return undefined;
      const project = meta.project ?? projectFromCwd(input.agent?.cwd);
      if (!project) return undefined;
      const ownPath = meta.agentPath ?? meta.actorName;
      if (!ownPath) return undefined;
      const tree = await listAgentTree(project);
      const selfNode = tree.find((node) => node.path === ownPath);
      const parentPath = selfNode?.parentPath
        ?? (ownPath.includes("/") ? ownPath.split("/").slice(0, -1).join("/") : null);
      const children = tree
        .filter((node) => node.parentPath === ownPath)
        .sort((a, b) => a.name.localeCompare(b.name));
      // 根层 Agent 的直接上级就是项目助理；更上层祖先不注入。
      const parentName = parentPath ?? "项目助理";
      // 票 #284（AC-6）：把自己的会话模式声明带进注入段（未配置也渲染「未指定」）。
      return renderAgentHierarchyPrompt({ ownPath, parentName, children, sessionMode: selfNode?.sessionMode ?? null });
    }, { tag: false }),
      // 遗传提示词（票 #89 AC-4）：每个 Agent 会话都注入「系统 → 项目根 → 祖先链 → 自己」
      // 的 heredity 链（外→内）；所有层都空时不渲染该段（AC-7）。与 agent-hierarchy 段并列，
      // 链由 agentPath 向上推导，兄弟/祖先分支看不到（AC-6）。
      section("agent-heredity", async (input, context) => {
        const meta = await input.read.snapshot(ConversationMeta, input.conversationId, context);
        if (meta?.actorType !== "agent") return undefined;
        const project = meta.project ?? projectFromCwd(input.agent?.cwd);
        if (!project) return undefined;
        const ownPath = meta.agentPath ?? meta.actorName;
        if (!ownPath) return undefined;
        const chain = await buildHeredityChain({ projectName: project, agentPath: ownPath });
        return renderAgentHeredityPrompt(chain);
      }, { tag: false })],
  });
  return { tool, extension };
}
