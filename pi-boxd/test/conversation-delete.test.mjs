// 单会话删除「在线记账 + 立刻隐藏」（ADR 0016 / 票 #184，修订票 #122 的执行通道）端到端：
// 真实 Harness（bootRuntime 装配）+ 临时工作区/数据目录 + SQLite 直连断言。
// 覆盖 AC-1（删除不重启平台、不中止其它会话任务）、AC-2（不触发保留期清理/VACUUM，其它会话数据不变）、
// AC-3（删除后立刻从快照消失、详情接口 404、无恢复入口）、AC-4（先记账后隐藏：记账失败删除失败、会话保持可见）、
// AC-5（账本持久化/幂等/可追溯 + 测试 seam）、AC-6（零连带：不删兄弟会话；空闲窗口物理销毁自身数据并摘账）、
// AC-7（目标会话忙碌 409，不自动 abort；不检查其它会话忙碌）、AC-9（成功响应回传会话 id 与记账时间）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";

const root = await mkdtemp(join(tmpdir(), "pibox-conversation-delete-"));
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
const PROJECT = "conv-del-src";
await mkdir(join(WORKSPACE, PROJECT), { recursive: true });

// 隔离断言——临时根与数据目录都在系统临时目录内，绝不触碰生产数据目录。
assert.ok(root.startsWith(tmpdir()), "临时根目录应在系统 tmpdir 下");
assert.ok(DATA_DIR.startsWith(root), "DATA_DIR 必须在本次临时根目录内");
assert.ok(!DATA_DIR.includes("/home/agent/.pi-boxd"), "绝不能指向生产数据目录");

