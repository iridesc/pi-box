// 票 #167：会话摘要按需下发（快照瘦身）——服务端单测。
// 覆盖：selectSnapshotConversations 选择规则、boxSnapshot 瘦身 + convCoverage 标记、
// queryConversationSummaries 游标契约（过滤 / 翻页完整不重 / total）、AC-1 字节量级。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-conv-slim-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "workspace", "other"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const {
  boxSnapshot,
  queryConversationSummaries,
  selectSnapshotConversations,
  SNAPSHOT_CONV_RECENT_LIMIT,
} = await import("../src/box-snapshot.mjs");

// 票 #528：配置文档存储绑定（本文件不起完整 harness，用独立内存 Session）。
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
bindTestConfigDocs();

const { buildExtraRoutes } = await import("../src/routes.mjs");
const { projectCwd } = await import("../src/paths.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");

test.after(async () => { await rm(root, { recursive: true, force: true }); });

/** 造 n 条会话摘要记录（scanConversations 的返回形状）。 */
function records(n) {
  return Array.from({ length: n }, (_, i) => ({ id: i + 1, owner: null }));
}

/** 造假 harness：n 条会话，全部 idle，createdAt 递增；可选逐条 meta 定制。 */
function fakeHarness(n, metaFor) {
  const metas = {};
  for (let i = 1; i <= n; i += 1) {
    metas[i] = metaFor
      ? metaFor(i)
      : { project: "demo", actorType: "assistant", actorName: "助理", title: `t${i}`, createdAt: 1_700_000_000_000 + i * 1000 };
  }
  return {
    async commit(fn) {
      return fn({
        scanConversations: () => ({ items: records(n) }),
      });
    },
    async watchTaskGraph() { return { value: null, stop: async () => {} }; },
    async snapshot(def, id) {
      if (def === AgentDoc) return { cwd: projectCwd("demo"), instructions: "" };
      if (def === ConversationMeta) return metas[id] ?? null;
      return null; // LiveDoc → idle
    },
  };
}

// ---- selectSnapshotConversations 规则 ----

test("#167：活跃会话全带；非活跃只带最近 N 条；保持入参顺序", () => {
  const list = [];
  for (let i = 1; i <= 200; i += 1) {
    list.push({
      id: String(i),
      status: i === 10 ? "running" : "idle", // 一条很旧但活跃
      createdAt: 1_700_000_000_000 + i * 1000,
    });
  }
  const selected = selectSnapshotConversations(list, { recentLimit: 60 });
  const ids = new Set(selected.map((c) => c.id));
  assert.ok(ids.has("10"), "活跃会话必须携带（即使很旧）");
  assert.ok(ids.has("200"), "最新的会话携带");
  assert.ok(!ids.has("1"), "最旧的 idle 会话不带");
  assert.equal(selected.length, 61, "60 条最近 + 1 条活跃（与最近窗口不重叠）");
  // 顺序 = 入参扫描序
  const orderOk = selected.every((c, i) => i === 0 || Number(selected[i - 1].id) < Number(c.id));
  assert.ok(orderOk, "只过滤不重排");
});

test("#167：queued / waiting-tool 也算活跃", () => {
  const list = [
    { id: "1", status: "queued", createdAt: 1 },
    { id: "2", status: "waiting-tool", createdAt: 2 },
    { id: "3", status: "idle", createdAt: 3 },
  ];
  // recentLimit=1 时只带最新的 idle（#3）；但 #1/#2 活跃，必须全带。
  const selected = selectSnapshotConversations(list, { recentLimit: 1 });
  assert.deepEqual(selected.map((c) => c.id), ["1", "2", "3"]);
});

// ---- boxSnapshot 瘦身 + convCoverage ----

test("#167：boxSnapshot 会话部分瘦身，convCoverage 报总量（AC-1/AC-2 服务端口径）", async () => {
  const snap = await boxSnapshot(fakeHarness(120));
  assert.ok(snap.conversations.length <= SNAPSHOT_CONV_RECENT_LIMIT, `瘦身到最近 ${SNAPSHOT_CONV_RECENT_LIMIT} 条，实际 ${snap.conversations.length}`);
  assert.equal(snap.convCoverage.total, 120, "coverage 报全量总数（客户端据此补拉，AC-2）");
  assert.equal(snap.convCoverage.included, snap.conversations.length);
  assert.equal(snap.convCoverage.rule, "active+recent");
  // 携带的是最新的 60 条（createdAt 最大的一批）
  const ids = snap.conversations.map((c) => Number(c.id));
  assert.ok(Math.min(...ids) > 60, `应携带最新一批，实际最小 id ${Math.min(...ids)}`);
});

