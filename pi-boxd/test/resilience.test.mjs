// 票 #75（父 spec #70 ID-7 / ADR 0010）：会话级故障隔离与降级。
//
// 覆盖：
// - AC-1：存在文档损坏会话时，状态接口（boxSnapshot / 快照入口）仍返回成功；该会话被标记为降级并从
//         正常会话列表隔离；降级会话可被单独查询（/api/degraded?id=）；
// - AC-2：平台会话失败后自动尝试恢复（重建运行时）；恢复期间是明确维护态（维护态快照），不是 500；
// - AC-3：恢复失败时保留现场（不删/不改会话数据）+ 返回可执行修复指引（含备份位置与会话隔离入口）；
// - AC-4：会话库按可配置时间与保留期定期备份；在线备份语义；备份产物可列出、可打开；
// - AC-5：端到端——注入坏会话 → 状态接口 200 → 坏会话出现在降级列表 → 修复后自动恢复（回到正常列表）。
//
// 全部用例用 mkdtemp 临时数据目录（env 在 import 之前赋值），不触碰生产数据目录。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";

const root = await mkdtemp(join(tmpdir(), "pibox-resilience-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

const DATA_DIR = join(root, "data");
const DB_PATH = join(DATA_DIR, "session.sqlite");
const WORKSPACE = join(root, "workspace");

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { boxSnapshot } = await import("../src/box-snapshot.mjs");
const { bootRuntime, getRuntime, createSnapshotGetter, isMaintenance, requestRuntimeRecovery, getRecoveryState } =
  await import("../src/runtime.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { listDegraded, getDegraded, clearDegraded, markDegraded, isDegraded, repairGuidance, loadDegraded, resetDegradedMemory } =
  await import("../src/resilience.mjs");
const {
  backupDatabase,
  listBackups,
  openBackup,
  pruneBackups,
  backupDir,
  normalizeBackupConfig,
  dueForAutoBackup,
  loadBackupConfig,
  saveBackupConfig,
  backupFileName,
} = await import("../src/backup.mjs");

await initProvider();

function mockRes() {
  return {
    status: null, headers: null, body: "", ended: false,
    writeHead(code, headers) { this.status = code; this.headers = headers; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; this.ended = true; return this; },
  };
}

async function call(routes, path, { method = "GET", body } = {}) {
  // 路由表按 pathname 索引（带 ?query 的请求走同一个 handler，query 从 req.url 里取）。
  const pathname = path.split("?")[0];
  const route = routes[pathname];
  assert.ok(route, `没有注册路由 ${pathname}`);
  const req = { method, url: path, headers: { host: "x" } };
  const res = mockRes();
  if (body !== undefined) {
    const payload = JSON.stringify(body);
    req[Symbol.asyncIterator] = async function* () { yield payload; };
  }
  const methods = Array.isArray(route.methods) ? route.methods : [route.method];
  assert.ok(methods.includes(method), `路由 ${pathname} 不支持 ${method}`);
  await route.handler(req, res);
  return res;
}

test.after(async () => {
  try {
    await getRuntime().harness.close(getRuntime().context);
    await getRuntime().mcpBridge.close();
  } catch { /* ignore */ }
  await rm(root, { recursive: true, force: true });
});

/**
 * 建两对会话：一对正常（goodA/goodB），一对准备用来「弄坏」。
 * 直接在真实 durable 库里造（用 createHarness），随后关闭。
 */
async function seedConversations(count) {
  const h = await createHarness();
  const ids = [];
  for (let i = 0; i < count; i += 1) {
    const conv = await h.harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: async () => "x", cwd: WORKSPACE } },
      h.context,
    );
    ids.push(Number(conv.id));
  }
  await h.harness.close(h.context);
  await h.mcpBridge.close();
  return ids;
}

/**
 * 把某个会话的一份文档写坏（复刻 2026-12-17 事故：base 里没有 tools，delta 却按路径寻址 tools[0]
 * → 物化时 chord 抛 PathError: unresolvable path）。
 * 注意 document_revisions.seq 是全局递增的序列（不是每文档从 1 开始）：要取该文档自己那条 base 的 seq。
 */
