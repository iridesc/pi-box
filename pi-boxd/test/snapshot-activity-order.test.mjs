// 票 #364：快照「最近 N 条」与历史游标查询统一改按最后活跃时间排序。
//
// 覆盖：
// - AC-1：selectSnapshotConversations 按 lastActivityAt 降序选「最近 N 条」
//         （缺失回落 createdAt；同刻按 id 降序）；活跃状态入选规则不变。
// - AC-2：queryConversationSummaries 按 lastActivityAt（缺失回落 createdAt）
//         确定性升序排序；游标语义（偏移量字符串）与返回结构不变。
// - AC-3：快照选出的「最近 N 条」= 按最后活跃时间排序后的头部集合（前端分桶同口径）。
// - AC-4：排序与游标两处各含一条「老会话缺 lastActivityAt 回落 createdAt」断言。
//
// 隔离：临时数据目录 / 工作区 / MCP 配置（同 snapshot-conv-slim.test.mjs 的 seam）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-activity-order-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
  && !process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"), "DATA_DIR 未隔离，拒绝执行");

const {
  queryConversationSummaries,
  selectSnapshotConversations,
  boxSnapshot,
} = await import("../src/box-snapshot.mjs");

// 票 #528：配置文档存储绑定（本文件不起完整 harness，用独立内存 Session）。
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
bindTestConfigDocs();

const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { projectCwd } = await import("../src/paths.mjs");

test.after(async () => { await rm(root, { recursive: true, force: true }); });

/** 造假 harness：n 条会话，全部 idle；meta 由 metaFor(i) 生成（同 snapshot-conv-slim.test.mjs）。 */
function fakeHarness(n, metaFor) {
  const metas = {};
  for (let i = 1; i <= n; i += 1) metas[i] = metaFor(i);
  return {
    async commit(fn) {
      return fn({ scanConversations: () => ({ items: Array.from({ length: n }, (_, i) => ({ id: i + 1, owner: null })) }) });
    },
    async watchTaskGraph() { return { value: null, stop: async () => {} }; },
    async snapshot(def, id) {
      if (def === AgentDoc) return { cwd: projectCwd("demo"), instructions: "" };
      if (def === ConversationMeta) return metas[id] ?? null;
      return null; // LiveDoc → idle
    },
  };
}

const BASE = Date.UTC(2026, 0, 1);
const iso = (ms) => new Date(BASE + ms).toISOString();

// ---- AC-1：快照「最近 N 条」按最后活跃时间降序 ----

test("#364 AC-1：lastActivityAt 与 createdAt 反序时，按最后活跃时间选「最近 N 条」", () => {
  // createdAt 随 id 递增（id 200 最新创建）；lastActivityAt 随 id 递减
  // （id 1 最近活跃）。旧口径会选 id 141..200，新口径必须选 id 1..60。
  const list = [];
  for (let i = 1; i <= 200; i += 1) {
    list.push({
      id: String(i),
      status: "idle",
      createdAt: iso(i * 1000),
      lastActivityAt: iso((201 - i) * 1000),
    });
  }
  const selected = selectSnapshotConversations(list, { recentLimit: 60 });
  const ids = new Set(selected.map((c) => c.id));
  for (let i = 1; i <= 60; i += 1) {
    assert.ok(ids.has(String(i)), `id ${i} 最后活跃时间最新，必须携带`);
  }
  assert.ok(!ids.has("200"), "id 200 创建最新但活跃最旧，旧口径不得再选中它");
  assert.equal(selected.length, 60);
});

test("#364 AC-1：活跃会话入选规则不变（即使活跃时间很旧也全带）", () => {
  const list = [
    { id: "1", status: "running", createdAt: iso(1000), lastActivityAt: iso(1) }, // 活跃但最旧
    { id: "2", status: "idle", createdAt: iso(2000), lastActivityAt: iso(2000) },
    { id: "3", status: "idle", createdAt: iso(3000), lastActivityAt: iso(3000) },
  ];
  const selected = selectSnapshotConversations(list, { recentLimit: 1 });
  assert.deepEqual(new Set(selected.map((c) => c.id)), new Set(["1", "3"]),
    "活跃 #1 必带 + 活跃时间最新的 idle #3；#2 不带");
});

test("#364 AC-1/AC-4：缺 lastActivityAt 的老会话回落 createdAt 参与排序", () => {
  const list = [
    { id: "1", status: "idle", createdAt: iso(3000) }, // 无 lastActivityAt，按 createdAt 最新
    { id: "2", status: "idle", createdAt: iso(1000), lastActivityAt: iso(2000) },
    { id: "3", status: "idle", createdAt: iso(2000), lastActivityAt: iso(1000) },
  ];
  const selected = selectSnapshotConversations(list, { recentLimit: 2 });
  assert.deepEqual(selected.map((c) => c.id), ["1", "2"],
    "#1 回落 createdAt=3000 最新必选；#2 活跃时间 2000 次之；#3 最旧不带（若不回落，#1 会排到最旧）");
});