test("#167：不足 N 条时全量携带，coverage 如实标注", async () => {
  const snap = await boxSnapshot(fakeHarness(5));
  assert.equal(snap.conversations.length, 5);
  assert.equal(snap.convCoverage.total, 5);
  assert.equal(snap.convCoverage.included, 5);
});

// ---- queryConversationSummaries 游标契约（AC-3）----

test("#167：query 过滤条件与快照同口径（project / actorType / agentPath）", async () => {
  const harness = fakeHarness(30, (i) => ({
    project: i % 2 === 0 ? "demo" : "other",
    actorType: i % 3 === 0 ? "agent" : "assistant",
    actorName: i % 3 === 0 ? "worker" : "助理",
    agentPath: i % 3 === 0 ? "lead/worker" : null,
    title: `t${i}`,
    createdAt: 1_700_000_000_000 + i * 1000,
  }));
  const all = await queryConversationSummaries(harness, {});
  assert.equal(all.total, 30);
  const demo = await queryConversationSummaries(harness, { project: "demo" });
  assert.ok(demo.conversations.every((c) => c.project === "demo"));
  assert.equal(demo.total, 15);
  const agents = await queryConversationSummaries(harness, { actorType: "agent", agentPath: "lead/worker" });
  assert.ok(agents.conversations.every((c) => c.actorType === "agent" && (c.agentPath ?? c.actorName) === "lead/worker"));
  assert.equal(agents.total, 10);
});

test("#167：游标翻页拉全：不重不漏，末页 nextCursor=null（AC-2/AC-3）", async () => {
  const harness = fakeHarness(95);
  const seen = [];
  let cursor = null;
  let pages = 0;
  for (;;) {
    const page = await queryConversationSummaries(harness, { limit: 40, cursor });
    seen.push(...page.conversations.map((c) => c.id));
    pages += 1;
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
    assert.ok(pages < 10, "翻页应有穷终止");
  }
  assert.equal(new Set(seen).size, 95, `不重不漏，实际去重后 ${new Set(seen).size}`);
  assert.equal(seen.length, 95);
  // createdAt 升序（游标口径）
  const times = seen.map(Number);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
});

test("#167：非法 cursor 按 0 处理，limit 越界被夹取", async () => {
  const harness = fakeHarness(10);
  const bad = await queryConversationSummaries(harness, { cursor: "abc", limit: 99999 });
  assert.equal(bad.conversations.length, 10, "limit 夹到 500 上限内且覆盖全部 10 条");
  assert.equal(bad.nextCursor, null);
});

// ---- AC-1 字节量级 ----

test("#167 AC-1：1095 会话规模下会话部分从 ~420KB 进入 100KB 量级", () => {
  // 与真实摘要同形状（字段集同 buildBoxSnapshotParts 的输出）的合成数据。
  // 票 #339：补 model / statusSince / statusDetail 三个短字段，量级断言不变。
  const build = (n) => Array.from({ length: n }, (_, i) => ({
    id: String(i + 1),
    owner: null,
    project: `proj-${i % 5}`,
    actorType: i % 4 === 0 ? "agent" : "assistant",
    actorName: i % 4 === 0 ? `worker-${i % 13}` : "助理",
    agentPath: i % 4 === 0 ? `lead/worker-${i % 13}` : null,
    agentDepth: i % 4 === 0 ? 2 : 0,
    source: i % 7 === 0 ? "schedule" : "main",
    title: `会话标题示例-${String(i).padStart(4, "0")}-${"标题内容片段".repeat(2)}`,
    parentConversationId: null,
    parentAgentPath: null,
    scheduleId: null,
    createdAt: 1_700_000_000_000 + i * 60_000,
    humanIntervened: i % 10 === 0,
    status: "idle",
    model: null,
    statusSince: 1_700_000_000_000 + i * 60_000,
    statusDetail: null,
  }));
  const full = build(1095);
  const slim = selectSnapshotConversations(full);
  const fullBytes = JSON.stringify(full).length;
  const slimBytes = JSON.stringify(slim).length;
  console.log(`#167 AC-1 字节对比：全量 ${fullBytes} B vs 瘦身 ${slimBytes} B`);
  assert.ok(fullBytes > 300_000, `全量应为数百 KB 量级，实际 ${fullBytes}`);
  assert.ok(slimBytes < 100_000, `瘦身部分应进入 100KB 量级，实际 ${slimBytes}`);
});

