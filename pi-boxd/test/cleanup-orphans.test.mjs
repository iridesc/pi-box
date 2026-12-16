// 孤儿会话的人工确认清理入口（票 #42 / spec #39）端到端：
// 真实 Harness（bootRuntime 装配，维护通道可用）+ 临时工作区/数据目录 + SQLite 直连断言。
// 覆盖 AC-1（列表分组与统计）、AC-2（未确认/无条件入参不删）、AC-4（确认后行数归零、列表不再显示）、
// AC-5（目录缺失不自动删除）、AC-6（忙目标拒绝、不影响其他目标），删除走 AC-3 的维护通道。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";

const root = await mkdtemp(join(tmpdir(), "pibox-cleanup-orphans-"));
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
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

const DATA_DIR = join(root, "data");
const WORKSPACE = join(root, "workspace");
const PROJECT = "orphan-src";
await mkdir(join(WORKSPACE, PROJECT), { recursive: true });

const { initProvider, getFaux } = await import("../src/model.mjs");
const { saveAssistantFile } = await import("../src/agents.mjs");
const { boxSnapshot, createRoleConversation, ensureProjectConversations } = await import("../src/harness.mjs");
const { bootRuntime, getRuntime } = await import("../src/runtime.mjs");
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

async function call(path, { method = "GET", body } = {}) {
  const req = { method, url: path, headers: { host: "x" } };
  const res = mockRes();
  if (body !== undefined) {
    const payload = JSON.stringify(body);
    req[Symbol.asyncIterator] = async function* () { yield payload; };
  }
  await routes[path].handler(req, res);
  return res;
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
test("种子：项目主会话与角色会话已创建，历史已写入", async () => {
  const snap = await boxSnapshot(harness);
  const convs = snap.conversations.filter((c) => c.project === PROJECT);
  const main = convs.find((c) => !c.owner);
  assert.ok(main, "应有项目主会话");
  mainId = Number(main.id);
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

// ── AC-5 + AC-1：目录缺失 → 不自动删除，但列表能展示分组与统计 ────────────
test("AC-5/AC-1 项目目录缺失时不自动删库；孤儿列表按项目分组并给出会话数/条目数/体积", async () => {
  // 模拟工作区挂载未就绪/项目目录被外部移走：目录消失，会话数据仍在库里。
  await rm(join(WORKSPACE, PROJECT), { recursive: true, force: true });

  // 再次确保主会话（启动/维护都会走这里）：不得自动删除孤儿会话。
  await ensureProjectConversations(harness);
  assert.equal(countRows([mainId, roleId], "conversations"), 2, "目录缺失不应触发自动删除");

  const res = await call("/api/cleanup/orphans");
  assert.equal(res.status, 200);
  const data = JSON.parse(res.body);
  assert.equal(data.total.projects, 1);
  assert.equal(data.total.conversations, 2);
  const group = data.orphans[0];
  assert.equal(group.project, PROJECT);
  assert.equal(group.conversations, 2);
  assert.ok(group.entries >= 4, `应统计到至少 4 条历史条目，实际 ${group.entries}`);
  assert.ok(group.bytes > 0, "应给出占用体积");
  assert.deepEqual([...group.conversationIds].sort((a, b) => a - b), [mainId, roleId].sort((a, b) => a - b));
});

// ── AC-2：未勾选/无条件入参不删除任何数据 ─────────────────────────────────
test("AC-2 空列表、缺参、非孤儿标识一律拒绝，且不删除任何数据", async () => {
  for (const body of [{}, { conversationIds: [] }, { conversationIds: "all" }]) {
    const res = await call("/api/cleanup/orphans", { method: "POST", body });
    assert.equal(res.status, 400, `入参 ${JSON.stringify(body)} 应被拒绝`);
  }
  // 非孤儿会话标识（库里存在但项目仍在/或根本不存在的 id）也要拒绝。
  const res = await call("/api/cleanup/orphans", { method: "POST", body: { conversationIds: [999999] } });
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /不是孤儿会话/);
  assert.equal(countRows([mainId, roleId], "conversations"), 2, "拒绝的请求不应删除任何数据");
});

// ── AC-6：目标仍有未结束任务 → 409 拒绝，数据不动 ─────────────────────────
test("AC-6 目标会话仍有未结束任务时拒绝清理（409）", async () => {
  // 给主会话挂一个永不结束的活任务（pending，调度器无法接管未注册定义）。
  await harness.commit((tx) => tx.createTask(BlockingTask, {}, {
    ownership: { kind: "conversation" },
    conversationId: mainId,
    background: true,
  }), context);

  const res = await call("/api/cleanup/orphans", { method: "POST", body: { conversationIds: [mainId] } });
  assert.equal(res.status, 409);
  const data = JSON.parse(res.body);
  assert.match(data.error, /未结束的任务/);
  assert.deepEqual(data.rejected, [{ conversationId: mainId, reason: "仍有未结束的任务" }]);
  assert.equal(countRows([mainId, roleId], "conversations"), 2, "409 拒绝不应删除任何数据");
});

// ── AC-3/AC-4 + AC-6：部分目标忙 → 只删可删的，走维护通道，行数归零 ───────
test("AC-3/AC-4/AC-6 确认后走维护通道删除可删目标；忙目标保留；列表刷新后不再显示已删条目", async () => {
  // 删除前先抓角色会话的属主任务 id（删后就查不到了）。
  const dbBefore = new DatabaseSync(join(DATA_DIR, "session.sqlite"), { readOnly: true });
  const anchorTaskId = Number(dbBefore.prepare("SELECT owner_task_id AS id FROM conversations WHERE id = ?").get(roleId).id);
  dbBefore.close();
  assert.ok(anchorTaskId > 0, "角色会话应有属主任务");

  const res = await call("/api/cleanup/orphans", { method: "POST", body: { conversationIds: [mainId, roleId] } });
  assert.equal(res.status, 200);
  const data = JSON.parse(res.body);
  assert.equal(data.deleted, 1, "只应删除非忙的 roleId");
  assert.deepEqual(data.rejected.map((item) => item.conversationId), [mainId], "忙的 mainId 应被拒绝并给出原因");
  assert.equal(data.result.conversations, 1);
  assert.ok(data.durationMs >= 0);

  // AC-4：被删会话及其 documents / entries / tasks / submissions 行数为 0。
  assert.equal(countRows([roleId], "conversations"), 0);
  assert.equal(countRows([roleId], "entries", "conversation_id"), 0);
  assert.equal(countRows([roleId], "submissions", "conversation_id"), 0);
  assert.equal(countRows([roleId], "documents", "owner_id"), 0, "角色会话的元数据文档应一并删除");
  // 属主任务（Anchor）也应删除。
  assert.equal(countRows([anchorTaskId], "tasks"), 0, "角色会话的属主任务应一并删除");

  // 忙目标（mainId）的数据保持不动。
  assert.ok(countRows([mainId], "conversations") >= 1, "被拒绝的目标不应被删除");
  assert.ok(countRows([mainId], "entries", "conversation_id") >= 4);

  // AC-3：维护结束后服务自动恢复（新 Harness 可用）。
  const fresh = getRuntime();
  assert.ok(fresh?.harness, "维护后服务应自动恢复");
  const snap = await boxSnapshot(fresh.harness);
  assert.ok(Array.isArray(snap.conversations));

  // AC-4：刷新列表后不再显示已删条目（只剩被拒绝的 mainId）。
  routes = buildExtraRoutes(fresh.harness, fresh.context, null);
  const listRes = await call("/api/cleanup/orphans");
  assert.equal(listRes.status, 200);
  const list = JSON.parse(listRes.body);
  assert.equal(list.total.conversations, 1);
  assert.deepEqual(list.orphans[0].conversationIds, [mainId]);
});
