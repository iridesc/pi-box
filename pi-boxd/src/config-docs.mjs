// JSON 配置的 durable 文档存储（票 #528）：除 config.json 外，全部 JSON 配置
// 迁到上游 durable 文档（defineDoc + harness.commit），不再手写串行锁。
//
// 为什么：自建的 readFile/writeFile 持久化要手写进程内串行锁（withScheduleStoreLock、
// auth-sessions 的写队列等），并发下仍有丢失更新风险（票 #46 的代价）。durable 文档
// 由 Session 的单一提交线保证提交原子性：read-modify-write 放进同一个 commit 即并发安全。
//
// config.json 明确不迁（票 #528 AC-10）：它是对外契约（用户手改入口、chmod 600、
// .env 式备份），读写路径保持不变。
//
// 文档与会话数据同库（session.sqlite）、同一个 Session：createHarness 在 Harness.open
// 之后调用 bindConfigDocs({ harness, context }) 绑定；维护窗口重建 Harness 时重新绑定。
// 迁移窗口（Harness 已关、新 Harness 未建）内配置文档不可用——调用方（runtime.mjs 的
// restartRuntime）需要把窗口内的账本读写挪到窗口外。
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { defineDoc, defineDocFamily } from "@earendil-works/pi-durable";
import {
  DATA_DIR,
  PROJECTS_DIR,
  META_PROJECT,
  MAINTENANCE_CONFIG_FILE,
  LEGACY_MAINTENANCE_CONFIG_FILE,
  REPORTS_PUBLIC_INDEX_FILE,
  projectCwd,
} from "./paths.mjs";

// 小状态文档一律走 delta（checkpointWhen 恒 false；配置文档很小，整值 delta 足够）。
// kind 用 pibox. 前缀，不与上游 pi.* 冲突（票 #528 AC-1）。

/** 对象形态守卫：非法值回落到 defaults()（migrate 的防御入口）。 */
function objectShape(defaults) {
  return (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : defaults());
}

/** UI 偏好（原 DATA_DIR/prefs.json；字段校验在 io.mjs 的 normalizePrefs）。 */
export const PrefsDoc = defineDoc({
  kind: "pibox.prefs",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: () => ({}),
  migrate: objectShape(() => ({})),
});

/** 全局 MCP 输出上限（原 DATA_DIR/mcp-output.json；归一化在 io.mjs）。 */
export const McpOutputDoc = defineDoc({
  kind: "pibox.mcp-output",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: () => ({}),
  migrate: objectShape(() => ({})),
});

/** 系统维护配置（原 DATA_DIR/maintenance.json；含旧 cleanup.json 的一次性迁移）。 */
export const MaintenanceDoc = defineDoc({
  kind: "pibox.maintenance",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: () => ({}),
  migrate: objectShape(() => ({})),
});

/** 报告公开索引（原 DATA_DIR/reports-public.json；真相在各项目 .meta.json，可重建）。 */
export const ReportsPublicDoc = defineDoc({
  kind: "pibox.reports-public",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: () => ({ version: 1, entries: {} }),
  migrate: (value) => ({
    version: 1,
    entries: value && typeof value === "object" && value.entries && typeof value.entries === "object"
      ? value.entries
      : {},
  }),
});

/** 系统级遗传提示词（原 DATA_DIR/heredity.json，顶层是字符串数组；文档里包一层
 * entries，null = 未设置/已清空——与旧「文件不存在」等价）。 */
export const HeredityDoc = defineDoc({
  kind: "pibox.heredity",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: () => ({ entries: null }),
  migrate: objectShape(() => ({ entries: null })),
});

/** 待销毁账本（原 DATA_DIR/pending-destroy.json）。 */
export const PendingDestroyDoc = defineDoc({
  kind: "pibox.pending-destroy",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: () => ({ version: 1, records: [] }),
  migrate: (value) => ({
    version: 1,
    records: Array.isArray(value?.records) ? value.records : [],
  }),
});

/** 降级登记表（原 DATA_DIR/degraded.json，顶层是 id → 记录；文档里包一层 records）。 */
export const DegradedDoc = defineDoc({
  kind: "pibox.degraded",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: () => ({ records: {} }),
  migrate: (value) => ({
    records: value && typeof value === "object" && value.records && typeof value.records === "object"
      ? value.records
      : {},
  }),
});

