// 模型并发闸门的 durable hook 接线（票 #209 / ADR 0015）。
//
// 接线只走 durable hook 这一个入口（ADR 0015：API 层不另设排队点）：
//   generation.beforeRequest  → 取额度（内核 acquire，额度满就 FIFO 排队等）
//   generation.afterRun       → 还额度（「正常回答」这一条结束路径）
//   compaction.beforeCompact  → 走同一个闸门函数（AC-7）
//
// beforeRequest / afterRun 覆盖不到的两条归还路径（AC-4）：
//   1) 失败 / 中止：durable 不打 afterRun。所以闸门之外还有一个「核对持有者」的口子：
//      对本进程里的持有者，读 durable 的 LiveDoc —— `live.run` 还在就续租（AC-5 的心跳），
//      run 没了就立刻归还（不等租约过期）。触发点：每次取额度前、每次心跳、以及
//      waitForIdle / 观察者触发的 reconcile（见 reconcile()）。
//   2) 进程崩掉后的残留：内存账本随进程消失；重启后按 durable 活跃运行重建（AC-8）。
//
// 等待期被中止（AC-6）：durable 的 abort 标记落在 task 上（`abortRequested`），而 hook 里的等待
// 不会被立刻打断 —— hook 只有跑完才收 abort。所以排队循环每一轮都读一次
// `api.getTask(api.taskId).abortRequested`：一旦置位就放弃等待（取消排队、不占额度）并抛
// WAIT_ABORTED，让 hook 结束、中止正常生效。
//
// 租约（AC-5）：持有者每 leaseMs/4 续租一次（心跳）；续租时同时核对 LiveDoc 里的 run 还在不在。

import { AgentDoc, CompactionTask, GenerationTask, LiveDoc, defineExtension, hook } from "@earendil-works/pi-durable";
import { loadConfig, modelLimitOf } from "./io.mjs";
import { configSourceIdsFor } from "./model.mjs";
import { createModelGate, gateKey, DEFAULT_LEASE_MS, WAIT_ABORTED } from "./model-gate.mjs";

/** 排队等待时的中止检查轮询间隔（毫秒）。只是检查条件，条件满足立刻返回。 */
export const GATE_POLL_MS = 50;

/** 租约心跳周期：租约时长的 1/4（持有者每隔这么久续租一次，正常的长运行不会被回收）。 */
export function gateHeartbeatMs(leaseMs = DEFAULT_LEASE_MS) {
  return Math.max(10, Math.floor(leaseMs / 4));
}

/**
 * 对账周期：多久核对一次「持有者的 durable 活跃运行还在不在」（AC-4 的失败 / 中止归还 +
 * AC-5 的失联兜底）。比租约短得多：失败 / 中止后额度不该等一个租约周期才空出来。
 * 一次对账只是读每个持有者的 LiveDoc（内存里的文档快照），很便宜。
 */
export const GATE_RECONCILE_MS = 200;

/** 等待被中止时的错误（带稳定 code，调用方据此让中止正常生效）。 */
function waitAbortedError(key, owner) {
  const error = new Error(`模型并发闸门：等待额度被中止（${owner} @ ${key}）`);
  error.code = WAIT_ABORTED;
  error.key = key;
  error.owner = owner;
  return error;
}

/**
 * 读当前配置里某模型的并发上限；每次取额度前重新读 config.json（保存即生效）。读不到 → null（不限）。
 * 票 #219 AC-3：provider 可能是运行时实例 id（minimax-cn 的实例是 minimax），
 * 而 modelLimits 键恒为配置来源 id —— 用 `sourceIdsOf` 展开候选后交给
 * io.modelLimitOf 取上限（与显示侧 model-runs 同一个函数，键口径统一）。
 */
export async function readModelLimit(provider, modelId, readConfig = loadConfig, sourceIdsOf = configSourceIdsFor) {
  try {
    return modelLimitOf(await readConfig(), provider, modelId, sourceIdsOf?.(provider));
  } catch {
    return null;
  }
}

