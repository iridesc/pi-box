// 会话库定期备份（票 #75 / ADR 0010「会话级故障隔离」）。
//
// 为什么不用裸拷贝（`cp session.sqlite`）：SQLite 主文件 + WAL + SHM 在写的时候彼此不一致，
// 裸拷贝出来的副本可能打不开或内容自相矛盾。这里用 SQLite 的**在线备份 API**
// （node:sqlite 的 `backup()`，底层是 sqlite3_backup_*）——它在读事务里拿一致快照，
// 源库在写也能拿到一份自洽的副本。
//
// 配置（<data-dir>/backup.json，0600）：保留期（retentionDays）与开关（enabled）。
// 自动备份时间点不再单独配置 —— 统一用系统维护的时间点（maintenance.json，票 #449），
// 旧配置里的 autoBackupAt 一律忽略。
// 备份产物落在 <data-dir>/backups/session-<YYYYMMDD-HHMMSS>.sqlite，可列出（listBackups）
// 也可打开校验（openBackup）。
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { DATA_DIR } from "./paths.mjs";
import { dueForAutoMaintenance } from "./maintenance.mjs";

/** 备份目录：与数据目录同盘，方便运维直接拿。 */
export function backupDir() {
  return join(DATA_DIR, "backups");
}

function configPath() {
  return join(DATA_DIR, "backup.json");
}

export const DEFAULT_BACKUP_CONFIG = {
  version: 1,
  enabled: true,
  retentionDays: 7,
};

const LIMITS = {
  retentionDays: [0, 3650],
};

function clampInt(value, [min, max], fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

/** 归一化备份配置：夹紧保留期、保留 lastRun（时间点不在这里配，见 dueForAutoBackup）。 */
export function normalizeBackupConfig(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    version: 1,
    enabled: source.enabled !== false,
    retentionDays: clampInt(source.retentionDays, LIMITS.retentionDays, DEFAULT_BACKUP_CONFIG.retentionDays),
    lastRun: source.lastRun ?? null,
  };
}

export async function loadBackupConfig() {
  try {
    return normalizeBackupConfig(JSON.parse(await readFile(configPath(), "utf-8")));
  } catch {
    return normalizeBackupConfig({});
  }
}

/** 深合并补丁后保存（0600，原子写）。 */
export async function saveBackupConfig(patch) {
  const current = await loadBackupConfig();
  const next = normalizeBackupConfig({ ...current, ...(patch ?? {}) });
  await mkdir(DATA_DIR, { recursive: true });
  const temporary = `${configPath()}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
  await rename(temporary, configPath());
  return next;
}

/**
 * 到点才触发，且每天只触发一次 —— 与其它维护动作共用同一个 due 判定（票 #449）：
 * 时间点唯一来源是系统维护配置（maintenance.json 的 database.autoMaintenanceAt），
 * 备份自己的开关（enabled）与维护总开关（autoMaintenance）都要打开。
 */
export function dueForAutoBackup(backupConfig, maintenanceConfig, lastRun, now = new Date()) {
  const enabled = backupConfig?.enabled !== false && maintenanceConfig?.database?.autoMaintenance !== false;
  return dueForAutoMaintenance(
    {
      autoMaintenance: enabled,
      autoMaintenanceAt: maintenanceConfig?.database?.autoMaintenanceAt,
    },
    lastRun,
    now,
  );
}

/** 备份文件名：session-YYYYMMDD-HHMMSS.sqlite。 */
export function backupFileName(now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `session-${stamp}.sqlite`;
}

/** 只允许「备份目录里的一个 .sqlite 文件名」：挡掉路径穿越。 */
export function resolveBackupName(name) {
  const base = String(name ?? "").trim();
  if (!base || base !== base.replace(/[/\\]/g, "") || !/^[A-Za-z0-9._-]+\.sqlite$/.test(base)) return null;
  if (base.includes("..")) return null;
  return join(backupDir(), base);
}

/**
 * 立即做一次在线备份（SQLite online backup API）。
 * 返回 { name, path, bytes, pages, at }；失败直接抛（调用方决定怎么报）。
 */
export async function backupDatabase({ now = new Date() } = {}) {
  await mkdir(backupDir(), { recursive: true });
  const source = join(DATA_DIR, "session.sqlite");
  const name = backupFileName(now);
  const destination = join(backupDir(), name);
  // 读连接：源库在写也行（WAL 下读写不互斥）；busy 时等一下（online backup 会计数重试）。
  const db = new DatabaseSync(source, { readOnly: true });
  let pages = 0;
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    pages = await backup(db, destination);
  } finally {
    try {
      db.close();
    } catch {
      // 判据：备份已完成，close 失败（已关/IO 异常）不影响已落盘的备份结果。
    }
  }
  const info = await stat(destination);
  const record = { name, path: destination, bytes: info.size, pages, at: now.toISOString() };
  // 保留期：每次备份后按配置的时间窗口裁掉旧备份（失败不影响本次备份结果）。
  const config = await loadBackupConfig();
  const pruned = await pruneBackups({ retentionDays: config.retentionDays, now }).catch(() => ({ removed: [] }));
  await saveBackupConfig({ lastRun: { ...record, removed: pruned.removed.length } }).catch(() => {
    // 判据：lastRun 只是观测记录，写入失败不影响本次备份结果。
  });
  return record;
}

/** 列出备份产物（新的在前）：[{ name, path, size, at }]。 */
export async function listBackups() {
  let entries;
  try {
    entries = await readdir(backupDir());
  } catch {
    return [];
  }
  const out = [];
  for (const name of entries) {
    if (!name.endsWith(".sqlite")) continue;
    const path = join(backupDir(), name);
    try {
      const info = await stat(path);
      if (!info.isFile()) continue;
      out.push({ name, path, size: info.size, at: info.mtime.toISOString() });
    } catch {
      // 判据：枚举与 stat 之间文件被并发清理（ENOENT）→ 跳过该条，不影响其余备份。
    }
  }
  return out.sort((a, b) => String(b.at).localeCompare(String(a.at)) || b.name.localeCompare(a.name));
}

/** 删除超过保留期的备份（按文件 mtime）；retentionDays <= 0 表示不删。返回 { removed:[...] }。 */
export async function pruneBackups({ retentionDays, now = new Date() } = {}) {
  const days = Number(retentionDays);
  if (!Number.isFinite(days) || days <= 0) return { removed: [] };
  const cutoff = now.getTime() - days * 86_400_000;
  const removed = [];
  for (const item of await listBackups()) {
    if (new Date(item.at).getTime() >= cutoff) continue;
    try {
      await unlink(item.path);
      removed.push(item.name);
    } catch {
      // 判据：单个备份删不掉（权限/并发已删）→ 跳过，不影响其它条目的裁剪。
    }
  }
  return { removed };
}

/**
 * 打开一份备份校验它可用（AC-4「备份产物可列出且可打开」）：
 * 只读打开它，列出表并数一下 conversations/entries。返回 { ok, name, path, size, conversations, entries }。
 */
export async function openBackup(name) {
  const path = resolveBackupName(name);
  if (!path) throw new Error(`非法备份文件名：${name}`);
  const info = await stat(path);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const count = (table) => {
      try {
        return Number(db.prepare(`SELECT count(*) AS c FROM ${table}`).get().c ?? 0);
      } catch {
        return 0;
      }
    };
    return {
      ok: true,
      name: String(name),
      path,
      size: info.size,
      conversations: count("conversations"),
      entries: count("entries"),
    };
  } finally {
    try {
      db.close();
    } catch {
      // 判据：只读打开的库 close 失败不影响已返回的统计结果（库已无用）。
    }
  }
}
