// 票 #186（父 spec #182）：空闲维护窗口物理销毁待销毁会话并摘账，
// 清理类动作不再连带中止平台上正在跑的任务。
//
// 覆盖：
// - AC-1：空闲窗口执行物理销毁（会话自身 entries / submissions / documents 含
//   revisions / 属主 tasks 删除），成功后摘账；
// - AC-2：幂等（重复执行不报错、不重复删除）；清理失败的记录保留在账本里等下次重试；
// - AC-3：有运行中任务时销毁窗口不执行（等下一次机会），且不中止那些任务；
// - AC-5：销毁窗口（reason "project-destroy"）不触发全局保留期清理与 VACUUM
//   （对照：reason "manual" 会执行 cleanDatabase，result 非空）；
// - AC-6：项目删除仍按账本列出的全量会话删净（含属主任务兄弟会话级联），级联范围不受收窄影响。
//
// 端到端：真实 Harness（bootRuntime 装配）+ 临时工作区/数据目录 + SQLite 直连断言。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";

const root = await mkdtemp(join(tmpdir(), "pibox-pending-destroy-window-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
process.env.PI_BOX_FAUX_TOKENS_PER_SEC = "1000000";
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await mkdir(join(root, "data"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

const DATA_DIR = join(root, "data");
const WORKSPACE = join(root, "workspace");
const PROJECT = "destroy-window-src";
await mkdir(join(WORKSPACE, PROJECT), { recursive: true });

// 隔离断言——临时根与数据目录都在系统临时目录内，绝不触碰生产数据目录。
assert.ok(root.startsWith(tmpdir()), "临时根目录应在系统 tmpdir 下");
assert.ok(!DATA_DIR.includes("/home/agent/.pi-boxd"), "绝不能指向生产数据目录");

const { initProvider, getFaux } = await import("../src/model.mjs");
const { saveAssistantFile } = await import("../src/agents.mjs");
const { createRoleConversation } = await import("../src/harness.mjs");
const { boxSnapshot } = await import("../src/box-snapshot.mjs");
const { bootRuntime, getRuntime, restartRuntime, startMaintenanceScheduler } = await import("../src/runtime.mjs");
const { loadPendingDestroy, markConversationDestroyed, markProjectDestroyed, cleanDestroyedProjects, savePendingDestroy } = await import("../src/project-destroy.mjs");
const { saveMaintenanceConfig } = await import("../src/maintenance.mjs");
const { defineTask } = await import("@earendil-works/pi-durable");
const { fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");

await initProvider();

// 票 #261：定义存储在数据库（#156）——先起 runtime 绑定 agent-def-store，再写助理种子；
// 与 schedule-delete-linkage.test.mjs 的修复模式一致。
const rt = await bootRuntime();
let harness = rt.harness;
let context = rt.context;
await saveAssistantFile(PROJECT, { tools: ["read"], mcps: [], agents: [], instructions: "助理PROMPT" });
// 票 #261：#286 后主会话按需新建、启动不再补建 → 显式创建项目主会话作为种子。
const { createProjectConversation } = await import("../src/project-conversation.mjs");
await createProjectConversation(harness, PROJECT, context);
harness.resume();

/** 一个永不结束的任务夹具：未注册到 registry，调度器无法接管 → 一直停在 pending（活任务）。 */
const BlockingTask = defineTask({
  name: "test.blocking",
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    wait: async () => {
      await new Promise(() => {});
    },
  },
});

function openDb(readOnly = false) {
  return new DatabaseSync(join(DATA_DIR, "session.sqlite"), readOnly ? { readOnly: true } : {});
}

function countRows(ids, table, column = "id") {
  const db = openDb(true);
  try {
    const clause = ids.map(() => "?").join(",");
    return Number(db.prepare(`SELECT count(*) AS c FROM ${table} WHERE ${column} IN (${clause})`).get(...ids).c);
  } finally {
    db.close();
  }
}

function conversationExists(id) {
  return countRows([id], "conversations") > 0;
}

async function liveTaskIds() {
  const inspection = await getRuntime().harness.inspect(getRuntime().context);
  return (inspection?.tasks ?? []).map((item) => Number(item?.record?.id ?? item?.id));
}

/** 维护窗口会重建运行时：每次用之前先取当前实例，避免拿到已关闭的旧 Harness。 */
function live() {
  const rt = getRuntime();
  harness = rt.harness;
  context = rt.context;
  return rt;
}

let mainId = null;
let roleAId = null; // 会话级销毁目标（AC-1/2/5）
let roleBId = null; // AC-3 的第二个销毁目标（忙时不得销毁）
let roleCId = null; // AC-6 项目记录目标
let roleDId = null; // AC-6 的兄弟会话（项目记录级联对象）

test.after(async () => {
  try {
    await getRuntime().harness.close(getRuntime().context);
    await getRuntime().mcpBridge.close();
  } catch { /* 清理失败不影响测试结论 */ }
  await rm(root, { recursive: true, force: true });
});

// ── 种子：主会话 + A（销毁目标，含历史与属主任务）+ B（A 的兄弟）+ C/D（AC-6 用） ──
test("种子：主会话、A/B/C/D 角色会话与 A 的属主任务已就绪", async () => {
  const snap = await boxSnapshot(harness);
  const convs = snap.conversations.filter((c) => c.project === PROJECT);
  mainId = Number(convs.find((c) => !c.owner).id);

  roleAId = Number(await createRoleConversation(harness, PROJECT, "assistant"));
  roleBId = Number(await createRoleConversation(harness, PROJECT, "assistant"));
  roleCId = Number(await createRoleConversation(harness, PROJECT, "assistant"));
  roleDId = Number(await createRoleConversation(harness, PROJECT, "assistant"));
  assert.ok(roleAId > 0 && roleBId > 0 && roleCId > 0 && roleDId > 0);

  // B 指到 A 的属主任务上：AC-6 项目记录级联 / 会话级零连带的观察对象。
  const db = openDb();
  try {
    const anchorA = Number(db.prepare("SELECT owner_task_id AS id FROM conversations WHERE id = ?").get(roleAId).id);
    db.prepare("UPDATE conversations SET owner_task_id = ? WHERE id = ?").run(anchorA, roleBId);
    const anchorC = Number(db.prepare("SELECT owner_task_id AS id FROM conversations WHERE id = ?").get(roleCId).id);
    db.prepare("UPDATE conversations SET owner_task_id = ? WHERE id = ?").run(anchorC, roleDId);
  } finally {
    db.close();
  }

  // A 制造历史条目（entries / submissions）。
  getFaux().appendResponses([() => fauxAssistantMessage("A 的回答")]);
  const handle = await harness.conversation(roleAId, context);
  const submission = await handle.submit({ type: "input", content: "A 的问题" }, context);
  assert.equal((await submission.wait(context)).status, "done");

  // A 挂一个属主任务（conversation 归属）：AC-1「属主 tasks 被删除」的观察对象。
  await harness.commit((tx) => tx.createTask(BlockingTask, {}, {
    ownership: { kind: "conversation" },
    conversationId: roleAId,
    background: true,
  }), context);

  assert.ok(countRows([roleAId], "entries", "conversation_id") >= 1, "A 应有历史条目");
  assert.ok(countRows([roleAId], "tasks", "conversation_id") >= 1, "A 应有属主任务");
  assert.ok(countRows([roleAId], "documents", "owner_id") >= 1, "A 应有元数据文档");
});

// ── AC-1/AC-2/AC-5：空闲销毁窗口执行物理销毁 + 摘账 + 幂等 + 不碰保留期清理 ──
test("AC-1/AC-5 空闲窗口物理销毁 A：自身数据归零、账本摘除；不触发保留期清理/VACUUM", async () => {
  await markConversationDestroyed({ conversationId: roleAId });
  assert.equal((await loadPendingDestroy()).length, 1, "前置：账本应有 1 条记录");

  const outcome = await restartRuntime({ reason: "project-destroy" });

  // AC-5：销毁窗口不执行 cleanDatabase（result 为 null；那是每日清理的职责）。
  assert.equal(outcome.result, null, "销毁窗口不得触发全局保留期清理与 VACUUM");
  assert.equal(outcome.destroyedProjects?.error ?? null, null, "离线清理不应报错");

  // AC-1：A 的 conversations / entries / submissions / documents（含 revisions）/ 属主 tasks 全删。
  assert.equal(conversationExists(roleAId), false, "A 应已被物理销毁");
  assert.equal(countRows([roleAId], "entries", "conversation_id"), 0);
  assert.equal(countRows([roleAId], "submissions", "conversation_id"), 0);
  assert.equal(countRows([roleAId], "documents", "owner_id"), 0);
  assert.equal(countRows([roleAId], "tasks", "conversation_id"), 0, "A 的属主任务应一并删除");

  // AC-1：摘账——账本里不再有它。
  const ledger = await loadPendingDestroy();
  assert.equal(ledger.filter((r) => r.kind === "conversation" && Number(r.conversationId) === roleAId).length, 0, "A 的记录应已摘账");

  // 零连带边界：B（兄弟）与主会话不受影响。
  assert.equal(conversationExists(roleBId), true, "兄弟 B 不应被连带删除");
  assert.equal(conversationExists(mainId), true, "主会话不应被连带删除");
});

test("AC-5 对照：非销毁窗口（reason=manual）仍执行保留期清理（result 非空）", async () => {
  const outcome = await restartRuntime({ reason: "manual" });
  assert.ok(outcome.result !== null, "manual 窗口应执行 cleanDatabase（对照组）");
});

test("AC-2 幂等：账本清空后重复执行销毁窗口不报错、不重复删除", async () => {
  const outcome = await restartRuntime({ reason: "project-destroy" });
  assert.equal(outcome.destroyedProjects?.error ?? null, null, "重复执行不应报错");
  assert.equal(await conversationExists(mainId), true);
  assert.equal(await conversationExists(roleBId), true);
});

// ── AC-2 后半：清理失败的记录保留在账本里，等下一次窗口重试 ──────────────
test("AC-2 清理失败的记录保留在账本里（等下一次窗口重试）", async () => {
  // 用不存在的会话 id 记账 + 另开连接持写锁 → 清理时 DELETE 拿不到写锁而失败
  //（busy_timeout 8s），验证失败记录保留、释放后重试成功摘账。
  const FAKE_ID = 987654;
  await markConversationDestroyed({ conversationId: FAKE_ID });
  const blocker = openDb();
  blocker.exec("BEGIN IMMEDIATE");
  try {
    // 票 #528：账本由调用方读出传入、清理后回写（runtime.restartRuntime 同款流程）。
    // 库被外部连接锁住时 SQL 清理失败——失败记录进 failedRecords 等下一次重试；
    // 回写不在锁定期做（锁释放、重试成功后才回写，等价旧「失败记录保留在账本」）。
    const outcome = await cleanDestroyedProjects(await loadPendingDestroy());
    assert.ok(outcome.error, "清理失败应被记录");
    assert.ok(
      outcome.failedRecords.some((r) => Number(r.conversationId) === FAKE_ID),
      "失败记录应进 failedRecords 等下一次重试",
    );
  } finally {
    blocker.exec("ROLLBACK");
    blocker.close();
  }

  // 锁释放后重试 → 成功摘账。
  const retry = await cleanDestroyedProjects(await loadPendingDestroy());
  assert.equal(retry.error ?? null, null, "释放后重试应成功");
  await savePendingDestroy(retry.failedRecords);
  const after = await loadPendingDestroy();
  assert.equal(after.filter((r) => Number(r.conversationId) === FAKE_ID).length, 0, "重试成功后应摘账");
});

// ── AC-3：有运行中任务时销毁窗口不执行，且不中止那些任务 ─────────────────
test("AC-3 平台忙时调度器不触发销毁：B 不被删、账本不动、活任务不被中止", async () => {
  live();
  await markConversationDestroyed({ conversationId: roleBId });
  // 给主会话挂一个永不结束的活任务 → 平台忙。
  await harness.commit((tx) => tx.createTask(BlockingTask, {}, {
    ownership: { kind: "conversation" },
    conversationId: mainId,
    background: true,
  }), context);
  const liveBefore = await liveTaskIds();
  assert.ok(liveBefore.length >= 1, "前置：平台应有活任务");

  // 票 #447：调度器改为「每天到点一次」才触发物理销毁 —— 把 autoMaintenanceAt 设为 00:00
  // 且 lastRuns 置空，保证任意时刻都「到点且未跑过」（判定本身见 maintenance.test.mjs）。
  await saveMaintenanceConfig({ database: { autoMaintenanceAt: "00:00" }, lastRuns: { pendingDestroy: null, database: null } });
  const scheduler = startMaintenanceScheduler({ intervalMs: 3_600_000 });
  try {
    await scheduler.tick();
  } finally {
    scheduler.close();
  }

  // 忙时不执行物理销毁。
  assert.equal(conversationExists(roleBId), true, "忙时不得销毁 B");
  const ledger = await loadPendingDestroy();
  assert.equal(ledger.filter((r) => r.kind === "conversation" && Number(r.conversationId) === roleBId).length, 1, "忙时不得摘账");
  // 不中止那些任务。
  const liveAfter = await liveTaskIds();
  assert.deepEqual(liveAfter, liveBefore, "运行中任务不得被中止");
});

// ── 票 #447 AC-2/AC-6：待销毁不再「记账即空闲就销毁」，未到点不动 ──────────
test("票 #447 待销毁不再立即执行：有记录但未到点 → 调度器不触发销毁", async () => {
  live();
  // autoMaintenanceAt=00:00 + lastRuns.pendingDestroy 刚刚跑过 → 今天不再到点。
  // 同时把 database 的 lastRuns 也置为「今天跑过」，聚焦验证待销毁路径本身。
  const justNow = new Date().toISOString();
  await saveMaintenanceConfig({ database: { autoMaintenanceAt: "00:00" }, lastRuns: { pendingDestroy: { at: justNow }, database: { at: justNow } } });

  const scheduler = startMaintenanceScheduler({ intervalMs: 3_600_000 });
  try {
    await scheduler.tick();
  } finally {
    scheduler.close();
  }

  // 未到点：B 仍在账本里、未被物理销毁（记账即隐藏的用户侧语义由记账路径保证，不在本用例）。
  assert.equal(conversationExists(roleBId), true, "未到点不得物理销毁 B");
  const ledgerAfter = await loadPendingDestroy();
  assert.equal(ledgerAfter.filter((r) => r.kind === "conversation" && Number(r.conversationId) === roleBId).length, 1, "未到点不得摘账");
});

// ── AC-6：项目删除仍按账本全量删净（含属主任务兄弟会话级联），范围不受收窄影响 ──
test("AC-6 项目记录删除：C/D 与属主任务全删，主会话不受影响，级联范围不收窄", async () => {
  // 先把账本里 B 的会话记录清掉（重置文档，聚焦项目记录语义）。
  await savePendingDestroy([]);

  const dbBefore = openDb(true);
  const anchorC = Number(dbBefore.prepare("SELECT owner_task_id AS id FROM conversations WHERE id = ?").get(roleCId).id);
  dbBefore.close();
  assert.ok(anchorC > 0, "C 应有属主任务");

  await markProjectDestroyed({ project: PROJECT, conversationIds: [roleCId] });
  const outcome = await restartRuntime({ reason: "project-destroy" });
  assert.equal(outcome.destroyedProjects?.error ?? null, null);
  assert.equal(outcome.result, null, "项目销毁窗口同样不触发保留期清理");

  // 账本列出的 C 删净；级联：同属主任务的兄弟 D 与其属主任务一并删除（既有语义不变）。
  assert.equal(conversationExists(roleCId), false, "C 应被删除");
  assert.equal(conversationExists(roleDId), false, "兄弟 D 应被级联删除（项目删除语义不收窄）");
  assert.equal(countRows([anchorC], "tasks"), 0, "C 的属主任务应一并删除");

  // 项目主会话不在账本里 → 不受影响。
  assert.equal(conversationExists(mainId), true, "主会话不应被删");
  assert.equal((await loadPendingDestroy()).length, 0, "账本应已清空");
});

// ── 收尾：空闲后调度器照常把 B 销毁掉（AC-3 的「等下一次机会」正向面） ──────
test("AC-3 空闲且到点后下一次窗口补销毁 B（等下一次机会的正向面，票 #447）", async () => {
  // 把残留的活任务置 terminal（与调度器同一记账路径；若无则已天然空闲）→ 平台空闲。
  const live = getRuntime();
  const inspection0 = await live.harness.inspect(live.context);
  for (const item of inspection0.tasks) {
    const record = item.record;
    await live.harness.commit(
      (tx) => tx.setTask({ ...record, state: { status: "terminal", outcome: { test: "finished" } } }),
      live.context,
    );
  }
  assert.equal((await liveTaskIds()).length, 0, "前置：平台应已空闲");
  // 上个用例重置过账本：重新把 B 记入待销毁，验证空闲窗口补销毁。
  await markConversationDestroyed({ conversationId: roleBId });
  // 票 #447：把 pendingDestroy 的 lastRuns 置空（今天没跑过）→ 空闲且到点即触发。
  await saveMaintenanceConfig({ database: { autoMaintenanceAt: "00:00" }, lastRuns: { pendingDestroy: null } });

  const scheduler = startMaintenanceScheduler({ intervalMs: 3_600_000 });
  try {
    await scheduler.tick();
  } finally {
    scheduler.close();
  }

  assert.equal(conversationExists(roleBId), false, "空闲且到点后 B 应被销毁");
  const ledger = await loadPendingDestroy();
  assert.equal(ledger.filter((r) => Number(r.conversationId) === roleBId).length, 0, "B 应已摘账");
});