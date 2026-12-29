// 票 #736：subagent 工具 spawn 必传 title（会话标题，≤30 字符），其它 action 传了报错。
// - AC-1：schema 新增可选字段 title，描述写明会话语义、spawn 必传、其它 action 报错、30 字符上限；
// - AC-2：spawn 传 title → 新子会话 ConversationMeta.title 写入该值（不再是写死的 childPath）；
// - AC-3：spawn 未传 title（缺省 / 空串 / 纯空白）→ 明确报错，不创建会话、不改任何状态；
// - AC-4：title 超长（trim 后按 String.prototype.length > 30）→ 明确报错（上限 + 当前长度）；
// - AC-5：send / stop / status 携带 title → 明确报错，不执行该 action、不改任何状态；
// - AC-6：校验在 commit / 任何状态改动之前完成；
// - AC-7：reuse 路径不改既有会话的 title（title 只在新建子会话时写入）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-spawn-title-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const { saveAgentFile, saveAssistantFile } = await import("../src/agents.mjs");
const { makeSubagentTool, Subagents } = await import("../src/subagent-extension.mjs");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

/** 假 api（沿用 test/subagent-reuse-id.test.mjs 的 seam）：
 *  注册表 state 走 tx.doc(Subagents)；新建会话分配递增 id；conversation() 可记录 abort。 */
function fakeApi({ cwd, meta = {}, state = { agents: {}, reporters: {} }, firstChildId = 100 }) {
  const captured = { tasks: [], childIds: [], aborted: [], childMeta: new Map() };
  let nextChildId = firstChildId;
  const docFor = (def, id) => {
    if (def === ConversationMeta) {
      if (id === 44) return meta;
      if (!captured.childMeta.has(id)) captured.childMeta.set(id, {});
      return captured.childMeta.get(id);
    }
    if (def === Subagents || def?.kind === "pibox.subagents") {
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

const project = "title-tree";
const cwd = join(process.env.PI_BOX_WORKSPACE, project);
await mkdir(cwd, { recursive: true });
const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
await initProvider();
const { harness, context, mcpBridge } = await createHarness();

await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], instructions: "助理" });
await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "第二层" });

const meta = { project, actorType: "assistant", actorName: null, agentPath: null, agentDepth: 0 };
const tool = makeSubagentTool(() => ({ name: "pi-box" }));

/** web 名下一场既有会话（current=151，title 是既有的「旧标题」）。 */
const existingSessionState = () => ({
  agents: {
    web: { path: "web", current: 151, sessions: { 151: { conversationId: 151, reported: [] } } },
  },
  reporters: {},
});

// ── AC-1 / AC-8：schema 与校验一致，模型侧能看到 title 说明 ─────────────────

test("AC-1/AC-8：schema 新增 title 可选字段，描述写明白会话标题语义、spawn 必传、其它 action 报错、30 字符上限", () => {
  const props = tool.parameters.properties;
  assert.ok(props.title, "parameters 里有 title 字段");
  const desc = props.title.description ?? "";
  assert.match(desc, /会话标题/, "描述写明会话语义");
  assert.match(desc, /spawn 必传/, "描述写明 spawn 必传");
  assert.match(desc, /send \/ stop \/ status 携带会报错/, "描述写明其它 action 传了报错");
  assert.match(desc, /30 字符/, "描述写明 30 字符上限");
});

// ── AC-2：spawn 传 title → 新子会话 meta.title 写入该值 ─────────────────────

test("AC-2：spawn 带合法 title 创建会话 → meta.title 写该值（trim 后），不再是写死的 agentPath", async () => {
  const state = { agents: {}, reporters: {} };
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 200 });
  const result = await tool.execute(
    { action: "spawn", name: "web", message: "开工", session: "new", title: "  修复构建  " },
    api, {},
  );
  assert.match(result.output[0].text, /已启动 web（新会话 #200）/);
  assert.deepEqual(captured.childIds, [200]);
  const childMeta = captured.childMeta.get(200);
  assert.equal(childMeta.title, "修复构建", "title 写入 trim 后的参数值");
  assert.notEqual(childMeta.title, "web", "不再写死 childPath");
});

test("AC-2：title 恰好 30 字符（trim 后）→ 放行创建", async () => {
  const state = { agents: {}, reporters: {} };
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 210 });
  const title = "标".repeat(30);
  const result = await tool.execute(
    { action: "spawn", name: "web", message: "开工", session: "new", title },
    api, {},
  );
  assert.match(result.output[0].text, /已启动 web（新会话 #210）/);
  assert.equal(captured.childMeta.get(210).title, title);
});

// ── AC-3：spawn 缺省 / 空串 / 纯空白 title → 明确报错，不创建会话 ───────────

