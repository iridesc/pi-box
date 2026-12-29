// 票 #284（父 spec #283）：Agent 定义声明 sessionMode（被派发方视角）+
// spawn 必须声明 session + 强制声明冲突报错 / 倾向声明放行 + spawnSession 删除。
//
// 覆盖：
// - AC-1：sessionMode 可读写，合法取值 new / reuse / new! / reuse!，缺省/空 = 未指定；
//   非法值在保存路径报错并列出合法取值（沿用原 spawnSession 校验的报错风格）；
// - AC-2：spawn 缺 session → 错误文本含「spawn 必须声明 session」，不创建会话、
//   不改派发注册表、不改任何状态；send / stop / status 不需要 session；
// - AC-3：目标声明强制（new! / reuse!）且与本次 session 相反 → 报错
//   （写明目标 Agent 名、声明值与应改用的 session 值），不创建会话、不改状态；
// - AC-4：倾向声明相反 / 声明一致 / 未指定 → 放行（按本次调用声明的 session 执行）；
// - AC-7：spawnSession 从读、写、校验、序列化、路由入参中全部移除；
//   旧配置残留的 spawnSession 键静默忽略（不报错）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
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
  normalizeSessionMode,
  sessionModeSummary,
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
  const captured = { tasks: [], childIds: [], childMeta: new Map(), aborted: [] };
  let nextChildId = firstChildId;
  const docFor = (def, id) => {
    if (def === ConversationMeta) {
      if (id === 44) return meta;
      if (!captured.childMeta.has(id)) captured.childMeta.set(id, {});
      return captured.childMeta.get(id);
    }
    if (def === Subagents || def?.kind === "pibox.subagents") {
      // 只有本会话（44）拥有这份注册表；子会话名下没有直属 Agent（否则 status 递归会无限展开）。
      return id === 44 ? state : { agents: {}, reporters: {} };
    }
    return {};
  };
  return {
    captured,
    api: {
      conversationId: 44,
      env: { cwd },
      snapshot: async (def, id) => structuredClone(docFor(def, id)),
      conversation: async (id) => ({ abort: async () => { captured.aborted.push(id); } }),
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

const { updateAgentDef, getAgentDef } = await import("../src/agent-def-store.mjs");

/** 直接改存储里目标 Agent 的会话模式声明（模拟保存路径写入的合法值）。 */
async function setSessionMode(agentPath, value) {
  await updateAgentDef(project, agentPath, { sessionMode: value });
}

/** web 名下一场会话（current=50）的注册表初始值。 */
const webState = () => ({
  agents: { web: { path: "lead/web", current: 50, sessions: { 50: { conversationId: 50, reported: [] } } } },
  reporters: {},
});

const callRoute = async (route, body) => {
  const req = { method: "POST", headers: { host: "x" }, body: JSON.stringify(body) };
  req[Symbol.asyncIterator] = async function* () { yield req.body; };
  const res = { status: null, body: "", writeHead(code) { this.status = code; }, end(chunk) { if (chunk !== undefined) this.body += chunk; } };
  await route.handler(req, res);
  return res;
};
const routes = buildExtraRoutes({ commit: async (fn) => fn({ scanConversations: () => ({ items: [] }) }), snapshot: async () => null }, {}, null);

// ── AC-1：sessionMode 校验与读写 ─────────────────────────────────────────

test("AC-1：normalizeSessionMode 合法取值原样返回，空/未传 = 未指定，非法值报错并列出合法取值", () => {
  assert.equal(normalizeSessionMode("new"), "new");
  assert.equal(normalizeSessionMode("reuse"), "reuse");
  assert.equal(normalizeSessionMode("new!"), "new!");
  assert.equal(normalizeSessionMode("reuse!"), "reuse!");
  assert.equal(normalizeSessionMode(null), null);
  assert.equal(normalizeSessionMode(""), null);
  assert.equal(normalizeSessionMode(undefined), undefined, "未传 = 保留旧值语义");
  assert.throws(() => normalizeSessionMode("always"), /sessionMode/);
  for (const legal of ["new", "reuse", "new!", "reuse!"]) {
    assert.throws(() => normalizeSessionMode("always"), new RegExp(legal.replace(/[!]/g, "\\!")), "报错列出合法取值");
  }
});

test("AC-1：sessionMode 能往返 frontmatter，四个合法取值都一致", () => {
  for (const value of ["new", "reuse", "new!", "reuse!"]) {
    const md = serializeAgentDef({
      icon: "🔬",
      model: "x/y",
      tools: ["read"],
      mcps: [],
      skills: null,
      agents: [],
      sessionMode: value,
      instructions: "干活",
    });
    assert.match(md, new RegExp(`^sessionMode: ${value.replace(/[!]/g, "\\!")}$`, "m"));
    const def = parseAgentDef(md);
    assert.equal(def.sessionMode, value);
    // 往返再序列化一致（幂等）
    assert.equal(parseAgentDef(serializeAgentDef(def)).sessionMode, value);
    // 其它字段不被影响
    assert.equal(def.icon, "🔬");
    assert.equal(def.model, "x/y");
    assert.deepEqual(def.tools, ["read"]);
  }
  // 没有 sessionMode 时不写这一行（未指定）
  assert.doesNotMatch(serializeAgentDef({ model: null, tools: null, instructions: "x" }), /sessionMode:/);
});

test("AC-1：保存与读取：Agent 定义的 sessionMode 落库可读，不传时保留原值，显式 null 清空", async () => {
  await setSessionMode("lead/web", "new!");
  assert.equal((await loadAgentDef(project, "lead/web")).sessionMode, "new!");

  // 改别的字段（不传 sessionMode）→ 保留原值
  await saveAgentFile(project, "web", "project", { tools: ["read", "write"], instructions: "改了提示词" }, "lead/web");
  const after = await loadAgentDef(project, "lead/web");
  assert.equal(after.sessionMode, "new!", "改别的字段不能把 sessionMode 冲掉");
  assert.equal(after.instructions, "改了提示词");

  // 显式清空（null）→ 未指定
  await saveAgentFile(project, "web", "project", { tools: ["read"], sessionMode: null, instructions: "第二层" }, "lead/web");
  assert.equal((await loadAgentDef(project, "lead/web")).sessionMode, null);
});

test("AC-1：非法 sessionMode 在保存路径报错（存储层与 HTTP 保存都拒绝，不落盘）", async () => {
  await assert.rejects(
    () => saveAgentFile(project, "web", "project", { tools: ["read"], sessionMode: "always", instructions: "第二层" }, "lead/web"),
    /sessionMode.*always.*new.*reuse/s,
  );

  const res = await callRoute(routes["/api/agents"], {
    project, name: "web", oldName: "web", oldPath: "lead/web", path: "lead/web", scope: "project",
    model: null, tools: ["read"], mcps: [], mcpTools: [], skills: [], reports: [],
    instructions: "第二层", sessionMode: "always",
  });
  assert.equal(res.status, 400);
  const error = JSON.parse(res.body).error;
  assert.match(error, /sessionMode/);
  for (const legal of ["new", "reuse", "new!", "reuse!"]) {
    assert.match(error, new RegExp(legal.replace(/[!]/g, "\\!")), "HTTP 报错列出合法取值");
  }
  // 非法值不落盘：既有定义不变
  assert.equal((await getAgentDef(project, "lead/web")).sessionMode, null);
});

// ── AC-2：spawn 必须声明 session；send / stop / status 不需要 ─────────────

test("AC-2：spawn 缺 session → 报错含「spawn 必须声明 session」，不创建会话、不改注册表、不改状态", async () => {
  await setSessionMode("lead/web", "new"); // 即使目标有声明也不能省
  const state = webState();
  const before = JSON.stringify(state);
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 200 });

  const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "干活" }, api, {});
  const text = result.output[0].text;
  assert.match(text, /spawn must declare session/);
  assert.equal(result.details, undefined, "报错路径不返回会话 details");
  assert.deepEqual(captured.tasks, [], "不创建任何任务");
  assert.deepEqual(captured.childIds, [], "不创建任何会话");
  assert.equal(JSON.stringify(state), before, "不改任何状态");
});

