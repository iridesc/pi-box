// 模型并发闸门的 durable hook 接线（票 #209 / ADR 0015）。
//
// 接线只走 durable hook 这一个入口（ADR 0015：API 层不另设排队点）：
//   generation.beforeRequest  → 取额度（内核 acquire，额度满就 FIFO 排队等）
//   generation.afterRun       → 还额度（「正常回答」这一条结束路径）
//   compaction.beforeCompact  → 走同一个闸门函数（AC-7）
//
// 还有两条 beforeRequest/afterRun 覆盖不到的归还路径（AC-4）：
//   1) 失败 / 中止：durable 不打 afterRun。下一次任何 hook 运行时先对账 —— 本进程记着的持有者
//      如果它的存活标记没了（该会话的 hook 已经不跑了），立刻把额度还回去（不等租约过期）；
//   2) 进程崩溃后的残留：daemon 心跳对账，加上内核的租约过期兜底（AC-5）。
//
// 等待期被中止（AC-6）：durable 的 abort 标记落在 task 上（`abortRequested`），而 hook 里的等待
// 不会立刻被 runtime.signal 打断 —— hook 只有跑完才收 abort。所以排队循环每一轮都读一次
// `api.getTask(api.taskId).abortRequested`：一旦置位就放弃等待（取消排队、不占额度）并抛出
// WAIT_ABORTED，让 hook 结束、中止正常生效。
//
// 租约心跳（AC-5）：持有者每 leaseMs/4 续租一次；同时每次续租都核对 durable 的 LiveDoc 里
// 该会话的 run 还在不在 —— 没了就立刻归还（失败 / 中止 / 被别的路径收尾的兜底）。

import { AgentDoc, CompactionTask, GenerationTask, LiveDoc, defineExtension, hook } from "@earendil-works/pi-durable";
import { loadConfig, modelLimitOf } from "./io.mjs";
import { createModelGate, gateKey, DEFAULT_LEASE_MS, WAIT_ABORTED } from "./model-gate.mjs";

/** 排队等待的中止检查轮询间隔（毫秒）。只是检查条件，条件满足立刻返回，不是「硬等」。 */
export const GATE_POLL_MS = 50;
/** 租约心跳/对账周期的默认值：租约时长的 1/4。 */
export function gateHeartbeatMs(leaseMs = DEFAULT_LEASE_MS) {
  return Math.max(10, Math.floor(leaseMs / 4));
}

/** 等待被中止时的错误：带稳定 code（调用方据此识别并吞掉，让中止正常生效）。 */
function waitAbortedError(key, owner) {
  const error = new Error(`模型并发闸门：等待额度被中止（${owner} @ ${key}）`);
  error.code = WAIT_ABORTED;
  error.key = key;
  error.owner = owner;
  return error;
}

/** 读当前配置里某模型的并发上限；每次取额度前重新读 config.json（保存即生效）。读不到 → null（不限）。 */
export async function readModelLimit(provider, modelId, readConfig = loadConfig) {
  try {
    return modelLimitOf(await readConfig(), provider, modelId);
  } catch {
    return null;
  }
}

/** 从 durable 的 AgentDoc 取会话当前目标模型（provider/modelId）；读不到 → null（按不限处理）。 */
async function modelRefOf(api, conversationId, context) {
  try {
    const agent = await api.snapshot(AgentDoc, conversationId, context);
    const ref = agent?.model;
    if (ref?.provider && ref?.modelId) return { provider: String(ref.provider), modelId: String(ref.modelId) };
  } catch { /* 读不到不把闸门变成故障源 */ }
  return null;
}

/** 可被 abort 打断的 sleep。 */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    }
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/**
 * 建闸门内核 + 它的 durable hook 扩展，以及给外部（runtime / routes / 测试）用的观测与控制口。
 *
 * options（都可缺省，测试注入用）：
 * - now() → 时钟（默认 Date.now）
 * - leaseMs → 租约时长（默认 DEFAULT_LEASE_MS）
 * - pollMs → 排队等待的中止检查轮询间隔（默认 GATE_POLL_MS）
 * - readConfig → 读配置（默认 loadConfig）
 */
