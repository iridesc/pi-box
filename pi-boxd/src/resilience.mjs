// 会话级故障隔离（票 #75 / ADR 0010「会话级故障隔离」）：
//
// 2026-12-17 事故里，一个会话的文档 delta 链被写坏 → durable 会话整体失败 → 所有提交失败、
// 状态接口 500、调度与清理一起挂掉。这里把失败粒度收回到**会话**：
// - 降级登记表：坏会话标记为「降级会话」并从正常会话列表隔离；降级会话可被单独查询；
// - 恢复触发：遇到存储级故障（会话 failed）时请求运行时重建（runtime.requestRuntimeRecovery）；
// - 修复指引：恢复不成时保留现场（不删/不改会话数据），给出可执行的指引（备份位置 + 会话隔离入口）。
//
// 本模块只管「状态」和「指引」；真正的快照容错在 harness.boxSnapshot，运行时重建在 runtime.mjs，
// 备份在 backup.mjs。依赖方向：harness → resilience（不反向），runtime 注册恢复触发器。
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DATA_DIR } from "./paths.mjs";

const DEGRADED_PATH = join(DATA_DIR, "degraded.json");

/** 降级登记表：conversation id（字符串）→ { id, project, error, at, isolated }。 */
const degraded = new Map();

/** 进程内的恢复触发器：runtime.mjs 启动时注册（避免 harness ↔ runtime 循环依赖）。 */
let recoveryTrigger = null;

/** 注册「请求重建运行时」的回调（runtime.mjs 调用）。 */
export function setRecoveryTrigger(fn) {
  recoveryTrigger = typeof fn === "function" ? fn : null;
}

/**
 * 请求一次运行时恢复（重建 harness）。返回触发器给的 Promise<boolean>（没有触发器就返回 null）。
 * 恢复期间由 runtime 的维护态接管（路由 503 maintenance，状态接口给维护快照），不是 500。
 */
export function requestRecovery(info = {}) {
  if (!recoveryTrigger) return null;
  return recoveryTrigger(info) ?? null;
}

/** 从磁盘载入降级登记表（进程启动 / 重建时调用）。损坏的文件按空处理。 */
export async function loadDegraded() {
  try {
    const raw = JSON.parse(await readFile(DEGRADED_PATH, "utf-8"));
    degraded.clear();
    for (const [id, record] of Object.entries(raw ?? {})) {
      if (record && typeof record === "object") degraded.set(String(id), { ...record, id: String(id) });
    }
  } catch (error) {
    // 判据：ENOENT = 从未发生过降级（预期）；文件坏掉（手改/半截写入）属异常，
    // 静默按空表会抹掉降级事实，如实记录供排查，不阻断启动。
    if (error?.code !== "ENOENT") {
      console.warn("[degraded] 降级登记表读取失败，按空表处理：", error?.message ?? error);
    }
  }
  return degraded;
}

/** 把降级登记表写到磁盘（0600，tmp+rename 原子写）。写失败不影响内存里的登记。 */
async function persistDegraded() {
  try {
    await mkdir(DATA_DIR, { recursive: true });
    const temporary = `${DEGRADED_PATH}.${process.pid}.tmp`;
    const payload = Object.fromEntries([...degraded].map(([id, record]) => [id, record]));
    await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
    await rename(temporary, DEGRADED_PATH);
  } catch (error) {
    console.error("[resilience] 降级登记表写盘失败:", error?.message ?? error);
  }
}

/** 把某个会话标记为降级（isolated=false 表示这是自动判定的故障，不是人工隔离）。 */
export async function markDegraded(id, error, { project = null, isolated = false } = {}) {
  const key = String(id);
  const message = error instanceof Error ? error.message : String(error ?? "");
  degraded.set(key, {
    id: key,
    status: "degraded",
    project: project ?? degraded.get(key)?.project ?? null,
    error: message,
    at: new Date().toISOString(),
    isolated: Boolean(isolated),
  });
  await persistDegraded();
  return degraded.get(key);
}

/** 清除某个会话的降级标记（修复 / 重新检查通过后调用）。 */
export async function clearDegraded(id) {
  const key = String(id);
  const existed = degraded.delete(key);
  if (existed) await persistDegraded();
  return existed;
}

/** 该会话当前是不是降级会话。 */
export function isDegraded(id) {
  return degraded.has(String(id));
}

/** 取单个降级会话（降级会话可被单独查询）。 */
export function getDegraded(id) {
  return degraded.get(String(id)) ?? null;
}

/** 全部降级会话（按时间倒序）。 */
export function listDegraded() {
  return [...degraded.values()].sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

/** 清空内存里的降级登记（测试隔离用；不删磁盘文件）。 */
export function resetDegradedMemory() {
  degraded.clear();
}

/**
 * 可执行的修复指引（AC-3）：恢复不成时给运维看的东西。
 * 包含备份位置（备份目录 + 最新一份备份）与会话隔离入口（降级列表 / 单会话查询 / 人工隔离 / 重新检查）。
 */
export function repairGuidance({ conversationId = null } = {}) {
  const backupDir = join(DATA_DIR, "backups");
  const query = conversationId === null ? "/api/degraded" : `/api/degraded?id=${encodeURIComponent(conversationId)}`;
  return {
    summary: conversationId === null
      ? "存在降级会话：它们已从正常会话列表隔离，平台其余部分保持可用。"
      : `会话 #${conversationId} 已降级并从正常会话列表隔离；平台其余部分保持可用。`,
    backupDir,
    degradedListUrl: "/api/degraded",
    degradedQueryUrl: query,
    isolateUrl: "/api/degraded/isolate",
    recheckUrl: "/api/degraded/recheck",
    steps: [
      `1. 先保住现场：不要删除 data-dir 里的 session.sqlite；备份在 ${backupDir}（最新一份可在 GET /api/degraded 的 latestBackup 里看到）。`,
      `2. 查看坏会话：GET ${query}（或 GET /api/degraded 列表），错误原因会写明是哪份文档物化失败。`,
      "3. 修好后重新检查：POST /api/degraded/recheck（body {\"id\": <会话id>} 只查一个；不传则全部）——通过后会话自动回到正常列表。",
      "4. 也可以先把它人工隔离：POST /api/degraded/isolate（body {\"id\": <会话id>}），确认后再修。",
      "5. 需要回滚时用备份目录里最新的完整副本（在停机维护窗口里替换 session.sqlite）。",
    ],
  };
}
