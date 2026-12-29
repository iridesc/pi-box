// 票 #59：subagent 派发可选新建独立会话（session=reuse|new）+ 一名多会话注册表与旧数据迁移。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-subagent-session-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const { makeSubagentTool, Subagents, migrateSubagents, currentSessionOf, allSessionsOf } = await import("../src/subagent-extension.mjs");
const { saveAgentFile } = await import("../src/agents.mjs");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { backfillLegacySpawnedSessions } = await import("../src/box-snapshot.mjs");
const { renameAgentReferences, syncSubagentInstances } = await import("../src/harness.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

/** 假 api：每个子会话分配新的 id，注册表 state 走与生产一致的 tx.doc(Subagents) 读写。 */
function fakeApi({ cwd, meta = {}, state = { agents: {}, reporters: {} }, firstChildId = 100 }) {
  const captured = { tasks: [], childIds: [], childAgent: new Map(), childMeta: new Map() };
  let nextChildId = firstChildId;
  const docFor = (def, id) => {
    if (def === ConversationMeta) {
      if (id === 44) return meta;
      if (!captured.childMeta.has(id)) captured.childMeta.set(id, {});
      return captured.childMeta.get(id);
    }
    if (def === Subagents || def?.kind === "pibox.subagents") return state;
    if (!captured.childAgent.has(id)) captured.childAgent.set(id, {});
    return captured.childAgent.get(id);
  };
  return {
    captured,
    api: {
      conversationId: 44,
      env: { cwd },
      snapshot: async (def, id) => structuredClone(docFor(def, id)),
      commit: async (change) => change({
        doc: async (def, id) => docFor(def, id),
        entry: async () => null,
        createTask: async (definition, input) => {
          captured.tasks.push({ definition: definition.definition?.name ?? definition?.name, input });
          return 900 + captured.tasks.length;
        },
        createConversation: async () => {
          const id = nextChildId++;
          captured.childIds.push(id);
          return { id };
        },
      }),
    },
  };
}

const project = "session-tree";
const cwd = join(process.env.PI_BOX_WORKSPACE, project);
await mkdir(cwd, { recursive: true });
// 票 #156：定义存储在数据库；种子写入之前先绑定存储层。
const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
await initProvider();
const { harness, context, mcpBridge } = await createHarness();

await saveAgentFile(project, "lead", "project", { tools: ["read"], instructions: "第一层" });
await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "第二层" }, "lead/web");

const meta = { project, actorType: "agent", actorName: "lead", agentPath: "lead", agentDepth: 1 };
const tool = makeSubagentTool(() => ({ name: "pi-box" }));

test("AC-2：spawn 缺 session 报错；session=reuse 沿用当前会话（没有则新建），回执正文带会话标识", async () => {
  const state = { agents: {}, reporters: {} };
  const { api, captured } = fakeApi({ cwd, meta, state });

  // 票 #284（AC-2）：缺 session 直接报错，不创建会话、不改状态
  const missing = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "没声明" }, api, {});
  assert.match(missing.output[0].text, /spawn must declare session/);
  assert.deepEqual(captured.childIds, [], "缺 session 不创建会话");
  assert.deepEqual(captured.tasks, []);

  // 第一次 spawn（session=reuse）：没有既有会话 → 新建
  const first = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "第一件事", session: "reuse" }, api, {});
  assert.equal(first.output[0].text, "已启动 web（新会话 #100）");
  assert.deepEqual(captured.tasks.at(-1).input, { name: "web", conversationId: 100, message: "第一件事", followUp: false });
  assert.equal(state.agents.web.current, 100);

  // 第二次 spawn（session=reuse）：复用当前会话并排队
  const second = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "第二件事", session: "reuse" }, api, {});
  assert.equal(second.output[0].text, "已复用 web 的会话 #100 并发送任务");
  assert.deepEqual(captured.tasks.at(-1).input, { name: "web", conversationId: 100, message: "第二件事", followUp: true });
  assert.deepEqual(captured.childIds, [100], "reuse 路径不应再建新会话");
  // 只存在当前一个会话
  assert.deepEqual(Object.keys(state.agents.web.sessions), ["100"]);
});

