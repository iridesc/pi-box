// 票 #557：会话树 3 个 MCP 工具单测（spec #555）。
// 覆盖：AC-1 list 森林形状与节点字段、AC-2 show 完整子树 + 不存在报错、
// AC-3 abort 后序递归（含孙会话）/ 已 idle 幂等 no-op / failed 清单、
// AC-4 三个工具 description 的缓存与实时语义文案、AC-5 内外同源（共享定义+callers）、
// AC-6 缓存语义（查询走 10s 缓存，abort 不吃缓存）。
//
// 隔离：createIsolatedTestEnv 在任何动态 import ../src/* 之前隔离 env；
// harness 用 fake（同 conversation-tree.test.mjs 约定），不监听端口。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

const root = createIsolatedTestEnv("pibox-mcp-tree-tools-");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir()));
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"));

const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
bindTestConfigDocs();

const { PI_BOX_MCP_TOOL_DEFINITIONS, createPiBoxToolCallers } = await import("../src/mcp-server.mjs");
const { projectCwd } = await import("../src/paths.mjs");
const { AgentDoc, LiveDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");

test.after(async () => { await rm(root, { recursive: true, force: true }); });

// ── fixture ──────────────────────────────────────────────────────────────
// 会话树（全部挂 demo 项目）：
//   1 root（running，刚活跃）
//   ├─ 2 worker（running，刚活跃）
//   │   └─ 3 ops（running，很久没动）—— 孙会话，只能靠补全进子树（AC-2/AC-3）
//   └─ 4 helper（idle，刚活跃）—— 验证 idle 幂等 no-op
//   9 drifter（idle，5 小时前活跃，无父无子）—— 非活跃种子，森林不含（AC-1）
// 活跃时间用真实 Date.now() 相对值：conversation-tree 的窗口/缓存判定走真实时刻。
const MINUTE = 60_000;
const ago = (minutes) => new Date(Date.now() - minutes * MINUTE).toISOString();

const metas = {
  1: { project: "demo", actorType: "assistant", actorName: "助理", source: "main", title: "root", createdAt: ago(60) },
  2: { project: "demo", actorType: "agent", actorName: "worker", agentPath: "demo/lead/worker", agentDepth: 2, source: "subagent", title: "worker", parentConversationId: "1", createdAt: ago(50) },
  3: { project: "demo", actorType: "agent", actorName: "ops", agentPath: "demo/ops", agentDepth: 2, source: "subagent", title: "ops", parentConversationId: "2", createdAt: ago(40) },
  4: { project: "demo", actorType: "agent", actorName: "helper", agentPath: "demo/helper", agentDepth: 2, source: "subagent", title: "helper", parentConversationId: "1", createdAt: ago(30) },
  9: { project: "demo", actorType: "agent", actorName: "drifter", agentPath: "demo/drifter", agentDepth: 2, source: "subagent", title: "drifter", createdAt: ago(300) },
};
const lastActivity = { 1: ago(1), 2: ago(1), 3: ago(200), 4: ago(2), 9: ago(300) };
const lives = { 1: { run: {}, tools: [] }, 2: { run: {}, tools: [] }, 3: { run: {}, tools: [] }, 4: null, 9: null };
for (const [id, at] of Object.entries(lastActivity)) metas[id].lastActivityAt = at;

// abort 探针：记录被中止的会话 id 与 opts；failAbort 里的会话抛错（模拟中止失败）。
const abortCalls = [];
const failAbort = new Set();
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
    async conversation(id) {
      if (metas[id] === undefined) return undefined;
      return {
        async abort(_context, opts) {
          abortCalls.push({ id, background: opts?.background });
          if (failAbort.has(id)) throw new Error(`会话 ${id} 中止失败（测试注入）`);
        },
      };
    },
  };
}

const harness = fakeHarness();
const context = {};
const callers = createPiBoxToolCallers({ harness, context });
const flatten = (nodes) => nodes.flatMap((n) => [n, ...flatten(n.children)]);
const ids = (nodes) => nodes.map((n) => n.id);

// ── AC-4 / AC-5：定义与实现同源、文案含缓存/实时语义 ───────────────────
test("AC-4/AC-5: 3 个工具在共享定义与 callers 中同源，description 写明缓存与实时语义", () => {
  const names = ["list_alive_conversation_trees", "show_conversation_tree", "abort_conversation"];
  for (const name of names) {
    const def = PI_BOX_MCP_TOOL_DEFINITIONS.find((tool) => tool.name === name);
    assert.ok(def, `${name} 应在 PI_BOX_MCP_TOOL_DEFINITIONS（AC-5 同源）`);
    assert.ok(def.description.includes("查询类结果可能滞后至多 10 秒（缓存）；abort_conversation 为实时计算"),
      `${name} description 应写明缓存/实时语义（AC-4）`);
    assert.equal(typeof callers[name], "function", `${name} 应由 createPiBoxToolCallers 提供（AC-5 同源）`);
  }
});