/** 备份配置（原 DATA_DIR/backup.json；归一化在 backup.mjs）。 */
export const BackupDoc = defineDoc({
  kind: "pibox.backup",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: () => ({}),
  migrate: objectShape(() => ({})),
});

/** 路径守卫豁免名单（原 DATA_DIR/guard-exemptions.json；过滤在 tool-path-guard.mjs）。 */
export const GuardExemptionsDoc = defineDoc({
  kind: "pibox.guard-exemptions",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: () => ({ exemptions: [] }),
  migrate: (value) => ({
    exemptions: Array.isArray(value?.exemptions) ? value.exemptions : [],
  }),
});

/** 登录会话（原 DATA_DIR/auth-sessions.json，顶层是 sha256 哈希 → 会话；
 *  文档里包一层 sessions。**只存 sha256 哈希，不存明文**——安全口径与文件时代一致）。 */
export const AuthSessionsDoc = defineDoc({
  kind: "pibox.auth-sessions",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: () => ({ sessions: {} }),
  migrate: (value) => ({
    sessions: value && typeof value === "object" && value.sessions && typeof value.sessions === "object"
      ? value.sessions
      : {},
  }),
});

/** MCP token（原 DATA_DIR/mcp-tokens.json，顶层是记录数组；文档里包一层 tokens。
 *  **只存 sha256 哈希，不存明文**——安全口径与文件时代一致）。 */
export const McpTokensDoc = defineDoc({
  kind: "pibox.mcp-tokens",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: () => ({ tokens: [] }),
  migrate: (value) => ({
    tokens: Array.isArray(value?.tokens) ? value.tokens : [],
  }),
});

/** 定时任务存储（原 <项目>/.pi/schedules.json；key = 项目名，元项目 key 为 "meta"）。
 *  locks 字段是运行锁的单一事实来源（票 #529，scheduleId → 锁记录）：
 *  抢锁/放锁都经 commit 原子读-改-写；旧成员文档没有该字段时由
 *  schedule-lock.mjs 的 draft 读取兜底。initial 消费 seed（成员不存在时才跑）。 */
export const ScheduleStores = defineDocFamily({
  kind: "pibox.schedule-stores",
  version: 1,
  scope: "session",
  family: true,
  checkpointWhen: () => false,
  initial: (seed) => ({
    version: 1,
    schedules: Array.isArray(seed?.schedules) ? seed.schedules : [],
    runs: Array.isArray(seed?.runs) ? seed.runs : [],
    locks: seed?.locks && typeof seed.locks === "object" ? seed.locks : {},
  }),
  migrate: (value) => ({
    version: 1,
    schedules: Array.isArray(value?.schedules) ? value.schedules : [],
    runs: Array.isArray(value?.runs) ? value.runs : [],
    locks: value?.locks && typeof value.locks === "object" ? value.locks : {},
  }),
});

/** 项目元信息（原 <项目>/.pi/project.json；key = 项目名，值就是原文件对象）。
 *  initial 消费 seed：新建成员时以调用方传入的元信息为种子。 */
export const ProjectMetas = defineDocFamily({
  kind: "pibox.project-metas",
  version: 1,
  scope: "session",
  family: true,
  checkpointWhen: () => false,
  initial: (seed) => (seed && typeof seed === "object" && !Array.isArray(seed) ? seed : {}),
  migrate: objectShape(() => ({})),
});

// ── 存储绑定 ────────────────────────────────────────────────────────────

let bound = null;

/** 绑定当前运行时的 Harness + Context（createHarness 在 Harness.open 之后调用；
 *  维护窗口重建 Harness 时重新绑定）。 */
export function bindConfigDocs({ harness, context }) {
  bound = { harness, context };
}

/** 存储是否已绑定（未绑定时读路径按「没有值」处理还是报错，由各模块自行决定）。 */
export function isConfigDocsBound() {
  return bound !== null;
}

function requireStore() {
  if (!bound) {
    throw new Error("config-docs not initialized: call bindConfigDocs({ harness, context }) first");
  }
  return bound;
}