test("#364 AC-1：活跃时间同刻按 id 降序，保证确定性", () => {
  const list = [
    { id: "7", status: "idle", createdAt: iso(1000), lastActivityAt: iso(5000) },
    { id: "3", status: "idle", createdAt: iso(2000), lastActivityAt: iso(5000) },
    { id: "9", status: "idle", createdAt: iso(3000), lastActivityAt: iso(5000) },
  ];
  const selected = selectSnapshotConversations(list, { recentLimit: 2 });
  assert.deepEqual(new Set(selected.map((c) => c.id)), new Set(["9", "7"]),
    "同刻按 id 降序取 #9/#7，不得选中 #3（退化写法可能按扫描序取）");
});

// ---- AC-3：与列表头口径一致（同一确定性排序的头部集合） ----

test("#364 AC-3：快照「最近 N 条」= 按最后活跃时间排序后的头部集合", () => {
  const list = [];
  for (let i = 1; i <= 150; i += 1) {
    list.push({
      id: String(i),
      status: "idle",
      createdAt: iso(((i * 37) % 150) * 60_000), // createdAt 与活跃时间无关地打散
      lastActivityAt: iso(((i * 11) % 150) * 60_000),
    });
  }
  const expectedTop = [...list].sort((a, b) => {
    const ta = Date.parse(a.lastActivityAt);
    const tb = Date.parse(b.lastActivityAt);
    return tb - ta || String(b.id).localeCompare(String(a.id));
  }).slice(0, 60).map((c) => String(c.id));
  const selected = selectSnapshotConversations(list, { recentLimit: 60 });
  assert.deepEqual(new Set(selected.map((c) => c.id)), new Set(expectedTop),
    "无活跃会话时，快照选择集合 = 最后活跃时间排序的头部 60 条（前端分桶同口径）");
});

// ---- AC-2：游标查询按最后活跃时间确定性排序 ----

test("#364 AC-2：query 按 lastActivityAt 升序翻页，不重不漏，游标语义不变", async () => {
  // lastActivityAt 与 id 反序：升序应为 id 7 → 1（旧 createdAt 升序会给出相反顺序）。
  const harness = fakeHarness(7, (i) => ({
    project: "demo",
    actorType: "assistant",
    actorName: "助理",
    title: `t${i}`,
    createdAt: iso(i * 60_000),
    lastActivityAt: iso((8 - i) * 60_000),
  }));
  const seen = [];
  let cursor = null;
  let pages = 0;
  for (;;) {
    const page = await queryConversationSummaries(harness, { limit: 3, cursor });
    seen.push(...page.conversations.map((c) => c.id));
    pages += 1;
    assert.ok(pages < 10, "翻页应有穷终止");
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  assert.deepEqual(seen, ["7", "6", "5", "4", "3", "2", "1"], "按 lastActivityAt 升序（与 id 反序）");
  assert.equal(new Set(seen).size, 7, "不重不漏");
});

test("#364 AC-2/AC-4：缺 lastActivityAt 的老会话在游标排序中回落 createdAt", async () => {
  // #1 无 lastActivityAt（createdAt=5000 最大，回落后进升序末尾）；
  // 若缺失被当成「最旧」会排到第一位（[1,3,2]），可区分回落口径。
  const createdAtOf = [0, 5000, 1000, 2000];
  const lastActivityOf = [0, 0, 2000, 1000];
  const harness = fakeHarness(3, (i) => ({
    project: "demo",
    actorType: "assistant",
    actorName: "助理",
    title: `t${i}`,
    createdAt: iso(createdAtOf[i]),
    ...(i === 1 ? {} : { lastActivityAt: iso(lastActivityOf[i]) }),
  }));
  const page = await queryConversationSummaries(harness, { limit: 10 });
  assert.deepEqual(page.conversations.map((c) => c.id), ["3", "2", "1"],
    "缺字段老会话按 createdAt（=5000，最新）参与升序排序");
  assert.equal(page.nextCursor, null);
  assert.equal(page.total, 3);
});

// ---- 端到端形状：快照下发路径的 lastActivityAt 选择（buildBoxSnapshotParts 口径） ----

test("#364 AC-1：快照下发路径按 meta.lastActivityAt 选批次（非 createdAt）", async () => {
  // 80 条会话：createdAt 随 id 递增（≤80_000）；id 1..40 的 lastActivityAt 落在
  // 200_000..239_000，全部晚于任何回落值。窗口 60 = id 1..40 + 回落组按
  // createdAt 降序的 id 61..80；id 41..60（回落 createdAt 较小）必须被选出窗口。
  const harness = fakeHarness(80, (i) => ({
    project: "demo",
    actorType: "assistant",
    actorName: "助理",
    title: `t${i}`,
    createdAt: iso(i * 1000),
    ...(i <= 40 ? { lastActivityAt: iso(200_000 + (40 - i) * 1000) } : {}),
  }));
  const snap = await boxSnapshot(harness);
  const ids = new Set(snap.conversations.map((c) => Number(c.id)));
  for (let i = 1; i <= 40; i += 1) assert.ok(ids.has(i), `id ${i} 活跃时间最新，必须在快照内`);
  for (const i of [41, 50, 60]) assert.ok(!ids.has(i), `id ${i} 回落 createdAt 较小，不得在 60 条窗口内`);
  assert.ok(ids.has(80), "回落组中 createdAt 最大的 id 80 应入选");
  assert.equal(snap.conversations.length, 60);
  assert.equal(snap.convCoverage.total, 80);
});