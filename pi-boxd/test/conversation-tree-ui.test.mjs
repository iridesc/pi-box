// 票 #558（spec #555）：状态点与活跃会话弹窗改吃会话树同源 + 窗口 UI 可配。
//
// 覆盖 AC：
// - AC-1：三处展示统一从会话树森林派生（静态断言：tree.js / session-list.js
//         不再读快照 agentsStatus / assistantStatus；active-sessions.js 吃森林）；
// - AC-2：同一会话在会话列表与树节点上的 status / statusDetail 相等
//         （同一索引派生，行为级断言）；
// - AC-3：窗口偏好在 UI 有配置入口（system-drawer.js 静态断言 + 服务端归一化
//         已由 #556 / conversation-tree.test.mjs 钉住）；
// - 客户端缓存行为：TTL 门 / 签名判变 / 失败保留旧缓存 / 在途去重。
//
// conversation-tree.js 是零依赖模块（刻意不 import 其它前端文件），
// 直接 import 真实模块测试（cache-busting query 隔离模块态）；
// 弹窗/映射函数沿用既有 seam 从拼接源码切片。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WEB_DIR, loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();
const treeSrc = await readFile(join(WEB_DIR, "js", "tree.js"), "utf8");
const sessionListSrc = await readFile(join(WEB_DIR, "js", "session-list.js"), "utf8");
const systemDrawerSrc = await readFile(join(WEB_DIR, "js", "system-drawer.js"), "utf8");

// ─── fixture：一棵最小森林 ─────────────────────────────────────────────
const node = (over) => ({
  id: "1", title: null, actorName: null, actorType: "agent", agentPath: "w",
  project: "proj-a", owner: null, parentConversationId: null,
  status: "idle", statusDetail: null, lastActivityAt: null, children: [],
  ...over,
});

/** 每个场景 import 一份独立模块实例（query 参数绕开 ESM 缓存）。 */
let instanceSeq = 0;
async function freshModule() {
  instanceSeq += 1;
  return import(`../web/js/conversation-tree.js?t=${instanceSeq}`);
}

const originalFetch = globalThis.fetch;

// ─── AC-1：静态断言 —— 三处展示不再各自读快照状态字段 ─────────────

test("AC-1：tree.js 状态点改吃树索引，不再读快照 agentsStatus / assistantStatus", () => {
  assert.ok(!treeSrc.includes("state?.agentsStatus"), "tree.js 不应再读 agentsStatus");
  assert.ok(!treeSrc.includes("state?.assistantStatus"), "tree.js 不应再读 assistantStatus");
  assert.ok(treeSrc.includes('actorStatusFromTree(conversationTreeIndex(), proj, "assistant")'),
    "助理行状态点应从树索引聚合");
  assert.ok(treeSrc.includes('actorStatusFromTree(conversationTreeIndex(), proj, "agent", a.path)'),
    "Agent 行状态点应从树索引聚合");
});

test("AC-1：session-list.js 状态点改吃 treeConversationStatus", () => {
  assert.ok(sessionListSrc.includes("treeConversationStatus(conversationTreeIndex()"),
    "会话列表行状态点应从树索引取状态");
});

test("AC-3：系统设置 → 偏好 有会话窗口（分钟）配置入口，保存经 /api/prefs", async () => {
  assert.ok(systemDrawerSrc.includes("conversationWindowMinutes"),
    "偏好区应有 conversationWindowMinutes 配置项");
  assert.ok(systemDrawerSrc.includes('t("system.conversationWindowMinutes")') && t("system.conversationWindowMinutes") === "会话窗口（分钟）", "应有中文标签（票 #733 走 i18n key）");
  assert.ok(systemDrawerSrc.includes("savePrefsPatch({ conversationWindowMinutes:"),
    "保存应走 savePrefsPatch（POST /api/prefs）");
  // 保存后强制刷新树缓存（fresh），窗口改动立即生效。
  assert.ok(systemDrawerSrc.includes("ensureConversationTree({ fresh: true })"),
    "保存后应 fresh 刷新会话树");
});