// ── 读写入口（各配置模块只经这里碰存储，不再碰文件）─────────────────────

/** 读文档值；不存在 / 未导入返回 undefined。addr：family 传 key，singleton 不传。 */
export async function snapshotConfigDoc(token, ...addr) {
  const { harness, context } = requireStore();
  return harness.snapshot(token, ...addr, context);
}

/** 整值覆写单例文档：先清掉旧字段再赋值（旧键不残留）。 */
export async function writeSingletonDoc(token, value) {
  const { harness, context } = requireStore();
  await harness.commit(async (tx) => {
    const draft = await tx.doc(token);
    for (const key of Object.keys(draft)) delete draft[key];
    Object.assign(draft, value);
  }, context);
}

/** 整值覆写 family 成员（成员不存在时以 value 为 seed 创建）。 */
export async function writeFamilyDoc(token, key, value) {
  const { harness, context } = requireStore();
  await harness.commit(async (tx) => {
    const draft = await tx.doc(token, key, value);
    for (const member of Object.keys(draft)) delete draft[member];
    Object.assign(draft, value);
  }, context);
}

/** 单例文档的原子 read-modify-write：mutate 在同一个 commit 里改 draft，
 *  并发调用由 Session 提交线串行（这是删掉手写串行锁的依据，票 #528 AC-3）。 */
export async function updateSingletonDoc(token, mutate) {
  const { harness, context } = requireStore();
  await harness.commit(async (tx) => {
    const draft = await tx.doc(token);
    mutate(draft);
  }, context);
}

/** family 成员的原子 read-modify-write（成员不存在时以 seed 创建后再交给 mutate）。 */
export async function updateFamilyDoc(token, key, seed, mutate) {
  const { harness, context } = requireStore();
  await harness.commit(async (tx) => {
    const draft = await tx.doc(token, key, seed);
    mutate(draft);
  }, context);
}

// ── 一次性数据迁移（AC-4）──────────────────────────────────────────────

/** 旧 JSON 文件读取入口（仅供一次性迁移）：不存在 / 坏 JSON 一律返回 null。 */
async function readLegacyJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf-8"));
  } catch {
    return null;
  }
}

// 旧文件路径的遗留落点：paths.mjs 只保留仍被引用的三条（maintenance / cleanup /
// reports-public）；其余旧文件名在这里定义一次，仅供迁移读取，读毕不删。
const LEGACY_FILES = Object.freeze({
  prefs: join(DATA_DIR, "prefs.json"),
  mcpOutput: join(DATA_DIR, "mcp-output.json"),
  heredity: join(DATA_DIR, "heredity.json"),
  pendingDestroy: join(DATA_DIR, "pending-destroy.json"),
  degraded: join(DATA_DIR, "degraded.json"),
  backup: join(DATA_DIR, "backup.json"),
  guardExemptions: join(DATA_DIR, "guard-exemptions.json"),
  authSessions: join(DATA_DIR, "auth-sessions.json"),
  mcpTokens: join(DATA_DIR, "mcp-tokens.json"),
});

/** 单例导入表：[文档, 旧文件路径或异步取值函数, 值转换]。
 *  maintenance 特殊：maintenance.json 优先，都没有时才迁旧 cleanup.json
 *  （旧字段名 autoClean/autoCleanAt 的映射由 maintenance.mjs 的 normalize 在读路径完成，
 *  这里灌原值即可，与文件时代 loadMaintenanceConfig 的语义一致）。 */
