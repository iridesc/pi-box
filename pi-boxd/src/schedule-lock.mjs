// 运行锁的 durable 文档实现（票 #529；语义基准 ADR 0003）。
//
// 单一事实来源：ScheduleStores 文档的 locks 字段（scheduleId → 锁记录），
// 锁记录形状 { occurrenceId, lockToken, startedAt }。抢锁/放锁都在 commit 里
// 完成（draft 上的纯函数 + 调用方的 runtime.commit / updateFamilyDoc），
// 由 Session 提交线的原子性保证并发安全——不再用锁文件，也没有手写串行锁。
//
// 为什么是顶层 locks map、而不是 schedules 条目上的 running 字段：
// 任务被删除后仍在跑的轮次还要能按 occurrenceId 收掉自己的锁
// （releaseScheduleLockForOccurrence）；顶层 map 不依赖 schedules 条目存在，
// upsert / delete 也无需清理锁残留。
//
// 崩溃/重启后的锁（票 #529 AC-5，与 ADR 0003 一致）：不引入租约/心跳/TTL——
// 抢锁时发现锁记录的持有者 pid 已死（isScheduleLockStale）即判陈旧、直接抢占。
// 进程重启后旧持有者 pid 已消亡，锁自然可抢，与「进程退出 = 锁释放」口径对齐；
// pid 复用的极端误判由 durable task 的 abandonOnRestart 兜第二道底（ADR 0003 已接受）。

import { ScheduleStores, snapshotConfigDoc, updateFamilyDoc } from "./config-docs.mjs";

/** 新建 ScheduleStores 成员时的种子（locks 字段齐全；已存在的成员以文档现值为准）。 */
export function scheduleStoreSeed() {
  return { version: 1, schedules: [], runs: [], locks: {} };
}

/** draft 上的锁记录只读访问（旧成员文档可能没有 locks 字段）。 */
function currentLock(draft, scheduleId) {
  const locks = draft.locks && typeof draft.locks === "object" ? draft.locks : {};
  return locks[scheduleId];
}

/** 持有者令牌：pid + 时间戳 + occurrenceId（与文件时代的锁文件同形，释放按令牌比对）。 */
export function makeScheduleLockToken(occurrenceId) {
  return `${process.pid} ${Date.now()} ${occurrenceId}`;
}

/**
 * 锁持有者陈旧判定（AC-5）：pid 判活，无租约/TTL（ADR 0003）。
 * 令牌缺段 / pid 非法 / 进程已不存在（ESRCH）→ 陈旧可抢占；进程还在 → 不陈旧。
 */
export function isScheduleLockStale(lock) {
  const pid = Number(String(lock?.lockToken ?? "").split(/\s+/)[0]);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

/**
 * commit 内的抢锁（原子）：构建含新锁记录的普通对象整体赋回 draft.locks
 * （与 schedules.mjs 的 draft.schedules = … 同款模式），检查与写入在同一个
 * commit 里完成，没有「检查完到写入前」的竞态窗口（Session 提交线串行并发 commit）。
 *
 * @returns {{ acquired: boolean, token: string|null, blocked: boolean }}
 *   acquired=true：抢到锁，token 记入 checkpoint.lockToken；
 *   acquired=false, blocked=true：抢不到且并发策略是 skip → 调用方记 skipped-running；
 *   acquired=false, blocked=false：抢不到但并发策略是 queue → 照常执行
 *   （token=null，之后按令牌放锁不会误删他人的锁）。
 */
export function acquireScheduleLockInDraft(draft, { scheduleId, occurrenceId, concurrency = "skip" }) {
  const current = currentLock(draft, scheduleId);
  if (current && !isScheduleLockStale(current)) {
    // 非 queue 一律视为 skip（与文件时代「非 queue 抢不到即跳过」一致）。
    return { acquired: false, token: null, blocked: concurrency !== "queue" };
  }
  const token = makeScheduleLockToken(occurrenceId);
  const locks = draft.locks && typeof draft.locks === "object" ? { ...draft.locks } : {};
  locks[scheduleId] = {
    occurrenceId: String(occurrenceId),
    lockToken: token,
    startedAt: new Date().toISOString(),
  };
  draft.locks = locks;
  return { acquired: true, token, blocked: false };
}

/**
 * commit 内的放锁：按持有者令牌比对，只删自己的锁（queue 多轮并存不误删）；
 * 令牌不匹配 / 无锁 → 幂等空操作。
 */
export function releaseScheduleLockInDraft(draft, { scheduleId, token }) {
  if (!token) return false;
  if (currentLock(draft, scheduleId)?.lockToken !== String(token).trim()) return false;
  const locks = draft.locks && typeof draft.locks === "object" ? { ...draft.locks } : {};
  delete locks[scheduleId];
  draft.locks = locks;
  return true;
}

/**
 * commit 内的按轮次放锁：只删同一 occurrenceId 的锁（阶段重入被幂等标记拦下时，
 * 收掉上一次尝试可能漏下的锁）；其他轮次的锁不动。
 */
export function releaseScheduleLockForOccurrenceInDraft(draft, { scheduleId, occurrenceId }) {
  if (currentLock(draft, scheduleId)?.occurrenceId !== String(occurrenceId)) return false;
  const locks = draft.locks && typeof draft.locks === "object" ? { ...draft.locks } : {};
  delete locks[scheduleId];
  draft.locks = locks;
  return true;
}

// ── 非任务路径（不在 durable task commit 里）──────────────────────

/** 读某任务当前的锁记录（观测/测试用）；未持有 → null。 */
export async function readScheduleLock({ project, scheduleId }) {
  const store = await snapshotConfigDoc(ScheduleStores, project);
  return store?.locks?.[scheduleId] ?? null;
}

/** 按 occurrenceId 释放运行锁（tool-watchdog 恢复路径等任务外调用方）。 */
export async function releaseScheduleLockForOccurrence({ project, scheduleId, occurrenceId }) {
  await updateFamilyDoc(ScheduleStores, project, scheduleStoreSeed(), (draft) => {
    releaseScheduleLockForOccurrenceInDraft(draft, { scheduleId, occurrenceId });
  });
}