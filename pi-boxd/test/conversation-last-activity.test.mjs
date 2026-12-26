// 票 #362：会话摘要持久化并下发「最后活跃时间」lastActivityAt。
//
// 覆盖：
// - AC-1：ConversationMeta 新增 lastActivityAt 字段，初始为 null；写入走集中入口
//         setConversationMeta（不改 durable entries schema）。
// - AC-2：人类经 /api/send 发消息刷新 lastActivityAt；「重命名」「点开查看」不刷新。
// - AC-3：快照 / SSE 通道的 conversation 对象下发 lastActivityAt。
// - AC-4：真实写入路径后快照摘要能读到 lastActivityAt；无该字段的老会话回落到 createdAt。
//
// 沿用既有路由单测 seam（同 conversation-human-intervened.test.mjs）：
// 假 harness + 假响应对象 + 临时数据目录，不依赖真实模型。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// 环境变量必须在动态 import 之前设置（paths.mjs 在模块求值时固化路径）。
const root = await mkdtemp(join(tmpdir(), "pibox-last-activity-"));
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

// 票 #342 拆分后，快照装配从 harness.mjs 迁到 box-snapshot.mjs。
const { boxSnapshotParts } = await import("../src/box-snapshot.mjs");
const { ConversationMeta, setConversationMeta } = await import("../src/conversation-meta.mjs");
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

// 假 harness（同 conversation-human-intervened.test.mjs 的 seam）。
function fakeHarness({ metas = {}, lives = {}, agents = {}, records = null } = {}) {
  const state = { metas, commits: [], submits: [] };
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

// ── AC-1：字段存在、初始 null、集中入口可写 ─────────────────────────────────

test("AC-1：ConversationMeta 初始 lastActivityAt 为 null", () => {
  const initial = ConversationMeta.definition.initial();
  assert.equal(initial.lastActivityAt, null, "初始为 null");
});

test("AC-1：写入走集中入口 setConversationMeta", async () => {
  const harness = fakeHarness({ metas: {} });
  await harness.commit((tx) => setConversationMeta(tx, 1, { lastActivityAt: "2026-12-22T00:00:00.000Z" }), {});
  assert.equal(harness.state.metas[1].lastActivityAt, "2026-12-22T00:00:00.000Z");
});

// ── AC-2 + AC-4：真实写入路径（/api/send）后快照摘要能读到 lastActivityAt ──

test("AC-2/AC-4：人类发消息后 lastActivityAt 落库并出现在会话摘要里", async () => {
  const harness = fakeHarness({
    metas: { 7: { project: "demo", createdAt: "2026-01-01T00:00:00.000Z" } },
    lives: { 7: { run: null } },
  });
  const routes = buildExtraRoutes(harness, {}, null);
  const res = await call(routes["/api/send"], {
    method: "POST", headers: { host: "x" },
    body: { conversationId: "7", content: "把老会话顶回前面" },
  });
  assert.equal(res.status, 200, res.body);
  const written = harness.state.metas[7].lastActivityAt;
  assert.ok(written, "发送成功后 lastActivityAt 已写入");
  assert.ok(!Number.isNaN(Date.parse(written)), "写入的是可解析的时间戳");
  // 快照摘要（/api/state 与 SSE 共用同一装配）能读到该字段。
  const parts = await boxSnapshotParts(harness);
  const conv = parts.dynamic.conversations.find((item) => item.id === "7");
  assert.ok(conv, "会话在快照里");
  assert.equal(conv.lastActivityAt, written, "摘要下发的就是落库值");
});

test("AC-2：重复发消息刷新 lastActivityAt（每次新 entry 都刷新）", async () => {
  const harness = fakeHarness({
    metas: { 8: { project: "demo", lastActivityAt: "2026-01-01T00:00:00.000Z" } },
  });
  const routes = buildExtraRoutes(harness, {}, null);
  const res = await call(routes["/api/send"], {
    method: "POST", headers: { host: "x" },
    body: { conversationId: "8", content: "再来一条" },
  });
  assert.equal(res.status, 200, res.body);
  assert.notEqual(harness.state.metas[8].lastActivityAt, "2026-01-01T00:00:00.000Z",
    "重复发送也应刷新为当前时间");
});

test("AC-2：重命名不刷新 lastActivityAt", async () => {
  const harness = fakeHarness({
    metas: { 3: { project: "demo", lastActivityAt: "2026-06-01T00:00:00.000Z" } },
  });
  const routes = buildExtraRoutes(harness, {}, null);
  const res = await call(routes["/api/conversation/rename"], {
    method: "POST", headers: { host: "x" },
    body: { conversationId: "3", title: "只改名" },
  });
  assert.equal(res.status, 200, res.body);
  assert.equal(harness.state.metas[3].title, "只改名");
  assert.equal(harness.state.metas[3].lastActivityAt, "2026-06-01T00:00:00.000Z",
    "重命名不应刷新最后活跃时间");
});

// ── AC-3/AC-4：老会话缺字段回落到 createdAt ─────────────────────────────────

test("AC-3/AC-4：无 lastActivityAt 的老会话回落 createdAt，不显示异常", async () => {
  const harness = fakeHarness({
    // #1：老会话，元数据里有 createdAt 但没有 lastActivityAt；#2：完全没有元数据。
    metas: { 1: { project: "demo", createdAt: "2025-01-01T00:00:00.000Z" } },
    records: [{ id: 1, owner: null }, { id: 2, owner: null }],
    agents: {
      1: { cwd: projectCwd("demo"), instructions: "" },
      2: { cwd: projectCwd("demo"), instructions: "" },
    },
  });
  const parts = await boxSnapshotParts(harness);
  const byId = new Map(parts.dynamic.conversations.map((item) => [item.id, item]));
  assert.equal(byId.get("1").lastActivityAt, "2025-01-01T00:00:00.000Z", "缺失 → 回落 createdAt");
  assert.equal(byId.get("2").lastActivityAt, null, "createdAt 也缺 → null，不报错、不丢会话");
});