test("AC-2：send / stop / status 不需要 session（缺 session 不报错）", async () => {
  const state = webState();
  const { api } = fakeApi({ cwd, meta, state, firstChildId: 300 });

  const sent = await tool.execute({ action: "send", name: "web", message: "跟进" }, api, {});
  assert.match(sent.output[0].text, /已发送给 web（会话 #50）/);
  const status = await tool.execute({ action: "status", name: "web" }, api, {});
  assert.match(status.output[0].text, /会话 #50/);
  const stopped = await tool.execute({ action: "stop", name: "web", message: "unused" }, api, {});
  assert.match(stopped.output[0].text, /已停止 web/);
});

// ── AC-3：强制声明冲突 → 报错，不创建会话、不改状态 ───────────────────────

test("AC-3：目标声明 new!（强制新会话）而本次 session=reuse → 报错（含目标名、声明值、应改用的值），不动状态", async () => {
  await setSessionMode("lead/web", "new!");
  const state = webState();
  const before = JSON.stringify(state);
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 400 });

  const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "干活", session: "reuse" }, api, {});
  const text = result.output[0].text;
  assert.match(text, /web/, "错误正文写明目标 Agent 名");
  assert.match(text, /new!/, "错误正文写明它的声明值");
  assert.match(text, /session=new/, "错误正文写明应改用的 session 值");
  assert.equal(result.details, undefined);
  assert.deepEqual(captured.tasks, [], "不创建任何任务");
  assert.deepEqual(captured.childIds, [], "不创建任何会话");
  assert.equal(JSON.stringify(state), before, "不改任何状态");
});