// ─── 纯函数：flatten / actor 聚合 / 单会话状态 ────────────────────────

test("flattenConversationTrees：id → { node, ancestors, depth }，depth 从 1 起", async () => {
  const { flattenConversationTrees } = await freshModule();
  const root = node({ id: "1", actorType: "assistant" });
  const child = node({ id: "2", parentConversationId: "1" });
  const grand = node({ id: "3", parentConversationId: "2" });
  root.children.push(child);
  child.children.push(grand);
  const index = flattenConversationTrees([root]);
  assert.deepEqual([...index.get("3").ancestors.map((a) => a.id)], ["1", "2"]);
  assert.equal(index.get("3").depth, 3);
  assert.equal(index.get("1").depth, 1);
  assert.deepEqual(index.get("1").ancestors, []);
});

test("actorStatusFromTree：agent 按 (agentPath ?? actorName) 匹配，多会话收集状态集合（票 #742）", async () => {
  const { flattenConversationTrees, actorStatusFromTree } = await freshModule();
  const index = flattenConversationTrees([
    node({ id: "1", agentPath: "w", actorName: "w", status: "running" }),
    node({ id: "2", agentPath: "w", actorName: "w", status: "queued" }),
    node({ id: "3", agentPath: "other", actorName: "other", status: "running" }),
    node({ id: "4", actorType: "assistant", agentPath: null, status: "waiting-tool" }),
  ]);
  // 集合口径（票 #742 AC-1）：running + queued 并存收集成集合，不再取最活跃单值
  //（票 #741 AC-4 的 rank 排序只保留在后端 aggregateActorStatus 参照表，AC-8）。
  assert.deepEqual(actorStatusFromTree(index, "proj-a", "agent", "w"),
    { statuses: ["running", "queued"], conversationIds: ["1", "2"] });
  // 无匹配 → null（不渲染状态点）。
  assert.equal(actorStatusFromTree(index, "proj-a", "agent", "ghost"), null);
  assert.equal(actorStatusFromTree(index, "proj-b", "agent", "w"), null);
  assert.equal(actorStatusFromTree(null, "proj-a", "agent", "w"), null);
  // 助理行：按 actorType === "assistant"。
  assert.deepEqual(actorStatusFromTree(index, "proj-a", "assistant"),
    { statuses: ["waiting-tool"], conversationIds: ["4"] });
});

test("actorStatusFromTree：同色去重（票 #742 AC-3）——2 个 running 会话仍只 1 个状态元素", async () => {
  const { flattenConversationTrees, actorStatusFromTree } = await freshModule();
  const index = flattenConversationTrees([
    node({ id: "1", agentPath: "w", actorName: "w", status: "running" }),
    node({ id: "2", agentPath: "w", actorName: "w", status: "running" }),
    node({ id: "3", agentPath: "w", actorName: "w", status: "stuck" }),
    node({ id: "4", agentPath: "w", actorName: "w", status: "error" }),
  ]);
  // running 去重为 1 个；stuck 与 error 都保留在集合里（同色合并在渲染层做）。
  assert.deepEqual(actorStatusFromTree(index, "proj-a", "agent", "w"),
    { statuses: ["running", "stuck", "error"], conversationIds: ["1", "2", "3", "4"] });
});

test("actorStatusFromTree：降级节点（status=null）不参与排序但保留 id；历史会话按 actorName 匹配", async () => {
  const { flattenConversationTrees, actorStatusFromTree } = await freshModule();
  const index = flattenConversationTrees([
    node({ id: "7", actorType: null, status: null, agentPath: null }), // 降级节点
    node({ id: "8", agentPath: null, actorName: "legacy", status: "idle" }), // 历史会话：agentPath 缺省
  ]);
  const degraded = actorStatusFromTree(index, "proj-a", "agent", "7");
  assert.deepEqual(degraded, null, "只有降级节点 → 状态未知 → 不渲染");
  // (agentPath ?? actorName) 匹配：agentPath 为 null 时用 actorName。
  assert.deepEqual(actorStatusFromTree(index, "proj-a", "agent", "legacy"),
    { statuses: ["idle"], conversationIds: ["8"] });
  void degraded;
});