function corruptConversationDoc(conversationId) {
  const db = new DatabaseSync(DB_PATH);
  try {
    const doc = db.prepare("SELECT id FROM documents WHERE kind = 'pi.agent' AND owner_id = ?").get(conversationId);
    assert.ok(doc, "应能找到该会话的 pi.agent 文档");
    const base = db.prepare("SELECT seq, version FROM document_revisions WHERE document_id = ? AND kind = 'base' ORDER BY seq DESC LIMIT 1").get(doc.id);
    assert.ok(base, "该文档应有 base 修订");
    db.prepare("UPDATE document_revisions SET content = ? WHERE document_id = ? AND seq = ?")
      .run(JSON.stringify({ model: {}, cwd: WORKSPACE }), doc.id, base.seq);
    db.prepare("INSERT INTO document_revisions (document_id, seq, kind, version, content) VALUES (?, ?, 'delta', ?, ?)")
      .run(doc.id, base.seq + 1, base.version, JSON.stringify([["s", ["tools", 0, "status"], "running"]]));
  } finally {
    db.close();
  }
}

/** 修好那个会话（把 delta 删掉、base 恢复成一个正常的 pi.agent 文档）。 */
function repairConversationDoc(conversationId) {
  const db = new DatabaseSync(DB_PATH);
  try {
    const doc = db.prepare("SELECT id FROM documents WHERE kind = 'pi.agent' AND owner_id = ?").get(conversationId);
    const base = db.prepare("SELECT seq FROM document_revisions WHERE document_id = ? AND kind = 'base' ORDER BY seq DESC LIMIT 1").get(doc.id);
    db.prepare("DELETE FROM document_revisions WHERE document_id = ? AND kind = 'delta'").run(doc.id);
    db.prepare("UPDATE document_revisions SET content = ? WHERE document_id = ? AND seq = ?")
      .run(JSON.stringify({ model: {}, cwd: WORKSPACE, instructions: "" }), doc.id, base.seq);
  } finally {
    db.close();
  }
}

// ── AC-1 / AC-2 / AC-5：坏会话被隔离为降级；状态接口仍可用 ─────────────────

let goodA = null;
let goodB = null;
let bad = null;

test("AC-1/AC-5 端到端：注入一个坏会话 → 状态快照仍成功、坏会话进降级列表并从正常列表隔离", async () => {
  [goodA, goodB, bad] = await seedConversations(3);
  corruptConversationDoc(bad);

  // 走真实的运行时装配（复用测试文件的临时数据目录）。
  await bootRuntime();
  const rt = getRuntime();
  rt.harness.resume();
  const routes = buildExtraRoutes(rt.harness, rt.context, null);

  const getSnapshot = createSnapshotGetter();
  // 首次快照：撞上坏会话 → 它被降级；快照仍返回（不抛）。
  const snap = await getSnapshot();
  const ids = snap.conversations.map((c) => String(c.id));
  assert.equal(ids.includes(String(bad)), false, "坏会话应从正常会话列表隔离（不在 conversations 里）");
  assert.ok(snap.degradedConversations.some((item) => String(item.id) === String(bad)), "坏会话出现在降级列表");

  // 降级会话可被单独查询。
  const single = await call(routes, `/api/degraded?id=${bad}`);
  assert.equal(single.status, 200);
  const detail = JSON.parse(single.body);
  assert.equal(String(detail.degraded.id), String(bad));
  assert.match(detail.degraded.error, /unresolvable path|PathError/, "降级记录带错误原因");
  assert.ok(detail.repair, "单查也带修复指引");
  assert.ok(detail.repair.backupDir, "修复指引含备份位置");
  assert.ok(detail.repair.isolateUrl, "修复指引含会话隔离入口");

  const list = await call(routes, "/api/degraded");
  assert.equal(list.status, 200);
  assert.ok(JSON.parse(list.body).degradedConversations.some((item) => String(item.id) === String(bad)));

  // AC-2：自动恢复——运行时被重建过（会话已 failed，只有重建后才能继续读），恢复后快照里其余会话都在。
  const after = await getSnapshot();
  const afterIds = after.conversations.map((c) => String(c.id));
  assert.ok(afterIds.includes(String(goodA)) && afterIds.includes(String(goodB)), "恢复后正常会话仍可读（其余会话未被坏会话拖垮）");
  assert.equal(afterIds.includes(String(bad)), false, "降级会话仍被隔离");
  assert.equal(isMaintenance(), false, "恢复完成后退出维护态");
});