test("AC-3：目标声明 reuse!（强制复用）而本次 session=new → 同样报错，不动状态", async () => {
  await setSessionMode("lead/web", "reuse!");
  const state = webState();
  const before = JSON.stringify(state);
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 450 });

  const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "干活", session: "new" }, api, {});
  const text = result.output[0].text;
  assert.match(text, /web/);
  assert.match(text, /reuse!/);
  assert.match(text, /session=reuse/);
  assert.deepEqual(captured.childIds, [], "不创建任何会话");
  assert.equal(JSON.stringify(state), before, "不改任何状态");
});

// ── AC-4：倾向声明放行；声明一致 / 未指定放行 ─────────────────────────────

test("AC-4：倾向声明（new）与本次 session=reuse 相反 → 放行，按本次声明复用当前会话", async () => {
  await setSessionMode("lead/web", "new"); // 倾向新会话
  const state = webState();
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 500 });

  const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "回旧会话干", session: "reuse" }, api, {});
  assert.match(result.output[0].text, /已复用 web 的会话 #50 并发送任务/, "违背倾向声明放行：按本次声明执行");
  assert.deepEqual(captured.childIds, [], "复用不新建");
});

test("AC-4：倾向声明（reuse）与本次 session=new 相反 → 放行，新建独立会话", async () => {
  await setSessionMode("lead/web", "reuse"); // 倾向复用
  const state = webState();
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 550 });

  const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "新起一场", session: "new" }, api, {});
  assert.match(result.output[0].text, /已启动 web（新会话 #550）/, "违背倾向声明放行：按本次声明新建");
  assert.deepEqual(captured.childIds, [550]);
});

test("AC-4：声明一致 → 放行；目标未指定 → 放行", async () => {
  // 一致：new! + session=new → 新建
  await setSessionMode("lead/web", "new!");
  {
    const state = webState();
    const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 600 });
    const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "新起一场", session: "new" }, api, {});
    assert.match(result.output[0].text, /已启动 web（新会话 #600）/);
    assert.deepEqual(captured.childIds, [600]);
  }
  // 未指定：session=new / reuse 都放行
  await setSessionMode("lead/web", null);
  {
    const state = webState();
    const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 650 });
    const fresh = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "新起一场", session: "new" }, api, {});
    assert.match(fresh.output[0].text, /已启动 web（新会话 #650）/);
    const reuse = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "回当前", session: "reuse" }, api, {});
    assert.match(reuse.output[0].text, /已复用 web 的会话 #650 并发送任务/);
    assert.deepEqual(captured.childIds, [650]);
  }
  // reuse 且名下没有会话 → 新建（没有可复用的）
  {
    const { api, captured } = fakeApi({ cwd, meta, state: { agents: {}, reporters: {} }, firstChildId: 680 });
    const first = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "第一件事", session: "reuse" }, api, {});
    assert.match(first.output[0].text, /已启动 web（新会话 #680）/, "没有当前会话时 reuse 新建");
    assert.deepEqual(captured.childIds, [680]);
  }
});

test("AC-4（spawn+reuse 的 conversation 寻址）：显式指名复用非当前会话；指向不存在会话 → 报错不动状态", async () => {
  await setSessionMode("lead/web", "reuse"); // 倾向复用（本次也声明 reuse）
  const state = {
    agents: { web: { path: "lead/web", current: 151, sessions: { 150: { conversationId: 150, reported: [] }, 151: { conversationId: 151, reported: [] } } } },
    reporters: {},
  };
  // 指名复用 #150（非当前会话）
  {
    const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 700 });
    const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "回到旧会话", session: "reuse", conversation: 150 }, api, {});
    assert.match(result.output[0].text, /已复用 web 的会话 #150 并发送任务/);
    assert.equal(state.agents.web.current, 151, "当前会话指针不动");
    assert.deepEqual(captured.childIds, []);
  }
  // 指向不存在的会话
  {
    const before = JSON.stringify(state);
    const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 750 });
    const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "幽灵会话", session: "reuse", conversation: 999 }, api, {});
    assert.match(result.output[0].text, /No conversation #999/);
    assert.match(result.output[0].text, /existing: #150、#151/);
    assert.deepEqual(captured.childIds, []);
    assert.equal(JSON.stringify(state), before, "不改任何状态");
  }
});

