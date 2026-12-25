// 定时任务运行日志：落盘、保留清理、幂等标记。
//
// 目录布局（每个项目一份，随项目 workspace 一起备份）：
//   <项目>/.pi/schedule-logs/<scheduleId>/
//     ├── 20261105-141501.log      每次运行一个文件
//     ├── latest.log -> 最近一次
//     └── .marks/<sha1(occurrenceId)>   幂等标记（同一 occurrence 只执行一次）
//
// 运行锁不在这里（票 #529）：已迁 durable 文档 ScheduleStores.locks 字段，
// 抢锁/放锁经 commit 原子完成，见 schedule-lock.mjs。
import { createWriteStream } from "node:fs";
import { mkdir, open, readdir, rm, stat, symlink, unlink } from "node:fs/promises";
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
