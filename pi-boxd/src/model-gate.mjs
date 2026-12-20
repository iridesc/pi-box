// 模型并发闸门内核（票 #209 / 父 spec #208 / ADR 0015）。
//
// 语义（ADR 0015 定死的五件事）：
// - 计数单位是「会话级」：一轮会话运行 = 1 份额度，同一会话在轮内发多次模型请求仍只占 1 份；
// - 账本只在内存：进程退出 = 额度全部释放，重启后按 durable 活跃运行重建（见 model-gate-hook.mjs）；
// - 租约是心跳不是超时：持有者定期续租，只有失联（不再续租）的持有者才被兜底回收；
// - 排队严格 FIFO、不抢占：额度释放后按先来后到自动放行；
// - 未配置上限的模型：不限并发、不排队、不产生任何等待（行为与没有闸门时完全一致）。
//
// 本模块是**纯逻辑**（不碰 durable、不碰文件系统、不设定时器），时间靠注入 `now()`：
// tick() 让时间的事实生效（回收过期租约并把空出的额度放行给队首）；
// 单测可以直接驱动时间，不需要真等。

/** 闸门持有者默认租约时长：持有者在这段时间内不续租就算失联，额度被兜底回收。 */
export const DEFAULT_LEASE_MS = 30_000;

/** 因等待被中止而拒绝等待的错误码（AC-6：等待期间被请求中止 → 放弃等待）。 */
export const WAIT_ABORTED = "GATE_WAIT_ABORTED";

/** 账本分组键：按「来源 + 模型」。 */
export function gateKey(provider, modelId) {
  return `${provider ?? ""}/${modelId ?? ""}`;
}

/**
 * 从 config.json 的 modelLimits 里取出某个 provider/modelId 的上限（正整数）。
 * 形状：`{ "provider/modelId": { "maxConcurrency": N } }`；未配置 / 非法值（0、负数、非数字）
 * 一律按「不限」处理（返回 null），不报错（AC-1）。
 */
export function maxConcurrencyOf(limits, key) {
  if (!limits || typeof limits !== "object") return null;
  const entry = limits[key];
  if (!entry || typeof entry !== "object") return null;
  const raw = entry.maxConcurrency;
  const value = typeof raw === "string" && raw.trim() === "" ? NaN : Number(raw);
  return Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * 新旧 modelLimits 之间「从不限变为有上限」的 key 列表（票 #218）。
 * 判定口径与 maxConcurrencyOf 一致：之前未配置 / 非法值（= 不限）且现在有正整数上限。
 * 只有这些 key 需要把已开跑的活跃运行补记入账本 —— 它们在旧口径下 acquire(limit=null)
 * 没有建组记账（AC-9），账本里没有它们的任何痕迹。
 */
export function limitGainedKeys(oldLimits, newLimits) {
  const asObject = (raw) => (raw && typeof raw === "object" && !Array.isArray(raw)) ? raw : {};
  const keys = new Set([...Object.keys(asObject(oldLimits)), ...Object.keys(asObject(newLimits))]);
  const out = [];
  for (const key of keys) {
    if (maxConcurrencyOf(oldLimits, key) === null && maxConcurrencyOf(newLimits, key) !== null) out.push(key);
  }
  return out;
}

/** 归一化后的 modelLimits：只留合法项（正整数上限），非法值丢弃（= 不限）。 */
export function normalizeModelLimits(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, entry] of Object.entries(raw)) {
    const name = String(key).trim();
    if (!name) continue;
    const value = maxConcurrencyOf({ [name]: entry }, name);
    if (value === null) continue;
    out[name] = { maxConcurrency: value };
  }
  return out;
}

/**
 * 创建闸门。依赖只有时钟（`now`），没有别的副作用。
 *
 * 账本结构：
 *   groups: Map<key, {
 *     limit: number,                                 // 上限（正整数；运行期可被 setLimit 改写）
 *     holders: Map<owner, { startedAt, renewedAt }>, // 当前持有者 → 租约
 *     queue: Array<{ owner, resolve }>,              // FIFO 等待队列（等待期间不占额度）
 *   }>
 * 没有上限的 key 不进 groups（也就完全不排队）。
 */
