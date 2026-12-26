// 票 #149：会话元数据「人类介入」标记（humanIntervened）随快照下发。
// 票 #152：语义改为覆盖语义——「最后一次往会话写东西的是不是人类」：
//   人类经 /api/send 发消息覆盖写 true；非人类写入（定时任务 persistent /
//   派发 / 回流，经 refreshLastActivity）覆盖写 false。
//
// 覆盖：
// - AC-2：POST /api/send 提交成功后覆盖写 humanIntervened=true（重复发送仍每次写 true，
//         并刷新 lastActivityAt，见 conversation-last-activity.test.mjs）。
// - AC-3：非人类写入路径（refreshLastActivity）覆盖写 false；
//         重命名等其它元数据写入不产生 humanIntervened=true。
// - AC-4：boxSnapshotParts 下发的会话条目包含 humanIntervened；旧会话缺该字段
//         读出为 false（不需通知），不报错。
//
// 沿用既有路由单测 seam：假 harness + 假响应对象 + 临时数据目录
// （同 agent-compaction-routes.test.mjs / snapshot-static.test.mjs），不依赖真实模型。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// 环境变量必须在动态 import 之前设置（paths.mjs 在模块求值时固化路径）。
const root = await mkdtemp(join(tmpdir(), "pibox-human-intervened-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
  && !process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"), "DATA_DIR 未隔离，拒绝执行");

const { buildExtraRoutes } = await import("../src/routes.mjs");

// 票 #528：配置文档存储绑定（本文件不起完整 harness，用独立内存 Session）。
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
bindTestConfigDocs();

const { boxSnapshotParts } = await import("../src/box-snapshot.mjs");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { setConversationMeta } = await import("../src/conversation-meta.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { Subagents } = await import("../src/extension.mjs");
const { projectCwd } = await import("../src/paths.mjs");

test.after(async () => { await rm(root, { recursive: true, force: true }); });

function mockRes() {
  return {
    status: null, headers: null, body: "", ended: false,
    writeHead(code, headers) { this.status = code; this.headers = headers; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; this.ended = true; return this; },
  };
}

async function call(route, req) {
  const res = mockRes();
  if (req.body !== undefined) {
    const payload = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    req[Symbol.asyncIterator] = async function* () { yield payload; };
  }
  await route.handler(req, res);
  return res;
}

/**
 * 假 harness：
 * - metas：ConversationMeta 存储（tx.doc 返回可变对象，setConversationMeta 直接改它）；
 * - commits：记录每次 commit 的 (doc 变更对象)，用于断言「谁写了什么」；
 * - conversation(id)：返回带 submit 的假会话；
 * - lives/agents：快照装配用（同 snapshot-static.test.mjs）。
 */
function fakeHarness({ metas = {}, lives = {}, agents = {}, records = null } = {}) {
  const state = {
    metas,
    commits: [],
    submits: [],
  };
  const allRecords = records ?? Object.keys(metas).map((id) => ({ id: Number(id), owner: null }));
  return {
    state,
    async commit(fn, _context) {
      const tx = {
        doc(_def, id) {
          if (!metas[id]) metas[id] = {};
          return metas[id];
        },
        async scanConversations(_query, limit, cursor) {
          const after = cursor?.after ?? 0;
          const rest = allRecords.filter((record) => record.id > after);
          const items = rest.slice(0, limit);
          return rest.length > items.length
            ? { items, next: { after: items.at(-1).id, order: "ascending" } }
            : { items };
        },
      };
      const result = await fn(tx);
      state.commits.push(JSON.parse(JSON.stringify(metas)));
      return result;
    },
    async snapshot(def, id) {
      if (def === ConversationMeta) return metas[id] ?? null;
      if (def === AgentDoc) return agents[id] ?? { cwd: projectCwd("demo"), instructions: "" };
      if (def === Subagents) return null;
      return lives[id] ?? null;
    },
    async conversation(id) {
      const numericId = Number(id);
      // 不存在的会话 → undefined（路由层据此返 404）。
      if (!metas[numericId]) return undefined;
      return {
        id: numericId,
        async submit(input) {
          state.submits.push({ id: numericId, input });
          return { id: 900 + numericId, wait: async () => {} };
        },
      };
    },
    // 票 #650：/api/send 会经 findAwaitingSlot 查 parked 槽——假 harness 补 inspect（无槽）。
    async inspect() { return { tasks: [] }; },
    async watchTaskGraph() { return { value: null, stop: async () => {} }; },
  };
}

// ── AC-2：发送消息覆盖写 true；重复发送仍每次覆盖写 true（票 #152） ────────

test("AC-2：POST /api/send 提交成功后写入 humanIntervened=true", async () => {
  const harness = fakeHarness({ metas: { 7: { project: "demo", createdAt: "t0" } } });
  const routes = buildExtraRoutes(harness, {}, null);
  const res = await call(routes["/api/send"], {
    method: "POST", headers: { host: "x" },
    body: { conversationId: "7", content: "人类的第一条消息" },
  });
  assert.equal(res.status, 200, res.body);
  assert.equal(JSON.parse(res.body).ok, true);
  assert.equal(harness.state.metas[7].humanIntervened, true, "发送成功后应打标");
  assert.equal(harness.state.submits.length, 1, "消息本身照常提交");
});

test("AC-2：已打标会话重复发消息仍覆盖写 humanIntervened=true（票 #152 覆盖语义）", async () => {
  const harness = fakeHarness({ metas: { 8: { project: "demo", humanIntervened: true } } });
  const routes = buildExtraRoutes(harness, {}, null);
  const first = await call(routes["/api/send"], {
    method: "POST", headers: { host: "x" },
    body: { conversationId: "8", content: "再来一条" },
  });
  assert.equal(first.status, 200, first.body);
  assert.equal(harness.state.metas[8].humanIntervened, true, "发送后标记为 true");
  // 票 #152：每次成功发送都覆盖写 humanIntervened=true（不再是「只置真不覆盖」）。
  assert.equal(harness.state.commits.length, 1, "发送写入一次元数据");
  assert.ok(harness.state.commits[0][8].lastActivityAt, "重复发送也刷新最后活跃时间");
  assert.equal(harness.state.commits[0][8].humanIntervened, true, "每次成功发送都覆盖写 true");
  assert.equal(harness.state.submits.length, 1, "消息照常提交");
});

test("AC-2：发送失败（会话不存在 404）不打标", async () => {
  const harness = fakeHarness({ metas: {} });
  const routes = buildExtraRoutes(harness, {}, null);
  const res = await call(routes["/api/send"], {
    method: "POST", headers: { host: "x" },
    body: { conversationId: "999", content: "hi" },
  });
  assert.equal(res.status, 404, res.body);
  assert.equal(harness.state.commits.length, 0, "会话不存在不应有任何元数据写入");
});

// ── AC-3：只有人类发送这一条路径打标 ─────────────────────────────────────────

test("AC-3a：平台自身写入（/api/conversation/rename）不打标", async () => {
  const harness = fakeHarness({ metas: { 3: { project: "demo", humanIntervened: false } } });
  const routes = buildExtraRoutes(harness, {}, null);
  const res = await call(routes["/api/conversation/rename"], {
    method: "POST", headers: { host: "x" },
    body: { conversationId: "3", title: "新名字" },
  });
  assert.equal(res.status, 200, res.body);
  assert.equal(harness.state.metas[3].title, "新名字");
  assert.notEqual(harness.state.metas[3].humanIntervened, true, "重命名不应打人类介入标记");
});

test("AC-3b：新会话初始化模板（ConversationMeta initial）不含 humanIntervened=true", async () => {
  // 上级 Agent 派发 / 定时任务 / 平台新建会话都从同一份 initial() 起步，
  // 且它们的 setConversationMeta 字段表里没有 humanIntervened（见 extension/subagent/schedules 源码）。
  const fresh = { ...ConversationMeta.definition.initial() };
  assert.equal(fresh.humanIntervened, false, "新会话默认未介入");
  // 模拟定时任务/派发的元数据写入（不含 humanIntervened 字段）→ 保持 false。
  const harness = fakeHarness({ metas: { 5: {} } });
  await harness.commit((tx) => setConversationMeta(tx, 5, {
    project: "demo", actorType: "assistant", actorName: "助理", source: "schedule",
    scheduleId: "s1", createdAt: "t1",
  }), {});
  const meta = { ...fresh, ...harness.state.metas[5] };
  assert.equal(meta.humanIntervened, false, "定时任务写入不打标");
});

test("AC-3c：人类发送之外的元数据写入路径不产生 humanIntervened=true", async () => {
  const harness = fakeHarness({ metas: { 6: { project: "demo" } } });
  const routes = buildExtraRoutes(harness, {}, null);
  // rename 是路由层唯一的另一处 setConversationMeta 写入。
  await call(routes["/api/conversation/rename"], {
    method: "POST", headers: { host: "x" },
    body: { conversationId: "6", title: "只改名" },
  });
  for (const snapshot of harness.state.commits) {
    for (const meta of Object.values(snapshot)) {
      assert.notEqual(meta.humanIntervened, true, "非 /api/send 的写入不应打标");
    }
  }
});

// ── 票 #152 AC-3：非人类写入（定时任务 persistent / 派发 / 回流）覆盖写 false ──

test("#152 AC-3：refreshLastActivity 把 humanIntervened 从 true 覆盖回 false 并刷新 lastActivityAt", async () => {
  const { refreshLastActivity } = await import("../src/conversation-meta.mjs");
  const harness = fakeHarness({
    // 人类发过消息（true）→ 定时任务 persistent 复用该会话提交提示词 → 覆盖写 false。
    metas: { 21: { project: "demo", humanIntervened: true, lastActivityAt: "2026-01-01T00:00:00.000Z" } },
  });
  await refreshLastActivity(harness, 21, {});
  assert.equal(harness.state.metas[21].humanIntervened, false, "非人类写入应覆盖为 false");
  assert.notEqual(harness.state.metas[21].lastActivityAt, "2026-01-01T00:00:00.000Z",
    "同时刷新最后活跃时间");
});

// ── AC-4：快照下发包含标记；缺失按未介入处理 ─────────────────────────────────

test("AC-4：快照会话条目包含 humanIntervened；旧会话缺字段读出 false 不报错", async () => {
  const harness = fakeHarness({
    // #1：旧会话，元数据里完全没有 humanIntervened 字段；#2：已打标。
    metas: {
      1: { project: "demo", actorType: "agent", actorName: "writer", agentPath: "writer" },
      2: { project: "demo", actorType: "agent", actorName: "reader", agentPath: "reader", humanIntervened: true },
    },
    lives: { 1: { run: { id: "r1" } }, 2: { run: { id: "r2" } } },
  });
  const parts = await boxSnapshotParts(harness);
  const byId = new Map(parts.dynamic.conversations.map((item) => [item.id, item]));
  assert.equal(byId.get("1").humanIntervened, false, "缺字段 → 未介入");
  assert.equal(byId.get("2").humanIntervened, true, "已打标 → true 随快照下发");
});

test("AC-4：完全没有 ConversationMeta 的旧会话（meta=null）也按未介入下发", async () => {
  const harness = fakeHarness({
    metas: {},
    records: [{ id: 11, owner: null }],
    agents: { 11: { cwd: projectCwd("demo"), instructions: "" } },
  });
  const parts = await boxSnapshotParts(harness);
  const conv = parts.dynamic.conversations.find((item) => item.id === "11");
  assert.ok(conv, "无元数据的会话仍在快照里");
  assert.equal(conv.humanIntervened, false, "meta 缺失 → 未介入，不报错");
});