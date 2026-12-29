// 平台数据目录的跨进程独占（票 #73 / ADR 0009「平台数据目录的访问策略」）。
//
// 2026-12-17 事故：两个进程同时写同一个 SQLite（session.sqlite），把会话文档的 delta 链
// 写坏、全站不可用。`data-dir-lock` 给数据目录加一把跨进程独占锁：
//   - 第一个打开数据目录的进程持锁；
//   - 第二个进程打开同一目录时**立即失败**并报出占用者（不降级成只读，不静默继续）；
//   - 持锁进程退出后锁自动释放（正常退出会 unlink；被杀掉留下的陈旧锁由下一个进程
//     做 pid 活体检查后接管），不需要人工删锁文件；
//   - 同一进程内重复获取（维护窗口关掉 harness 再重建）是幂等的，不误判成被他人占用。
//
// 实现：`<数据目录>/data-dir.lock`，用 O_EXCL（`wx`）独占创建 —— 操作系统保证
// 「检查 + 创建」原子，两个进程同时抢只有一个能成功；文件内容写占用者标识
// （pid / hostname / startedAt）。抢输的一方读这个文件拿到占用者信息，再做活体检查：
// pid 不存在（ESRCH）说明是崩溃留下的陈旧锁，删掉重抢；活着就报「数据目录已被占用」。
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { unlinkSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { DATA_DIR } from "./paths.mjs";

/** 锁文件名（放在数据目录里；它也在受保护面内，工具层路径判定由 #74 接）。 */
export const LOCK_FILE_NAME = "data-dir.lock";

/** 锁被别的进程占用时抛的错误（code 便于启动入口分辨并输出可读原因）。 */
export class DataDirOccupiedError extends Error {
  constructor(lockPath, owner) {
    const who = describeOwner(owner);
    super(`Data directory is already locked: ${lockPath} (occupied by ${who}). The same data directory cannot be opened by two pi-boxd processes at once — stop the occupying process first.`);
    this.name = "DataDirOccupiedError";
    this.code = "DATA_DIR_OCCUPIED";
    this.lockPath = lockPath;
    this.owner = owner;
  }
}

/** 占用者标识：`pid=<pid> 主机=<host> 起始=<iso>`（缺字段就跳过）。 */
export function describeOwner(owner) {
  const parts = [];
  if (owner?.pid !== undefined) parts.push(`pid=${owner.pid}`);
  if (owner?.hostname) parts.push(`host=${owner.hostname}`);
  if (owner?.startedAt) parts.push(`started=${owner.startedAt}`);
  return parts.length > 0 ? parts.join(" ") : "unknown occupier";
}

/** 本进程已经持有的锁：lockPath -> owner。同进程重复获取直接命中这里。 */
const held = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 读锁文件：文件不存在 → null（抢到了）；存在但读不成 / 内容不完整 → undefined（正在被写入，重试）。 */
async function readLock(lockPath) {
  let raw;
  try {
    raw = await readFile(lockPath, "utf-8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    return undefined;
  }
  const text = raw.trim();
  if (!text) return undefined; // 竞态：别人刚 O_EXCL 创建还没写完 → 等一拍重试
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    // 判据：锁内容不是合法 JSON（半截写入/手工改坏）→ 预期竞态分支：
    // 当作未知占用者，下面按「不在本机就保守当活着」处理。
  }
  return { raw: text };
}

/** 占用者是否还活着：同机用 pid 活体检查（`kill(pid, 0)`），跨主机 / 拿不到 pid 都保守当活着。 */
export function ownerIsAlive(owner) {
  if (!owner || typeof owner.pid !== "number") return true; // 不知道是谁 → 保守当占用
  if (owner.hostname && owner.hostname !== hostname()) return true; // 其它主机上的进程，查不了
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false; // 没有这个进程（或已僵尸回收）→ 陈旧锁
    if (error?.code === "EPERM") return true; // 进程在（只是不归我们管）
    return true;
  }
}

/**
 * 尝试接管陈旧锁：先确认锁文件还是读到的那一份（owner 一致），再删掉。
 * 万一两个进程同时发现它是陈旧的，只有一个的删除生效，另一个醒来重试时会看到新主的锁。
 */
