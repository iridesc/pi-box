// 票 #69（#59 评审非阻塞项）：
// - F-1：send 上声明的 session 不再被静默忽略——明确报错（不发送、不建任务、不改状态）；
// - F-3：stop 不传 conversation 的级联停止，结构化字段回**当前会话**（不再是 sessions 第一场）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-send-stop-session-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const { makeSubagentTool, Subagents } = await import("../src/subagent-extension.mjs");
const { saveAgentFile } = await import("../src/agents.mjs");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { LiveDoc } = await import("@earendil-works/pi-durable");

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

const project = "send-stop-tree";
const cwd = join(process.env.PI_BOX_WORKSPACE, project);
await mkdir(cwd, { recursive: true });
const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
await initProvider();
const { harness, context, mcpBridge } = await createHarness();

await saveAgentFile(project, "lead", "project", { tools: ["read"], instructions: "第一层" });
await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "第二层" }, "lead/web");

const meta = { project, actorType: "agent", actorName: "lead", agentPath: "lead", agentDepth: 1 };
const tool = makeSubagentTool(() => ({ name: "pi-box" }));

/** 假 api：注册表 state 走 tx.doc(Subagents)；conversation(id) 记录被 abort 的会话。 */
function fakeApi({ state, live = {}, conversationId = 44 }) {
  const captured = { tasks: [], childIds: [], aborted: [] };
  let nextChildId = 900;
  const docFor = (def, id) => {
    if (def === ConversationMeta) return id === conversationId ? meta : {};
    if (def === Subagents || def?.kind === "pibox.subagents") return id === conversationId ? state : { agents: {}, reporters: {} };
    if (def === LiveDoc) return live[id] ?? {};
    return {};
  };
  const api = {
    conversationId,
    env: { cwd },
    snapshot: async (def, id) => structuredClone(docFor(def, id)),
    conversation: async (id) => ({ abort: async () => { captured.aborted.push(Number(id)); } }),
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
  };
  return { api, captured };
}

/** web 名下两场会话（键序上 #500 在前，当前会话是 #501）。 */
function twoSessionState() {
  return {
    agents: {
      web: {
        path: "lead/web",
        current: 501,
        sessions: {
          500: { conversationId: 500, reported: [] },
          501: { conversationId: 501, reported: [] },
        },
      },
    },
    reporters: {},
  };
}

// ── F-1：send 携带 session 明确报错，不静默忽略 ─────────────────────────────

test("F-1：send 携带 session=new → 明确报错（指向 spawn），不发送、不建任务、不改状态", async () => {
  const state = twoSessionState();
  const before = JSON.stringify(state);
  const { api, captured } = fakeApi({ state });

  const result = await tool.execute({ action: "send", name: "web", message: "跟进", session: "new" }, api, {});
  const text = result.output[0].text;
  assert.match(text, /session is only meaningful for spawn/, "错误正文说明 session 只在 spawn 有意义");
  assert.match(text, /session=new/, "错误正文回显本次携带的值");
  assert.match(text, /use spawn/, "错误正文给出出路（改用 spawn）");
  assert.equal(result.details, undefined, "报错路径不返回会话 details");
  assert.deepEqual(captured.tasks, [], "不创建任何任务（消息没有被发送）");
  assert.deepEqual(captured.childIds, [], "不创建任何会话");
  assert.equal(JSON.stringify(state), before, "不改任何状态");
});

test("F-1：send 携带 session=reuse 同样明确报错（不是只有 new 才拦）", async () => {
  const state = twoSessionState();
  const { api, captured } = fakeApi({ state });
  const result = await tool.execute({ action: "send", name: "web", message: "跟进", session: "reuse" }, api, {});
  assert.match(result.output[0].text, /session is only meaningful for spawn/);
  assert.deepEqual(captured.tasks, []);
});

test("F-1（回归）：send 不带 session 行为不变；spawn 的 session 语义不受影响", async () => {
  const state = twoSessionState();
  const { api, captured } = fakeApi({ state });
  const sent = await tool.execute({ action: "send", name: "web", message: "跟进" }, api, {});
  assert.match(sent.output[0].text, /已发送给 web（会话 #501）/, "不带 session 的 send 照旧发当前会话");
  const spawned = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "新起一场", session: "new" }, api, {});
  assert.match(spawned.output[0].text, /已启动 web（新会话 #900）/, "spawn 的 session=new 语义不变");
});

// ── F-3：stop 级联停止的结构化字段指向当前会话 ─────────────────────────────

test("F-3：stop 不传 conversation → 级联停全部会话，details 指向当前会话（#501，而非 sessions 第一场 #500）", async () => {
  const state = twoSessionState();
  const live = { 500: { run: { id: 1 } }, 501: { run: { id: 2 } } };
  const { api, captured } = fakeApi({ state, live });

  const result = await tool.execute({ action: "stop", name: "web" }, api, {});
  assert.match(result.output[0].text, /已停止 web/, "正文口径不变");
  // 全部会话仍被停（行为不回退）
  assert.deepEqual([...captured.aborted].sort((a, b) => a - b), [500, 501]);
  // 结构化字段：当前会话 #501（票 #60 AC-1 口径），不是对象键序上的第一场 #500
  assert.deepEqual(result.details, { name: "web", conversationId: 501 });
});

test("F-3（回归）：stop 传 conversation 时 details 仍指向那一场指定会话", async () => {
  const state = twoSessionState();
  const { api, captured } = fakeApi({ state });
  const result = await tool.execute({ action: "stop", name: "web", conversation: 500 }, api, {});
  assert.match(result.output[0].text, /已停止 web 的会话 #500/);
  assert.deepEqual(captured.aborted, [500]);
  assert.deepEqual(result.details, { name: "web", conversationId: 500 });
});