const { initProvider, getFaux } = await import("../src/model.mjs");
const { saveAssistantFile } = await import("../src/agents.mjs");
const { createRoleConversation } = await import("../src/harness.mjs");
const { boxSnapshot } = await import("../src/box-snapshot.mjs");
const { bootRuntime, getRuntime, isMaintenance, restartRuntime } = await import("../src/runtime.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { loadPendingDestroy, isConversationPendingDestroy, markConversationDestroyed } = await import("../src/project-destroy.mjs");
const { defineTask } = await import("@earendil-works/pi-durable");
const { fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");

await initProvider();

// bootRuntime 装配运行时模块状态（restartRuntime 的维护通道依赖它）。
// 票 #156：createHarness 内部绑定定义存储层，种子写入必须放在其后。
const rt = await bootRuntime();
let harness = rt.harness;
let context = rt.context;

await saveAssistantFile(PROJECT, { tools: ["read"], mcps: [], agents: [], instructions: "助理PROMPT" });
// 启动对账不再补建缺失的主会话（删了就是没有）：种子阶段显式建一个。
const { createProjectConversation } = await import("../src/project-conversation.mjs");
await createProjectConversation(harness, PROJECT, context);
harness.resume();

let routes = buildExtraRoutes(harness, context, null);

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

function mockRes() {
  return {
    status: null, headers: null, body: "", ended: false,
    writeHead(code, headers) { this.status = code; this.headers = headers; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; this.ended = true; return this; },
  };
}

// 与生产 index.mjs 一致：每次调用按当前运行时重建路由（Harness 可能在维护窗口被重建）。
async function call(path, { method = "GET", body } = {}) {
  const live = getRuntime();
  routes = buildExtraRoutes(live.harness, live.context, null);
  const req = { method, url: path, headers: { host: "x" } };
  const res = mockRes();
  if (body !== undefined) {
    const payload = JSON.stringify(body);
    req[Symbol.asyncIterator] = async function* () { yield payload; };
  }
  // extraRoutes 是精确路径匹配：按 pathname 查 handler（query 由 handler 自取）。
  const route = routes[path.split("?")[0]];
  assert.ok(route, `路由不存在：${path}`);
  await route.handler(req, res);
  return res;
}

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

function countWhere(sql, ...params) {
  const db = openDb(true);
  try {
    return Number(db.prepare(sql).get(...params).c);
  } finally {
    db.close();
  }
}

function conversationExists(id) {
  return countWhere("SELECT count(*) AS c FROM conversations WHERE id = ?", id) > 0;
}

async function liveTaskIds() {
  const inspection = await getRuntime().harness.inspect(getRuntime().context);
  return (inspection?.tasks ?? []).map((item) => Number(item?.record?.id ?? item?.id));
}

let mainId = null;
let roleAId = null; // 删除目标
let roleBId = null; // 同属主任务的兄弟会话（AC-6 零连带的观察对象）
let sharedAnchorTaskId = null;

test.after(async () => {
  try {
    await getRuntime().harness.close(getRuntime().context);
    await getRuntime().mcpBridge.close();
  } catch { /* 清理失败不影响测试结论 */ }
  await rm(root, { recursive: true, force: true });
});

// ── 种子数据：主会话（含历史 + 活任务）+ 两条共享属主任务的角色会话 ──────────
test("种子：主会话（含历史）与兄弟角色会话 A/B 已创建，A/B 共享同一属主任务", async () => {
  const snap = await boxSnapshot(harness);
  const convs = snap.conversations.filter((c) => c.project === PROJECT);
  const main = convs.find((c) => !c.owner);
  assert.ok(main, "应有项目主会话");
  mainId = Number(main.id);

  getFaux().appendResponses([
    () => fauxAssistantMessage("种子回答一"),
    () => fauxAssistantMessage("种子回答二"),
  ]);
  const handle = await harness.conversation(mainId, context);
  for (const text of ["种子问题一", "种子问题二"]) {
    const submission = await handle.submit({ type: "input", content: text }, context);
    assert.equal((await submission.wait(context)).status, "done");
  }

  roleAId = Number(await createRoleConversation(harness, PROJECT, "assistant"));
  roleBId = Number(await createRoleConversation(harness, PROJECT, "assistant"));
  assert.ok(roleAId > 0 && roleBId > 0);

  // 造「同属主任务下的兄弟会话」前置：把 B 的 owner_task_id 指到 A 的属主任务上。
  const db = openDb();
  try {
    sharedAnchorTaskId = Number(db.prepare("SELECT owner_task_id AS id FROM conversations WHERE id = ?").get(roleAId).id);
    db.prepare("UPDATE conversations SET owner_task_id = ? WHERE id = ?").run(sharedAnchorTaskId, roleBId);
  } finally {
    db.close();
  }
  assert.ok(sharedAnchorTaskId > 0, "角色会话应有属主任务");
  assert.equal(countRows([roleAId, roleBId], "conversations"), 2, "A/B 应都在库中");

  // AC-7 观察对象：给主会话挂一个永不结束的活任务（后续验证删除不中止它）。
  await harness.commit((tx) => tx.createTask(BlockingTask, {}, {
    ownership: { kind: "conversation" },
    conversationId: mainId,
    background: true,
  }), context);
  assert.ok((await liveTaskIds()).length >= 1, "应存在活任务");
});

// ── AC-2/参数：校验 400、不存在 404，数据与账本不动 ────────────────────────
test("参数校验：非法 conversationId → 400；库中不存在 → 404；数据与账本不动", async () => {
  const badBodies = [
    {}, { conversationId: null }, { conversationId: 0 }, { conversationId: -5 },
    { conversationId: 1.5 }, { conversationId: "abc" }, { conversationId: "" },
    { conversationId: "0" }, { conversationId: "-3" }, { conversationId: true },
    { conversationId: [] }, { conversationId: {} },
  ];
  for (const body of badBodies) {
    const res = await call("/api/conversation/delete", { method: "POST", body });
    assert.equal(res.status, 400, `入参 ${JSON.stringify(body)} 应被拒绝`);
    assert.match(JSON.parse(res.body).error, /positive integer/);
  }
  const missing = await call("/api/conversation/delete", { method: "POST", body: { conversationId: 999999 } });
  assert.equal(missing.status, 404);
  assert.match(JSON.parse(missing.body).error, /not found/);

  assert.equal(countRows([mainId, roleAId, roleBId], "conversations"), 3, "被拒绝的请求不应删除任何数据");
  assert.deepEqual(await loadPendingDestroy(), [], "被拒绝的请求不应记账");
});

// ── AC-7：目标会话忙碌 → 409（不自动 abort），不检查其它会话 ───────────────
test("AC-7 目标会话自身有未结束任务 → 409，不自动 abort、不进维护窗口、数据不动", async () => {
  const entriesBefore = countRows([mainId], "entries", "conversation_id");
  const liveBefore = await liveTaskIds();

  const res = await call("/api/conversation/delete", { method: "POST", body: { conversationId: mainId } });
  assert.equal(res.status, 409);
  const data = JSON.parse(res.body);
  assert.match(data.error, /still has unfinished tasks/);
  assert.deepEqual(data.rejected, [{ conversationId: mainId, reason: "Still has unfinished tasks" }]);

  assert.equal(conversationExists(mainId), true, "409 拒绝不应删除会话");
  assert.equal(countRows([mainId], "entries", "conversation_id"), entriesBefore, "历史一条不少");
  assert.deepEqual(await liveTaskIds(), liveBefore, "不应自动 abort 目标会话的任务");
  assert.equal(isMaintenance(), false, "409 拒绝不应进入维护窗口");
  assert.deepEqual(await loadPendingDestroy(), [], "409 拒绝不应记账");
  // AC-7 后半（删除不检查其它会话的忙碌状态）由下一个用例验证：
  // 主会话此时带着活任务（忙），删除非忙会话 A 仍应成功，不被主会话的忙碌波及。
});

// ── AC-1/AC-2/AC-9：删除 A → 200（记账 + 隐藏），不重启平台、不中止别人任务 ──
test("AC-1/AC-2/AC-9 删除非忙会话 A → 200：记账即返回，不进维护窗口，主会话任务不被中止", async () => {
  const mainEntriesBefore = countRows([mainId], "entries", "conversation_id");
  const roleBRowsBefore = {
    conversations: countRows([roleBId], "conversations"),
    documents: countRows([roleBId], "documents", "owner_id"),
  };
  const liveBefore = await liveTaskIds();
  const startedAt = Date.now();

  const res = await call("/api/conversation/delete", { method: "POST", body: { conversationId: roleAId } });
  const durationMs = Date.now() - startedAt;
  assert.equal(res.status, 200, `应返回 200，实际 ${res.status} ${res.body}`);
  const data = JSON.parse(res.body);

  // AC-9：回传被记入账本的会话 id 与记账时间。
  assert.equal(data.ok, true);
  assert.equal(data.deleted, 1);
  assert.equal(data.conversationId, roleAId, "应回传被记账的会话 id");
  assert.ok(typeof data.recordedAt === "string" && !Number.isNaN(Date.parse(data.recordedAt)), "应回传可解析的记账时间");

  // AC-1：没有整平台运行时重启——不进维护窗口，几秒内返回（纯记账，无 SQL 清理）。
  assert.equal(isMaintenance(), false, "删除不应进入维护窗口");
  assert.ok(durationMs < 5000, `删除应立即返回（记账路径），实际 ${durationMs}ms`);

  // AC-1：其它会话的运行中任务不被中止（主会话的活任务仍在跑）。
  const liveAfter = await liveTaskIds();
  for (const id of liveBefore) {
    assert.ok(liveAfter.includes(id), `删除期间不应中止其它会话的任务（#${id} 消失）`);
  }

  // AC-2：不触发全局保留期清理与 VACUUM——其它会话的数据量前后不变。
  assert.equal(countRows([mainId], "entries", "conversation_id"), mainEntriesBefore, "主会话条目数应不变");
  assert.equal(countRows([roleBId], "conversations"), roleBRowsBefore.conversations, "B 的会话行应不变");
  assert.equal(countRows([roleBId], "documents", "owner_id"), roleBRowsBefore.documents, "B 的文档应不变");
  assert.equal(conversationExists(roleBId), true, "B 不应被删除");

  // AC-5：账本里有一条可追溯的待销毁记录（会话 id + 记账时间）。
  const records = await loadPendingDestroy();
  const record = records.find((r) => r.kind === "conversation" && r.conversationId === roleAId);
  assert.ok(record, "账本应有 A 的待销毁记录");
  assert.ok(!Number.isNaN(Date.parse(record.recordedAt)), "记录应带记账时间");
  assert.equal(await isConversationPendingDestroy(roleAId), true, "seam：A 应为待销毁");
  assert.equal(await isConversationPendingDestroy(roleBId), false, "seam：B 不应为待销毁");
});

// ── AC-3：删除后立刻隐藏（快照 / 详情 / 重复删除），无恢复入口 ───────────────
test("AC-3 删除成功后：快照立刻不含 A；详情接口 404；重命名/重复删除均 404", async () => {
  // 快照立刻消失（不等待物理销毁）。
  const snap = await boxSnapshot(harness);
  assert.ok(!snap.conversations.some((c) => Number(c.id) === roleAId), "快照不应再出现 A");
  assert.ok(snap.conversations.some((c) => Number(c.id) === roleBId), "B 应仍在快照中");
  assert.ok(snap.conversations.some((c) => Number(c.id) === mainId), "主会话应仍在快照中");

  // 详情接口对它返回「会话不存在」。
  const detail = await call(`/api/conversation?id=${roleAId}`);
  assert.equal(detail.status, 404);
  assert.match(JSON.parse(detail.body).error, /Conversation not found/);
  const detailB = await call(`/api/conversation?id=${roleBId}`);
  assert.equal(detailB.status, 200, "B 的详情应正常");

  // 无恢复入口：重复删除 → 404；重命名 → 404。
  const again = await call("/api/conversation/delete", { method: "POST", body: { conversationId: roleAId } });
  assert.equal(again.status, 404, "重复删除应 404（对用户侧已不存在）");
  const renamed = await call("/api/conversation/rename", { method: "POST", body: { conversationId: roleAId, title: "改名" } });
  assert.equal(renamed.status, 404, "待销毁会话不应可重命名");
});

// ── AC-4：先记账后隐藏——记账写入失败时删除失败（500），会话保持可见 ────────
test("AC-4 记账写入失败 → 删除请求失败（500），B 保持可见、账本无记录", async () => {
  // 票 #528：账本在 durable 文档里，旧的目录占位注入不再适用——
  // 改为包装 commit：对 pibox.pending-destroy 文档的访问一律失败，模拟记账写不进去。
  const originalCommit = harness.commit;
  harness.commit = function (change, ctx, options) {
    return originalCommit.call(this, async (tx) => change(new Proxy(tx, {
      get(target, prop) {
        if (prop === "doc") {
          return (token, ...rest) => {
            if (token?.definition?.kind === "pibox.pending-destroy") {
              throw new Error("注入的记账写入失败");
            }
            return target.doc(token, ...rest);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    })), ctx, options);
  };
  try {
    const res = await call("/api/conversation/delete", { method: "POST", body: { conversationId: roleBId } });
    assert.equal(res.status, 500, `记账失败时删除应失败（500），实际 ${res.status}`);

    // 不产生「界面已删、库里无账」的中间态：B 保持可见。
    const snap = await boxSnapshot(harness);
    assert.ok(snap.conversations.some((c) => Number(c.id) === roleBId), "记账失败后 B 必须保持可见");
    assert.equal(await isConversationPendingDestroy(roleBId), false, "记账失败不应留下半条账");
  } finally {
    harness.commit = originalCommit;
  }
  // 恢复后账本原样（A 的记录仍在）。
  assert.equal(await isConversationPendingDestroy(roleAId), true);
});

// ── AC-5：记账幂等——同一会话重复记账不产生重复条目 ─────────────────────────
test("AC-5 记账幂等：重复 markConversationDestroyed 只保留一条记录", async () => {
  const first = await markConversationDestroyed({ conversationId: roleAId });
  assert.equal(first.conversationId, roleAId);
  const second = await markConversationDestroyed({ conversationId: roleAId });
  assert.ok(Date.parse(second.recordedAt) >= Date.parse(first.recordedAt));
  const records = (await loadPendingDestroy()).filter((r) => r.kind === "conversation" && r.conversationId === roleAId);
  assert.equal(records.length, 1, "同一会话的待销毁记录应幂等（只一条）");
  await assert.rejects(() => markConversationDestroyed({ conversationId: -1 }), /positive integer/);
});

// ── AC-6：零连带物理销毁——空闲窗口执行，只删 A 自身数据，兄弟 B 完好，摘账 ──
test("AC-6 空闲维护窗口物理销毁：A 行数归零，兄弟 B 与主会话不受连带，账本摘除", async () => {
  const roleBDocsBefore = countRows([roleBId], "documents", "owner_id");
  const mainRowsBefore = countRows([mainId], "conversations");
  assert.ok(roleBDocsBefore > 0, "B 应有元数据文档");

  // 模拟「下一个空闲维护窗口」：restartRuntime 的离线清理器消费待销毁账本（与生产同一路径）。
  const outcome = await restartRuntime({ reason: "conversation-destroy-test" });
  assert.equal(outcome.destroyedProjects?.error ?? null, null, "离线清理不应报错");
  assert.equal(isMaintenance(), false, "维护窗口应已结束");

  // A 自身数据归零（conversations / entries / submissions / documents 含 revisions / 自己的 tasks）。
  assert.equal(conversationExists(roleAId), false, "A 应已被物理销毁");
  assert.equal(countRows([roleAId], "entries", "conversation_id"), 0, "A 的 entries 应归零");
  assert.equal(countRows([roleAId], "submissions", "conversation_id"), 0, "A 的 submissions 应归零");
  assert.equal(countRows([roleAId], "documents", "owner_id"), 0, "A 的 documents 应归零");
  assert.equal(countRows([roleAId], "tasks", "conversation_id"), 0, "A 自己的 tasks 应归零");

  // 零连带：同属主任务的兄弟 B 完好无损。
  assert.equal(conversationExists(roleBId), true, "兄弟会话 B 不应被连带删除");
  assert.equal(countRows([roleBId], "documents", "owner_id"), roleBDocsBefore, "B 的文档应不变");
  // 维护窗口重建了 Harness：按当前运行时取新实例断言。
  const live = getRuntime();
  const snap = await boxSnapshot(live.harness);
  assert.ok(snap.conversations.some((c) => Number(c.id) === roleBId), "B 应仍在快照中");
  assert.ok(snap.conversations.some((c) => Number(c.id) === mainId), "主会话应仍在快照中");
  assert.equal(conversationExists(mainId), true, "主会话不应被连带删除");

  // 清理成功摘账（幂等：账本清空，重复执行不报错）。
  const remaining = await loadPendingDestroy();
  assert.equal(remaining.filter((r) => r.kind === "conversation" && r.conversationId === roleAId).length, 0, "A 的记录应已摘账");
  const second = await restartRuntime({ reason: "conversation-destroy-test-2" });
  assert.equal(second.destroyedProjects?.error ?? null, null, "重复清理应幂等不报错");

  // 幂等删除已销毁的会话 → 404（不存在）。
  const gone = await call("/api/conversation/delete", { method: "POST", body: { conversationId: roleAId } });
  assert.equal(gone.status, 404);
});