async function removeStaleLock(lockPath, staleOwner) {
  const current = await readLock(lockPath);
  if (current === null) return; // 已经没了
  const same = JSON.stringify({ pid: current?.pid, hostname: current?.hostname, startedAt: current?.startedAt })
    === JSON.stringify({ pid: staleOwner?.pid, hostname: staleOwner?.hostname, startedAt: staleOwner?.startedAt });
  if (!same) return; // 已经换了主人，让调用方重试
  try {
    await unlink(lockPath);
  } catch {
    // 判据：锁已被第三方抢先删除（ENOENT）→ 本次接管落空，调用方重试时会看到新锁。
  }
}

/**
 * 获取数据目录的跨进程独占锁。
 *
 * @param {object} [options]
 * @param {string} [options.dir]  数据目录（缺省 DATA_DIR）
 * @returns {Promise<{path: string, pid: number, hostname: string, startedAt: string}>} 占用者信息
 * @throws {DataDirOccupiedError} 另一个活着的进程已占用该数据目录
 */
export async function acquireDataDirLock({ dir = DATA_DIR } = {}) {
  const lockPath = join(dir, LOCK_FILE_NAME);
  if (held.has(lockPath)) return held.get(lockPath); // 同进程重入（维护窗口重建 harness）
  await mkdir(dir, { recursive: true });
  // 抢锁：O_EXCL 原子。撞上 EEXIST 就看占用者死活：死了接管，活着报错。
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const owner = { pid: process.pid, hostname: hostname(), startedAt: new Date().toISOString() };
    let handle;
    try {
      handle = await open(lockPath, "wx", 0o600);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const current = await readLock(lockPath);
      if (current === null) continue; // 刚被删了 → 重试
      if (current === undefined) {
        await sleep(60); // 撞上了别人刚创建还没写完的窗口
        continue;
      }
      if (ownerIsAlive(current)) throw new DataDirOccupiedError(lockPath, current);
      await removeStaleLock(lockPath, current);
      continue;
    }
    try {
      await handle.writeFile(JSON.stringify(owner));
    } catch (error) {
      // 写占用者信息失败：把自己刚创建的锁文件删掉，不留下一个“空锁”坑死后来者。
      await handle.close().catch(() => {
        // 判据：清理自家锁文件的尽力收尾——已关/IO 失败都无妨。
      });
      await unlink(lockPath).catch(() => {
        // 判据：同上——删不掉也无妨，下一个进程靠 pid 活体检查接管陈旧锁。
      });
      throw error;
    }
    await handle.close();
    held.set(lockPath, owner);
    return owner;
  }
  // 几轮都没抢到（一直有人抢先且又消失）：抛最后一个看到的占用者。
  const last = await readLock(lockPath);
  throw new DataDirOccupiedError(lockPath, last ?? {});
}

/**
 * 释放本进程持有的数据目录锁（正常退出 / 维护清理时调用）。
 * 不传 dir 就释放本进程持有的全部；不抛异常可用（返回是否删掉了文件）。
 */
export async function releaseDataDirLock({ dir = DATA_DIR } = {}) {
  const lockPath = join(dir, LOCK_FILE_NAME);
  held.delete(lockPath);
  try {
    await unlink(lockPath);
    return true;
  } catch (error) {
    return error?.code === "ENOENT";
  }
}

/** 本进程是否持有某个数据目录的锁（诊断 / 测试用）。 */
export function holdsDataDirLock({ dir = DATA_DIR } = {}) {
  return held.has(join(dir, LOCK_FILE_NAME));
}

// 进程正常退出时的兜底：同步删掉自己持有的锁文件（`exit` 事件只能同步操作）。
// 被杀（SIGKILL 等）时来不及删 → 下一个进程靠 pid 活体检查接管陈旧锁（见 ownerIsAlive）。
process.once("exit", () => {
  for (const lockPath of held.keys()) {
    try {
      unlinkSync(lockPath);
    } catch {
      /* 判据：锁已被删掉（ENOENT）/ 权限问题 → 预期分支，
         留给下一个进程的陈旧锁接管逻辑。 */
    }
  }
});
