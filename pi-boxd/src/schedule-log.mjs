// 定时任务运行日志：落盘、保留清理、并发锁、幂等标记。
//
// 目录布局（每个项目一份，随项目 workspace 一起备份）：
//   <项目>/.pi/schedule-logs/<scheduleId>/
//     ├── 20261105-141501.log      每次运行一个文件
//     ├── latest.log -> 最近一次
//     ├── .lock                    运行锁（持有者令牌 pid+时间戳+occurrenceId，用于 stale 检测与按令牌释放）
//     └── .marks/<sha1(occurrenceId)>   幂等标记（同一 occurrence 只执行一次）
import { createWriteStream } from "node:fs";
import { mkdir, open, readFile, readdir, rm, stat, symlink, unlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { projectCwd } from "./paths.mjs";

const DEFAULT_RETENTION_DAYS = 7;
const TAIL_READ_BYTES = 512 * 1024;

/** 项目工作目录（统一走 paths.mjs，避免与定时任务模块漂移）。 */
export function scheduleProjectCwd(project) {
  return projectCwd(project);
}

export function scheduleLogRoot(project) {
  return join(scheduleProjectCwd(project), ".pi", "schedule-logs");
}

export function scheduleLogDir(project, scheduleId) {
  return join(scheduleLogRoot(project), String(scheduleId));
}

/** 日志文件名用的时间戳（本地时区）：20261105-141501 */
export function runStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function isoNow(date = new Date()) {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const pad = (n) => String(n).padStart(2, "0");
  const local = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return `${local}${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

/**
 * 打开一次运行的日志文件。
 * @returns {Promise<{path:string, write:(chunk:Buffer|string)=>void, close:()=>Promise<void>, stamp:string}>}
 */
export async function openRunLog({ project, scheduleId, stamp = runStamp() }) {
  const dir = scheduleLogDir(project, scheduleId);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${stamp}.log`);
  const stream = createWriteStream(path, { flags: "a", mode: 0o644 });
  let closed = false;
  const write = (chunk) => {
    if (closed) return;
    stream.write(chunk);
  };
  const close = async () => {
    if (closed) return;
    closed = true;
    await new Promise((resolve) => stream.end(resolve));
    await linkLatest(dir, `${stamp}.log`);
  };
  return { path, write, close, stamp };
}

async function linkLatest(dir, filename) {
  const link = join(dir, "latest.log");
  try {
    await unlink(link);
  } catch {
    // 判据：首次运行时 latest.log 尚不存在（ENOENT）→ 预期分支。
  }
  try {
    await symlink(filename, link);
  } catch {
    // 判据：文件系统不支持软链（EPERM/ENS）或与并发运行竞态（EEXIST）
    // → latest.log 只是观测便利，缺失无妨；日志本体已落盘。
  }
}

/** 日志里的一行带时间戳前缀。 */
export function logLine(text, date = new Date()) {
  return `[${isoNow(date)}] ${text}\n`;
}

/** 读取日志尾部若干行（供 API/UI 用）。 */
export async function readLogTail(logPath, lines = 300) {
  const info = await stat(logPath);
  const start = Math.max(0, info.size - TAIL_READ_BYTES);
  const handle = await open(logPath, "r");
  try {
    const length = info.size - start;
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    const all = buffer.toString("utf8").split("\n");
    const tail = all.slice(Math.max(0, all.length - (lines + 1)));
    return { lines: tail, bytes: info.size, truncatedFromStart: start > 0 };
  } finally {
    await handle.close();
  }
}

/**
 * 运行锁（ADR 0003）：一轮运行从进入执行阶段起持有，直到到达终态才释放。
 * 锁文件内容是持有者令牌（pid + 时间戳 + occurrenceId）；抢锁失败时探测持有者
 * pid 是否存活，已死则清掉陈旧锁再抢一次。release 比对令牌，只删自己的锁——
 * queue 模式下同一任务多个运行并存时不会误删他人的锁。
 *
 * @param {object} options
 * @param {string} options.occurrenceId 本轮运行的标识（令牌的一部分；旧调用方可不传）
 * @param {"skip"|"queue"} [options.concurrency] 抢不到活跃运行时的行为：
 *   skip（默认）→ 返回 null（调用方记 skipped-running）；
 *   queue → 返回无锁句柄（token=null），照常执行，release 不会误删他人锁。
 * @returns {Promise<null | { token: string|null, release: () => Promise<void> }>}
 */
export async function acquireScheduleLock({ project, scheduleId, occurrenceId = "", concurrency = "skip" }) {
  const dir = scheduleLogDir(project, scheduleId);
  await mkdir(dir, { recursive: true });
  const lockPath = join(dir, ".lock");
  const me = `${process.pid} ${Date.now()} ${occurrenceId}\n`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, "wx");
      await handle.writeFile(me, "utf8");
      await handle.close();
      return { token: me.trim(), release: () => releaseLockFile(lockPath, me) };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (!(await isLockStale(lockPath))) break;
      // 持有者已死：清掉再抢一次
      try {
        await unlink(lockPath);
      } catch {
        // 判据：锁被其它竞争进程抢先删除（ENOENT）→ 本次清理落空，
        // 下一轮 attempt 重新抢锁即可。
      }
    }
  }
  // queue：照常执行但没拿到锁，token=null，release 是空操作。
  return concurrency === "queue" ? { token: null, release: async () => {} } : null;
}

