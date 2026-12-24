// 系统维护单测：配置归一化 / 自动维护判定 / 旧配置迁移 / 日志清理 / 数据库清理
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";

const root = await mkdtemp(join(tmpdir(), "pibox-maintenance-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(process.env.PI_BOXD_DATA_DIR, { recursive: true });
await mkdir(join(root, "workspace", "demo", ".pi"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const {
  DEFAULT_MAINTENANCE_CONFIG,
  cleanDatabase,
  dueForAutoMaintenance,
  loadMaintenanceConfig,
  normalizeMaintenanceConfig,
  pruneAllLogs,
  saveMaintenanceConfig,
} = await import("../src/maintenance.mjs");
// 票 #528：维护配置存 durable 文档（测试用独立内存 Session）；
// 旧 cleanup.json → 文档的一次性迁移在 config-docs.mjs。
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
const {
  MaintenanceDoc,
  ScheduleStores,
  migrateLegacyConfigFiles,
  snapshotConfigDoc,
  writeFamilyDoc,
} = await import("../src/config-docs.mjs");
const testSession = bindTestConfigDocs();

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("配置默认值与范围夹紧", () => {
  const defaults = normalizeMaintenanceConfig({});
  assert.equal(defaults.logs.retentionDays, 7);
  assert.equal(defaults.logs.maxRunBytes, 20 * 1024 * 1024);
  assert.equal(defaults.database.retentionDays, 90);
  assert.equal(defaults.database.autoMaintenanceAt, "03:30");
  assert.equal(defaults.runs.maxEntries, 300);

  const clamped = normalizeMaintenanceConfig({
    logs: { retentionDays: 9999, maxRunBytes: 1 },
    database: { retentionDays: -5, autoMaintenanceAt: "99:99" },
    runs: { maxEntries: 1 },
  });
  assert.equal(clamped.logs.retentionDays, 365);
  assert.equal(clamped.logs.maxRunBytes, 1024 * 1024);
  assert.equal(clamped.database.retentionDays, 0);
  assert.equal(clamped.database.autoMaintenanceAt, DEFAULT_MAINTENANCE_CONFIG.database.autoMaintenanceAt);
  assert.equal(clamped.runs.maxEntries, 20);
});

test("配置保存后可读回，且 lastRuns 保留", async () => {
  await saveMaintenanceConfig({ logs: { retentionDays: 3 }, lastRuns: { logs: { at: "2026-01-01T00:00:00.000Z", removedFiles: 2 } } });
  const loaded = await loadMaintenanceConfig();
  assert.equal(loaded.logs.retentionDays, 3);
  assert.equal(loaded.lastRuns.logs.removedFiles, 2);
  // 再次保存别的字段不应抹掉 lastRuns
  await saveMaintenanceConfig({ database: { retentionDays: 30 } });
  const again = await loadMaintenanceConfig();
  assert.equal(again.lastRuns.logs.removedFiles, 2);
  assert.equal(again.database.retentionDays, 30);
});

test("统一 due 判定（票 #447 AC-6）：到点才触发，且每天只触发一次", () => {
  const options = { autoMaintenance: true, autoMaintenanceAt: "03:30" };
  const before = new Date("2026-05-01T02:00:00");
  const after = new Date("2026-05-01T04:00:00");
  // now < target（未到 03:30）→ 不触发
  assert.equal(dueForAutoMaintenance(options, null, before), false);
  // 到点且从未跑过 → 触发
  assert.equal(dueForAutoMaintenance(options, null, after), true);
  // 今天已经跑过（03:40 >= target）→ 不触发
  assert.equal(dueForAutoMaintenance(options, { at: new Date("2026-05-01T03:40:00").toISOString() }, after), false);
  // 昨天跑过 → 今天该跑
  assert.equal(dueForAutoMaintenance(options, { at: new Date("2026-04-30T03:40:00").toISOString() }, after), true);
  // 开关关闭 → 不触发（日志传 logs.autoPrune，其余传 database.autoMaintenance）
  assert.equal(dueForAutoMaintenance({ autoMaintenance: false, autoMaintenanceAt: "03:30" }, null, after), false);
});

test("票 #447：lastRuns 保留 pendingDestroy / authSessions 两个新键", async () => {
  const defaults = normalizeMaintenanceConfig({});
  assert.equal(defaults.lastRuns.pendingDestroy, null);
  assert.equal(defaults.lastRuns.authSessions, null);
  await saveMaintenanceConfig({
    lastRuns: { pendingDestroy: { at: "2026-01-02T03:30:00.000Z" }, authSessions: { at: "2026-01-02T03:30:00.000Z", removed: 2 } },
  });
  const loaded = await loadMaintenanceConfig();
  assert.equal(loaded.lastRuns.pendingDestroy.at, "2026-01-02T03:30:00.000Z");
  assert.equal(loaded.lastRuns.authSessions.removed, 2);
  // 再次保存其它字段不应抹掉新键
  await saveMaintenanceConfig({ logs: { retentionDays: 5 } });
  const again = await loadMaintenanceConfig();
  assert.equal(again.lastRuns.pendingDestroy.at, "2026-01-02T03:30:00.000Z");
  assert.equal(again.lastRuns.authSessions.removed, 2);
});

test("票 #447 AC-6：各条维护路径共用同一个 due 判定（无各自复制的逻辑）", async () => {
  const src = await readFile(new URL("../src/runtime.mjs", import.meta.url), "utf-8");
  // 共用函数从 maintenance.mjs 导入；旧的「距上次 > 6 小时」硬编码判定已删除。
  assert.match(src, /import \{[^}]*dueForAutoMaintenance[^}]*\} from "\.\/maintenance\.mjs"/);
  assert.equal(src.includes("6 * 3_600_000"), false, "6 小时硬编码判定应已删除");
  // 日志 / 登录会话 / 待销毁 / 数据库四条路径都调用同一判定，且时间点都来自
  // config.database.autoMaintenanceAt（唯一时间源，不再为日志/待销毁另配时间点字段）。
  const calls = [...src.matchAll(/dueForAutoMaintenance\(\{ autoMaintenance: ([^,]+), autoMaintenanceAt: config\.database\.autoMaintenanceAt \}, config\.lastRuns\.(\w+)\)/g)];
  const byKind = Object.fromEntries(calls.map(([, , kind]) => [kind, true]));
  for (const kind of ["logs", "authSessions", "pendingDestroy", "database"]) {
    assert.ok(byKind[kind], `lastRuns.${kind} 路径应调用共用 dueForAutoMaintenance`);
  }
  // 四条路径各调用一次，没有第五份判定。
  assert.equal(calls.length, 4, "应恰好四条路径调用同一判定");
  // 票 #449：备份并入同一时间点，用同一个 due 判定（dueForAutoBackup 内部调它），且排在清理之前。
  assert.match(src, /dueForAutoBackup\(backupConfig, config, backupConfig\.lastRun\)/);
  const backupAt = src.indexOf("dueForAutoBackup(");
  const logsAt = src.indexOf("pruneAllLogs({ config })");
  assert.ok(backupAt > 0 && logsAt > backupAt, "备份必须排在日志清理之前");
});

test("票 #449 AC-3 / 票 #528：旧 cleanup.json 一次性迁移进 durable 文档（旧字段名映射，旧值不丢）", async () => {
  const dataDir = process.env.PI_BOXD_DATA_DIR;
  const legacyPath = join(dataDir, "cleanup.json");
  const newPath = join(dataDir, "maintenance.json");
  // 前置：文档无值（退役前面用例写入的值）、maintenance.json 不存在，
  // 放一份旧格式的配置文件。
  await testSession.commit(async (tx) => { await tx.retireDoc(MaintenanceDoc); }, BACKGROUND_CONTEXT);
  await rm(newPath, { force: true });
  await writeFile(
    legacyPath,
    JSON.stringify({
      version: 1,
      logs: { retentionDays: 11, maxRunBytes: 2 * 1024 * 1024, autoPrune: false },
      database: { retentionDays: 30, vacuum: false, autoClean: false, autoCleanAt: "04:45" },
      runs: { maxEntries: 42 },
      lastRuns: { logs: { at: "2026-02-03T04:45:00.000Z", removedFiles: 7 }, database: null },
    }),
    "utf-8",
  );

  const { imported } = await migrateLegacyConfigFiles();
  assert.ok(imported.includes("pibox.maintenance"), "cleanup.json 应被导入文档");

  const stored = await snapshotConfigDoc(MaintenanceDoc);
  assert.ok(stored, "文档应有值");

  const migrated = await loadMaintenanceConfig();
  // 旧值不得丢：时间点、开关、保留期、runs、lastRuns 全部保住。
  assert.equal(migrated.database.autoMaintenanceAt, "04:45", "旧 autoCleanAt 应映射到 autoMaintenanceAt");
  assert.equal(migrated.database.autoMaintenance, false, "旧 autoClean=false 应映射到 autoMaintenance=false");
  assert.equal(migrated.database.retentionDays, 30);
  assert.equal(migrated.database.vacuum, false);
  assert.equal(migrated.logs.retentionDays, 11);
  assert.equal(migrated.logs.maxRunBytes, 2 * 1024 * 1024);
  assert.equal(migrated.logs.autoPrune, false);
  assert.equal(migrated.runs.maxEntries, 42);
  assert.equal(migrated.lastRuns.logs.removedFiles, 7);

  // 旧文件保留在原地（只读迁移，不删用户文件）。
  assert.ok((await stat(legacyPath)).isFile(), "旧 cleanup.json 应保留");
  // 幂等：再迁一次不重复导入（文档已有值）。
  const second = await migrateLegacyConfigFiles();
  assert.equal(second.imported.includes("pibox.maintenance"), false, "重复启动不重复导入");
  assert.equal((await loadMaintenanceConfig()).database.autoMaintenanceAt, "04:45");
});

test("票 #449 AC-4：UI 的 tab id / 显示名 / 接口路径全部改成 maintenance", async () => {
  const html = await readFile(new URL("../web/index.html", import.meta.url), "utf-8");
  assert.match(html, /data-tab="maintenance"/, "tab id 应为 maintenance");
  assert.match(html, /🧰 系统维护/, "tab 显示名应为 🧰 系统维护");
  assert.match(html, /id="tab-maintenance"/, "面板 id 应为 tab-maintenance");
  assert.equal(html.includes("cleanup"), false, "index.html 不应再有 cleanup 字样");

  const settings = await readFile(new URL("../web/js/settings.js", import.meta.url), "utf-8");
  assert.equal(settings.includes("/api/cleanup/"), false, "前端不应再调 /api/cleanup/*");
  assert.match(settings, /\/api\/maintenance\/status/);
  assert.match(settings, /export function maintenanceStepLabel/);
  assert.equal(settings.includes("autoClean"), false, "前端不应再用旧字段名 autoClean");

  const css = await readFile(new URL("../web/style.css", import.meta.url), "utf-8");
  assert.match(css, /#tab-maintenance/);
  assert.equal(css.includes("#tab-cleanup"), false, "样式里不应再有 #tab-cleanup");
});

test("票 #449 AC-1：后端不再有旧的 cleanup 符号 / 路由", async () => {
  // 票 #481：路由按职责拆分，维护路由现位于 routes-maintenance.mjs（仅调整读取路径，断言不变）。
  const routes = await readFile(new URL("../src/routes-maintenance.mjs", import.meta.url), "utf-8");
  assert.equal(routes.includes("/api/cleanup/"), false, "旧路由应全部改名");
  for (const path of ["status", "config", "logs", "database", "orphans"]) {
    assert.ok(routes.includes(`"/api/maintenance/${path}"`), `应存在 /api/maintenance/${path}`);
  }
  const maintenance = await readFile(new URL("../src/maintenance.mjs", import.meta.url), "utf-8");
  assert.equal(maintenance.includes("CLEANUP_CONFIG_FILE"), false, "旧常量名应已改名");
  // 票 #528：维护配置的读写在 durable 文档；旧文件路径只剩 config-docs 的迁移入口。
  const configDocs = await readFile(new URL("../src/config-docs.mjs", import.meta.url), "utf-8");
  assert.match(configDocs, /MAINTENANCE_CONFIG_FILE/);
});

test("日志清理：按全局天数删除，任务级保留天数优先", async () => {
  const project = "demo";
  const logsRoot = join(root, "workspace", project, ".pi", "schedule-logs");
  const makeLog = async (scheduleId, name, daysAgo) => {
    const dir = join(logsRoot, scheduleId);
    await mkdir(dir, { recursive: true });
    const file = join(dir, name);
    await writeFile(file, "x".repeat(100), "utf8");
    const past = new Date(Date.now() - daysAgo * 86_400_000);
    await utimes(file, past, past);
    return file;
  };
  const oldGlobal = await makeLog("sched-keep7", "20200101-000000.log", 10);
  const newGlobal = await makeLog("sched-keep7", "20200102-000000.log", 1);
  const oldKeep30 = await makeLog("sched-keep30", "20200103-000000.log", 10);
  // 任务级保留 30 天的任务，10 天前的日志不该删（票 #528：种子写进 schedule-stores 文档）
  await writeFamilyDoc(ScheduleStores, project, {
    version: 1,
    schedules: [{ id: "sched-keep30", log: { retentionDays: 30 } }],
    runs: [],
  });

  await saveMaintenanceConfig({ logs: { retentionDays: 7 } });
  const result = await pruneAllLogs({ projects: [project] });
  assert.equal(result.removedFiles, 1, `应只删 1 个全局过期文件，实际 ${result.removedFiles}`);
  const exists = (p) => stat(p).then(() => true).catch(() => false);
  assert.equal(await exists(oldGlobal), false);
  assert.equal(await exists(newGlobal), true);
  assert.equal(await exists(oldKeep30), true, "任务级 30 天保留应生效");
});

test("保留天数为 0 时不删除日志", async () => {
  const project = "demo2";
  const dir = join(root, "workspace", project, ".pi", "schedule-logs", "s1");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "20200101-000000.log");
  await writeFile(file, "x", "utf8");
  const past = new Date(Date.now() - 100 * 86_400_000);
  await utimes(file, past, past);
  await saveMaintenanceConfig({ logs: { retentionDays: 0 } });
  const result = await pruneAllLogs({ projects: [project] });
  assert.equal(result.removedFiles, 0);
  assert.equal(await stat(file).then(() => true).catch(() => false), true);
});

test("数据库清理：删过期任务及其会话，保留主会话", async () => {
  const dbPath = join(root, "data", "session.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE tasks (id INTEGER PRIMARY KEY, conversation_id INTEGER, kind TEXT, status TEXT, abort_requested INTEGER, background INTEGER, record TEXT);
    CREATE TABLE conversations (id INTEGER PRIMARY KEY, owner_conversation_id INTEGER, owner_task_id INTEGER, record TEXT);
    CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER, head INTEGER, commit_seq INTEGER, record TEXT);
    CREATE TABLE submissions (id INTEGER PRIMARY KEY, conversation_id INTEGER, request_id TEXT, status TEXT, record TEXT);
    CREATE TABLE documents (id INTEGER PRIMARY KEY, kind TEXT, family INTEGER, key_value TEXT, scope_kind TEXT, owner_id INTEGER, created_at INTEGER, retired_at INTEGER, record TEXT);
    CREATE TABLE document_revisions (document_id INTEGER, seq INTEGER, kind TEXT, version INTEGER, content TEXT);
  `);
  const oldEndedAt = Date.now() - 100 * 86_400_000;
  const nowEndedAt = Date.now() - 1000;
  const record = (extra) => JSON.stringify({ kind: "pibox.schedule.command", version: 1, background: true, abortRequested: false, ...extra });
  // 主会话（owner_task_id 为 NULL，必须保留）
  db.exec("INSERT INTO conversations (id, owner_conversation_id, owner_task_id, record) VALUES (2, NULL, NULL, '{}')");
  // 过期任务 + 它拥有的会话
  db.prepare("INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record) VALUES (?,?,?,?,0,1,?)").run(
    10, 2, "pibox.schedule.command", "terminal", record({ id: 10, endedAt: oldEndedAt }),
  );
  db.exec("INSERT INTO conversations (id, owner_conversation_id, owner_task_id, record) VALUES (20, 2, 10, '{}')");
  db.exec("INSERT INTO entries (id, conversation_id, commit_seq, record) VALUES (100, 20, 1, '{}'), (101, 20, 2, '{}')");
  db.exec("INSERT INTO entries (id, conversation_id, commit_seq, record) VALUES (200, 2, 3, '{}')");
  db.exec("INSERT INTO submissions (id, conversation_id, status, record) VALUES (300, 20, 'done', '{}')");
  db.exec("INSERT INTO documents (id, kind, family, scope_kind, owner_id, created_at, record) VALUES (400, 'pibox.conversation-meta', 0, 'conversation', 20, 1, '{}')");
  db.exec("INSERT INTO documents (id, kind, family, scope_kind, owner_id, created_at, record) VALUES (401, 'pibox.subagents', 0, 'conversation', 2, 1, '{}')");
  db.exec("INSERT INTO document_revisions (document_id, seq, kind, version, content) VALUES (400, 1, 'base', 1, '{}'), (401, 1, 'base', 1, '{}')");
  // 新任务（未过期，必须保留）
  db.prepare("INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record) VALUES (?,?,?,?,0,1,?)").run(
    11, 2, "pibox.schedule.command", "terminal", record({ id: 11, endedAt: nowEndedAt }),
  );
  db.close();

  const result = await cleanDatabase({ retentionDays: 30, vacuum: false });
  assert.equal(result.tasks, 1, `应删 1 个过期任务，实际 ${result.tasks}`);
  assert.equal(result.conversations, 1);
  assert.equal(result.entries, 2);
  assert.equal(result.submissions, 1);
  assert.equal(result.documents, 1);

  const check = new DatabaseSync(dbPath, { readOnly: true });
  const count = (table, where = "") => check.prepare(`SELECT count(*) AS c FROM ${table} ${where}`).get().c;
  assert.equal(count("tasks"), 1, "未过期任务应保留");
  assert.equal(count("conversations"), 1, "主会话应保留");
  assert.equal(count("entries"), 1, "主会话的条目应保留");
  assert.equal(count("documents"), 1, "主会话文档应保留");
  assert.equal(count("document_revisions"), 1);
  check.close();
});