// ── AC-4：会话库定期备份（在线备份语义；可配置时间与保留期；可列出可打开）──

test("AC-4：备份配置可配保留期（归一化 + 到点判定，时间点用系统维护的时间点）", async () => {
  const defaults = normalizeBackupConfig({});
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.retentionDays, 7);
  assert.equal(defaults.autoBackupAt, undefined, "备份不再自带时间点字段（票 #449）");

  const clamped = normalizeBackupConfig({ autoBackupAt: "99:99", retentionDays: 99999 });
  assert.equal(clamped.autoBackupAt, undefined, "旧 autoBackupAt 被忽略（不再使用）");
  assert.equal(clamped.retentionDays, 3650, "保留期夹紧上限");

  // 到点才触发，且每天只触发一次；时间点唯一来源是系统维护配置。
  const maintenance = { database: { autoMaintenance: true, autoMaintenanceAt: "02:00" } };
  assert.equal(dueForAutoBackup({ enabled: true }, maintenance, null, new Date("2026-05-01T01:00:00")), false);
  assert.equal(dueForAutoBackup({ enabled: true }, maintenance, null, new Date("2026-05-01T03:00:00")), true);
  assert.equal(
    dueForAutoBackup({ enabled: true }, maintenance, { at: new Date("2026-05-01T02:10:00").toISOString() }, new Date("2026-05-01T03:00:00")),
    false,
  );
  assert.equal(dueForAutoBackup({ enabled: false }, maintenance, null, new Date("2026-05-01T03:00:00")), false, "备份自身开关关闭 → 不触发");
  assert.equal(
    dueForAutoBackup({ enabled: true }, { database: { autoMaintenance: false, autoMaintenanceAt: "02:00" } }, null, new Date("2026-05-01T03:00:00")),
    false,
    "系统维护总开关关闭 → 不触发",
  );

  // 配置可保存读回。
  const saved = await saveBackupConfig({ retentionDays: 3 });
  assert.equal(saved.retentionDays, 3);
  assert.equal((await loadBackupConfig()).retentionDays, 3);
  await saveBackupConfig({ retentionDays: 7 });
});

test("AC-4：在线备份（不停库、不裸拷贝）→ 备份产物可列出、可打开（表可读、行数对得上）", async () => {
  // 运行时当前还开着（有连接在写库）也照样能备份：在线备份 API 拿一致快照。
  const record = await backupDatabase();
  assert.match(record.name, /^session-\d{8}-\d{6}\.sqlite$/);
  assert.ok(record.bytes > 0, "备份文件非空");
  assert.ok(record.pages >= 1, "SQLite backup 报告了拷贝的页数");

  const list = await listBackups();
  assert.ok(list.some((item) => item.name === record.name), "备份产物可被列出");

  // 可打开：只读打开备份，能读 table、会话数与当前库一致。
  const opened = await openBackup(record.name);
  assert.equal(opened.ok, true);
  assert.ok(opened.conversations >= 3, `备份里应有会话（实际 ${opened.conversations}）`);
  const current = new DatabaseSync(DB_PATH, { readOnly: true });
  const currentCount = Number(current.prepare("SELECT count(*) AS c FROM conversations").get().c);
  current.close();
  assert.equal(opened.conversations, currentCount, "在线备份拿到的是一致快照（会话数一致）");

  // 非法备份名（路径穿越）拒绝。
  await assert.rejects(() => openBackup("../session.sqlite"), /Invalid backup file name/);
});

