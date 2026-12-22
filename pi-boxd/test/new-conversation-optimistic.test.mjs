// 票 #384：新建会话乐观并入 + 兜底不误报。
// 覆盖：trackPendingConversation 并入占位并失效当前 actor 历史缓存（AC-3）、
// findConversationById / actorConversationList 兜底命中占位（AC-1/AC-2：
// /api/state 未返回前不再出现「会话已不存在」/空列表提示）、
// 快照带出真实会话后占位被移除（真实数据优先）、删除路径连占位一并清理（AC-4 不回退）。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";

const source = await loadFrontendSource();

const SLICED = ["actorConvCacheKey", "convMatchesActor", "actorConversationList",
  "findConversationById", "trackPendingConversation", "prunePendingConversations",
  "dropConversationFromHistoryCaches"];

/** 组装运行时：真实切片实现 + 注入 state / convHistoryCache / pendingConversations。 */
function makeRuntime(initialState, cache = new Map(), pending = new Map()) {
  // eslint-disable-next-line no-new-func
  const factory = new Function("state", "convHistoryCache", "pendingConversations", `
    ${SLICED.map((name) => sliceFunction(source, name)).join("\n")}
    return { actorConvCacheKey, actorConversationList, findConversationById,
      trackPendingConversation, prunePendingConversations, dropConversationFromHistoryCaches };
  `);
  return { state: initialState, rt: factory(initialState, cache, pending), cache, pending };
}

const assistantActor = { project: "demo", actorType: "assistant", actorName: "小助", agentPath: "小助", agentDepth: null };
const agentActor = { project: "demo", actorType: "agent", actorName: "coder", agentPath: "team/coder", agentDepth: 2 };

test("AC-3：trackPendingConversation 并入占位并失效当前 actor 的历史缓存条目", () => {
  const cacheKey = "demo\u0000assistant\u0000小助";
  const cache = new Map([[cacheKey, { items: new Map([["7", { id: "7" }]]), done: true, fetchedAt: Date.now() }],
    ["other-project", { items: new Map(), done: true, fetchedAt: Date.now() }]]);
  const { rt, cache: c, pending } = makeRuntime({ conversations: [] }, cache);
  rt.trackPendingConversation(assistantActor, "42");
  assert.ok(pending.has("42"), "占位会话必须并入 pendingConversations");
  const placeholder = pending.get("42");
  assert.equal(placeholder.project, "demo");
  assert.equal(placeholder.actorType, "assistant");
  assert.equal(placeholder.status, "idle");
  assert.equal(placeholder.source, "manual");
  assert.ok(placeholder.createdAt, "占位带 createdAt 才能进入时间分桶");
  assert.equal(c.has(cacheKey), false, "当前 actor 的历史缓存必须被失效（AC-3）");
  assert.equal(c.has("other-project"), true, "其它 actor 的缓存不受影响");
});

test("AC-1/AC-2：快照未含新会话时，findConversationById 兜底命中占位、列表含该条目", () => {
  // 旧快照：还没有新会话 42（/api/state 在途 / 在途 SSE 帧覆盖回旧值的场景）。
  const state = { conversations: [{ id: "7", project: "demo", actorType: "assistant", actorName: "小助", status: "idle" }] };
  const { rt } = makeRuntime(state);
  rt.trackPendingConversation(assistantActor, "42");
  const found = rt.findConversationById("42");
  assert.ok(found, "选中会话必须查得到，否则第三栏渲染「（会话已不存在）」");
  assert.equal(found.id, "42");
  const list = rt.actorConversationList(assistantActor);
  assert.deepEqual(list.map((c) => c.id).sort(), ["42", "7"], "第二栏列表必须立即包含新会话条目（data-conv-id=42）");
});

test("Agent 角色占位与 convMatchesActor 同口径：只出现在自己的 actor 列表里", () => {
  const { rt, pending } = makeRuntime({ conversations: [] });
  rt.trackPendingConversation(agentActor, "99");
  assert.equal(pending.get("99").agentPath, "team/coder");
  assert.equal(pending.get("99").agentDepth, 2);
  assert.deepEqual(rt.actorConversationList(agentActor).map((c) => c.id), ["99"]);
  const otherAgent = rt.actorConversationList({ project: "demo", actorType: "agent", actorName: "writer", agentPath: "writer" });
  assert.equal(otherAgent.length, 0, "别的 agent 的列表不得混入该占位");
  const assistant = rt.actorConversationList({ project: "demo", actorType: "assistant", actorName: "小助", agentPath: "小助" });
  assert.equal(assistant.length, 0, "assistant 的列表不得混入 agent 占位");
});

test("快照带出同 id 的真实会话后，prune 移除占位且真实字段优先", () => {
  const { state, rt } = makeRuntime({ conversations: [] });
  rt.trackPendingConversation(assistantActor, "42");
  // 快照仍没有新会话：占位保留（会话真实存在，只是不在瘦身窗口内）。
  rt.prunePendingConversations({ conversations: [] });
  assert.ok(rt.findConversationById("42"), "真实数据未出现前占位必须保留");
  // 快照带出真实会话：占位被移除，字段以真实数据为准。
  const real = { id: "42", project: "demo", actorType: "assistant", actorName: "定义名", title: "真实标题", status: "idle", source: "manual" };
  state.conversations = [real];
  rt.prunePendingConversations(state);
  assert.equal(rt.findConversationById("42"), real, "真实会话出现后以快照字段为准");
  assert.deepEqual(rt.actorConversationList(assistantActor)[0].title, "真实标题");
});

test("同 id 已有真实数据时占位不覆盖（历史缓存/快照字段优先）", () => {
  const cache = new Map([["demo\u0000assistant\u0000小助", {
    items: new Map([["42", { id: "42", project: "demo", actorType: "assistant", actorName: "小助", title: "缓存标题", status: "idle" }]]),
    done: true, fetchedAt: Date.now(),
  }]]);
  const { rt, pending } = makeRuntime({ conversations: [] }, cache);
  // 直接把占位塞进去（模拟 prune 前的共存窗口）：真实缓存条目必须优先。
  pending.set("42", { id: "42", project: "demo", actorType: "assistant", actorName: "占位名", status: "idle" });
  const list = rt.actorConversationList(assistantActor);
  assert.equal(list.length, 1);
  assert.equal(list[0].title, "缓存标题", "同 id 时历史缓存字段优先，占位不得覆盖");
});

test("AC-4：删除路径照旧——dropConversationFromHistoryCaches 连占位一并清理", () => {
  const cache = new Map([["demo\u0000assistant\u0000小助", {
    items: new Map([["42", { id: "42" }]]), done: true, fetchedAt: Date.now(),
  }]]);
  const { rt, pending } = makeRuntime({ conversations: [] }, cache);
  rt.trackPendingConversation(assistantActor, "42");
  rt.dropConversationFromHistoryCaches("42");
  assert.equal(pending.has("42"), false, "删除成功后占位不得继续冒充存在的会话");
  assert.equal(rt.findConversationById("42"), null);
});