test("AC-2/AC-3/AC-4：session=new 每次新建独立会话，立即开工（steer），并成为新的当前会话", async () => {
  const state = { agents: {}, reporters: {} };
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 200 });

  await tool.execute({ action: "spawn", title: "干活", name: "web", message: "旧任务", session: "reuse" }, api, {});
  assert.equal(state.agents.web.current, 200);

  // session=reuse：沿用当前会话
  const reuse = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "重复任务", session: "reuse" }, api, {});
  assert.equal(reuse.output[0].text, "已复用 web 的会话 #200 并发送任务");
  assert.deepEqual(captured.tasks.at(-1).input, { name: "web", conversationId: 200, message: "重复任务", followUp: true });
  assert.equal(state.agents.web.current, 200);

  // session=new：新建 #201，不排队（followUp:false → steer 立即开工），成为新的当前会话
  const fresh = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "并发任务", session: "new" }, api, {});
  assert.equal(fresh.output[0].text, "已启动 web（新会话 #201）");
  assert.deepEqual(captured.tasks.at(-1).input, { name: "web", conversationId: 201, message: "并发任务", followUp: false });
  assert.equal(state.agents.web.current, 201);
  // 注册表里两个会话并存，旧的仍在（没被覆盖）
  assert.deepEqual(Object.keys(state.agents.web.sessions).sort(), ["200", "201"]);
  assert.equal(state.agents.web.sessions["200"].conversationId, 200);
  assert.equal(state.agents.web.sessions["201"].conversationId, 201);

  // 新建的子会话有自己的身份元数据（与既有会话隔离）
  assert.equal(captured.childMeta.get(201).agentPath, "lead/web");
  assert.equal(captured.childMeta.get(201).actorName, "web");
  assert.equal(captured.childMeta.get(201).parentConversationId, "44");
  assert.equal(captured.childMeta.get(200).agentPath, "lead/web", "既有会话的元数据不受新会话影响");

  // 再 new 一次：又建一个新会话 #202，当前指针再推进
  const fresh2 = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "第三个任务", session: "new" }, api, {});
  assert.equal(fresh2.output[0].text, "已启动 web（新会话 #202）");
  assert.equal(state.agents.web.current, 202);
  assert.deepEqual(Object.keys(state.agents.web.sessions).sort(), ["200", "201", "202"]);

  // send 走当前会话（#202）
  await tool.execute({ action: "send", name: "web", message: "跟进" }, api, {});
  assert.deepEqual(captured.tasks.at(-1).input, { name: "web", conversationId: 202, message: "跟进", followUp: false });

  // 再 spawn session=reuse：沿用当前会话 #202（不是最早那个）
  const afterNew = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "回到当前", session: "reuse" }, api, {});
  assert.equal(afterNew.output[0].text, "已复用 web 的会话 #202 并发送任务");
  assert.deepEqual(captured.tasks.at(-1).input, { name: "web", conversationId: 202, message: "回到当前", followUp: true });
});

test("AC-3：session=new 只影响该 Agent 名下会话，不干扰其它 Agent 的当前会话", async () => {
  const state = {
    agents: {
      web: { path: "lead/web", current: 50, sessions: { 50: { conversationId: 50, reported: [] } } },
      ops: { path: "lead/ops", current: 60, sessions: { 60: { conversationId: 60, reported: [] } } },
    },
    reporters: {},
  };
  await saveAgentFile(project, "ops", "project", { tools: ["read"], instructions: "运维" }, "lead/ops");
  const { api } = fakeApi({ cwd, meta, state, firstChildId: 300 });
  const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "新会话", session: "new" }, api, {});
  assert.equal(result.output[0].text, "已启动 web（新会话 #300）");
  assert.equal(state.agents.web.current, 300);
  assert.equal(state.agents.ops.current, 60);
  assert.deepEqual(Object.keys(state.agents.ops.sessions), ["60"]);
});