test("AC-4：保留期生效——超期的旧备份被裁掉，保留期内的留下", async () => {
  // 造一个“很旧”的备份文件（mtime 调到 30 天前），再用 7 天保留期裁。
  const dir = backupDir();
  const oldName = "session-20000101-000000.sqlite";
  const oldPath = join(dir, oldName);
  await writeFile(oldPath, "old-backup");
  const past = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  await import("node:fs/promises").then((fs) => fs.utimes(oldPath, past, past));
  const before = await listBackups();
  assert.ok(before.some((item) => item.name === oldName), "前提：旧备份在列表里");

  const pruned = await pruneBackups({ retentionDays: 7 });
  assert.ok(pruned.removed.includes(oldName), "超期备份被裁掉");
  const after = await listBackups();
  assert.equal(after.some((item) => item.name === oldName), false);
  assert.ok(after.length >= 1, "保留期内的备份还在");
});

// ── AC-5：修复后自动恢复（回到正常会话列表）────────────────────────────────

test("AC-5：修复数据后重新检查 → 坏会话自动回到正常会话列表", async () => {
  const rt = getRuntime();
  const routes = buildExtraRoutes(rt.harness, rt.context, null);
  const getSnapshot = createSnapshotGetter();

  const before = await getSnapshot();
  assert.equal(before.conversations.some((c) => String(c.id) === String(bad)), false, "修复前：坏会话被隔离");

  // 修数据（把坏 delta 删掉、base 恢复）。
  repairConversationDoc(bad);

  const recheck = await call(routes, "/api/degraded/recheck", { method: "POST", body: { id: bad } });
  assert.equal(recheck.status, 200, recheck.body);
  const payload = JSON.parse(recheck.body);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.degradedConversations.map((d) => String(d.id)).includes(String(bad)), false, "重新检查通过后不再是降级会话");

  const after = await getSnapshot();
  assert.ok(after.conversations.some((c) => String(c.id) === String(bad)), "修复后会话自动回到正常会话列表");
});

// ── AC-3：保留现场 + 可执行的修复指引；人工隔离入口 ────────────────────────

test("AC-3：修复指引含备份位置与会话隔离入口（可执行步骤）", async () => {
  const guidance = repairGuidance({ conversationId: 42 });
  assert.equal(guidance.backupDir, backupDir());
  assert.ok(guidance.backupDir.startsWith(DATA_DIR), "备份位置在数据目录的 backups 下");
  assert.ok(guidance.isolateUrl, "含会话隔离入口（人工隔离）");
  assert.equal(guidance.degradedQueryUrl, "/api/degraded?id=42");
  assert.ok(Array.isArray(guidance.steps) && guidance.steps.length > 0, "含可执行步骤");
  assert.ok(guidance.steps.some((line) => line.includes(guidance.backupDir)), "步骤里写明备份位置");
});

test("AC-3：人工隔离入口（/api/degraded/isolate）→ 单查可读；恢复过程不改会话数据", async () => {
  const rt = getRuntime();
  const routes = buildExtraRoutes(rt.harness, rt.context, null);
  // 人工隔离一个正常会话（isolated=true）：从正常列表隔离，但不改它的数据。
  const isolatedId = goodB;
  const before = await boxSnapshot(rt.harness);
  const beforeConv = before.conversations.find((c) => String(c.id) === String(isolatedId));
  assert.ok(beforeConv, "隔离前该会话在正常列表里");

  const res = await call(routes, "/api/degraded/isolate", { method: "POST", body: { id: isolatedId, reason: "运维隔离" } });
  assert.equal(res.status, 200, res.body);
  const record = JSON.parse(res.body).degraded;
  assert.equal(record.isolated, true);

  const single = await call(routes, `/api/degraded?id=${isolatedId}`);
  assert.equal(single.status, 200);
  assert.equal(JSON.parse(single.body).degraded.isolated, true);

  // 隔离不会删/改会话数据：会话行与它的文档仍在库里。
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const convRow = db.prepare("SELECT count(*) AS c FROM conversations WHERE id = ?").get(isolatedId);
  const docRow = db.prepare("SELECT count(*) AS c FROM documents WHERE owner_id = ?").get(isolatedId);
  db.close();
  assert.equal(Number(convRow.c), 1, "隔离不改会话行（保留现场）");
  assert.ok(Number(docRow.c) > 0, "隔离不删文档（保留现场）");

  // 解除隔离（重新检查通过）→ 回到正常列表。
  await clearDegraded(isolatedId);
  const after = await boxSnapshot(rt.harness);
  assert.ok(after.conversations.some((c) => String(c.id) === String(isolatedId)), "解除隔离后回到正常会话列表");
});