for (const [label, args] of [
  ["缺省", {}],
  ["空串", { title: "" }],
  ["纯空白", { title: "   " }],
]) {
  test(`AC-3：spawn ${label} title → 报错（指明缺少 title、30 字符内的会话标题），不创建会话、不改任何状态`, async () => {
    const state = existingSessionState();
    const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 300 });
    const before = JSON.stringify(state);
    const result = await tool.execute(
      { action: "spawn", name: "web", message: "开工", session: "new", ...args },
      api, {},
    );
    const text = result.output[0].text;
    assert.match(text, /title/, "错误消息指明 title");
    assert.match(text, /30 字符/, "错误消息写明 30 字符上限");
    assert.match(text, /未创建会话、未改动任何状态/, "错误消息声明无副作用");
    assert.deepEqual(captured.childIds, [], "不创建会话");
    assert.deepEqual(captured.tasks, [], "不创建任务");
    assert.equal(JSON.stringify(state), before, "不改任何状态");
  });
}

// ── AC-4：title 超长（trim 后）→ 明确报错（上限 + 当前长度），不创建会话 ────

test("AC-4：spawn title 超过 30 字符（trim 后 31）→ 报错指明上限与当前长度，不创建会话", async () => {
  const state = existingSessionState();
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 400 });
  const before = JSON.stringify(state);
  const result = await tool.execute(
    { action: "spawn", name: "web", message: "开工", session: "new", title: "标".repeat(31) },
    api, {},
  );
  const text = result.output[0].text;
  assert.match(text, /上限 30 字符/, "指明上限 30 字符");
  assert.match(text, /当前 31/, "指明当前长度");
  assert.deepEqual(captured.childIds, []);
  assert.deepEqual(captured.tasks, []);
  assert.equal(JSON.stringify(state), before, "不改任何状态");
});

test("AC-4：长度按 trim 后计算——33 字符含首尾空白但 trim 后 30 → 放行", async () => {
  const state = { agents: {}, reporters: {} };
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 410 });
  const title = `  ${"标".repeat(30)}  `;
  const result = await tool.execute(
    { action: "spawn", name: "web", message: "开工", session: "new", title },
    api, {},
  );
  assert.match(result.output[0].text, /已启动 web（新会话 #410）/, "trim 后 30 字符合法");
  assert.equal(captured.childMeta.get(410).title, "标".repeat(30), "写入 trim 后的值");
});

// ── AC-5：send / stop / status 携带 title → 明确报错，不执行该 action ────────

for (const action of ["send", "stop", "status"]) {
  test(`AC-5：${action} 携带 title → 报错「title 仅在 spawn 时可用」，不执行该 action、不改任何状态`, async () => {
    const state = existingSessionState();
    const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 500 });
    const before = JSON.stringify(state);
    const result = await tool.execute(
      { action, name: "web", message: "跟进", title: "多余的标题" },
      api, {},
    );
    const text = result.output[0].text;
    assert.match(text, /title 仅在 spawn 时可用/, "报错写明 title 只在 spawn 可用");
    assert.deepEqual(captured.tasks, [], "不创建任务");
    assert.deepEqual(captured.childIds, [], "不创建会话");
    assert.deepEqual(captured.aborted, [], "stop 未执行 abort");
    assert.equal(JSON.stringify(state), before, "不改任何状态");
  });
}

// ── AC-6：校验在 commit 之前（以上用例均断言了 commit 内产物为空 / 状态不变）──

test("AC-6：spawn 的 title 校验先于 session 声明校验之后的 commit——非法 title 时注册表零写入", async () => {
  const state = existingSessionState();
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 600 });
  let committed = false;
  const wrapped = {
    ...api,
    commit: async (change) => {
      committed = true;
      return api.commit(change);
    },
  };
  const result = await tool.execute(
    { action: "spawn", name: "web", message: "开工", session: "new", title: "" },
    wrapped, {},
  );
  assert.match(result.output[0].text, /必须传 title/);
  assert.equal(committed, false, "非法 title 不进 commit");
});

// ── AC-7：reuse 路径不改既有会话的 title ────────────────────────────────────

test("AC-7：spawn session=reuse 沿用既有会话 → 不新建会话、不写任何 ConversationMeta.title", async () => {
  const state = existingSessionState();
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 700 });
  const result = await tool.execute(
    { action: "spawn", name: "web", message: "接着干", session: "reuse", title: "新任务" },
    api, {},
  );
  assert.match(result.output[0].text, /已复用 web 的会话 #151 并发送任务/);
  assert.deepEqual(captured.childIds, [], "reuse 不新建会话");
  // reuse 不经过 createChildSession，setConversationMeta 不会被调 → 既有会话 title 不受影响。
  assert.equal(captured.childMeta.size, 0, "不写任何子会话 meta（既有会话 title 不被覆盖）");
});

test("AC-7：reuse 但名下还没有会话时新建 → title 正常写入新会话（新建才写 title）", async () => {
  const state = { agents: {}, reporters: {} };
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 800 });
  const result = await tool.execute(
    { action: "spawn", name: "web", message: "开工", session: "reuse", title: "新会话标题" },
    api, {},
  );
  assert.match(result.output[0].text, /已启动 web（新会话 #800）/);
  assert.equal(captured.childMeta.get(800).title, "新会话标题");
});