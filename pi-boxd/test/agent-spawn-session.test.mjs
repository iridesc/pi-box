// 票 #61（父 spec #58 / ADR 0008）：定义可强制子会话模式（spawnSession）与冲突报错。
//
// 覆盖：
// - AC-1：项目助理定义与项目 Agent 定义都支持 frontmatter 字段 spawnSession（reuse / new），解析与序列化往返一致；
// - AC-2：保存定义时保留已有 spawnSession（改别的字段不会冲掉）；
// - AC-3：非法取值在保存时明确报错，并说明合法取值；
// - AC-4：强制模式优先于调用参数；冲突时报错（正文含强制值与「请改用」），不创建会话、不改任何状态；
// - AC-5：未指定 session 时按强制模式执行；无强制模式时按现状回落（沿用既有会话）；
// - AC-6：强制模式取值来源是发起派发一方的定义（Agent 会话按层级身份查自己的定义，助理会话读助理定义）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-spawn-session-"));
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

const {
  parseAgentDef,
  serializeAgentDef,
  normalizeSpawnSession,
  saveAgentFile,
  saveAssistantFile,
  loadAssistant,
  loadAgentDef,
  setToolCatalog,
} = await import("../src/agents.mjs");
const { makeSubagentTool, Subagents } = await import("../src/subagent-extension.mjs");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");

setToolCatalog([{ extension: { name: "pi-box-reports" }, tool: { name: "report_publish", parameters: {}, execute: async () => ({}) } }]);

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

/** 假 api：注册表 state 走 tx.doc(Subagents)；新建会话分配递增 id。 */
function fakeApi({ cwd, meta = {}, state = { agents: {}, reporters: {} }, firstChildId = 100 }) {
  const captured = { tasks: [], childIds: [], childMeta: new Map() };
  let nextChildId = firstChildId;
  const docFor = (def, id) => {
    if (def === ConversationMeta) {
      if (id === 44) return meta;
      if (!captured.childMeta.has(id)) captured.childMeta.set(id, {});
      return captured.childMeta.get(id);
    }
    if (def === Subagents || def?.kind === "pibox.subagents") return state;
    return {};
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

const project = "spawn-tree";
const cwd = join(process.env.PI_BOX_WORKSPACE, project);
await mkdir(cwd, { recursive: true });
await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], instructions: "助理" });
await saveAgentFile(project, "lead", "project", { tools: ["read"], instructions: "第一层" });
await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "第二层" }, "lead/web");

const tool = makeSubagentTool(() => ({ name: "pi-box" }));
const meta = { project, actorType: "agent", actorName: "lead", agentPath: "lead", agentDepth: 1 };
const assistantMeta = { project, actorType: "assistant", actorName: "助理", agentPath: null, agentDepth: 0 };

const { updateAgentDef, restoreAgentDef, getAgentDef } = await import("../src/agent-def-store.mjs");

/** 直接改存储里的定义（模拟绕过保存校验的写入）。 */
async function setAgentSpawnSession(agentPath, value) {
  await updateAgentDef(project, agentPath, { spawnSession: value });
}
async function setAssistantSpawnSession(value) {
  await saveAssistantFile(project, { ...(await loadAssistant(project)), spawnSession: value });
}

// ── AC-1：frontmatter 往返 ──────────────────────────────────────────────────

test("AC-1：spawnSession 能往返 frontmatter，取值 reuse / new 都一致", () => {
  for (const value of ["reuse", "new"]) {
    const md = serializeAgentDef({
      icon: "🔬",
      model: "x/y",
      tools: ["read"],
      mcps: [],
      skills: null,
      agents: [],
      spawnSession: value,
      instructions: "干活",
    });
    assert.match(md, new RegExp(`^spawnSession: ${value}$`, "m"));
    const def = parseAgentDef(md);
    assert.equal(def.spawnSession, value);
    // 往返再序列化一致（幂等）
    assert.equal(parseAgentDef(serializeAgentDef(def)).spawnSession, value);
    // 其它字段不被影响
    assert.equal(def.icon, "🔬");
    assert.equal(def.model, "x/y");
    assert.deepEqual(def.tools, ["read"]);
  }
  // 没有 spawnSession 时不写这一行（避免把别人的字段冲掉）
  assert.doesNotMatch(serializeAgentDef({ model: null, tools: null, instructions: "x" }), /spawnSession:/);
});

