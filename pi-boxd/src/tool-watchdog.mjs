// tool 任务运行时长 watchdog 与卡死自愈（票 #381 / 父 spec #379）。
//
// 背景：任何 tool task（codemode / MCP 工具 / bash 等）都可能卡死——2026-12-22 事故里
// 两个 codemode 同步忙等把 tool task 钉在 running / phase=execute 长达 3.7 小时，
// 会话各占 1 份模型并发额度不释放，排队会话（主助理、定时任务）全部饿死。
//
// 本模块分两层：
// - **纯逻辑内核** createToolWatchdog：账本只在内存，时间靠注入 now()，不设定时器；
//   判据是「running 槽位持续无进度输出超过阈值」——有进度（output / diagnostics /
//   details 变化）即视为活着并续期，正常长运行不会被误杀（AC-1）。
// - **运行器** createToolWatchdogRunner：周期扫描 durable 活跃运行的工具槽位，
//   对判定异常的执行动作（AC-2）：先 abort 该 tool task（从宿主视角终态）；
//   abort 后仍无进度则升级为 abort 整个会话（保证额度必然归还）；
//   动作成功后释放该轮定时运行的调度锁（AC-4：巡检不会永久 skipped-running）。
//
// 判定后的动作历史保留在运行器上（verdictHistory），状态快照经
// tool-watchdog-handle.mjs 读取并透出「卡死」状态（AC-3）。
//
// 配置（环境变量，进程启动时读取）：
// - PI_BOX_TOOL_WATCHDOG_STUCK_MS    判定阈值（默认 30 分钟）；
// - PI_BOX_TOOL_WATCHDOG_SCAN_MS     扫描周期（默认 30 秒）；
// - PI_BOX_TOOL_WATCHDOG_ESCALATE_MS abort tool task 后仍无进度的升级等待（默认同阈值）。

import { LiveDoc } from "@earendil-works/pi-durable";
import { ConversationMeta } from "./extension.mjs";
import { scanAllConversations } from "./conversation-scan.mjs";
import { listDegraded } from "./resilience.mjs";
import { releaseScheduleLockForOccurrence } from "./schedule-lock.mjs";

/** 判定阈值默认值：running 槽位持续 30 分钟无任何进度输出即判异常（AC-1）。 */
export const DEFAULT_STUCK_AFTER_MS = 30 * 60 * 1000;

/** 扫描周期默认值：30 秒（一次扫描只是读各会话的 LiveDoc 快照，很便宜）。 */
export const DEFAULT_SCAN_MS = 30_000;

/** 判定历史保留条数（观测口，不随账本遗忘而丢）。 */
export const VERDICT_HISTORY_LIMIT = 100;

/** watchdog 可执行动作（AC-2）：先中止 tool task；仍卡死则升级为中止整个会话。 */
export const WATCHDOG_ACTIONS = {
  ABORT_TOOL: "abort-tool",
  ABORT_CONVERSATION: "abort-conversation",
};