export function createModelGateExtension(options = {}) {
  const {
    now = () => Date.now(),
    leaseMs = DEFAULT_LEASE_MS,
    pollMs = GATE_POLL_MS,
    readConfig = loadConfig,
  } = options;
  const gate = createModelGate({ now, leaseMs });
  const heartbeatMs = gateHeartbeatMs(leaseMs);

  /** 会话当前持有的分组键（owner → key）：对账与租约心跳用。 */
  const holdingKey = new Map();
  /** 本进程里正在跑 hook（取额度 / 等额度）的会话（owner → { since }）：对账时「还活着」的判据。 */
  const active = new Map();
  /** 会话当前跑着的 hook 种数（压缩与 generation 可能同时在跑）。 */
  const activeCount = new Map();

  let heartbeat = null;
  let closed = false;

  const enter = (owner) => {
    activeCount.set(owner, (activeCount.get(owner) ?? 0) + 1);
    if (!active.has(owner)) active.set(owner, { since: now() });
  };
  const leave = (owner) => {
    const next = (activeCount.get(owner) ?? 1) - 1;
    if (next <= 0) {
      activeCount.delete(owner);
      active.delete(owner);
    } else {
      activeCount.set(owner, next);
    }
  };

  /** 归还某会话在该 key 上的额度（同时清掉持有标记）。幂等。 */
  function releaseOwnerKey(owner, key) {
    if (holdingKey.get(owner) === key) holdingKey.delete(owner);
    return gate.release(key, owner);
  }

  /**
   * 对账（AC-4 的失败 / 中止路径 + AC-5 的租约兜底）：
   * - 本进程记着的持有者，若它对应的 hook 已经不在跑（会话结束、失败、中止、被回收）→ 立刻归还；
   * - 推进时钟回收过期租约，并把空出的额度放行给队首。
   * 每次 hook 运行前 + 心跳周期都会跑。
   */
  function reconcile() {
    // 1) 本进程里活着且在跑 hook 的持有者：续租（心跳）。
    for (const [owner, key] of [...holdingKey]) {
      if (!active.has(owner)) {
        holdingKey.delete(owner);
        gate.release(key, owner);
        continue;
      }
      gate.renew(key, owner);
    }
    // 2) 时间推进：回收失联持有者的过期租约，并把空出的额度给队首。
    return gate.tick();
  }

  /** 开始对账心跳（daemon 启动 / harness 建立后调用；幂等）。 */
  function startHeartbeat() {
    if (heartbeat || closed) return;
    heartbeat = setInterval(() => {
      try { reconcile(); } catch { /* 心跳不抛 */ }
    }, heartbeatMs);
    if (typeof heartbeat.unref === "function") heartbeat.unref();
  }

  function stopHeartbeat() {
    if (!heartbeat) return;
    clearInterval(heartbeat);
    heartbeat = null;
  }

  /** 关停：停掉心跳、清空账本（进程退出语义：额度全部释放）。 */
  function close() {
    closed = true;
    stopHeartbeat();
    holdingKey.clear();
    active.clear();
    activeCount.clear();
  }

  /**
   * 取额度（generation.beforeRequest 与 compaction.beforeCompact 共用的**同一个**函数，AC-7）。
   * - 不限并发 / 未满 / 幂等（已持有）：立刻返回；
   * - 已满：FIFO 排队，等待期间不占额度；前面的额度释放后自动获得并返回（AC-3）；
   * - 等待期被请求中止：取消排队并抛 WAIT_ABORTED（AC-6）。
   */
  async function gateAcquire({ conversationId, provider, modelId, signal, isAborted }) {
    const key = gateKey(provider, modelId);
    const owner = String(conversationId);
    const limit = await readModelLimit(provider, modelId, readConfig);
    const release = () => releaseOwnerKey(owner, key);

    // 不给上游配置留下竞态：先对账（本进程里已结束的持有者先把额度还回来）。
    reconcile();
    const first = gate.acquire(key, owner, limit);
    if (first.granted) {
      holdingKey.set(owner, key);
      return { key, limit, granted: true, queued: false, release };
    }

    // 排队等待：等待期间不占额度（AC-3）。
    let granted = false;
    try {
      for (;;) {
        if (signal?.aborted === true || (await isAborted())) throw waitAbortedError(key, owner);
        const which = await Promise.race([
          first.wait.then(() => "granted"),
          sleep(pollMs, signal).then(() => "poll"),
        ]);
        if (which === "granted") {
          // 拿到的同一瞬间被中止 → 立刻还回去，别把额度漏在一个已经中止的会话上。
          if (signal?.aborted === true || (await isAborted())) {
            gate.release(key, owner);
            throw waitAbortedError(key, owner);
          }
          granted = true;
          break;
        }
        // 轮询点：推进时钟（回收过期租约）并核对是否被中止。
        gate.tick();
      }
    } catch (error) {
      // 等待被中止 / 被取消：撤销排队（内核 cancelWait 幂等），把错误抛给调用方结束这次 hook。
      if (!granted) gate.cancelWait(key, owner);
      throw error;
    }
    holdingKey.set(owner, key);
    return { key, limit, granted: true, queued: true, release };
  }

  /** 归还（afterRun 用）：还本会话在该模型上的额度；幂等。 */
  function gateRelease(conversationId, provider, modelId) {
    const owner = String(conversationId);
    const key = provider && modelId ? gateKey(provider, modelId) : holdingKey.get(owner);
    if (!key) return false;
    return releaseOwnerKey(owner, key);
  }

  /** durable 的 task 是否被请求中止（AC-6 的判据：abort 标记落在 task 上）。 */
  async function abortRequested(api, context) {
    try {
      const task = await api.getTask(api.taskId, context);
      return task?.abortRequested === true;
    } catch {
      return false;
    }
  }

  /** durable 的 LiveDoc 里该会话还有没有活跃 run（租约心跳时的失败 / 中止兜底判据）。 */
  async function hasLiveRun(api, conversationId, context) {
    try {
      const live = await api.snapshot(LiveDoc, conversationId, context);
      return Boolean(live?.run);
    } catch {
      return false;
    }
  }

  /**
   * 一次「取 / 等额度」的 hook 运行（beforeRequest 与 beforeCompact 共用）。
   * 期间挂租约心跳（每 heartbeatMs 续租一次）；等待被中止时抛 WAIT_ABORTED。
   */
  async function waitForQuota({ api, context, provider, modelId, signal }) {
    const owner = String(api.conversationId);
    enter(owner);
    const lease = setInterval(() => {
      try {
        if (holdingKey.get(owner)) gate.renew(holdingKey.get(owner), owner);
      } catch { /* 心跳失败不算闸门故障 */ }
    }, heartbeatMs);
    if (typeof lease.unref === "function") lease.unref();
    try {
      return await gateAcquire({
        conversationId: owner,
        provider,
        modelId,
        signal,
        isAborted: () => abortRequested(api, context),
      });
    } finally {
      clearInterval(lease);
      leave(owner);
    }
  }

  /**
   * 重启后按 durable 的活跃运行重建账本（AC-8）：
   * 恢复出来的未完成运行（LiveDoc.run 存在）计入占用；若已超出上限不强行中止，
   * 但新会话要排队到占用降下来为止（内核 holders.size >= limit 自然就会排队）。
   * 在 `harness.resume()` 之后调用（daemon 的 bootRuntime / index）。
   * 返回重建出来的持有者列表（观测 / 测试用）。
   */
  async function rebuildFromDurable(harness, context) {
    const scanned = await harness.commit(async (tx) => {
      const records = [];
      let cursor;
      for (;;) {
        const page = await tx.scanConversations({}, 1000, cursor);
        records.push(...page.items);
        if (page.next === undefined) break;
        cursor = page.next;
      }
      return records;
    }, context);
    const rebuilt = [];
    for (const rec of scanned) {
      const id = String(rec.id);
      let live;
      let agent;
      try {
        live = await harness.snapshot(LiveDoc, rec.id, context);
        if (!live?.run) continue;
        agent = await harness.snapshot(AgentDoc, rec.id, context);
      } catch {
        continue;
      }
      const ref = agent?.model;
      if (!ref?.provider || !ref?.modelId) continue;
      const limit = await readModelLimit(ref.provider, ref.modelId, readConfig);
      if (limit === null) continue; // 不限并发的不进账本
      const key = gateKey(ref.provider, ref.modelId);
      forceHold(key, id, limit);
      holdingKey.set(id, key);
      rebuilt.push({ conversationId: id, key, limit });
    }
    return rebuilt;
  }

  /**
   * 强制记一个持有者（重启重建用）：不因为超出上限而拒绝 / 中止任何已恢复的运行。
   * 内核只在 acquire 时按上限排队；重建时把上限临时放宽到能容纳全部已恢复运行，
   * acquire 之后立刻改回配置上限 —— 已持有者不会被抢占，新来的按新上限排队。
   */
  function forceHold(key, owner, limit) {
    const snap = gate.snapshot(key);
    if (snap.holders.some((holder) => holder.owner === owner)) return;
    const wide = snap.holders.length + 1;
    const result = gate.acquire(key, owner, wide);
    if (!result.granted) return; // 不会发生：wide 比现有持有者多 1
    gate.setLimit(key, limit);
  }

  const extension = defineExtension({
    name: "pi-box-model-gate",
    hooks: [
      hook(GenerationTask, {
        /**
         * 每次请求前取额度（AC-2：在 generation 的 beforeRequest 处取额度）。
         * 额度满 → FIFO 排队等；等到了自动继续（AC-3）。不改 messages：返回 undefined。
         */
        beforeRequest: async (_request, api, context) => {
          const conversationId = String(api.conversationId);
          const ref = await modelRefOf(api, conversationId, context);
          if (!ref) return undefined;
          await waitForQuota({ api, context, provider: ref.provider, modelId: ref.modelId, signal: context.abortSignal });
          return undefined;
        },
        /**
         * 正常回答结束：还额度（AC-2 / AC-4 的 afterRun 这一条）。
         * 失败 / 中止 / 崩溃不走 afterRun → 由对账（reconcile）+ 租约过期兜底归还。
         */
        afterRun: async (_run, api, context) => {
          const conversationId = String(api.conversationId);
          const ref = await modelRefOf(api, conversationId, context);
          if (ref) gateRelease(conversationId, ref.provider, ref.modelId);
          else gate.releaseOwner(conversationId);
          return undefined;
        },
      }),
      hook(CompactionTask, {
        /**
         * 压缩同样受闸门约束（AC-7）：走同一个闸门函数（waitForQuota / gateAcquire）。
         * - 会话里已有运行持有额度 → 幂等 acquire（内核幂等），不额外占；
         * - 空闲会话上的压缩 → 单独占一份；
         * 压缩结束时的归还：beforeCompact 之后 durable 先跑 select 再跑 summarize；
         *   压缩任务自己的 hook 没有「后」钩子，所以压缩结束后由该会话的下一次对账 / 心跳归还
         *   （空闲会话没有别的 hook 在跑，active 里没有它 → reconcile 立刻还）。
         */
        beforeCompact: async (_compaction, api, context) => {
          const conversationId = String(api.conversationId);
          const ref = await modelRefOf(api, conversationId, context);
          if (!ref) return undefined;
          await waitForQuota({ api, context, provider: ref.provider, modelId: ref.modelId, signal: context.abortSignal });
          return undefined;
        },
      }),
    ],
  });

  return {
    extension,
    gate,
    gateAcquire,
    gateRelease,
    waitForQuota,
    reconcile,
    rebuildFromDurable,
    startHeartbeat,
    stopHeartbeat,
    close,
    heartbeatMs,
    holdingSnapshot: () => [...holdingKey.entries()].map(([owner, key]) => ({ owner, key })),
    hasLiveRun,
    isActive: (owner) => active.has(String(owner)),
    /** 观测 / 状态快照用：某会话是否正在排队等额度（AC-10）。 */
    isQueued: (conversationId) => gate.waitingKeyOf(String(conversationId)) !== null,
    queuedOwners: () => gate.queuedOwners(),
  };
}

/**
 * 会话的「压缩是否算在运行内」判定（纯函数，AC-7）：
 * 会话有活跃 run → 压缩复用那一份额度，不额外占；空闲会话 → 压缩单独占一份。
 */
export function compactionNeedsOwnQuota(live) {
  return !live?.run;
}