test("AC-1：项目助理定义与项目 Agent 定义都能读到 spawnSession（文件级配置）", async () => {
  await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], spawnSession: "new", instructions: "助理" });
  assert.equal((await loadAssistant(project)).spawnSession, "new");

  await saveAgentFile(project, "lead", "project", { tools: ["read"], spawnSession: "reuse", instructions: "第一层" });
  assert.equal((await loadAgentDef(project, "lead")).spawnSession, "reuse");
});

// ── AC-2：保存定义时保留已有的 spawnSession ────────────────────────────────

test("AC-2：保存 Agent 定义时不传 spawnSession（改别的字段）保留已有的值", async () => {
  await saveAgentFile(project, "web", "project", { tools: ["read"], spawnSession: "new", instructions: "第二层" }, "lead/web");
  assert.equal((await loadAgentDef(project, "lead/web")).spawnSession, "new");

  // 模拟在页面上改提示词 / 工具：请求里没有 spawnSession（undefined）→ 必须保留
  await saveAgentFile(project, "web", "project", { tools: ["read", "write"], instructions: "改了提示词" }, "lead/web");
  const after = await loadAgentDef(project, "lead/web");
  assert.equal(after.spawnSession, "new", "改别的字段不能把 spawnSession 冲掉");
  assert.equal(after.instructions, "改了提示词");
  assert.deepEqual(after.tools, ["read", "write"]);

  // 显式清空（null）才删掉
  await saveAgentFile(project, "web", "project", { tools: ["read"], spawnSession: null, instructions: "第二层" }, "lead/web");
  assert.equal((await loadAgentDef(project, "lead/web")).spawnSession, null);
});

test("AC-2：保存助理定义时不传 spawnSession（改别的字段）保留已有的值", async () => {
  await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], spawnSession: "new", instructions: "助理" });
  assert.equal((await loadAssistant(project)).spawnSession, "new");

  await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], instructions: "助理改了提示词" });
  const after = await loadAssistant(project);
  assert.equal(after.spawnSession, "new", "改别的字段不能把 spawnSession 冲掉");
  assert.equal(after.instructions, "助理改了提示词");

  await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], spawnSession: null, instructions: "助理" });
  assert.equal((await loadAssistant(project)).spawnSession, null);
});

test("AC-2：通过 HTTP 保存（页面上的保存请求不带 spawnSession）也不冲掉已有字段", async () => {
  const routes = buildExtraRoutes({ commit: async (fn) => fn({ scanConversations: () => ({ items: [] }) }), snapshot: async () => null }, {}, null);
  const call = async (route, body) => {
    const req = { method: "POST", headers: { host: "x" }, body: JSON.stringify(body) };
    req[Symbol.asyncIterator] = async function* () { yield req.body; };
    const res = { status: null, body: "", writeHead(code) { this.status = code; }, end(chunk) { if (chunk !== undefined) this.body += chunk; } };
    await route.handler(req, res);
    return res;
  };
  await saveAgentFile(project, "lead", "project", { tools: ["read"], spawnSession: "new", instructions: "第一层" });

  // 页面上的保存 payload：没有 spawnSession 字段
  const res = await call(routes["/api/agents"], {
    project, name: "lead", path: "lead", scope: "project",
    model: null, tools: ["read"], mcps: [], mcpTools: [], skills: [], reports: [], instructions: "第一层改",
  });
  assert.equal(res.status, 200, res.body);
  assert.equal((await loadAgentDef(project, "lead")).spawnSession, "new", "HTTP 保存不能丢 spawnSession");

  await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], spawnSession: "reuse", instructions: "助理" });
  const res2 = await call(routes["/api/assistant"], {
    project, model: null, tools: ["read"], mcps: [], mcpTools: [], skills: [], agents: [], reports: [], instructions: "助理改",
  });
  assert.equal(res2.status, 200, res2.body);
  assert.equal((await loadAssistant(project)).spawnSession, "reuse", "HTTP 保存助理定义不能丢 spawnSession");
});

// ── AC-3：非法取值在保存时报错并说明合法取值 ─────────────────────────────────

test("AC-3：非法 spawnSession 值保存时报错，并说明合法取值", async () => {
  assert.throws(() => normalizeSpawnSession("always"), /reuse/);
  assert.throws(() => normalizeSpawnSession("always"), /new/);
  // 合法值 / 空值 / 未传
  assert.equal(normalizeSpawnSession("reuse"), "reuse");
  assert.equal(normalizeSpawnSession("new"), "new");
  assert.equal(normalizeSpawnSession(null), null);
  assert.equal(normalizeSpawnSession(""), null);
  assert.equal(normalizeSpawnSession(undefined), undefined);

  await assert.rejects(
    () => saveAgentFile(project, "lead", "project", { tools: ["read"], spawnSession: "always", instructions: "第一层" }),
    /spawnSession.*always.*reuse.*new/s,
  );
  await assert.rejects(
    () => saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], spawnSession: "always", instructions: "助理" }),
    /spawnSession.*always.*reuse.*new/s,
  );
});