test("AC-5/AC-6：v1 注册表（一名一会话）升级后语义不变，新会话并列后两个都在", async () => {
  const v1 = {
    agents: { web: { conversationId: 58, reported: ["answer-1", "answer-2"], path: "lead/web" } },
    reporters: { 901: 901 },
  };
  const migrated = migrateSubagents(v1, 1);
  assert.equal(migrated.agents.web.path, "lead/web");
  assert.equal(migrated.agents.web.current, 58);
  assert.deepEqual(migrated.agents.web.sessions["58"], { conversationId: 58, reported: ["answer-1", "answer-2"] });
  assert.deepEqual(migrated.reporters, { 901: 901 });
  // 已是 v2 的值不动
  assert.equal(migrateSubagents(migrated, 2), migrated);

  // 升级后的数据接着用：reuse 命中旧会话（带旧去重记录），new 建新会话，旧会话与去重记录不丢
  const state = structuredClone(migrated);
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 400 });
  const reuse = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "接着干", session: "reuse" }, api, {});
  assert.equal(reuse.output[0].text, "已复用 web 的会话 #58 并发送任务");
  assert.deepEqual(captured.tasks.at(-1).input, { name: "web", conversationId: 58, message: "接着干", followUp: true });
  const fresh = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "新分支", session: "new" }, api, {});
  assert.equal(fresh.output[0].text, "已启动 web（新会话 #400）");
  assert.equal(state.agents.web.current, 400);
  assert.deepEqual(Object.keys(state.agents.web.sessions).sort(), ["400", "58"]);
  assert.deepEqual(state.agents.web.sessions["58"].reported, ["answer-1", "answer-2"], "旧会话的已回流去重记录不丢");
  assert.deepEqual(state.agents.web.sessions["400"].reported, []);
});

test("AC-6：v1 形态的注册项直接进写路径也不丢旧会话归属", async () => {
  // 未经 durable 迁移的 v1 形态（防御路径）：直接 spawn session=new 时应把旧会话收进 sessions。
  const state = { agents: { web: { conversationId: 58, reported: ["旧答案"], path: "lead/web" } }, reporters: {} };
  const { api } = fakeApi({ cwd, meta, state, firstChildId: 500 });
  const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "新会话", session: "new" }, api, {});
  assert.equal(result.output[0].text, "已启动 web（新会话 #500）");
  assert.equal(state.agents.web.current, 500);
  assert.deepEqual(Object.keys(state.agents.web.sessions).sort(), ["500", "58"]);
  assert.deepEqual(state.agents.web.sessions["58"].reported, ["旧答案"]);
});

test("AC-4：reuse 回执正文也带会话标识（send 之外两种路径都让模型可引用会话）", async () => {
  const state = { agents: {}, reporters: {} };
  const { api } = fakeApi({ cwd, meta, state, firstChildId: 600 });
  const created = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "开工", session: "new" }, api, {});
  assert.match(created.output[0].text, /#600/);
  const reused = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "继续", session: "reuse" }, api, {});
  assert.match(reused.output[0].text, /#600/);
  // details 仍带会话 id（结构化字段保留，但不是唯一途径）
  assert.deepEqual(created.details, { name: "web", conversationId: 600 });
  assert.deepEqual(reused.details, { name: "web", conversationId: 600 });
});

test("AC-5：当前会话指针推进后，旧会话仍在注册表（allSessionsOf/currentSessionOf 一致）", () => {
  const entry = {
    path: "lead/web",
    current: 201,
    sessions: { 200: { conversationId: 200, reported: [] }, 201: { conversationId: 201, reported: [] } },
  };
  assert.equal(currentSessionOf(entry).conversationId, 201);
  assert.deepEqual(allSessionsOf(entry).map((s) => s.conversationId).sort(), [200, 201]);
  // v1 形态兼容读取
  const v1Entry = { conversationId: 7, reported: [], path: "lead/web" };
  assert.equal(currentSessionOf(v1Entry).conversationId, 7);
  assert.deepEqual(allSessionsOf(v1Entry).map((s) => s.conversationId), [7]);
});