test("#741 AC-4：ACTOR_STATUS_RANK 前后端同一张表：无 pending，queued < running，stuck 最高", async () => {
  const webSrc = await readFile(join(WEB_DIR, "js", "conversation-tree.js"), "utf8");
  const beSrc = await readFile(new URL("../src/box-snapshot.mjs", import.meta.url), "utf8");
  const extract = (src, file) => {
    const m = /const ACTOR_STATUS_RANK = \{([^}]+)\};/.exec(src);
    assert.ok(m, `${file} 应有 ACTOR_STATUS_RANK 声明`);
    return Object.fromEntries(m[1].split(",").map((entry) => {
      const [key, value] = entry.trim().split(":");
      return [key.replace(/"/g, ""), Number(value)];
    }));
  };
  const webRank = extract(webSrc, "conversation-tree.js");
  const beRank = extract(beSrc, "box-snapshot.mjs");
  // 同一张表（两处必须同步改）。
  assert.deepEqual(webRank, beRank);
  // pending 已删除（会话状态里已不存在；PARKED_SLOT_STATUSES 的槽状态 pending 不在此表）。
  assert.equal("pending" in webRank, false, "ACTOR_STATUS_RANK 不应再含 pending");
  assert.equal("pending" in beRank, false, "后端 ACTOR_STATUS_RANK 不应再含 pending");
  // 顺序：stuck > running > waiting-tool > queued > error > idle。
  assert.ok(webRank.stuck > webRank.running, "stuck 应高于 running");
  assert.ok(webRank.running > webRank["waiting-tool"], "running 应高于 waiting-tool");
  assert.ok(webRank["waiting-tool"] > webRank.queued, "waiting-tool 应高于 queued（queued 不压过活跃档）");
  assert.ok(webRank.queued > webRank.error, "queued 应高于 error");
  assert.ok(webRank.error > webRank.idle, "error 应高于 idle");
});

test("treeConversationStatus：树上有节点用节点值；不在树上 = 非种子 = idle（确定性推导）", async () => {
  const { flattenConversationTrees, treeConversationStatus } = await freshModule();
  const index = flattenConversationTrees([
    node({ id: "5", status: "waiting-tool", statusDetail: "waiting-subagent" }),
  ]);
  assert.deepEqual(treeConversationStatus(index, "5"),
    { status: "waiting-tool", statusDetail: "waiting-subagent" });
  assert.deepEqual(treeConversationStatus(index, "99"), { status: "idle", statusDetail: null });
  assert.deepEqual(treeConversationStatus(null, "5"), { status: "idle", statusDetail: null });
});

// ─── AC-2：一致性 —— 同一会话在会话列表与弹窗/树上的 status 相等 ────

test("AC-2：会话列表状态点与弹窗节点吃同一索引，同一会话 status/statusDetail 相等", async () => {
  const { flattenConversationTrees, treeConversationStatus } = await freshModule();
  // 会话列表侧：状态 → 点形态映射用真实实现（unread.js 切片，纯函数）。
  const dotRuntime = new Function(`
    ${sliceFunction(source, "isHumanFacingConversation")}
    ${sliceFunction(source, "conversationStatusDotPresentation")}
    return { conversationStatusDotPresentation };
  `)();
  const forest = [node({
    id: "5", status: "waiting-tool", statusDetail: "waiting-subagent", actorName: "w",
  })];
  const index = flattenConversationTrees(forest);
  const conv = { id: 5, status: "running", statusDetail: null, humanIntervened: true };

  // 会话列表行：treeConversationStatus 覆盖快照字段后进映射。
  const treeStatus = treeConversationStatus(index, conv.id);
  const presentation = dotRuntime.conversationStatusDotPresentation(
    { ...conv, ...treeStatus }, { unread: false },
  );
  // 树节点上同一会话的状态。
  const treeNode = index.get("5").node;

  assert.equal(presentation.kind, "running");
  assert.equal(presentation.label, "运行中");
  // 同一会话：列表读到的 status/statusDetail 与树节点逐字段相等（AC-2）。
  assert.equal(treeStatus.status, treeNode.status);
  assert.equal(treeStatus.statusDetail, treeNode.statusDetail);
  // 对照：若直接读快照 conversations[] 的旧值会得到不同结果——
  // 证明状态确实改吃了树（同源），而不是碰巧一致。
  assert.notEqual(conv.status, treeNode.status, "快照旧值与树值不同（fixture 有意错开）");
});

// ─── 客户端缓存行为 ───────────────────────────────────────────────────

test("ensureConversationTree：首拉建索引；TTL 内不再发请求；签名相同不触发重绘", async () => {
  let calls = 0;
  const trees = [node({ id: "1", status: "running" })];
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: true, json: async () => ({ trees }) };
  };
  const mod = await freshModule();
  try {
    assert.equal(await mod.ensureConversationTree(), true, "首拉到数据 → true");
    assert.equal(mod.conversationTreeIndex().get("1").node.status, "running");
    assert.equal(calls, 1);
    // TTL 内：不发请求、返回 false。
    assert.equal(await mod.ensureConversationTree(), false);
    assert.equal(calls, 1, "TTL 内不应再发请求");
    // TTL 过期但数据没变：发请求、签名相同 → false（不重绘）。
    shiftClock(mod.CONVERSATION_TREE_TTL_MS + 1);
    assert.equal(await mod.ensureConversationTree(), false);
    assert.equal(calls, 2);
    // 数据变了 → true。
    trees.push(node({ id: "2" }));
    shiftClock(mod.CONVERSATION_TREE_TTL_MS + 1);
    assert.equal(await mod.ensureConversationTree(), true);
    assert.equal(mod.conversationTreeIndex().size, 2);
  } finally {
    restoreClock();
    globalThis.fetch = originalFetch;
  }
});