/**
 * 从 durable 的 AgentDoc 取会话当前目标模型（provider/modelId）；读不到 → null（按不限处理）。
 * `conversationId` 必须是 durable 的数值会话 id（documents 校验 scope 的 ID 类型：字符串会被拒）。
 */
async function modelRefOf(api, conversationId, context) {
  try {
    const agent = await api.snapshot(AgentDoc, conversationId, context);
    const ref = agent?.model;
    if (ref?.provider && ref?.modelId) return { provider: String(ref.provider), modelId: String(ref.modelId) };
  } catch {
    // 判据：durable 读失败（库忙/会话缺失）→ 按不限处理，不让闸门成为故障源。
  }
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
 * 建闸门内核 + 它的 durable hook 扩展，以及给外部（runtime / 状态快照 / 测试）用的观测口。
 *
 * options（都可缺省，测试注入用）：
 * - now() → 时钟（默认 Date.now）
 * - leaseMs → 租约时长（默认 DEFAULT_LEASE_MS）
 * - pollMs → 排队等待时中止检查的轮询间隔（默认 GATE_POLL_MS）
 * - readConfig → 读配置（默认 loadConfig）
 * - sourceIdsOf → 运行时 provider 实例 id → 配置来源 id 候选（默认 model.mjs 的 configSourceIdsFor；票 #219 AC-3）
 */
export function createModelGateExtension(options = {}) {
  const { now = () => Date.now(), leaseMs = DEFAULT_LEASE_MS, pollMs = GATE_POLL_MS, readConfig = loadConfig, sourceIdsOf = configSourceIdsFor } = options;
  const gate = createModelGate({ now, leaseMs });
  const heartbeatMs = gateHeartbeatMs(leaseMs);

  /** 持有登记：owner（会话 id 字符串） → 分组键。 */
  const holding = new Map();
  /** 需要读 durable 活跃运行的探针（由 attach 传入：daemon 用 harness.snapshot(LiveDoc)）。 */
  let liveRunProbe = null;
  let heartbeat = null;
  let closed = false;

  const ownerOf = (conversationId) => String(conversationId);

  /** 归还某会话在该 key 上的额度（同时清掉持有登记）。幂等。 */
  function releaseOwnerKey(owner, key) {
    if (holding.get(owner) === key) holding.delete(owner);
    return gate.release(key, owner);
  }

  /**
   * 该会话的 durable 活跃情况（探针返回值归一化，F-1）：
   * `{ run, compaction }` —— run = generation 活跃运行（LiveDoc.run，只有 pi.generation 写）；
   * compaction = 压缩任务活跃（LiveDoc.compactions，createCompaction 同一 commit 写入、
   * 结束/中止/失败时移除）。只靠 run 判活会把空闲会话压缩的额度误归还。
   * 无探针 → null（不下结论）；探针抛错 → 视为已结束（归还）。
   */
  async function liveBusyOf(owner) {
    if (!liveRunProbe) return null; // 没有探针：不下结论（只靠 afterRun / 租约过期）
    try {
      const result = await liveRunProbe(owner);
      if (result === null || result === undefined) return null;
      if (typeof result === "boolean") return { run: result, compaction: result };
      return { run: Boolean(result?.run), compaction: Boolean(result?.compaction) };
    } catch {
      return { run: false, compaction: false };
    }
  }

  /**
   * 对账（AC-4 的失败 / 中止归还 + AC-5 的租约心跳）：
   * - 持有者核对 durable 活跃情况（F-1：run 或 compaction 任一活跃都算活着）：
   *   活着 → 续租；都没了 → 立刻归还（不等租约过期）；
   * - 推进时钟回收过期租约并把空出的额度放行给队首。
   * 返回回收份数。可重复调用（幂等）。
   */
  async function reconcile() {
    for (const [owner, key] of [...holding]) {
      const busy = await liveBusyOf(owner);
      if (busy === null || busy.run || busy.compaction) {
        gate.renew(key, owner);
        continue;
      }
      holding.delete(owner);
      gate.release(key, owner);
    }
    return gate.tick();
  }

  /** 开始对账心跳（daemon 启动 / harness 建立后调用；幂等）。 */
  function startHeartbeat() {
    if (heartbeat || closed) return;
    heartbeat = setInterval(() => {
      void reconcile().catch(() => {
        // 判据：对账失败下一拍重试；心跳定时器不能因单次失败而中断/抛出。
      });
    }, Math.min(heartbeatMs, GATE_RECONCILE_MS));
    if (typeof heartbeat.unref === "function") heartbeat.unref();
  }

  function stopHeartbeat() {
    if (!heartbeat) return;
    clearInterval(heartbeat);
    heartbeat = null;
  }

  /** 关停：停心跳、清空账本（进程退出语义：额度全部释放）。 */
  function close() {
    closed = true;
    stopHeartbeat();
    holding.clear();
  }

  /** 由外部注入「读 durable 活跃运行」的探针（daemon 传 harness.snapshot(LiveDoc)；测试可传桩）。 */
  function attachLiveRunProbe(probe) {
    liveRunProbe = probe;
  }

  /**
   * 取额度（generation.beforeRequest 与 compaction.beforeCompact 共用的**同一个**函数，AC-7）。
   * - 不限并发 / 未满 / 幂等（已持有）：立刻返回；
   * - 已满：FIFO 排队，等待期间不占额度；前面的额度释放后自动获得（AC-3）；
   * - 等待期间目标模型被改掉（票 #456 AC-1）：撤掉旧 key 的排队，用新 key 重新取（新模型不阻塞就立刻放行）；
   * - 等待期被请求中止：取消排队并抛 WAIT_ABORTED（AC-6）。
   *
   * `resolveRef` 可选：排队时重读该会话当前目标模型的回调（票 #456）。
   */
  async function gateAcquire({ conversationId, provider, modelId, signal, isAborted, resolveRef }) {
    const owner = ownerOf(conversationId);
    let key = gateKey(provider, modelId);
    let limit = await readModelLimit(provider, modelId, readConfig, sourceIdsOf);
    const release = () => releaseOwnerKey(owner, key);

    // 先对账：本进程里已经结束的持有者先把额度还回来（失败 / 中止那条归还路径）。
    await reconcile();
    let first = gate.acquire(key, owner, limit);
    if (first.granted) {
      holding.set(owner, key);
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
        // 轮询点：核对持有者的活跃情况 + 推进时钟。
        await reconcile();
        // 轮询点：重读该会话当前目标模型 —— 改了模型就不该继续抱着旧 key 等（票 #456 AC-1）。
        const current = resolveRef ? await resolveRef() : null;
        if (!current?.provider || !current?.modelId) continue;
        const nextKey = gateKey(current.provider, current.modelId);
        if (nextKey === key) continue;
        gate.cancelWait(key, owner); // 撤掉旧 key 的排队（本来就没占额度）
        key = nextKey;
        limit = await readModelLimit(current.provider, current.modelId, readConfig, sourceIdsOf);
        const next = gate.acquire(key, owner, limit);
        if (next.granted) {
          // 拿到额度的同一瞬间被中止 → 立刻还回去（与上面同一条路径一致）。
          if (signal?.aborted === true || (await isAborted())) {
            gate.release(key, owner);
            throw waitAbortedError(key, owner);
          }
          granted = true;
          break;
        }
        first = next; // 新 key 也满 → 继续按 FIFO 等新 key
      }
    } catch (error) {
      // 等待被中止 / 被取消：撤销排队（cancelWait 幂等），把错误抛给调用方结束这次 hook。
      if (!granted) gate.cancelWait(key, owner);
      throw error;
    }
    holding.set(owner, key);
    return { key, limit, granted: true, queued: true, release };
  }

  /**
   * 归还（afterRun 用）：还本会话在该模型上的额度；幂等。
   * F-1：若该会话还有压缩在跑（压缩从不写 live.run，不能只看 run），不提前归还
   * ——运行内压缩与 generation 共享的那份额度不能因 afterRun 提前释放，
   * 由后续对账在压缩结束后归还。
   */
  async function gateRelease(conversationId, provider, modelId) {
    const owner = ownerOf(conversationId);
    // 优先用拿额度时记录的 key（票 #456 AC-3）：排队期间换过模型时，还给现读的新模型 key
    // 会把旧 key 的额度漏着不还。
    const held = holding.get(owner);
    const key = held ?? (provider && modelId ? gateKey(provider, modelId) : null);
    if (!key) return false;
    if (held === key) {
      const busy = await liveBusyOf(owner);
      if (busy?.compaction === true) return false; // 压缩进行中 → 留给对账归还
    }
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

  /**
   * 一次「取 / 等额度」的 hook 运行（beforeRequest 与 beforeCompact 共用）。
   * 期间挂租约心跳（每 heartbeatMs 续租一次）；等待被中止时抛 WAIT_ABORTED。
   */
  async function waitForQuota({ api, context, provider, modelId, signal }) {
    const owner = ownerOf(api.conversationId);
    const lease = setInterval(() => {
      try {
        const key = holding.get(owner);
        if (key) gate.renew(key, owner);
      } catch { /* 判据：续租失败（key 已被对账回收/闸门重置）→ 不算闸门故障，下次对账再收 */ }
    }, heartbeatMs);
    if (typeof lease.unref === "function") lease.unref();
    try {
      return await gateAcquire({
        conversationId: owner,
        provider,
        modelId,
        signal,
        isAborted: () => abortRequested(api, context),
        // 排队期间重读当前目标模型（票 #456 AC-1）：换了模型就撤旧排队、按新 key 重新取。
        resolveRef: () => modelRefOf(api, api.conversationId, context),
      });
    } finally {
      clearInterval(lease);
    }
  }

  /**
   * 扫描 durable 里所有「有活跃运行且能解析出模型引用」的会话（rebuildFromDurable / adoptActiveRuns 共用）。
   * 返回 [{ id, provider, modelId }]（id 为会话 id 字符串）。
   */
  async function scanActiveRunRefs(harness, context) {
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
    const refs = [];
    for (const rec of scanned) {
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
      refs.push({ id: String(rec.id), provider: String(ref.provider), modelId: String(ref.modelId) });
    }
    return refs;
  }

  /**
   * 重启后按 durable 的活跃运行重建账本（AC-8）：
   * 恢复出来的未完成运行（LiveDoc.run 存在）计入占用；若已超出上限不强行中止，
   * 但新会话要排队到占用降下来为止（内核 holders.size >= limit 自然就会排队）。
   * 在 `harness.resume()` 之后调用（daemon 的 bootRuntime）。返回重建的持有者列表。
   */
  async function rebuildFromDurable(harness, context) {
    const refs = await scanActiveRunRefs(harness, context);
    const rebuilt = [];
    for (const { id, provider, modelId } of refs) {
      const limit = await readModelLimit(provider, modelId, readConfig, sourceIdsOf);
      if (limit === null) continue; // 不限并发的不进账本
      const key = gateKey(provider, modelId);
      forceHold(key, id, limit);
      holding.set(id, key);
      rebuilt.push({ conversationId: id, key, limit });
    }
    return rebuilt;
  }

  /**
   * 运行期新增并发上限时把已开跑的活跃运行补记入账本（票 #218）：
   * 上限从「未配置」变为 N 并保存后（不重启），此前已开跑的会话 acquire 时 limit=null
   * —— 不限并发不建组不记账（AC-9），账本里没有它们的痕迹：gateStats 占用不含它们，
   * 新会话会被放行到超过新上限。这里用 rebuildFromDurable 同款 forceHold 思路把
   * `keys` 里的活跃运行补记进去：不抢占（已开跑的继续跑，租约/对账照常维护），只记账。
   * 幂等：已是持有者 / 已在排队的会话不重复记。返回补记的持有者列表。
   */
  async function adoptActiveRuns(harness, context, keys) {
    const wanted = keys instanceof Set ? keys : new Set(keys ?? []);
    if (wanted.size === 0) return [];
    const refs = await scanActiveRunRefs(harness, context);
    const adopted = [];
    for (const { id, provider, modelId } of refs) {
      const key = gateKey(provider, modelId);
      if (!wanted.has(key)) continue;
      const limit = await readModelLimit(provider, modelId, readConfig, sourceIdsOf);
      if (limit === null) continue;
      const snap = gate.snapshot(key);
      if (snap.holders.some((holder) => holder.owner === id)) continue; // 已记账
      if (snap.queued.some((item) => item.owner === id)) continue; // 已在排队，交给 FIFO
      forceHold(key, id, limit);
      holding.set(id, key);
      adopted.push({ conversationId: id, key, limit });
    }
    return adopted;
  }

  /**
   * 强制记一个持有者（重启重建用）：不因超出上限而拒绝 / 中止任何已恢复的运行。
   * 内核只在 acquire 时按上限排队 —— 重建时把上限临时放宽到能容纳全部已恢复运行，
   * acquire 之后立刻改回配置上限：已持有者不会被抢占，新来的按配置上限排队。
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
          const conversationId = api.conversationId;
          const ref = await modelRefOf(api, conversationId, context);
          if (!ref) return undefined;
          await waitForQuota({ api, context, provider: ref.provider, modelId: ref.modelId, signal: context.abortSignal });
          return undefined;
        },
        /**
         * 正常回答结束：还额度（AC-2 / AC-4 的 afterRun 这一条）。
         * 失败 / 中止 / 崩溃不走 afterRun → 由 reconcile 与租约过期兜底归还。
         */
        afterRun: async (_run, api, context) => {
          const conversationId = api.conversationId;
          const ref = await modelRefOf(api, conversationId, context);
          if (ref) await gateRelease(conversationId, ref.provider, ref.modelId);
          else gate.releaseOwner(ownerOf(conversationId));
          return undefined;
        },
      }),
      hook(CompactionTask, {
        /**
         * 压缩同样受闸门约束（AC-7）：走同一个闸门函数（waitForQuota / gateAcquire）。
         * - 会话里已有运行持有额度 → 幂等 acquire（内核幂等），不额外占；
         * - 空闲会话上的压缩 → 单独占一份；
         * 压缩结束时的归还（F-1）：压缩从不写 live.run，存活判据是 LiveDoc.compactions
         * （createCompaction 写入、结束/中止/失败移除）；对账把 compaction 活跃也算作活着，
         * 压缩结束后下一轮对账立即归还。
         */
        beforeCompact: async (_compaction, api, context) => {
          const conversationId = api.conversationId;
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
    adoptActiveRuns,
    attachLiveRunProbe,
    startHeartbeat,
    stopHeartbeat,
    close,
    heartbeatMs,
    holdingSnapshot: () => [...holding.entries()].map(([owner, key]) => ({ owner, key })),
    /** 状态快照用（AC-10）：某会话是否正在排队等额度。 */
    isQueued: (conversationId) => gate.waitingKeyOf(ownerOf(conversationId)) !== null,
    queuedOwners: () => gate.queuedOwners(),
    /** 全部排队等待者的拍平快照（票 #211「模型运行」视图：位置 + 入队时刻 + 上限）。 */
    queuedSnapshot: () => gate.queuedSnapshot(),
  };
}

/**
 * 会话的「压缩是否算在运行内」判定（纯函数，AC-7）：
 * 会话有活跃 run → 压缩复用那一份额度，不额外占；空闲会话 → 压缩单独占一份。
 */
export function compactionNeedsOwnQuota(live) {
  return !live?.run;
}
