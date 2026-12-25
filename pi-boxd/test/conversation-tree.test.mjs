// 票 #556：会话树共享模块单测（spec #555）。
// 覆盖：AC-1 节点字段、AC-2 种子（非 idle ∪ 窗口内，窗口可配 + 归一化）、
// AC-3 父链/子孙补全、AC-4 排除口径（待销毁不入选 / 降级保留节点 / 按根查完整子树）、
// AC-5 缓存（命中 / 过期 / fresh 强制重建且不写缓存）、AC-6 状态口径一致。
//
// 隔离：mkdtemp 临时数据目录（不碰生产 /home/agent/.pi-boxd、不监听端口）；
// 配置文档走 bindTestConfigDocs 的独立内存 Session；harness 用 fake（同
// box-snapshot-direct.test.mjs 约定）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-conversation-tree-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
    || process.env.PI_BOXD_DATA_DIR.includes(join(".pi-boxd"))) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { assembleConversationForest, buildConversationSubtree, buildConversationTrees,
  CONVERSATION_TREE_CACHE_TTL_MS } = await import("../src/conversation-tree.mjs");
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
bindTestConfigDocs();

const { projectCwd } = await import("../src/paths.mjs");
const { AgentDoc, LiveDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { loadPrefs, savePrefs } = await import("../src/io.mjs");
const { markConversationDestroyed } = await import("../src/project-destroy.mjs");
const { markDegraded } = await import("../src/resilience.mjs");

test.after(async () => { await rm(root, { recursive: true, force: true }); });

// ── fixture ──────────────────────────────────────────────────────────────
// 会话树（全部挂 demo 项目）：
//   1 助理主会话（idle，很久没动）
//   ├─ 2 lead/worker（running，刚刚活跃）—— 非 idle 种子
//   │   └─ 3 ops（idle，很久没动）—— 只能靠 2 的子孙补全进树（AC-3）
//   ├─ 4 planner（idle，30 分钟前活跃）—— 窗口种子（AC-2）
//   └─ 5 ghost（idle，5 小时前活跃）—— 非种子，靠子孙补全进树（AC-3）
//   6 slated（idle，刚刚活跃）—— 待销毁，任何入口都不入选（AC-4）
//   7 broken —— 降级会话，保留节点、状态未知（AC-4）
//   8 drifter（idle，无父，30 分钟前活跃）—— 仅靠窗口成为种子（AC-2 可配性）
const NOW = Date.parse("2026-12-25T08:00:00Z");
const MINUTE = 60_000;
const iso = (minutesAgo) => new Date(NOW - minutesAgo * MINUTE).toISOString();

const metas = {
  1: { project: "demo", actorType: "assistant", actorName: "助理", source: "main", title: "项目主会话", createdAt: iso(600) },
  2: { project: "demo", actorType: "agent", actorName: "worker", agentPath: "demo/lead/worker", agentDepth: 2, source: "subagent", title: "lead/worker", parentConversationId: "1", createdAt: iso(50) },
  3: { project: "demo", actorType: "agent", actorName: "ops", agentPath: "demo/ops", agentDepth: 2, source: "subagent", title: "ops", parentConversationId: "2", createdAt: iso(400) },
  4: { project: "demo", actorType: "agent", actorName: "planner", agentPath: "demo/planner", agentDepth: 2, source: "subagent", title: "planner", parentConversationId: "1", createdAt: iso(60) },
  5: { project: "demo", actorType: "agent", actorName: "ghost", agentPath: "demo/ghost", agentDepth: 2, source: "subagent", title: "ghost", parentConversationId: "1", createdAt: iso(400) },
  6: { project: "demo", actorType: "agent", actorName: "slated", agentPath: "demo/slated", agentDepth: 2, source: "subagent", title: "slated", parentConversationId: "1", createdAt: iso(5) },
  8: { project: "demo", actorType: "agent", actorName: "drifter", agentPath: "demo/drifter", agentDepth: 2, source: "subagent", title: "drifter", parentConversationId: null, createdAt: iso(60) },
};
const lastActivity = {
  1: iso(600), 2: iso(1), 3: iso(500), 4: iso(30), 5: iso(300), 6: iso(2), 8: iso(30),
};
const lives = {
  1: null,
  2: { run: {}, tools: [] }, // running
  3: null, 4: null, 5: null, 6: null, 8: null,
};

function fakeHarness() {
  return {
    async commit(fn) {
      return fn({ scanConversations: async () => ({ items: Object.keys(metas).map((id) => ({ id: Number(id), owner: null })) }) });
    },
    async watchTaskGraph() { return { value: null, stop: async () => {} }; },
    async snapshot(def, id) {
      if (def === AgentDoc) return { cwd: projectCwd("demo"), instructions: "" };
      if (def === ConversationMeta) return metas[id] ?? null;
      if (def === LiveDoc) return lives[id] ?? null;
      return null;
    },
  };
}

// 把 fixture 里的活跃时间落到 meta 上（快照口径：lastActivityAt ?? createdAt）。
for (const [id, at] of Object.entries(lastActivity)) metas[id].lastActivityAt = at;

const harness = fakeHarness();

// AC-4 前置：6 记入待销毁账本、7 标降级（都走 durable 配置文档，与生产同一路径）。
await markConversationDestroyed({ conversationId: 6 });
await markDegraded("7", new Error("delta 链损坏（测试注入）"), { project: "demo" });

const ids = (nodes) => nodes.map((n) => n.id);
const flatten = (nodes) => nodes.flatMap((n) => [n, ...flatten(n.children)]);

// ── AC-1 / AC-2 / AC-3：森林结构与种子 ─────────────────────────────────
test("森林：种子=非 idle ∪ 窗口内；父链与子孙补全；节点字段齐全", async () => {
  const trees = await buildConversationTrees(harness, { fresh: true, now: NOW });
  // 种子树：1（含 2 running 与 4 窗口种子）与 8（仅靠窗口成为种子）；
  // 降级会话 7 保留为独立根（状态未知）。
  assert.deepEqual(ids(trees).sort(), ["1", "7", "8"]);
  const tree1 = trees.find((n) => n.id === "1");
  // 3/5 都是 idle 子孙：靠子孙补全进树（AC-3）；6 待销毁不在。
  assert.deepEqual(ids(tree1.children).sort(), ["2", "4", "5"]);
  const node2 = tree1.children.find((n) => n.id === "2");
  assert.deepEqual(ids(node2.children), ["3"]);
  // AC-1 节点字段集（票 #558 补 actorType：前端按 actor 聚合状态需要）。
  for (const key of ["id", "title", "actorName", "actorType", "agentPath", "project", "owner",
    "parentConversationId", "status", "statusDetail", "lastActivityAt"]) {
    assert.ok(key in tree1, `节点缺字段 ${key}`);
  }
  // 票 #558：actorType 从摘要透传（快照装配已回填归属）。
  assert.equal(tree1.actorType, "assistant");
  assert.equal(node2.actorType, "agent");
  // AC-4：降级会话保留节点（状态未知），父链不可知 → 独立的根。
  const broken = trees.find((n) => n.id === "7");
  assert.ok(broken, "降级会话应保留节点");
  assert.equal(broken.status, null);
  assert.equal(broken.actorType, null, "降级节点的归属类型不可知");
  // AC-4：待销毁会话任何入口都不出现。
  assert.equal(flatten(trees).some((n) => n.id === "6"), false);
});

test("AC-6：树节点 status 与 deriveAgentStatus 口径一致（running 非 idle）", async () => {
  const trees = await buildConversationTrees(harness, { now: NOW + CONVERSATION_TREE_CACHE_TTL_MS + 1 });
  const node2 = trees.flatMap((t) => [t, ...t.children.flatMap(function walk(n) { return [n, ...n.children.flatMap(walk)]; })])
    .find((n) => n.id === "2");
  assert.equal(node2.status, "running");
  assert.equal(node2.statusDetail, null);
});

// ── AC-2：窗口可配（读取侧归一化）─────────────────────────────────────
test("窗口偏好：默认 60 分钟；窗口收窄后 30 分钟前的孤儿会话不再是种子", async () => {
  const prefs = await loadPrefs();
  assert.equal(prefs.conversationWindowMinutes, 60);
  // 窗口 60：8（idle、30 分钟前活跃、无父）靠窗口成为种子 → 独立成树。
  const wide = await buildConversationTrees(harness, { fresh: true, now: NOW + CONVERSATION_TREE_CACHE_TTL_MS });
  assert.ok(wide.some((t) => t.id === "8"), "窗口 60 内孤儿会话应入林");
  await savePrefs({ ...prefs, conversationWindowMinutes: 10 });
  try {
    // 窗口 10：8 不再是种子且无父链/子孙可带它入林 → 森林不含 8。
    const narrow = await buildConversationTrees(harness, { fresh: true, now: NOW + 2 * CONVERSATION_TREE_CACHE_TTL_MS });
    assert.equal(narrow.some((t) => t.id === "8"), false);
    // 2（running）仍是种子，其父链（1）与子孙（3）仍在；
    // 4 虽不再是种子，但作为 1 的子孙靠补全仍在（窗口只影响种子，不影响补全）。
    const all = flatten(narrow);
    assert.equal(all.some((n) => n.id === "1"), true);
    assert.equal(all.some((n) => n.id === "3"), true);
    assert.equal(all.some((n) => n.id === "4"), true);
  } finally {
    await savePrefs({ ...prefs });
  }
});

test("prefs 归一化：非法窗口值回落默认 60", async () => {
  for (const bad of [-5, 0, "abc", 12.5, null]) {
    const saved = await savePrefs({ conversationWindowMinutes: bad });
    assert.equal(saved.conversationWindowMinutes, 60, `非法值 ${String(bad)} 应回落默认`);
  }
  const saved = await savePrefs({ conversationWindowMinutes: 90 });
  assert.equal(saved.conversationWindowMinutes, 90);
  await savePrefs({});
});

// ── AC-4：按根查完整子树（show_conversation_tree 的模块能力）─────────
test("按根查子树：死（idle）活（running）都列；未知会话 → null", async () => {
  const now = NOW + 3 * CONVERSATION_TREE_CACHE_TTL_MS;
  const tree = await buildConversationSubtree(harness, "1", { now });
  // 以 1 为根：2/3/4/5 全在（含 5 这个非种子 idle 会话）；6 待销毁不在。
  const all = [tree, ...tree.children.flatMap(function walk(n) { return [n, ...n.children.flatMap(walk)]; })];
  assert.deepEqual(ids(all).sort(), ["1", "2", "3", "4", "5"]);
  // 深层根：以 2 为根 → 2/3。
  const sub = await buildConversationSubtree(harness, "2", { now: now + CONVERSATION_TREE_CACHE_TTL_MS });
  assert.deepEqual(ids([sub, ...sub.children]), ["2", "3"]);
  // 不存在 / 待销毁 / 非法 id → null。
  assert.equal(await buildConversationSubtree(harness, "999", { now: now + 1 }), null);
  assert.equal(await buildConversationSubtree(harness, "6", { now: now + 2 }), null);
});

// ── AC-5：缓存（命中 / 过期 / fresh 强制重建且不写缓存）──────────────
test("缓存：TTL 内命中、过期重建、fresh 不读不写缓存", async () => {
  const t0 = NOW + 10 * CONVERSATION_TREE_CACHE_TTL_MS;
  const first = await buildConversationTrees(harness, { now: t0 });
  // 命中：同参（now 仍在 TTL 内）复用同一结果。
  const hit = await buildConversationTrees(harness, { now: t0 + 1_000 });
  assert.equal(hit, first);
  // 过期：越过 TTL 重建（新对象）。
  const expired = await buildConversationTrees(harness, { now: t0 + CONVERSATION_TREE_CACHE_TTL_MS + 1 });
  assert.notEqual(expired, first);
  // fresh：强制重建（不读缓存）。
  const forced = await buildConversationTrees(harness, { fresh: true, now: t0 + 2 * CONVERSATION_TREE_CACHE_TTL_MS });
  assert.notEqual(forced, expired);
  // fresh 不写缓存：同一时刻不带 fresh 再取 → 拿到的还是过期重建那份（缓存未被 fresh 刷新）。
  const afterFresh = await buildConversationTrees(harness, { now: t0 + 2 * CONVERSATION_TREE_CACHE_TTL_MS });
  assert.equal(afterFresh, expired);
});

// ── 装配纯函数：成环父链不死循环、确定性 ─────────────────────────────
test("assembleConversationForest：父链成环折成根，不死循环", () => {
  const summaries = [
    { id: "10", title: "a", parentConversationId: "11", status: "idle", lastActivityAt: iso(1) },
    { id: "11", title: "b", parentConversationId: "10", status: "idle", lastActivityAt: iso(2) },
    { id: "12", title: "c", parentConversationId: "10", status: "running", lastActivityAt: iso(3) },
  ];
  const { trees } = assembleConversationForest(summaries, [], { windowMinutes: 60, now: NOW });
  // 环上先到的节点（10）折成根，11 挂在它下面，12 正常挂 10 下；无环 → 可安全遍历。
  assert.deepEqual(ids(trees), ["10"]);
  assert.deepEqual(ids(trees[0].children).sort(), ["11", "12"]);
  const seen = [];
  const walk = (n) => { seen.push(n.id); n.children.forEach(walk); };
  trees.forEach(walk);
  assert.deepEqual(seen.sort(), ["10", "11", "12"]);
});
// ── 票 #558：/api/conversation-tree 按需接口（AC-4：树不进 SSE 全量） ──
// 直接切 conversationRoutes（不过 buildExtraRoutes 的守卫包装层，
// 守卫本身由 routes-split-order.test.mjs 钉住）。
test("路由 /api/conversation-tree：GET 返回森林 JSON；?fresh=1 强制重建", async () => {
  const { conversationRoutes } = await import("../src/routes-conversation.mjs");
  const routes = conversationRoutes({ harness, context: {} });
  const route = routes["/api/conversation-tree"];
  assert.ok(route, "应注册 /api/conversation-tree");
  assert.equal(route.method, "GET");

  const callRoute = async (url) => {
    const res = {
      statusCode: 0, body: "",
      writeHead(code) { res.statusCode = code; return res; },
      end(chunk) { res.body += chunk ?? ""; return res; },
    };
    await route.handler({ url, method: "GET", headers: { host: "localhost" } }, res);
    return { status: res.statusCode, data: JSON.parse(res.body) };
  };

  const plain = await callRoute("/api/conversation-tree");
  assert.equal(plain.status, 200);
  assert.ok(Array.isArray(plain.data.trees), "响应体应含 trees 数组");
  // 路由走默认墙钟，种子窗口随墙钟浮动 → 只断言与时钟无关的不变量：
  // 1（含 running 种子 2，父链/子孙补全）必在；7（降级）必为独立根且
  // 状态未知；6（待销毁）任何情况下不在。
  const rootIds = plain.data.trees.map((t) => t.id);
  assert.ok(rootIds.includes("1"), "含 running 种子的树应在森林中");
  const broken = plain.data.trees.find((t) => t.id === "7");
  assert.ok(broken && broken.status === null, "降级会话保留为状态未知节点");
  const allIds = plain.data.trees.flatMap(function walk(n) { return [n.id, ...n.children.flatMap(walk)]; });
  assert.equal(allIds.includes("6"), false, "待销毁会话不得出现");
  // 节点携带票 #558 新增的 actorType。
  assert.equal(plain.data.trees.find((t) => t.id === "1").actorType, "assistant");

  const fresh = await callRoute("/api/conversation-tree?fresh=1");
  assert.equal(fresh.status, 200);
  assert.deepEqual(fresh.data.trees.map((t) => t.id).sort(), rootIds.slice().sort());
});
