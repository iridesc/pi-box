// S3 seam：多层级派发（票 #6）。
// 验证：会话层级身份（agentPath/agentDepth）落到子会话、按当前会话的层级校验直属关系、
// Agent 会话保留派发能力（工具装配）、跨层/跨父派发被拒。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-hierarchy-dispatch-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
await initProvider();
const { harness, context, mcpBridge } = await createHarness();

const { makeSubagentTool, Subagents } = await import("../src/extension.mjs");
const { saveAgentFile, setToolCatalog, resolveSessionToolsForAgent } = await import("../src/agents.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");

// 工具目录注入（生产里由 harness 在装完扩展后做；这里手动注入 subagent 以便装配检查）。
setToolCatalog([{ extension: { name: "pi-box-subagent" }, tool: { name: "subagent", parameters: {}, execute: async () => ({}) } }]);

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

/** 迷你 fake api：按 (doc 定义, id) 维护文档内容，记录任务与配置，不真的建会话。 */
function fakeApi({ cwd, meta = {}, state = { agents: {}, reporters: {} } }) {
  const docs = new Map();
  const captured = { tasks: [], childAgent: null, childMeta: null, childId: 77 };
  const docFor = (def, id) => {
    if (def === ConversationMeta) {
      if (id === 44) return { ...meta };
      if (!docs.has(`meta:${id}`)) docs.set(`meta:${id}`, {});
      const d = docs.get(`meta:${id}`);
      captured.childMeta = d;
      return d;
    }
    if (def === Subagents || def?.kind === "pibox.subagents") return state;
    if (def === AgentDoc) {
      if (!docs.has(`agent:${id}`)) docs.set(`agent:${id}`, {});
      const d = docs.get(`agent:${id}`);
      if (id === captured.childId) captured.childAgent = d;
      return d;
    }
    if (!docs.has(def)) docs.set(def, {});
    return docs.get(def);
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
          captured.tasks.push({ definition, input });
          return 901;
        },
        createConversation: async () => ({ id: captured.childId }),
      }),
    },
  };
}

test("第一层 Agent 派发给自己的直属 Agent：子会话落 agentPath/agentDepth，且不丢派发扩展", async () => {
  const project = "two-level";
  const cwd = join(process.env.PI_BOX_WORKSPACE, project);
  await mkdir(cwd, { recursive: true });
  await saveAgentFile(project, "research", "project", { tools: ["read"], instructions: "研究" });
  await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "抓取" }, "research/web");

  const state = { agents: {}, reporters: {} };
  const meta = { project, actorType: "agent", actorName: "research", agentPath: "research", agentDepth: 1 };
  const { api, captured } = fakeApi({ cwd, meta, state });
  const tool = makeSubagentTool(() => ({ name: "pi-box" }));
  const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "抓取网页", session: "new" }, api, {});
  assert.equal(result.output[0].text, "已启动 web（新会话 #77）");
  assert.equal(state.agents.web.path, "research/web");
  // 子会话的层级身份
  assert.equal(captured.childMeta.agentPath, "research/web");
  assert.equal(captured.childMeta.agentDepth, 2);
  assert.equal(captured.childMeta.actorName, "web");
  assert.equal(captured.childMeta.title, "干活");
  // 只移除 pi-box 主扩展：派发扩展 pi-box-subagent 不在移除列表里
  assert.deepEqual(captured.childAgent.extensions?.remove, ["pi-box"]);
  // 子会话的工具：web 无下级 → 不带 subagent
  assert.deepEqual(captured.childAgent.tools, ["read"]);
});

