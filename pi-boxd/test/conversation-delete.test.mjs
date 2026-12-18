// 单会话物理删除入口（票 #122 / spec #121）端到端：
// 真实 Harness（bootRuntime 装配，维护通道可用）+ 临时工作区/数据目录 + SQLite 直连断言。
// 覆盖 AC-1（路由与返回形状）、AC-2（参数校验 400 / 不存在 404）、AC-3（忙碌拒绝 409，历史不删、不自动 abort）、
// AC-4（ownerless 主会话同样可删）、AC-5（走既有维护窗口 + 维护期 503）、AC-6（行数归零、快照不再出现）、
// AC-7（/api/cleanup/orphans 行为不变）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

// AC-9：隔离断言——临时根与数据目录都在系统临时目录内，绝不触碰生产数据目录。
assert.ok(root.startsWith(tmpdir()), "临时根目录应在系统 tmpdir 下");
assert.ok(DATA_DIR.startsWith(root), "DATA_DIR 必须在本次临时根目录内");

const { initProvider, getFaux } = await import("../src/model.mjs");
const { saveAssistantFile } = await import("../src/agents.mjs");
const { boxSnapshot, createRoleConversation } = await import("../src/harness.mjs");
const { bootRuntime, getRuntime, isMaintenance } = await import("../src/runtime.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { defineTask } = await import("@earendil-works/pi-durable");
const { fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");

await saveAssistantFile(PROJECT, { tools: ["read"], mcps: [], agents: [], instructions: "助理PROMPT" });
await initProvider();

// bootRuntime 装配运行时模块状态（restartRuntime 的维护通道依赖它）。
const rt = await bootRuntime();
let harness = rt.harness;
let context = rt.context;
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

// 维护窗口会重建 Harness（旧实例被关掉）；测试里每次调用都按当前运行时重建路由，
// 与生产 index.mjs 用代理转发到新 Harness 的行为一致。
async function call(path, { method = "GET", body } = {}) {
  const live = getRuntime();
  routes = buildExtraRoutes(live.harness, live.context, null);
  const req = { method, url: path, headers: { host: "x" } };
  const res = mockRes();
  if (body !== undefined) {
    const payload = JSON.stringify(body);
    req[Symbol.asyncIterator] = async function* () { yield payload; };
  }
  await routes[path].handler(req, res);
  return res;
}

function openDb() {
  return new DatabaseSync(join(DATA_DIR, "session.sqlite"));
}

function countRows(ids, table, column = "id") {
  const db = new DatabaseSync(join(DATA_DIR, "session.sqlite"), { readOnly: true });
  try {
    const clause = ids.map(() => "?").join(",");
    return Number(db.prepare(`SELECT count(*) AS c FROM ${table} WHERE ${column} IN (${clause})`).get(...ids).c);
  } finally {
    db.close();
  }
}

function countWhere(sql, ...params) {
  const db = new DatabaseSync(join(DATA_DIR, "session.sqlite"), { readOnly: true });
  try {
    return Number(db.prepare(sql).get(...params).c);
  } finally {
    db.close();
  }
}

function conversationExists(id) {
  return countWhere("SELECT count(*) AS c FROM conversations WHERE id = ?", id) > 0;
}

let mainId = null;
let roleId = null;

test.after(async () => {
  try {
    await getRuntime().harness.close(getRuntime().context);
    await getRuntime().mcpBridge.close();
  } catch { /* 清理失败不影响测试结论 */ }
  await rm(root, { recursive: true, force: true });
});

// ── 种子数据：主会话（含历史）+ 角色会话（含属主任务） ────────────────────
test("种子：项目主会话（ownerless, source: main）与角色会话已创建，历史已写入", async () => {
  const snap = await boxSnapshot(harness);
  const convs = snap.conversations.filter((c) => c.project === PROJECT);
  const main = convs.find((c) => !c.owner);
  assert.ok(main, "应有项目主会话");
  mainId = Number(main.id);
  // AC-4 前置：主会话确实是 ownerless 且 source 为 main。
  assert.equal(main.owner ?? null, null, "主会话应为 ownerless");
  assert.equal(snap.conversations.find((c) => Number(c.id) === mainId).source, "main");
  // 两轮对话制造历史条目（user + assistant）。
  getFaux().appendResponses([
    () => fauxAssistantMessage("种子回答一"),
    () => fauxAssistantMessage("种子回答二"),
  ]);
  const handle = await harness.conversation(mainId, context);
  for (const text of ["种子问题一", "种子问题二"]) {
    const submission = await handle.submit({ type: "input", content: text }, context);
    assert.equal((await submission.wait(context)).status, "done");
  }
  roleId = Number(await createRoleConversation(harness, PROJECT, "assistant"));
  assert.ok(roleId > 0);
});

// ── AC-2：参数校验与不存在 ─────────────────────────────────────────────────
test("AC-2 缺参/非正整数 conversationId → 400；库中不存在 → 404；数据不动", async () => {
  const badBodies = [
    {},
    { conversationId: null },
    { conversationId: 0 },
    { conversationId: -5 },
    { conversationId: 1.5 },
    { conversationId: "abc" },
    { conversationId: NaN },
    // 非数字 / 空串 / 布尔 / 数组 / 对象都应按「非正整数」拒绝，而不是崩成 500。
    { conversationId: "" },
    { conversationId: "  " },
    { conversationId: "0" },
    { conversationId: "-3" },
    { conversationId: true },
    { conversationId: [] },
    { conversationId: {} },
  ];
  for (const body of badBodies) {
    const res = await call("/api/conversation/delete", { method: "POST", body });
    assert.equal(res.status, 400, `入参 ${JSON.stringify(body)} 应被拒绝`);
    const data = JSON.parse(res.body);
    assert.ok(typeof data.error === "string" && data.error.length > 0, "应给出明确 error 文案");
  }

  const missing = await call("/api/conversation/delete", { method: "POST", body: { conversationId: 999999 } });
  assert.equal(missing.status, 404);
  assert.match(JSON.parse(missing.body).error, /不存在/);

  assert.equal(countRows([mainId, roleId], "conversations"), 2, "被拒绝的请求不应删除任何数据");
  assert.ok(countRows([mainId], "entries", "conversation_id") >= 4, "主会话历史一条不少");
});

// ── AC-3：忙碌拒绝（409），历史一条不少，不自动 abort ─────────────────────
test("AC-3 目标会话仍有未结束任务 → 409（含「仍有未结束的任务」+ rejected），历史不删且不自动 abort", async () => {
  const entriesBefore = countRows([mainId], "entries", "conversation_id");
  const submissionsBefore = countRows([mainId], "submissions", "conversation_id");
  const docsBefore = countRows([mainId], "documents", "owner_id");
  // 给主会话挂一个永不结束的活任务（pending，调度器无法接管未注册定义）。
  await harness.commit((tx) => tx.createTask(BlockingTask, {}, {
    ownership: { kind: "conversation" },
    conversationId: mainId,
    background: true,
  }), context);
  const liveBefore = (await harness.inspect(context))?.tasks ?? [];
  assert.ok(liveBefore.length >= 1, "应存在活任务");

  const res = await call("/api/conversation/delete", { method: "POST", body: { conversationId: mainId } });
  assert.equal(res.status, 409);
  const data = JSON.parse(res.body);
  assert.match(data.error, /仍有未结束的任务/);
  assert.deepEqual(data.rejected, [{ conversationId: mainId, reason: "仍有未结束的任务" }]);

  // 历史一条不少。
  assert.equal(countRows([mainId], "conversations"), 1, "409 拒绝不应删除会话");
  assert.equal(countRows([mainId], "entries", "conversation_id"), entriesBefore, "条目数应保持不变");
  assert.equal(countRows([mainId], "submissions", "conversation_id"), submissionsBefore, "提交数应保持不变");
  assert.equal(countRows([mainId], "documents", "owner_id"), docsBefore, "文档数应保持不变");
  // AC-3：不自动 abort —— 活任务仍在（未结束）。
  const liveAfter = (await harness.inspect(context))?.tasks ?? [];
  assert.ok(liveAfter.length >= 1, "409 拒绝不应自动 abort 目标会话的任务");
  assert.ok(!isMaintenance(), "409 拒绝不应进入维护窗口");
});

// ── AC-1/AC-5/AC-6：删除角色会话（含属主任务）→ 200，行数归零，快照不再出现 ─
test("AC-1/AC-5/AC-6 删除非忙会话走维护通道返回 200；四表 + 属主任务行数归零；快照不再出现该会话", async () => {
  // 删除前先抓角色会话的属主任务 id 与文档 id（删后就查不到了）。
  const dbBefore = openDb();
  const anchorTaskId = Number(dbBefore.prepare("SELECT owner_task_id AS id FROM conversations WHERE id = ?").get(roleId).id);
  const docIds = dbBefore.prepare("SELECT id FROM documents WHERE owner_id = ?").all(roleId).map((row) => Number(row.id));
  dbBefore.close();
  assert.ok(anchorTaskId > 0, "角色会话应有属主任务");
  assert.ok(docIds.length > 0, "角色会话应有元数据文档");
  const revCountBefore = countWhere(
    `SELECT count(*) AS c FROM document_revisions WHERE document_id IN (${docIds.map(() => "?").join(",")})`,
    ...docIds,
  );

  const res = await call("/api/conversation/delete", { method: "POST", body: { conversationId: roleId } });
  assert.equal(res.status, 200, `应返回 200，实际 ${res.status} ${res.body}`);
  const data = JSON.parse(res.body);
  // AC-1：返回形状 { ok: true, deleted: 1, result: {...} }，result 至少含五个计数。
  assert.equal(data.ok, true);
  assert.equal(data.deleted, 1);
  for (const key of ["conversations", "entries", "submissions", "documents", "tasks"]) {
    assert.equal(typeof data.result?.[key], "number", `result.${key} 应为数字`);
  }
  assert.equal(data.result.conversations, 1);
  assert.equal(data.result.tasks, 1, "属主任务应被删除");
  assert.equal(data.result.error ?? null, null, "离线清理不应报错");

  // AC-6：行数归零。
  assert.equal(countRows([roleId], "conversations"), 0, "conversations 应归零");
  assert.equal(countRows([roleId], "entries", "conversation_id"), 0, "entries 应归零");
  assert.equal(countRows([roleId], "submissions", "conversation_id"), 0, "submissions 应归零");
  assert.equal(countRows([roleId], "documents", "owner_id"), 0, "documents 应归零");
  assert.equal(countRows([anchorTaskId], "tasks"), 0, "属主 tasks 应归零");
  if (docIds.length > 0) {
    const revCountAfter = countWhere(
      `SELECT count(*) AS c FROM document_revisions WHERE document_id IN (${docIds.map(() => "?").join(",")})`,
      ...docIds,
    );
    assert.equal(revCountAfter, 0, `document_revisions 应归零（删前 ${revCountBefore}）`);
  }

  // AC-5：维护结束后服务自动恢复（新 Harness 可用）。
  const fresh = getRuntime();
  assert.ok(fresh?.harness, "维护后服务应自动恢复");
  assert.ok(!isMaintenance(), "维护窗口应已结束");

  // AC-6：快照里不再出现该会话。
  const snap = await boxSnapshot(fresh.harness);
  assert.ok(Array.isArray(snap.conversations));
  assert.ok(!snap.conversations.some((c) => Number(c.id) === roleId), "快照不应再出现已删会话");
  assert.ok(snap.conversations.some((c) => Number(c.id) === mainId), "未被删除的会话仍应出现在快照中");
});

// ── AC-4：ownerless 主会话同样可删（200） ─────────────────────────────────
test("AC-4 ownerless 主会话（source: main）不做特殊处理，可直接删除（200）", async () => {
  const entriesBefore = countRows([mainId], "entries", "conversation_id");
  assert.ok(entriesBefore >= 4, "主会话应有历史条目");

  const res = await call("/api/conversation/delete", { method: "POST", body: { conversationId: mainId } });
  assert.equal(res.status, 200, `主会话应可删（200），实际 ${res.status} ${res.body}`);
  const data = JSON.parse(res.body);
  assert.equal(data.ok, true);
  assert.equal(data.deleted, 1);
  assert.equal(data.result.conversations, 1);
  assert.ok(data.result.entries >= 4, `应删掉全部历史条目，实际 ${data.result.entries}`);
  assert.equal(data.result.error ?? null, null);

  // AC-6：主会话及其历史行数归零。
  assert.equal(countRows([mainId], "conversations"), 0, "主会话 conversations 应归零");
  assert.equal(countRows([mainId], "entries", "conversation_id"), 0, "主会话 entries 应归零");
  assert.equal(countRows([mainId], "submissions", "conversation_id"), 0, "主会话 submissions 应归零");
  assert.equal(countRows([mainId], "documents", "owner_id"), 0, "主会话 documents 应归零");

  const fresh = getRuntime();
  routes = buildExtraRoutes(fresh.harness, fresh.context, null);
  const snap = await boxSnapshot(fresh.harness);
  assert.ok(!snap.conversations.some((c) => Number(c.id) === mainId), "快照不应再出现已删主会话");
});

// ── AC-5：维护窗口期间由既有 guardMaintenance 返回 503 ────────────────────
test("AC-5 维护窗口期间调用该路由返回 503（既有 guardMaintenance 守卫）", async () => {
  // 维护态由 runtime 的 maintenance 标志表达，isMaintenance() 为真时所有非白名单路由返回 503。
  // 用一个新角色会话当探测目标，确保 503 的拒绝不会误删它。
  const { restartRuntime } = await import("../src/runtime.mjs");
  const seen = [];
  const fresh = getRuntime();
  const newRoleId = Number(await createRoleConversation(fresh.harness, PROJECT, "assistant"));
  assert.ok(newRoleId > 0);
  // 维护之前的 routes 实例（生产里 index.mjs 只建一次，guardMaintenance 在入口判断 isMaintenance()）。
  const guarded = buildExtraRoutes(fresh.harness, fresh.context, null);

  let maintenanceProbe = null;
  const outcome = await restartRuntime({
    reason: "conversation-delete-test",
    orphanConversationIds: [],
    onStep: (name) => {
      seen.push(name);
      if (maintenanceProbe === null && isMaintenance()) {
        // 维护中：调用同一个路由实例应被 guardMaintenance 拦住 → 503。
        maintenanceProbe = (async () => {
          const req = { method: "POST", url: "/api/conversation/delete", headers: { host: "x" } };
          req[Symbol.asyncIterator] = async function* () { yield JSON.stringify({ conversationId: newRoleId }); };
          const res = mockRes();
          await guarded["/api/conversation/delete"].handler(req, res);
          return res;
        })();
      }
    },
  });
  assert.ok(seen.includes("closing-harness"), `应走既有维护步骤，实际：${seen.join(",")}`);
  assert.ok(outcome.durationMs >= 0);
  assert.ok(maintenanceProbe, "应在维护窗口内做过 503 探测");
  const probeRes = await maintenanceProbe;
  assert.equal(probeRes.status, 503, `维护期间应返回 503，实际 ${probeRes.status}`);
  const probeData = JSON.parse(probeRes.body);
  assert.match(probeData.error, /维护/);
  assert.ok(probeData.maintenance, "应带 maintenance 状态");
  // 维护期间被拒的探测不应删除数据。
  assert.equal(conversationExists(newRoleId), true, "维护态 503 不应删除会话");
  assert.ok(!isMaintenance(), "维护窗口应已结束");
});

// ── AC-7：/api/cleanup/orphans 行为完全不变 ───────────────────────────────
test("AC-7 /api/cleanup/orphans 契约不变：孤儿集合校验、忙碌拒绝、批量参数、返回形状保持原样", async () => {
  const fresh = getRuntime();
  routes = buildExtraRoutes(fresh.harness, fresh.context, null);

  // 造一个新的角色会话（挂属主任务）。
  const roleId2 = Number(await createRoleConversation(fresh.harness, PROJECT, "assistant"));
  assert.ok(roleId2 > 0);

  // 项目目录不存在 → 这些会话成为孤儿会话（列表接口行为与原实现一致）。
  await rm(join(WORKSPACE, PROJECT), { recursive: true, force: true });

  const listRes = await call("/api/cleanup/orphans");
  assert.equal(listRes.status, 200);
  const list = JSON.parse(listRes.body);
  assert.equal(list.ok, true);
  assert.equal(list.total.projects, 1);
  assert.ok(list.orphans[0].conversationIds.includes(roleId2), "新角色会话应出现在孤儿列表");
  assert.ok(typeof list.orphans[0].entries === "number");
  assert.ok(typeof list.orphans[0].bytes === "number");

  // AC-2（孤儿票）：非孤儿/不存在标识 → 400，且原文案不变。
  const bad = await call("/api/cleanup/orphans", { method: "POST", body: { conversationIds: [999999] } });
  assert.equal(bad.status, 400);
  assert.match(JSON.parse(bad.body).error, /不是孤儿会话/);

  // 空入参 → 400。
  const empty = await call("/api/cleanup/orphans", { method: "POST", body: {} });
  assert.equal(empty.status, 400);

  // 忙碌拒绝：给 roleId2 挂活任务 → 409，原文案与 rejected 形状不变。
  await fresh.harness.commit((tx) => tx.createTask(BlockingTask, {}, {
    ownership: { kind: "conversation" },
    conversationId: roleId2,
    background: true,
  }), fresh.context);
  const busyRes = await call("/api/cleanup/orphans", { method: "POST", body: { conversationIds: [roleId2] } });
  assert.equal(busyRes.status, 409);
  const busyData = JSON.parse(busyRes.body);
  assert.match(busyData.error, /未结束的任务/);
  assert.deepEqual(busyData.rejected, [{ conversationId: roleId2, reason: "仍有未结束的任务" }]);
  assert.equal(conversationExists(roleId2), true, "409 拒绝不应删除数据");

  // 批量参数：仍可按 conversationIds 批量删除（这里只删该孤儿会话，返回形状不变）。
  // 先清掉活任务（abort），让孤儿可删。
  const inspection = await fresh.harness.inspect(fresh.context);
  for (const item of inspection?.tasks ?? []) {
    const id = item?.record?.id ?? item?.id;
    await fresh.harness.abortTask(id, fresh.context);
  }
  await fresh.harness.waitForIdle(fresh.context).catch(() => {});

  const okRes = await call("/api/cleanup/orphans", { method: "POST", body: { conversationIds: [roleId2] } });
  assert.equal(okRes.status, 200, `批量删除应成功，实际 ${okRes.status} ${okRes.body}`);
  const okData = JSON.parse(okRes.body);
  // 原返回形状：ok / deleted / rejected / result / durationMs
  assert.equal(okData.ok, true);
  assert.equal(okData.deleted, 1);
  assert.deepEqual(okData.rejected, []);
  assert.equal(okData.result.conversations, 1);
  assert.ok(okData.durationMs >= 0);
  assert.equal(conversationExists(roleId2), false, "孤儿会话应已删除");
});