/** 环境变量里的正整数毫秒值；无效或未设时用默认值（入口层严格校验，非法值回落默认）。 */
function envMs(name, fallback) {
  const value = Number(process.env[name] ?? "");
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** watchdog 运行配置（阈值 / 扫描周期 / 升级等待）。 */
export function toolWatchdogSettings() {
  const stuckAfterMs = envMs("PI_BOX_TOOL_WATCHDOG_STUCK_MS", DEFAULT_STUCK_AFTER_MS);
  return {
    stuckAfterMs,
    scanMs: envMs("PI_BOX_TOOL_WATCHDOG_SCAN_MS", DEFAULT_SCAN_MS),
    escalateAfterMs: envMs("PI_BOX_TOOL_WATCHDOG_ESCALATE_MS", stuckAfterMs),
  };
}

/**
 * 槽位进度指纹（AC-1 的「活跃 / 续期」判据）：output 长度、被丢弃字节 / 行数、
 * 诊断条数、details 内容——任一变化即视为「有进度，还活着」。
 * details 序列化截断到 2KB：指纹只用于比较是否变化，不追求全等。
 */
function slotFingerprint(slot) {
  const details = slot.details === undefined ? "" : JSON.stringify(slot.details).slice(0, 2000);
  return [
    slot.output?.length ?? -1,
    slot.droppedBytes ?? 0,
    slot.droppedLines ?? 0,
    slot.diagnostics?.length ?? 0,
    details,
  ].join("|");
}

const keyOf = (conversationId, callId) => `${conversationId}\u0000${callId}`;

/**
 * watchdog 纯逻辑内核：跟踪「running 工具槽位」的进度账本，判定卡死并给出动作建议。
 * 不碰文件系统 / durable / 定时器；时间靠注入 now()，单测可直接驱动时间。
 *
 * observe(runs) 的输入形状（运行器从 LiveDoc 装配）：
 *   [{ conversationId, slots: [{ callId, name, taskId, status, output, droppedBytes,
 *      droppedLines, details, diagnostics }] }]
 * 只有 status === "running" 的槽位参与判定（AC-1：running / phase=execute）。
 */
export function createToolWatchdog({
  now = () => Date.now(),
  stuckAfterMs = DEFAULT_STUCK_AFTER_MS,
  escalateAfterMs = stuckAfterMs,
} = {}) {
  /** 账本：key → 槽位观测记录。槽位消失（运行结束 / 槽位终态）即遗忘。 */
  const ledger = new Map();

  /** 当前时刻下某账本条目的下一个动作（AC-2 的动作序列；无可执行动作为 null）。 */
  function nextActionOf(entry, current) {
    if (entry.aborts === 0) {
      // 无 taskId 的槽位中止不了（如未开跑即终态的 unoffered 调用）：只标异常不出手。
      return entry.taskId == null ? null : WATCHDOG_ACTIONS.ABORT_TOOL;
    }
    if (!entry.escalated && entry.abortedAt != null && current - entry.abortedAt >= escalateAfterMs) {
      return WATCHDOG_ACTIONS.ABORT_CONVERSATION;
    }
    return null;
  }

  /** 已判定卡死（stuckForMs ≥ 阈值）的条目列表，含动作建议。 */
  function judgedEntries() {
    const current = now();
    const out = [];
    for (const entry of ledger.values()) {
      const stuckForMs = current - entry.lastProgressAt;
      if (stuckForMs < stuckAfterMs) continue;
      out.push({
        key: entry.key,
        conversationId: entry.conversationId,
        callId: entry.callId,
        name: entry.name,
        taskId: entry.taskId,
        runningSinceMs: entry.firstSeenAt,
        lastProgressAtMs: entry.lastProgressAt,
        stuckForMs,
        aborts: entry.aborts,
        escalated: entry.escalated,
        action: nextActionOf(entry, current),
      });
    }
    return out;
  }

  /** 喂一轮观测：更新进度 / 遗忘消失的槽位，返回当前已判定卡死的条目（含动作建议）。 */
  function observe(runs) {
    const seen = new Set();
    for (const run of runs ?? []) {
      const conversationId = String(run?.conversationId ?? "");
      if (!conversationId) continue;
      for (const slot of run.slots ?? []) {
        if (slot?.status !== "running" || slot.callId == null) continue;
        const key = keyOf(conversationId, String(slot.callId));
        seen.add(key);
        const fingerprint = slotFingerprint(slot);
        const entry = ledger.get(key);
        if (!entry) {
          ledger.set(key, {
            key,
            conversationId,
            callId: String(slot.callId),
            name: slot.name ?? null,
            taskId: slot.taskId ?? null,
            firstSeenAt: now(),
            lastProgressAt: now(),
            fingerprint,
            aborts: 0,
            abortedAt: null,
            escalated: false,
          });
          continue;
        }
        if (slot.name != null) entry.name = slot.name;
        if (slot.taskId != null) entry.taskId = slot.taskId;
        // 有进度 → 续期（AC-1：正常长运行但持续有活动的任务不被误杀）。
        if (entry.fingerprint !== fingerprint) {
          entry.fingerprint = fingerprint;
          entry.lastProgressAt = now();
        }
      }
    }
    // 本轮没再出现的槽位：运行已结束或槽位已终态 → 遗忘（含动作状态）。
    for (const key of [...ledger.keys()]) {
      if (!seen.has(key)) ledger.delete(key);
    }
    return judgedEntries();
  }

  /** 记录「已对某槽位执行过 abort tool task」（运行器在动作成功后调用）。 */
  function markAborted(key) {
    const entry = ledger.get(key);
    if (!entry) return;
    entry.aborts += 1;
    entry.abortedAt = now();
  }

  /** 记录「已升级为 abort 会话」（同一槽位不重复升级）。 */
  function markEscalated(key) {
    const entry = ledger.get(key);
    if (!entry) return;
    entry.escalated = true;
  }

  /** 当前卡死账本快照（AC-3 可见性：含未达动作条件的条目）。 */
  function snapshot() {
    return judgedEntries();
  }

  /** 有卡死槽位的会话 id 集合（状态快照用它把会话标成 stuck）。 */
  function stuckConversationIds() {
    return new Set(judgedEntries().map((entry) => entry.conversationId));
  }

  return { observe, markAborted, markEscalated, snapshot, stuckConversationIds };
}

/**
 * 会话元数据 → 该会话所属定时运行的调度锁目标（AC-4 纯函数）。
 * 只有「定时任务派生会话」（meta.source === "schedule"）且带 scheduleId +
 * scheduleRunId（occurrenceId）时才有对应的调度锁可释放；其余 → null。
 */
export function scheduleLockTargetOf(meta) {
  if (meta?.source !== "schedule") return null;
  if (meta.scheduleId == null || meta.scheduleRunId == null) return null;
  if (typeof meta.project !== "string" || meta.project === "") return null;
  return { project: meta.project, scheduleId: String(meta.scheduleId), occurrenceId: String(meta.scheduleRunId) };
}

/**
 * 释放某会话所属定时运行的调度锁（AC-4 恢复路径）：上一轮运行被 watchdog 判定
 * 异常并执行动作后，调度锁若仍被这一轮持有，后续 occurrence 会一直 skipped-running。
 * 按 occurrenceId 比对释放（releaseScheduleLockForOccurrence 只删同轮次的锁，
 * 票 #529 后锁住在 durable 文档 ScheduleStores.locks 字段），
 * 不影响其他轮次；锁本来就不存在时是空操作。
 */
export async function releaseScheduleLockForConversation(harness, context, conversationId) {
  const meta = await harness.snapshot(ConversationMeta, Number(conversationId), context);
  const target = scheduleLockTargetOf(meta);
  if (!target) return null;
  await releaseScheduleLockForOccurrence(target);
  return target;
}

/**
 * watchdog 运行器：周期扫描 + 执行动作 + 记录判定历史。
 * 挂在 harness 上（tool-watchdog-handle.mjs），状态快照 / 路由经把手读取。
 */
export function createToolWatchdogRunner({ harness, context, watchdog = null, scanMs = null } = {}) {
  const settings = toolWatchdogSettings();
  const kernel = watchdog ?? createToolWatchdog(settings);
  const intervalMs = scanMs ?? settings.scanMs;

  /** 判定 + 动作历史（有界，供观测与测试断言；上限 VERDICT_HISTORY_LIMIT）。 */
  const verdictHistory = [];

  const remember = (record) => {
    verdictHistory.push(record);
    if (verdictHistory.length > VERDICT_HISTORY_LIMIT) verdictHistory.splice(0, verdictHistory.length - VERDICT_HISTORY_LIMIT);
  };

  /** 一轮扫描：装配活跃运行的工具槽位 → 喂内核 → 对判定结果执行动作（AC-2 / AC-4）。 */
  async function scanOnce() {
    const degradedIds = new Set(listDegraded().map((item) => String(item.id)));
    const records = await scanAllConversations(harness, context);
    const runs = [];
    for (const rec of records) {
      const id = String(rec.id);
      if (degradedIds.has(id)) continue;
      let live;
      try {
        live = await harness.snapshot(LiveDoc, rec.id, context);
      } catch {
        continue; // 会话级故障由降级机制处理，watchdog 不把它变成故障源
      }
      if (!live?.run) continue;
      runs.push({ conversationId: id, slots: [...(live.tools ?? []), ...(live.nestedTools ?? [])] });
    }
    const judged = kernel.observe(runs);

    // 动作执行（AC-2）：动作失败不吞——记录失败并留给下一轮重试 / 升级。
    const actedConversations = new Set();
    for (const entry of judged) {
      if (entry.action === WATCHDOG_ACTIONS.ABORT_TOOL && entry.taskId != null) {
        try {
          await harness.abortTask(entry.taskId, context);
          kernel.markAborted(entry.key);
          actedConversations.add(entry.conversationId);
          console.error(`[tool-watchdog] 会话 #${entry.conversationId} 的工具「${entry.name ?? entry.callId}」`
            + `已无进度 ${(entry.stuckForMs / 1000).toFixed(1)}s，判定卡死，已中止 tool task #${entry.taskId}`);
          remember({ ...entry, actionDone: WATCHDOG_ACTIONS.ABORT_TOOL, actionError: null });
        } catch (error) {
          console.error(`[tool-watchdog] 中止 tool task #${entry.taskId} 失败:`, error?.message ?? error);
          remember({ ...entry, actionDone: null, actionError: String(error?.message ?? error) });
        }
        continue;
      }
      if (entry.action === WATCHDOG_ACTIONS.ABORT_CONVERSATION) {
        try {
          const conversation = await harness.conversation(Number(entry.conversationId), context);
          await conversation?.abort(context, { background: true });
          kernel.markEscalated(entry.key);
          actedConversations.add(entry.conversationId);
          console.error(`[tool-watchdog] 会话 #${entry.conversationId} 的工具「${entry.name ?? entry.callId}」`
            + `abort 后仍无进度，升级为中止会话（宿主视角终态，释放模型并发额度）`);
          remember({ ...entry, actionDone: WATCHDOG_ACTIONS.ABORT_CONVERSATION, actionError: null });
        } catch (error) {
          console.error(`[tool-watchdog] 中止会话 #${entry.conversationId} 失败:`, error?.message ?? error);
          remember({ ...entry, actionDone: null, actionError: String(error?.message ?? error) });
        }
      }
    }

    // 恢复路径（AC-4）：被判定异常并执行过动作的会话，若属于某轮定时运行，
    // 释放该轮的调度锁——否则后续 occurrence 会一直 skipped-running，巡检永久停摆。
    for (const conversationId of actedConversations) {
      try {
        const target = await releaseScheduleLockForConversation(harness, context, conversationId);
        if (target) {
          console.error(`[tool-watchdog] 已释放定时运行调度锁（${target.project}/${target.scheduleId}`
            + ` occurrence=${target.occurrenceId}），后续巡检不再 skipped-running`);
        }
      } catch (error) {
        console.error(`[tool-watchdog] 释放调度锁失败（会话 #${conversationId}）:`, error?.message ?? error);
      }
    }
    return judged;
  }

  let timer = null;
  function start() {
    if (timer) return;
    timer = setInterval(() => {
      void scanOnce().catch((error) => {
        console.error("[tool-watchdog] 扫描失败:", error?.message ?? error);
      });
    }, intervalMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  return {
    watchdog: kernel,
    scanOnce,
    start,
    stop,
    /** 判定 + 动作历史（观测口；有界 VERDICT_HISTORY_LIMIT 条）。 */
    verdictHistory: () => [...verdictHistory],
    get scanMs() { return intervalMs; },
  };
}