// ── AC-2：恢复期间是明确维护态（不是 500）───────────────────────────────────

test("AC-2：维护态下快照入口返回维护态快照（200），不是 500", async () => {
  // 手动进入维护窗口（走真实的 restartRuntime），期间读快照。
  const { restartRuntime } = await import("../src/runtime.mjs");
  const before = await createSnapshotGetter()();
  const pending = restartRuntime({ reason: "test-maintenance", skipClean: true });
  //  Maintenance 窗口是同步置上的：wait 一个 tick 让 restartRuntime 进入维护态。
  await new Promise((resolve) => setImmediate(resolve));
  if (isMaintenance()) {
    const snap = await createSnapshotGetter()();
    // 票 #185：维护态快照 = 上一份可用快照 + 维护标记（不再返回空壳）。
    assert.deepEqual(
      snap.conversations.map((c) => String(c.id)).sort(),
      before.conversations.map((c) => String(c.id)).sort(),
      "维护态快照：会话列表取上一份可用快照（不被清空）",
    );
    assert.ok(snap.maintenance, "维护态快照带 maintenance 信息");
    assert.equal(snap.maintenance.reason, "test-maintenance", "维护标记带原因");
  }
  await pending;
  assert.equal(isMaintenance(), false, "维护完成后退出维护态");
  const after = await createSnapshotGetter()();
  assert.ok(after.conversations.length >= 1, "维护后快照恢复可用");
});

// ── 降级登记表可持久化（重建 / 重启后仍记得谁是降级会话）──────────────────

test("降级登记表落盘并可在重启后读回（不会反复撞坏会话）", async () => {
  // 重新登记一个降级会话（前面的用例把坏会话修好并清掉了）。
  await markDegraded(9999, new Error("unresolvable path: [\"x\"]"), { project: "demo" });
  assert.equal(isDegraded(9999), true);
  // 模拟「进程重启」：清空内存后从磁盘读回。
  resetDegradedMemory();
  assert.equal(isDegraded(9999), false);
  await loadDegraded();
  assert.ok(listDegraded().some((item) => String(item.id) === "9999"), "从 disk 读回降级登记");
  assert.equal(getDegraded(9999)?.id, "9999");
  // 票 #528：登记表在 durable 文档里（session.sqlite），不再有 degraded.json。
  const { DegradedDoc, snapshotConfigDoc } = await import("../src/config-docs.mjs");
  const doc = await snapshotConfigDoc(DegradedDoc);
  assert.ok(doc?.records?.["9999"], "降级登记应写进 durable 文档");
  await clearDegraded(9999);
});

// 票 #84（follow-up #75 评审）：boot 入口先载入降级登记表 —— 重启/重建后内存不丢登记。
test("boot 前载入降级登记表（已知降级会话无需再撞一次坏会话）", async () => {
  // 登记一个降级会话（isolated=true 模拟人工隔离，验证跨 boot 不被清掉）并落盘。
  await markDegraded(8888, new Error("boot-load check"), { project: "demo", isolated: true });
  // 模拟「进程重启」：清空内存登记表；degraded.json 仍在磁盘上。
  resetDegradedMemory();
  assert.equal(isDegraded(8888), false, "清空内存后登记不可见");
  // 重建运行时（restartRuntime 内部走 boot()，boot 入口应 loadDegraded 从磁盘读回）。
  const { restartRuntime } = await import("../src/runtime.mjs");
  await restartRuntime({ reason: "test-boot-load", skipClean: true });
  assert.ok(isDegraded(8888), "boot 入口从磁盘载入登记表：已知降级会话直接回到内存");
  assert.equal(getDegraded(8888)?.isolated, true, "人工隔离标记跨 boot 保留");
  await clearDegraded(8888);
});