test("AC-3：HTTP 保存带非法 spawnSession → 400 且错误正文说明合法取值", async () => {
  const routes = buildExtraRoutes({ commit: async (fn) => fn({ scanConversations: () => ({ items: [] }) }), snapshot: async () => null }, {}, null);
  const call = async (route, body) => {
    const req = { method: "POST", headers: { host: "x" }, body: JSON.stringify(body) };
    req[Symbol.asyncIterator] = async function* () { yield req.body; };
    const res = { status: null, body: "", writeHead(code) { this.status = code; }, end(chunk) { if (chunk !== undefined) this.body += chunk; } };
    await route.handler(req, res);
    return res;
  };
  const res = await call(routes["/api/agents"], {
    project, name: "lead", path: "lead", scope: "project", model: null,
    tools: ["read"], mcps: [], mcpTools: [], skills: [], reports: [], instructions: "第一层",
    spawnSession: "always",
  });
  assert.equal(res.status, 400);
  const error = JSON.parse(res.body).error;
  assert.match(error, /spawnSession/);
  assert.match(error, /reuse/);
  assert.match(error, /new/);
  // 非法值不落盘：既有定义不变
  assert.equal((await loadAgentDef(project, "lead")).spawnSession, "new");
});

// ── AC-4 / AC-5：强制模式优先于调用参数；冲突报错不改状态；未指定走强制 ─────────

test("AC-4：调用声明的 session 与强制模式冲突 → 报错（正文含强制值与「请改用」），不创建会话、不改状态", async () => {
  await setAgentSpawnSession("lead", "new"); // 发起派发方（lead）强制 new
  const state = {
    agents: { web: { path: "lead/web", current: 50, sessions: { 50: { conversationId: 50, reported: [] } } } },
    reporters: {},
  };
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 200 });
  const before = JSON.stringify(state);

  const result = await tool.execute({ action: "spawn", name: "web", message: "干活", session: "reuse" }, api, {});
  const text = result.output[0].text;
  assert.match(text, /new/, "错误正文写明当前强制值");
  assert.match(text, /请改用/, "错误正文写明「请改用」");
  assert.match(text, /session=new|session="new"|session=new/, "指出应改用的模式");
  assert.equal(result.details, undefined, "报错路径不返回会话 details");
  assert.deepEqual(captured.tasks, [], "不创建任何任务");
  assert.deepEqual(captured.childIds, [], "不创建任何会话");
  assert.equal(JSON.stringify(state), before, "不改任何状态");
});