const SINGLETON_IMPORTS = [
  [PrefsDoc, LEGACY_FILES.prefs, (raw) => raw],
  [McpOutputDoc, LEGACY_FILES.mcpOutput, (raw) => raw],
  [MaintenanceDoc, async () => (await readLegacyJson(MAINTENANCE_CONFIG_FILE)) ?? (await readLegacyJson(LEGACY_MAINTENANCE_CONFIG_FILE)), (raw) => raw],
  [ReportsPublicDoc, REPORTS_PUBLIC_INDEX_FILE, (raw) => raw],
  // 旧 heredity.json 顶层是数组 → 包一层 entries。
  [HeredityDoc, LEGACY_FILES.heredity, (raw) => ({ entries: Array.isArray(raw) ? raw : null })],
  [PendingDestroyDoc, LEGACY_FILES.pendingDestroy, (raw) => raw],
  // 旧 degraded.json 顶层是 id → 记录 → 包一层 records。
  [DegradedDoc, LEGACY_FILES.degraded, (raw) => ({ records: raw })],
  [BackupDoc, LEGACY_FILES.backup, (raw) => raw],
  [GuardExemptionsDoc, LEGACY_FILES.guardExemptions, (raw) => raw],
  // 旧 auth-sessions.json 顶层是 哈希 → 会话 → 包一层 sessions（只含 sha256 哈希）。
  [AuthSessionsDoc, LEGACY_FILES.authSessions, (raw) => ({ sessions: raw })],
  // 旧 mcp-tokens.json 顶层是记录数组 → 包一层 tokens（只含 sha256 哈希）。
  [McpTokensDoc, LEGACY_FILES.mcpTokens, (raw) => ({ tokens: raw })],
];

/** family 导入的旧 store 归一化（与 schedules.mjs 的 normalizeStore 同形；
 *  本地定义避免与 schedules.mjs 循环 import）。 */
function normalizeLegacyStore(raw) {
  return {
    version: 1,
    schedules: Array.isArray(raw?.schedules) ? raw.schedules : [],
    runs: Array.isArray(raw?.runs) ? raw.runs : [],
    locks: {},
  };
}

/**
 * 一次性把旧 JSON 文件灌进 durable 文档（AC-4，幂等）：
 * 文档还没有值且旧文件存在 → 读旧文件导入；文档已有值 → 跳过。
 * 旧文件保留在原地（不删，回滚有依据）。单个文件导入失败只告警不阻断启动
 * （下次启动会重试；旧文件仍在，数据没丢）。config.json 不在迁移列（AC-10）。
 * 返回 { imported: [...] } 供启动日志。
 */
export async function migrateLegacyConfigFiles() {
  const imported = [];
  for (const [token, source, transform] of SINGLETON_IMPORTS) {
    try {
      if ((await snapshotConfigDoc(token)) !== undefined) continue;
      const raw = typeof source === "function" ? await source() : await readLegacyJson(source);
      if (raw === null || typeof raw !== "object") continue;
      const value = transform(raw);
      if (value && typeof value === "object") {
        await writeSingletonDoc(token, value);
        imported.push(token.definition.kind);
      }
    } catch (error) {
      console.warn(`[config-docs] ${token.definition.kind} 旧配置导入失败（旧文件保留）:`, error?.message ?? error);
    }
  }
  // family：定时任务存储与项目元信息按项目目录逐个导（与调度器同一口径：
  // PROJECTS_DIR 的直接子目录 + 元项目）。
  const projects = new Set([META_PROJECT]);
  try {
    for (const entry of await readdir(PROJECTS_DIR, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith(".")) projects.add(entry.name);
    }
  } catch {
    // PROJECTS_DIR 不存在 = 还没有项目，正常。
  }
  for (const project of projects) {
    const cwd = projectCwd(project);
    try {
      if ((await snapshotConfigDoc(ScheduleStores, project)) === undefined) {
        const legacy = await readLegacyJson(join(cwd, ".pi", "schedules.json"));
        if (legacy !== null && typeof legacy === "object") {
          await writeFamilyDoc(ScheduleStores, project, normalizeLegacyStore(legacy));
          imported.push(`pibox.schedule-stores:${project}`);
        }
      }
      if (project === META_PROJECT) continue;
      if ((await snapshotConfigDoc(ProjectMetas, project)) === undefined) {
        const legacy = await readLegacyJson(join(cwd, ".pi", "project.json"));
        if (legacy !== null && typeof legacy === "object") {
          await writeFamilyDoc(ProjectMetas, project, legacy);
          imported.push(`pibox.project-metas:${project}`);
        }
      }
    } catch (error) {
      console.warn(`[config-docs] ${project} 的旧项目配置导入失败（旧文件保留）:`, error?.message ?? error);
    }
  }
  return { imported };
}