test("AC-4（防御）：存储里被写入非法 sessionMode 值（绕过保存校验）→ 视为未指定，放行", async () => {
  // restoreAgentDef 原样写入（不做字段规范化）：模拟绕过校验的写入
  const { restoreAgentDef } = await import("../src/agent-def-store.mjs");
  await restoreAgentDef(project, "lead/web", { ...(await getAgentDef(project, "lead/web")), sessionMode: "bogus" });
  assert.equal((await loadAgentDef(project, "lead/web")).sessionMode, "bogus", "解析不拦非法存储值");

  const state = webState();
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 800 });
  const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "干活", session: "new" }, api, {});
  assert.match(result.output[0].text, /已启动 web（新会话 #800）/, "非法声明不生效：按未指定放行");
  await setSessionMode("lead/web", null); // 收尾：清回未指定
});

// ── AC-7：spawnSession 已从读、写、校验、序列化、路由入参中全部移除 ────────

test("AC-7：旧配置残留的 spawnSession 键在解析 / 序列化中静默忽略（不报错）", () => {
  const legacy = [
    "---",
    "model: x/y",
    "tools: [read]",
    "spawnSession: new",
    "---",
    "",
    "旧定义正文",
    "",
  ].join("\n");
  const def = parseAgentDef(legacy);
  assert.equal(def.spawnSession, undefined, "spawnSession 不再被解析");
  assert.equal(def.sessionMode, null, "残留 spawnSession 不映射到 sessionMode");
  assert.equal(def.instructions, "旧定义正文");

  // 序列化不产出 spawnSession
  const md = serializeAgentDef({ model: "x/y", tools: ["read"], sessionMode: "new", instructions: "干活" });
  assert.doesNotMatch(md, /spawnSession/);
});

test("AC-7：存储层与保存路径不再携带 spawnSession 键", async () => {
  // 更新请求里带残留 spawnSession → 静默忽略（不报错、不落库）
  await updateAgentDef(project, "lead/web", { instructions: "改了", spawnSession: "new" });
  const def = await getAgentDef(project, "lead/web");
  assert.equal(def.spawnSession, undefined, "spawnSession 不进定义");
  assert.equal(def.instructions, "改了");

  // 助理定义同样没有 spawnSession（保存路径也不接受）
  const assistant = await loadAssistant(project);
  assert.equal(assistant.spawnSession, undefined);
});

test("AC-7：HTTP 保存带残留 spawnSession → 静默忽略（200，不报错、不落库）", async () => {
  const res = await callRoute(routes["/api/agents"], {
    project, name: "web", oldName: "web", oldPath: "lead/web", path: "lead/web", scope: "project",
    model: null, tools: ["read"], mcps: [], mcpTools: [], skills: [], reports: [],
    instructions: "第二层", spawnSession: "new",
  });
  assert.equal(res.status, 200, res.body);
  assert.equal((await getAgentDef(project, "lead/web")).spawnSession, undefined, "残留键被静默忽略");

  const res2 = await callRoute(routes["/api/assistant"], {
    project, model: null, tools: ["read"], mcps: [], mcpTools: [], skills: [], agents: [], reports: [],
    instructions: "助理", spawnSession: "new",
  });
  assert.equal(res2.status, 200, res2.body);
  assert.equal((await loadAssistant(project)).spawnSession, undefined);
});

// ── AC-6（摘要函数）：层级段用的声明摘要口径 ───────────────────────────────

test("AC-6：sessionModeSummary 摘要口径（强制/倾向新会话、强制/倾向复用、未指定）", () => {
  assert.equal(sessionModeSummary("new!"), "强制新会话");
  assert.equal(sessionModeSummary("reuse!"), "强制复用");
  assert.equal(sessionModeSummary("new"), "倾向新会话");
  assert.equal(sessionModeSummary("reuse"), "倾向复用");
  assert.equal(sessionModeSummary(null), "未指定");
  assert.equal(sessionModeSummary("bogus"), "未指定", "非法值按未指定渲染");
});