test("AC-5：调用未指定 session 时按强制模式执行（强制 new → 新建会话；强制 reuse → 须带 conversation 指明复用会话，票 #85 收紧）", async () => {
  await setAgentSpawnSession("lead", "new");
  const state = {
    agents: { web: { path: "lead/web", current: 50, sessions: { 50: { conversationId: 50, reported: [] } } } },
    reporters: {},
  };
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 300 });

  // 未传 session：强制 new → 新建独立会话（不是复用 #50）
  const fresh = await tool.execute({ action: "spawn", name: "web", message: "新会话" }, api, {});
  assert.match(fresh.output[0].text, /已启动 web（新会话 #300）/);
  assert.deepEqual(captured.childIds, [300]);
  assert.equal(state.agents.web.current, 300);

  // 与强制一致地显式声明 session=new：允许
  const same = await tool.execute({ action: "spawn", name: "web", message: "再新一个", session: "new" }, api, {});
  assert.match(same.output[0].text, /已启动 web（新会话 #301）/);

  // 强制 reuse（票 #85）：不传 session 也不传 conversation → 报错，不创建会话、不改状态
  await setAgentSpawnSession("lead", "reuse");
  const missing = await tool.execute({ action: "spawn", name: "web", message: "沿用当前" }, api, {});
  assert.match(missing.output[0].text, /强制会话模式为 reuse/);
  assert.deepEqual(captured.childIds, [300, 301], "未指明会话时也不新建");

  // 带了 conversation=301（该 Agent 名下既有会话）→ 复用那一场，不新建
  const reused = await tool.execute({ action: "spawn", name: "web", message: "沿用当前", conversation: 301 }, api, {});
  assert.match(reused.output[0].text, /已复用 web 的会话 #301 并发送任务/);
  assert.deepEqual(captured.childIds, [300, 301], "强制 reuse 不再新建会话");
});

test("AC-5：未配置强制模式时按现状回落（复用当前会话，没有就新建）", async () => {
  await setAgentSpawnSession("lead", null); // 不强制
  const state = { agents: {}, reporters: {} };
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 400 });

  const first = await tool.execute({ action: "spawn", name: "web", message: "第一件事" }, api, {});
  assert.match(first.output[0].text, /已启动 web（新会话 #400）/, "没有当前会话 → 新建（现状回落）");
  const second = await tool.execute({ action: "spawn", name: "web", message: "第二件事" }, api, {});
  assert.match(second.output[0].text, /已复用 web 的会话 #400 并发送任务/, "有当前会话 → 沿用（现状回落）");
  assert.deepEqual(captured.childIds, [400]);
});

test("AC-5（防御）：存储里被写入非法 spawnSession 值（绕过保存校验）→ 当没写，按现状回落", async () => {
  // restoreAgentDef 原样写入（不做字段规范化）：模拟旧文件迁移进来的非法值 / 绕过校验的写入
  await restoreAgentDef(project, "lead", { ...(await getAgentDef(project, "lead")), spawnSession: "bogus" });
  assert.equal((await loadAgentDef(project, "lead")).spawnSession, "bogus", "解析不拦非法存储值");

  const state = { agents: {}, reporters: {} };
  const { api } = fakeApi({ cwd, meta, state, firstChildId: 450 });
  const first = await tool.execute({ action: "spawn", name: "web", message: "干活" }, api, {});
  assert.match(first.output[0].text, /已启动 web（新会话 #450）/, "非法值不生效：按现状回落");
  await setAgentSpawnSession("lead", null); // 收尾：清回不强制
});

// ── AC-6：强制模式取值来源是发起派发一方的定义 ──────────────────────────────

test("AC-6：Agent 会话按当前会话元数据里的层级身份查自己的定义（不是被派发方、也不是助理的）", async () => {
  // 助理强制 new；lead 自己强制 reuse：lead 会话派发时看 lead 自己的定义
  await setAssistantSpawnSession("new");
  await setAgentSpawnSession("lead", "reuse");
  const state = {
    agents: { web: { path: "lead/web", current: 50, sessions: { 50: { conversationId: 50, reported: [] } } } },
    reporters: {},
  };
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 500 });

  // lead（agentPath=lead）派发：走 lead 自己的强制 reuse（票 #85：须带 conversation）→ 复用 #50，不是新建（助理的 new 不影响它）
  const fromLead = await tool.execute({ action: "spawn", name: "web", message: "从 lead 派", conversation: 50 }, api, {});
  assert.match(fromLead.output[0].text, /已复用 web 的会话 #50 并发送任务/);
  assert.deepEqual(captured.childIds, []);

  // 助理会话（actorType=assistant，无 agentPath）派发：读助理定义 → 强制 new → 新建
  const { api: assistantApi, captured: assistantCaptured } = fakeApi({ cwd, meta: assistantMeta, state: { agents: {}, reporters: {} }, firstChildId: 600 });
  const fromAssistant = await tool.execute({ action: "spawn", name: "lead", message: "从助理派" }, assistantApi, {});
  assert.match(fromAssistant.output[0].text, /已启动 lead（新会话 #600）/);
  assert.deepEqual(assistantCaptured.childIds, [600]);
});

test("AC-6：被派发方（直属 Agent）的 spawnSession 不参与本次派发的强制判定", async () => {
  await setAssistantSpawnSession(null);
  await setAgentSpawnSession("lead", null);
  await setAgentSpawnSession("lead/web", "new"); // 被派发方 web 自己写了 new
  const state = {
    agents: { web: { path: "lead/web", current: 50, sessions: { 50: { conversationId: 50, reported: [] } } } },
    reporters: {},
  };
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 700 });
  // lead 没有强制模式 + 调用没传 session → 现状回落（复用当前会话），不受 web 自己 spawnSession 影响
  const result = await tool.execute({ action: "spawn", name: "web", message: "干活" }, api, {});
  assert.match(result.output[0].text, /已复用 web 的会话 #50 并发送任务/);
  assert.deepEqual(captured.childIds, []);
});