test("第二层 Agent 的会话也拿到 subagent 工具（当它有直属 Agent）", async () => {
  const project = "three-level";
  const cwd = join(process.env.PI_BOX_WORKSPACE, project);
  await mkdir(cwd, { recursive: true });
  await saveAgentFile(project, "research", "project", { tools: ["read"], instructions: "研究" });
  await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "抓取" }, "research/web");
  await saveAgentFile(project, "seo", "project", { tools: ["read"], instructions: "SEO" }, "research/web/seo");

  const meta = { project, actorType: "agent", actorName: "research", agentPath: "research", agentDepth: 1 };
  const { api, captured } = fakeApi({ cwd, meta });
  const tool = makeSubagentTool(() => ({ name: "pi-box" }));
  const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "抓取网页", session: "new" }, api, {});
  assert.equal(result.output[0].text, "已启动 web（新会话 #77）");
  // web 有直属 seo → 工具装配里有 subagent（否则第二层无法再派发）
  assert.deepEqual(captured.childAgent.tools, ["read", "subagent"]);

  // 第二层再派发：身份是 research/web，子路径 research/web/seo，深度 3
  const state2 = { agents: {}, reporters: {} };
  const meta2 = { project, actorType: "agent", actorName: "web", agentPath: "research/web", agentDepth: 2 };
  const { api: api2, captured: captured2 } = fakeApi({ cwd, meta: meta2, state: state2 });
  const result2 = await tool.execute({ action: "spawn", title: "干活", name: "seo", message: "做 SEO", session: "new" }, api2, {});
  assert.equal(result2.output[0].text, "已启动 seo（新会话 #77）");
  assert.equal(captured2.childMeta.agentPath, "research/web/seo");
  assert.equal(captured2.childMeta.agentDepth, 3);
});

test("工具装配按有无直属 Agent 判定", async () => {
  const project = "tools-by-children";
  await mkdir(join(process.env.PI_BOX_WORKSPACE, project), { recursive: true });
  await saveAgentFile(project, "research", "project", { tools: ["read"], instructions: "研究" });
  await saveAgentFile(project, "web", "project", { tools: ["read", "subagent"], instructions: "抓取" }, "research/web");
  await saveAgentFile(project, "leaf", "project", { tools: ["read", "subagent"], instructions: "末端" });

  assert.deepEqual((await resolveSessionToolsForAgent(project, "research")).map((t) => t.name), ["read", "subagent"]);
  // 配置里写了 subagent 但无直属 Agent → 不装配（派发工具由层级决定）
  assert.deepEqual((await resolveSessionToolsForAgent(project, "research/web")).map((t) => t.name), ["read"]);
  assert.deepEqual((await resolveSessionToolsForAgent(project, "leaf")).map((t) => t.name), ["read"]);
});

test("跨层派发：第一层 Agent 不能直接派给兄弟、孙 Agent 或别的上级下的路径", async () => {
  const project = "cross-parent";
  const cwd = join(process.env.PI_BOX_WORKSPACE, project);
  await mkdir(cwd, { recursive: true });
  await saveAgentFile(project, "research", "project", { tools: ["read"], instructions: "研究" });
  await saveAgentFile(project, "ops", "project", { tools: ["read"], instructions: "运维" });
  await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "抓取" }, "research/web");
  await saveAgentFile(project, "seo", "project", { tools: ["read"], instructions: "SEO" }, "research/web/seo");

  const meta = { project, actorType: "agent", actorName: "research", agentPath: "research", agentDepth: 1 };
  const { api } = fakeApi({ cwd, meta });
  const tool = makeSubagentTool(() => ({ name: "pi-box" }));

  const sibling = await tool.execute({ action: "spawn", title: "干活", name: "ops", message: "x" }, api, {});
  assert.match(sibling.output[0].text, /not enabled in the current project/);
  const grandchild = await tool.execute({ action: "spawn", title: "干活", name: "research/web/seo", message: "x" }, api, {});
  assert.match(grandchild.output[0].text, /direct agents/);
  const otherPath = await tool.execute({ action: "spawn", title: "干活", name: "research/ops", message: "x" }, api, {});
  assert.match(otherPath.output[0].text, /direct agents/);
});

test("不存在的直属 Agent 明确报错，不静默失败", async () => {
  const project = "missing-child";
  const cwd = join(process.env.PI_BOX_WORKSPACE, project);
  await mkdir(cwd, { recursive: true });
  await saveAgentFile(project, "research", "project", { tools: ["read"], instructions: "研究" });

  const meta = { project, actorType: "agent", actorName: "research", agentPath: "research", agentDepth: 1 };
  const { api } = fakeApi({ cwd, meta });
  const tool = makeSubagentTool(() => ({ name: "pi-box" }));
  const result = await tool.execute({ action: "spawn", title: "干活", name: "ghost", message: "x" }, api, {});
  assert.match(result.output[0].text, /not enabled in the current project/);
});