test("ensureConversationTree：失败保留旧缓存；fresh 跳过 TTL 门；在途去重", async () => {
  let calls = 0;
  let failNext = false;
  let releaseInflight = null;
  const trees = [node({ id: "1", status: "running" })];
  globalThis.fetch = async () => {
    calls += 1;
    if (failNext) return { ok: false };
    if (releaseInflight) await releaseInflight;
    return { ok: true, json: async () => ({ trees }) };
  };
  const mod = await freshModule();
  try {
    assert.equal(await mod.ensureConversationTree(), true);
    // 失败：返回 false 且旧索引保留。
    failNext = true;
    shiftClock(mod.CONVERSATION_TREE_TTL_MS + 1);
    assert.equal(await mod.ensureConversationTree(), false);
    assert.equal(mod.conversationTreeIndex().get("1").node.status, "running", "失败保留旧缓存");
    // fresh 跳过 TTL 门（不 shift 时钟也发请求）；数据有变 → true。
    failNext = false;
    trees.push(node({ id: "9" }));
    const callsBefore = calls;
    assert.equal(await mod.ensureConversationTree({ fresh: true }), true);
    assert.ok(calls > callsBefore, "fresh 应绕过 TTL 门发请求");
    assert.equal(mod.conversationTreeIndex().size, 2);
    // 在途去重：并发调用共享同一个 Promise（只发一次请求）。
    shiftClock(mod.CONVERSATION_TREE_TTL_MS + 1);
    trees.push(node({ id: "10" })); // 数据有变，本次拉取应返回 true。
    let unblock;
    releaseInflight = new Promise((resolve) => { unblock = resolve; });
    const p1 = mod.ensureConversationTree();
    const p2 = mod.ensureConversationTree();
    unblock();
    assert.deepEqual(await Promise.all([p1, p2]), [true, true]);
    assert.equal(calls, callsBefore + 2, "在途去重：并发只发一次请求");
  } finally {
    restoreClock();
    globalThis.fetch = originalFetch;
  }
});

// Date.now 拨钟helper（模块在调用时读 Date.now，测试内临时偏移）。
const realNow = Date.now.bind(Date);
let clockOffset = 0;
function shiftClock(ms) { clockOffset += ms; }
function restoreClock() { clockOffset = 0; }
Date.now = () => realNow() + clockOffset;