export function createModelGate({ now = () => Date.now(), leaseMs = DEFAULT_LEASE_MS } = {}) {
  const groups = new Map();
  /** 正在等待的 owner → { key }（状态快照与中止要用）。 */
  const waiting = new Map();

  const current = () => now();
  const isExpired = (lease) => current() - lease.renewedAt >= leaseMs;

  /**
   * 唤醒并清空某组的全部等待者（上限被删掉 / 变成非法值时用，评审 finding F-2）：
   * 等待者的 promise 必须得到确定结局，不能整组删掉后让他们的 promise 永不 settle
   * ——那会让会话永久卡在排队、状态快照恒显示 queued。
   * 语义：上限没了 = 不限并发 = 不再有额度约束，等待者醒来后按「不限」正常继续
   * （hook 侧把 wait resolve 当作放行；不限并发时本来就不需要记账）。
   */
  function wakeAll(group) {
    if (group.queue.length === 0) return;
    const items = group.queue.splice(0);
    for (const item of items) {
      waiting.delete(item.owner);
      item.resolve();
    }
  }

  /** 把队首能拿到额度的人放行（FIFO，不抢占；额度不够就停在队首）。 */
  function drain(key) {
    const group = groups.get(key);
    if (!group) return;
    while (group.queue.length > 0 && group.holders.size < group.limit) {
      const next = group.queue.shift();
      waiting.delete(next.owner);
      group.holders.set(next.owner, { startedAt: current(), renewedAt: current() });
      next.resolve();
    }
    if (group.holders.size === 0 && group.queue.length === 0) groups.delete(key);
  }

  /** 回收某 key 上过期的持有者租约，并把空出的额度放行给队首；返回回收份数。 */
  function reclaim(key) {
    const group = groups.get(key);
    if (!group) return 0;
    let count = 0;
    for (const [owner, lease] of [...group.holders]) {
      if (isExpired(lease)) {
        group.holders.delete(owner);
        count += 1;
      }
    }
    if (count > 0) drain(key);
    return count;
  }

  /**
   * 为 owner 取一份 key 的额度（`limit` 是当前配置的上限，null/undefined = 不限）。
   * - 没有上限或额度未满：立刻发放（`granted: true, wait: null`）；
   * - 同一 owner 已经持有该 key 的额度：幂等（只占 1 份），立刻发放并续租一次（AC-2）；
   * - 额度已满：进 FIFO 队尾等待「不占额度」；前面的额度释放后队首自动获得额度，
   *   `wait` resolve（AC-3）；
   * - 同一 owner 已经在排同一 key 的队：幂等，复用它那一条等待（不重复排队）。
   * 返回 `{ granted, wait, position }`：position 是排队位置（1 起；不在排队时为 0）。
   */
  function acquire(key, owner, limit = null) {
    reclaim(key);
    if (limit === null || limit === undefined) {
      // 不限并发：不建组、不排队、立刻放行（AC-9：未配置上限时行为与今天一致）。
      // 但若这一组已经有人排队（上限刚被删掉/改坏），必须先把等待者全部唤醒
      // 再拆组（F-2）：不能让他们带着永不 settle 的 promise 卡在排队里。
      const existing = groups.get(key);
      if (existing) {
        wakeAll(existing);
        groups.delete(key);
      }
      return { granted: true, wait: null, position: 0 };
    }
    let group = groups.get(key);
    if (!group) {
      group = { limit, holders: new Map(), queue: [] };
      groups.set(key, group);
    }
    group.limit = limit;
    if (group.holders.has(owner)) {
      group.holders.get(owner).renewedAt = current();
      return { granted: true, wait: null, position: 0 };
    }
    const queued = group.queue.find((item) => item.owner === owner);
    if (queued) {
      return { granted: false, wait: queued.promise, position: group.queue.indexOf(queued) + 1 };
    }
    if (group.holders.size < group.limit) {
      group.holders.set(owner, { startedAt: current(), renewedAt: current() });
      return { granted: true, wait: null, position: 0 };
    }
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    // enqueuedAt：入队时刻（票 #211）。「模型运行」视图要显示排队位置与已等待时长，
    // 已等待时长 = 快照时刻 − enqueuedAt；只是数据字段，不影响排队语义。
    group.queue.push({ owner, resolve, promise, enqueuedAt: current() });
    waiting.set(owner, { key });
    return { granted: false, wait: promise, position: group.queue.length };
  }

  /**
   * 归还 owner 在 key 上的额度（幂等：没持有也不报错）。
   * 归还后立即把队首放行（AC-4：任一路径结束后额度立即可被下一个等待者使用）。
   */
  function release(key, owner) {
    const group = groups.get(key);
    if (!group) return false;
    const queuedIndex = group.queue.findIndex((item) => item.owner === owner);
    if (queuedIndex >= 0) {
      // 还没拿到额度就在排队 → 撤销排队（它本来就没占额度）。
      group.queue.splice(queuedIndex, 1);
      waiting.delete(owner);
    }
    const had = group.holders.delete(owner);
    if (had || queuedIndex >= 0) drain(key);
    return had;
  }

  /** 续租：持有者还活着（AC-5：正常运行超过一个租约周期的会话不会被回收）。 */
  function renew(key, owner) {
    const lease = groups.get(key)?.holders.get(owner);
    if (!lease) return false;
    lease.renewedAt = current();
    return true;
  }

  /** 撤销 owner 在某 key 上的排队（等待被中止时调用，AC-6）。 */
  function cancelWait(key, owner) {
    return release(key, owner);
  }

  /** 释放 owner 在所有 key 上的持有与等待（会话被中止 / 收尾时不需要知道具体模型）。 */
  function releaseOwner(owner) {
    for (const key of [...groups.keys()]) {
      const group = groups.get(key);
      if (!group) continue;
      if (!group.holders.has(owner) && !group.queue.some((item) => item.owner === owner)) continue;
      release(key, owner);
    }
  }

  /** 时间前进：回收所有 key 上的过期租约并放行（AC-5 兜底回收）；返回回收份数。 */
  function tick() {
    let reclaimed = 0;
    for (const key of [...groups.keys()]) reclaimed += reclaim(key);
    return reclaimed;
  }

  /** 运行期改上限（保存配置即生效）：上限变大就放行队首；变小不抢占已持有者。 */
  function setLimit(key, limit) {
    const group = groups.get(key);
    if (!group) return false;
    if (limit === null || limit === undefined) {
      // 配置被删掉 / 变成非法值 → 回落成不限：这一组退场。但排队中的等待者
      // 必须先被唤醒再拆组（F-2）：否则他们的 promise 永不 settle，会话永久卡 queued。
      const existing = groups.get(key);
      if (existing) {
        wakeAll(existing);
        groups.delete(key);
      }
      return true;
    }
    group.limit = limit;
    drain(key);
    return true;
  }

  /** owner 是否持有某 key 的额度。 */
  function isHolder(key, owner) {
    return Boolean(groups.get(key)?.holders.has(owner));
  }

  /** owner 正在排的 key（没有在排队返回 null）。 */
  function waitingKeyOf(owner) {
    return waiting.get(owner)?.key ?? null;
  }

  /** 当前等待中的 owner 列表（状态快照用，AC-10：能区分排队中）。 */
  function queuedOwners() {
    return [...waiting.entries()].map(([owner, info]) => ({ owner, key: info.key }));
  }

  /** 某个 key 的账本快照（统计 / 单测用）：{ limit, holders, queued }。 */
  function snapshot(key) {
    const group = groups.get(key);
    if (!group) return { limit: null, holders: [], queued: [] };
    return {
      limit: group.limit,
      holders: [...group.holders.entries()].map(([owner, lease]) => ({
        owner,
        startedAt: lease.startedAt,
        renewedAt: lease.renewedAt,
      })),
      queued: group.queue.map((item, index) => ({ owner: item.owner, position: index + 1, enqueuedAt: item.enqueuedAt })),
    };
  }

  /**
   * 全部 key 的排队账本快照（票 #211「模型运行」视图用）：拍平的等待者列表，
   * 每条 { key, limit, owner, position, enqueuedAt }。按 key（插入序）+ 位置排列。
   * 纯读取，不改账本；没有排队时返回 []。
   */
  function queuedSnapshot() {
    const out = [];
    for (const [key, group] of groups) {
      for (const [index, item] of group.queue.entries()) {
        out.push({ key, limit: group.limit, owner: item.owner, position: index + 1, enqueuedAt: item.enqueuedAt });
      }
    }
    return out;
  }

  return {
    acquire,
    release,
    renew,
    cancelWait,
    releaseOwner,
    tick,
    setLimit,
    isHolder,
    waitingKeyOf,
    queuedOwners,
    snapshot,
    queuedSnapshot,
    get leaseMs() { return leaseMs; },
  };
}
