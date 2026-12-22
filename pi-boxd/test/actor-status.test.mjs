// 左栏状态聚合：Agent 与助理两份状态，同名多会话取最活跃的那一个。
import test from "node:test";
import assert from "node:assert/strict";
import { aggregateActorStatus, backfillLegacySpawnedSessions } from "../src/box-snapshot.mjs";
import { directParentAgentPath } from "../src/agent-parent.mjs";

const conv = (id, actorType, actorName, status, source = "subagent") => ({ id, actorType, actorName, status, source });

test("不同路径的同名 Agent 按 agentPath 聚合，不串状态", () => {
  const { agents } = aggregateActorStatus([
    { ...conv("40", "agent", "web", "running"), agentPath: "lead/web" },
    { ...conv("41", "agent", "web", "idle"), agentPath: "ops/web" },
  ]);
  assert.equal(agents["lead/web"].status, "running");
  assert.equal(agents["ops/web"].status, "idle");
  assert.deepEqual(agents["lead/web"].conversationIds, ["40"]);
  assert.deepEqual(agents["ops/web"].conversationIds, ["41"]);
});

test("助理状态单独聚合，包含主会话/手动会话/定时任务派生的会话", () => {
  const { agents, assistant } = aggregateActorStatus([
    conv("1", "assistant", "助理", "idle", "main"),
    conv("2", "assistant", "助理", "running", "manual"),
    conv("3", "assistant", "助理", "waiting-tool", "schedule"),
  ]);
  assert.deepEqual(agents, {});
  assert.equal(assistant.status, "running"); // 最活跃的赢
  assert.equal(assistant.conversationId, "2");
  assert.deepEqual(assistant.conversationIds, ["1", "2", "3"]);
});

test("Agent 按名字分组，助理不混进 agents", () => {
  const { agents, assistant } = aggregateActorStatus([
    conv("10", "agent", "分镜", "pending"),
    conv("11", "agent", "分镜", "running"),
    conv("12", "agent", "文案", "idle"),
    conv("13", "assistant", "助理", "idle"),
  ]);
  assert.deepEqual(Object.keys(agents).sort(), ["分镜", "文案"].sort());
  assert.equal(agents["分镜"].status, "running");
  assert.deepEqual(agents["分镜"].conversationIds, ["10", "11"]);
  assert.equal(agents["文案"].status, "idle");
  assert.deepEqual(assistant.conversationIds, ["13"]);
});

test("没有助理会话时给出空闲空壳（前端照常渲染 ⚙）", () => {
  const { agents, assistant } = aggregateActorStatus([conv("20", "agent", "A", "idle")]);
  assert.equal(assistant.status, "idle");
  assert.equal(assistant.conversationId, null);
  assert.deepEqual(assistant.conversationIds, []);
  assert.equal(agents.A.status, "idle");
});

test("未知状态当作最低优先级，不覆盖已有状态", () => {
  const { assistant } = aggregateActorStatus([
    conv("30", "assistant", "助理", "waiting-tool"),
    conv("31", "assistant", "助理", "error"),
  ]);
  assert.equal(assistant.status, "waiting-tool");
  assert.deepEqual(assistant.conversationIds, ["30", "31"]);
});

test("历史派发会话按 Subagents 记录回填嵌套 Agent 路径与直接上级路径", async () => {
  const conversations = [
    { id: "1", project: "demo", actorType: "assistant", actorName: "助理" },
    { id: "2", project: "demo", actorType: null, actorName: null },
    { id: "3", project: "demo", actorType: null, actorName: null },
  ];
  const subDocs = {
    "1": { agents: { lead: { conversationId: 2, path: "lead" } } },
    "2": { agents: { web: { conversationId: 3, path: "lead/web" } } },
  };
  await backfillLegacySpawnedSessions(conversations, "demo", async (id) => subDocs[id]);
  const lead = conversations[1];
  assert.equal(lead.actorType, "agent");
  assert.equal(lead.actorName, "lead");
  assert.equal(lead.agentPath, "lead");
  assert.equal(lead.agentDepth, 1);
  assert.equal(lead.parentConversationId, "1");
  assert.equal(lead.parentAgentPath, null);
  const web = conversations[2];
  assert.equal(web.actorName, "web");
  assert.equal(web.agentPath, "lead/web");
  assert.equal(web.agentDepth, 2);
  assert.equal(web.parentConversationId, "2");
  assert.equal(web.parentAgentPath, "lead");
});

test("历史派发会话已有元数据时只补全后代，不覆盖自身归属", async () => {
  const conversations = [
    { id: "1", project: "demo", actorType: "assistant", actorName: "助理" },
    { id: "2", project: "demo", actorType: "agent", actorName: "lead", agentPath: "lead", agentDepth: 1 },
    { id: "3", project: "demo", actorType: null, actorName: null },
  ];
  const subDocs = {
    "1": { agents: { lead: { conversationId: 2, path: "lead" } } },
    "2": { agents: { web: { conversationId: 3, path: "lead/web" } } },
  };
  await backfillLegacySpawnedSessions(conversations, "demo", async (id) => subDocs[id]);
  assert.equal(conversations[2].agentPath, "lead/web");
  assert.equal(conversations[2].parentAgentPath, "lead");
});

test("已有元数据但缺直接上级路径的嵌套会话被补齐，父会话及其它归属不被覆盖", async () => {
  const conversations = [
    { id: "1", project: "demo", actorType: "assistant", actorName: "助理" },
    { id: "2", project: "demo", actorType: "agent", actorName: "lead", agentPath: "lead", agentDepth: 1, title: "lead" },
    { id: "3", project: "demo", actorType: "agent", actorName: "web", agentPath: "lead/web", agentDepth: 2, title: "lead/web" },
  ];
  const subDocs = {
    "1": { agents: { lead: { conversationId: 2, path: "lead" } } },
    "2": { agents: { web: { conversationId: 3, path: "lead/web" } } },
  };
  await backfillLegacySpawnedSessions(conversations, "demo", async (id) => subDocs[id]);
  assert.equal(conversations[2].parentAgentPath, "lead");
  assert.equal(conversations[2].title, "lead/web");
  assert.equal(conversations[1].parentAgentPath ?? null, null, "根层 Agent 的直接上级是助理，不写 Agent 路径");
});

test("父会话不在快照时，缺 parentAgentPath 的嵌套会话仍能由自身 Agent 路径推导直接上级", () => {
  assert.equal(directParentAgentPath({ actorType: "agent", actorName: "web", agentPath: "lead/web" }), "lead");
  assert.equal(directParentAgentPath({ actorType: "agent", actorName: "web", agentPath: "a/b/web", agentDepth: 3 }), "a/b");
  assert.equal(directParentAgentPath({ actorType: "agent", actorName: "lead", agentPath: "lead" }), null);
  assert.equal(directParentAgentPath({ actorType: "agent", actorName: "web", agentPath: "lead/web", parentAgentPath: "ops" }), "ops");
});