/**
 * 按持有者令牌释放运行锁：只有锁文件内容仍等于自己的令牌才删除。
 * 供跨阶段（llm/finish/abort）释放用——那时手里的闭包可能已经不在了。
 */
export async function releaseScheduleLock({ project, scheduleId, token }) {
  if (!token) return;
  await releaseLockFile(join(scheduleLogDir(project, scheduleId), ".lock"), token);
}

/**
 * 清理同一 occurrence 泄漏的锁：令牌第三段就是 occurrenceId。
 * 用于阶段重入（幂等标记拦下重复执行）时收掉上一次尝试可能漏下的锁。
 */
export async function releaseScheduleLockForOccurrence({ project, scheduleId, occurrenceId }) {
  const lockPath = join(scheduleLogDir(project, scheduleId), ".lock");
  try {
    const raw = (await readFile(lockPath, "utf8")).trim();
    if (raw.split(/\s+/)[2] !== String(occurrenceId)) return; // 是其他轮次的锁，不动
    await unlink(lockPath);
  } catch {
    // 判据：无锁可清（ENOENT）或已被其它流程删掉 → 幂等空操作。
  }
}

async function releaseLockFile(lockPath, token) {
  try {
    const raw = (await readFile(lockPath, "utf8")).trim();
    if (raw !== String(token).trim()) return; // 锁已易主（被抢占后他人持有），不误删
    await unlink(lockPath);
  } catch {
    // 判据：锁已被删除（ENOENT，其它终态出口已释放）→ 幂等空操作。
  }
}

async function isLockStale(lockPath) {
  let raw = "";
  try {
    raw = (await readFile(lockPath, "utf8")).trim();
  } catch {
    return true;
  }
  const pid = Number(raw.split(/\s+/)[0]);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false; // 进程还活着
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

/**
 * 幂等标记：同一 occurrenceId 首次返回 true，重复返回 false。
 * （durable 的 abandonOnRestart 已经能避免大多数重跑，这里是第二道保险。）
 */
export async function markOccurrence({ project, scheduleId, occurrenceId }) {
  const dir = join(scheduleLogDir(project, scheduleId), ".marks");
  await mkdir(dir, { recursive: true });
  const name = createHash("sha1").update(String(occurrenceId)).digest("hex").slice(0, 16);
  const path = join(dir, name);
  try {
    const handle = await open(path, "wx");
    await handle.writeFile(`${occurrenceId}\n${new Date().toISOString()}\n`, "utf8");
    await handle.close();
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw error;
  }
}

/**
 * 清理过期日志与幂等标记。
 * @param {number} retentionDays 保留天数（<=0 表示不清理）
 */
export async function pruneScheduleLogs({ project, scheduleId, retentionDays = DEFAULT_RETENTION_DAYS }) {
  if (!retentionDays || retentionDays <= 0) return { removed: 0 };
  const dir = scheduleLogDir(project, scheduleId);
  const cutoff = Date.now() - retentionDays * 86_400_000;
  let removed = 0;
  for (const name of await safeReaddir(dir)) {
    if (!name.endsWith(".log")) continue;
    const path = join(dir, name);
    try {
      const info = await stat(path);
      if (info.mtimeMs < cutoff) {
        await rm(path, { force: true });
        removed += 1;
      }
    } catch {
      // 判据：枚举与 stat/rm 之间日志被并发清理（ENOENT）→ 跳过该条，不影响其余。
    }
  }
  const marksDir = join(dir, ".marks");
  for (const name of await safeReaddir(marksDir)) {
    const path = join(marksDir, name);
    try {
      const info = await stat(path);
      if (info.mtimeMs < cutoff) {
        await rm(path, { force: true });
        removed += 1;
      }
    } catch {
      // 判据：同上，幂等标记被并发清理 → 跳过该条。
    }
  }
  return { removed };
}

async function safeReaddir(dir) {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/** 启动清理：遍历所有项目下所有任务的日志目录（供 pi-boxd 每日清理用）。 */
export async function pruneAllScheduleLogs({ projects, schedulesByProject, retentionDays }) {
  let removed = 0;
  for (const project of projects) {
    for (const schedule of schedulesByProject[project] ?? []) {
      const days = schedule?.log?.retentionDays ?? retentionDays ?? DEFAULT_RETENTION_DAYS;
      const result = await pruneScheduleLogs({ project, scheduleId: schedule.id, retentionDays: days });
      removed += result.removed;
    }
  }
  return { removed };
}

/** 写一个启动用的占位日志（例如并发跳过时，也要留痕）。 */
export async function writeSkippedLog({ project, scheduleId, occurrenceId, reason }) {
  const { path, write, close } = await openRunLog({ project, scheduleId });
  write(logLine(`跳过本次运行：${reason}`));
  write(logLine(`occurrence=${occurrenceId}`));
  await close();
  return path;
}

/** 简单节流：同一项目的清理不必每次 tick 都跑。 */
const lastPruneAt = new Map();
export function shouldPrune(project, scheduleId, everyMs = 6 * 3600_000) {
  const key = `${project}/${scheduleId}`;
  const last = lastPruneAt.get(key) ?? 0;
  if (Date.now() - last < everyMs) return false;
  lastPruneAt.set(key, Date.now());
  return true;
}