// ── AC-1：活跃树森林形状与节点字段 ──────────────────────────────────────
test("AC-1: list_alive_conversation_trees 返回种子驱动森林，节点字段齐全", async () => {
  const { trees } = await callers.list_alive_conversation_trees();
  // 种子：1（running）；9 是 5 小时前的 idle 孤儿，非种子且无父链/子孙 → 不在森林。
  assert.deepEqual(ids(trees), ["1"]);
  const root1 = trees[0];
  for (const key of ["id", "title", "actorName", "agentPath", "project", "owner",
    "parentConversationId", "status", "statusDetail"]) {
    assert.ok(key in root1, `节点缺字段 ${key}`);
  }
  assert.equal(root1.status, "running");
  // 子孙补全：3（很久没动的孙会话）也在树里。
  assert.ok(flatten(trees).some((n) => n.id === "3"));
});

// ── AC-2：show 完整子树（死的活的都列）+ 不存在可读报错 ────────────────
test("AC-2: show_conversation_tree 以任意会话为根列完整子树；不存在 → 可读错误", async () => {
  const { tree } = await callers.show_conversation_tree({ conversationId: "1" });
  assert.equal(tree.id, "1");
  assert.deepEqual(ids(flatten([tree])).sort(), ["1", "2", "3", "4"]); // 含 idle 的 4
  // 任意节点为根：以 2 为根 → 2/3（孙会话在）。
  const sub = await callers.show_conversation_tree({ conversationId: 2 });
  assert.deepEqual(ids(flatten([sub.tree])).sort(), ["2", "3"]);
  // 不存在 → 可读错误（isError 语义由 executePiBoxTool 统一，这里断言 throw）。
  await assert.rejects(() => callers.show_conversation_tree({ conversationId: 999 }),
    /Conversation not found: 999/);
  // 非法 id 同样报错。
  await assert.rejects(() => callers.show_conversation_tree({}), /Invalid conversationId/);
});

// ── AC-3：abort 后序递归（含孙会话）、已 idle 幂等 no-op、failed 清单 ──
test("AC-3: abort_conversation 后序（叶→根）递归，idle 幂等 no-op，返回 { aborted, failed }", async () => {
  abortCalls.length = 0;
  const result = await callers.abort_conversation({ conversationId: "1" });
  // 后序：孙 3 → 子 2 → 根 1（4 已 idle：no-op，不调 abort，但记入 aborted）。
  assert.deepEqual(abortCalls.map((c) => c.id), ["3", "2", "1"]);
  for (const call of abortCalls) assert.equal(call.background, true, "应带 { background: true }");
  assert.deepEqual(result, { aborted: ["3", "2", "4", "1"], failed: [] });});

test("AC-3: 中止失败的会话进 failed（不阻断其余子孙），无子节点时 abort 自己", async () => {
  abortCalls.length = 0;
  failAbort.add("2");
  try {
    const result = await callers.abort_conversation({ conversationId: "1" });
    // 2 失败不阻断：3（2 的子孙）与 1（根）照常中止；4 idle no-op。
    assert.deepEqual(abortCalls.map((c) => c.id), ["3", "2", "1"]);
    assert.deepEqual(result.aborted, ["3", "4", "1"]);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].id, "2");
    assert.match(result.failed[0].error, /中止失败/);
  } finally {
    failAbort.delete("2");
  }
  // 叶子为根：无子节点 → abort 自己（3 running、无子）。
  abortCalls.length = 0;
  const leaf = await callers.abort_conversation({ conversationId: "3" });
  assert.deepEqual(abortCalls.map((c) => c.id), ["3"]);
  assert.deepEqual(leaf, { aborted: ["3"], failed: [] });
  // 不存在的根 → 可读错误。
  await assert.rejects(() => callers.abort_conversation({ conversationId: 999 }), /Conversation not found: 999/);
});

// ── AC-6：缓存语义（查询走缓存，abort 不吃缓存）────────────────────────
test("AC-6: 查询类走 10s 缓存；abort_conversation 实时重建不吃缓存", async () => {
  // 先暖缓存：此刻缓存里是「1 下没有 9」的旧森林。
  await callers.list_alive_conversation_trees();
  // 缓存有效期内新增一个刚 spawn 的会话 9（running，挂在 2 下）。
  metas[9] = { project: "demo", actorType: "agent", actorName: "drifter", agentPath: "demo/lead/worker/drifter", agentDepth: 3, source: "subagent", title: "drifter", parentConversationId: "2", createdAt: ago(0) };
  metas[9].lastActivityAt = ago(0);
  lives[9] = { run: {}, tools: [] };
  try {
    // show 走缓存：TTL 内看不到刚 spawn 的 9（滞后至多 10 秒）。
    const stale = await callers.show_conversation_tree({ conversationId: "1" });
    assert.equal(flatten([stale.tree]).some((n) => n.id === "9"), false, "查询类应命中 10s 缓存");
    // abort 不吃缓存：实时重建能看到 9，并对它真实下发 abort。
    abortCalls.length = 0;
    const result = await callers.abort_conversation({ conversationId: "1" });
    assert.ok(abortCalls.some((c) => c.id === "9"), "abort 应实时看到新子会话并中止");
    assert.ok(result.aborted.includes("9"));
  } finally {
    delete metas[9];
    delete lives[9];
  }
});