// ---- /api/conversations/query 路由回归 ----
// 票 #167 的路由处理器调用了 queryConversationSummaries；漏导入时 handler 会抛
// ReferenceError 并被 catch 成 500。这里通过真实 buildExtraRoutes 调用该路由，锁住导入绑定。

test("#167：GET /api/conversations/query 路由可用且按过滤条件分页（回归：缺导入导致 500）", async () => {
  const harness = fakeHarness(10, (i) => ({
    project: "demo",
    actorType: "agent",
    actorName: "worker",
    agentPath: "worker",
    title: `w${i}`,
    createdAt: 1_700_000_000_000 + i * 1000,
  }));
  const routes = buildExtraRoutes(harness, {}, null);
  const res = {
    status: null, headers: null, body: "", ended: false,
    writeHead(code, headers) { this.status = code; this.headers = headers; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; this.ended = true; return this; },
  };
  await routes["/api/conversations/query"].handler({
    method: "GET",
    url: "/api/conversations/query?project=demo&actorType=agent&agentPath=worker&limit=4",
    headers: { host: "x" },
  }, res);
  assert.equal(res.status, 200, `路由不应返回 500，实际 ${res.status}: ${res.body}`);
  const payload = JSON.parse(res.body);
  assert.equal(payload.total, 10);
  assert.equal(payload.conversations.length, 4);
  assert.ok(payload.nextCursor, "首页应有下一页游标");
  assert.ok(payload.conversations.every((c) => c.project === "demo" && c.actorType === "agent" && c.agentPath === "worker"));
});

// ---- 票 #385：createdAt ISO 解析口径（AC-1/AC-2）----
// 落库的 createdAt 是 ISO 字符串（harness.mjs toISOString）；旧写法
// Number(ISO) 恒为 NaN → 排序退化为按 id。这里用「时间与 id 反序」的
// 数据锁住：退化写法会选错批次。

test("#385 AC-1：ISO 字符串 createdAt 按真实时间降序选「最近 N 条」，不退化为按 id", () => {
  const base = Date.UTC(2026, 0, 1);
  const list = [];
  for (let i = 1; i <= 200; i += 1) {
    list.push({
      id: String(i),
      status: "idle",
      // 时间与 id 反序：id 1 最新、id 200 最旧。
      createdAt: new Date(base + (200 - i) * 1000).toISOString(),
    });
  }
  const selected = selectSnapshotConversations(list, { recentLimit: 60 });
  const ids = new Set(selected.map((c) => c.id));
  assert.equal(selected.length, 60);
  for (let i = 1; i <= 60; i += 1) {
    assert.ok(ids.has(String(i)), `id ${i} 时间最新，必须携带`);
  }
  assert.ok(!ids.has("141"), "id 141 时间最旧一批，不得因 id 最大而被携带（旧 bug 症状）");
});

test("#385 AC-1：ISO 字符串与毫秒数混排时同一口径排序", () => {
  const list = [
    { id: "1", status: "idle", createdAt: new Date("2026-06-01T00:00:00Z").getTime() }, // 最新
    { id: "2", status: "idle", createdAt: "2026-01-01T00:00:00.000Z" }, // 最旧
    { id: "3", status: "idle", createdAt: "2026-03-01T00:00:00.000Z" },
  ];
  const selected = selectSnapshotConversations(list, { recentLimit: 2 });
  assert.deepEqual(selected.map((c) => c.id), ["1", "3"], "选时间最新两条，保持入参扫描序");
});

test("#385 AC-2：query 游标对 ISO 字符串按时间升序，翻页不重不漏", async () => {
  const base = Date.UTC(2026, 0, 1);
  const harness = fakeHarness(7, (i) => ({
    project: "demo",
    actorType: "assistant",
    actorName: "助理",
    title: `t${i}`,
    // 时间与 id 反序：游标升序应为 id 7 → 1。
    createdAt: new Date(base + (8 - i) * 60_000).toISOString(),
  }));
  const seen = [];
  let cursor = null;
  for (;;) {
    const page = await queryConversationSummaries(harness, { limit: 3, cursor });
    seen.push(...page.conversations.map((c) => c.id));
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
    assert.ok(seen.length < 20, "翻页应有穷终止");
  }
  assert.deepEqual(seen.map(Number), [7, 6, 5, 4, 3, 2, 1], "按 createdAt 时间升序（时间与 id 反序）");
});