// ── AC-5：既有运行时读取处适配新结构（定义同步刷新 / 遗留归属回填 / 改名迁移）──────

test("AC-5：定义同步刷新会刷新同名 Agent 名下的全部会话（不止当前会话）", async () => {
  // 该 setup 里 lead 已保存；会话 1 是主会话（ownerless，cwd 命中项目），
  // Subagents 里 web 名下并列两个会话 200/201。
  const state = {
    agents: {
      web: {
        path: "lead/web",
        current: 201,
        sessions: { 200: { conversationId: 200, reported: [] }, 201: { conversationId: 201, reported: [] } },
      },
    },
    reporters: {},
  };
  const configured = [];
  const harness = {
    commit: async (fn) => fn({
      scanConversations: async () => ({ items: [{ id: 1, owner: null }] }),
      // configure(tx, conversationId, ...) 走 tx.doc(AgentDoc) 写配置
      doc: async (def, id) => {
        if (def === AgentDoc) {
          if (!configured.includes(id)) configured.push(id);
          return {};
        }
        return {};
      },
    }),
    snapshot: async (def, id) => {
      if (def === AgentDoc) return { cwd };
      if (def === ConversationMeta) return { project, actorType: "assistant", actorName: "助理" };
      if (def === Subagents || def?.kind === "pibox.subagents") return state;
      return {};
    },
    conversation: async (id) => ({ reset: async () => {} }),
  };
  await syncSubagentInstances(harness, project, "lead/web", {});
  assert.deepEqual(configured.sort(), [200, 201], "同一 Agent 的两个会话都要被刷新");
});

test("AC-5：遗留会话归属回填遍历一名多会话的全部会话", async () => {
  const conversations = [
    { id: "1", project: "demo", actorType: "assistant", actorName: "助理" },
    { id: "2", project: "demo", actorType: null, actorName: null },
    { id: "3", project: "demo", actorType: null, actorName: null },
  ];
  const subDocs = {
    "1": {
      agents: {
        lead: {
          path: "lead",
          current: 3,
          sessions: { 2: { conversationId: 2, reported: [] }, 3: { conversationId: 3, reported: [] } },
        },
      },
    },
  };
  await backfillLegacySpawnedSessions(conversations, "demo", async (id) => subDocs[id]);
  for (const conv of [conversations[1], conversations[2]]) {
    assert.equal(conv.actorType, "agent");
    assert.equal(conv.agentName ?? conv.actorName, "lead");
    assert.equal(conv.agentPath, "lead");
    assert.equal(conv.agentDepth, 1);
    assert.equal(conv.parentConversationId, "1");
  }
});

test("AC-5：Agent 改名迁移保留一名多会话的 v2 结构（sessions/current 不丢）", async () => {
  const entry = {
    path: "lead/web",
    current: 201,
    sessions: {
      200: { conversationId: 200, reported: ["a"] },
      201: { conversationId: 201, reported: ["b"] },
    },
  };
  const subDocs = { 1: { agents: { web: entry }, reporters: {} } };
  const metas = { 1: null };
  const harness = {
    commit: async (fn) => fn({
      scanConversations: async () => ({ items: [{ id: 1 }] }),
      doc: async (def, id) => {
        if (def === Subagents || def?.kind === "pibox.subagents") return subDocs[id];
        return metas[id];
      },
    }),
    snapshot: async (def) => (def === AgentDoc ? { cwd } : null),
  };
  await renameAgentReferences(harness, { scope: "project", projectName: project, oldPath: "lead/web", newPath: "lead/renamed" });
  const moved = subDocs[1].agents.renamed;
  assert.equal(subDocs[1].agents.web, undefined);
  assert.equal(moved.path, "lead/renamed");
  assert.equal(moved.current, 201);
  assert.deepEqual(Object.keys(moved.sessions).sort(), ["200", "201"]);
  assert.deepEqual(moved.sessions["200"].reported, ["a"]);
  assert.deepEqual(moved.sessions["201"].reported, ["b"]);
});
