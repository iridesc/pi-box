// 票 #85（父 spec #58 / ADR 0008；收紧 #61 的基础强制模式）：
// - AC-1：强制 reuse 时 spawn 必须带 conversation 指明复用哪一场会话；不传 → 明确报错（正文列出现有会话），不创建会话、不改任何状态；
// - AC-2：conversation 指向的会话不属于该直属 Agent（或不存在）→ 明确报错并列出该 Agent 名下可选会话（sessionIdsHint 口径），不创建会话；
// - AC-3：强制 new 维持现状（每次新建；与 #61 冲突报错一致）；
// - AC-4：未配置强制模式时维持现状回落；
// - AC-5：强制值不影响 send / stop / status；
// - AC-6：每个 Agent 会话的注入段与助理 instructions 都注入强制状态行（未配置时该行不出现）；
// - AC-7：subagent 工具 description 写清 session/conversation 语义与强制模式的通用规则（不写死具体强制值）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-reuse-id-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const {
  saveAgentFile,
  saveAssistantFile,
  loadAssistant,
  assistantInstructions,
  parseAgentDef,
  serializeAgentDef,
  describeForcedSpawnSession,
} = await import("../src/agents.mjs");
const { makeSubagentTool, createSubagentExtension, renderAgentHierarchyPrompt, Subagents } = await import("../src/subagent-extension.mjs");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

/** 假 api（沿用 test/subagent-session.test.mjs / agent-spawn-session.test.mjs 的 seam）：
 *  注册表 state 走 tx.doc(Subagents)；新建会话分配递增 id；conversation() 返回可记录的 abort 句柄。 */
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

const project = "reuse-tree";
const cwd = join(process.env.PI_BOX_WORKSPACE, project);
await mkdir(cwd, { recursive: true });
// 票 #156：定义存储在数据库；种子写入之前先绑定存储层。
const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
await initProvider();
const { harness, context, mcpBridge } = await createHarness();

await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], instructions: "助理" });
await saveAgentFile(project, "lead", "project", { tools: ["read"], instructions: "第一层" });
await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "第二层" }, "lead/web");
await saveAgentFile(project, "ops", "project", { tools: ["read"], instructions: "运维" }, "lead/ops");

const meta = { project, actorType: "agent", actorName: "lead", agentPath: "lead", agentDepth: 1 };
const tool = makeSubagentTool(() => ({ name: "pi-box" }));

const { updateAgentDef, restoreAgentDef, getAgentDef } = await import("../src/agent-def-store.mjs");

/** 直接改存储里的定义（票 #156：数据库形态）。 */
async function setAgentSpawnSession(agentPath, value) {
  await updateAgentDef(project, agentPath, { spawnSession: value });
}

/** web 名下两场会话（current=151），ops 名下一场（60）。 */
const twoSessionState = () => ({
  agents: {
    web: { path: "lead/web", current: 151, sessions: { 150: { conversationId: 150, reported: [] }, 151: { conversationId: 151, reported: [] } } },
    ops: { path: "lead/ops", current: 60, sessions: { 60: { conversationId: 60, reported: [] } } },
  },
  reporters: {},
});

// ── AC-1：强制 reuse 缺 conversation → 报错，不创建会话、不改任何状态 ─────────

test("AC-1：强制 reuse 且 spawn 不带 conversation → 明确报错并列出现有会话，不创建会话、不改状态", async () => {
  await setAgentSpawnSession("lead", "reuse");
  const state = twoSessionState();
  const fresh = fakeApi({ cwd, meta, state, firstChildId: 200 });

  const result = await tool.execute({ action: "spawn", name: "web", message: "接着干" }, fresh.api, {});
  const text = result.output[0].text;
  assert.match(text, /强制会话模式为 reuse/, "正文说明强制值为 reuse");
  assert.match(text, /需要指明复用哪一场会话/, "正文说明要指明复用哪一场");
  assert.match(text, /conversation=<[^>]*id[^>]*>/, "正文写明要带 conversation=<id>");
  assert.match(text, /现有：#150、#151/, "正文列出该 Agent 名下现有会话（sessionIdsHint 口径）");
  assert.equal(result.details, undefined, "报错路径不返回会话 details");
  assert.deepEqual(fresh.captured.tasks, [], "不创建任何任务");
  assert.deepEqual(fresh.captured.childIds, [], "不创建任何会话");
  assert.equal(JSON.stringify(state), JSON.stringify(twoSessionState()), "不改任何状态");
});

test("AC-1：强制 reuse 且该 Agent 名下还没有任何会话 → 报错说明现有（无），不回落新建", async () => {
  await setAgentSpawnSession("lead", "reuse");
  const state = { agents: {}, reporters: {} };
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 250 });
  const result = await tool.execute({ action: "spawn", name: "web", message: "开工" }, api, {});
  assert.match(result.output[0].text, /强制会话模式为 reuse/);
  assert.match(result.output[0].text, /现有：（无）/, "名下无会话时列出现有（无）");
  assert.deepEqual(captured.childIds, [], "不新建会话（强制 reuse 不回落新建）");
  assert.deepEqual(captured.tasks, []);
});

test("AC-1/AC-2：强制 reuse 且 conversation 指向名下既有会话 → 复用那一场（不一定是当前会话），排队发送", async () => {
  await setAgentSpawnSession("lead", "reuse");
  const state = twoSessionState(); // current=151；显式复用 150
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 300 });
  const result = await tool.execute({ action: "spawn", name: "web", message: "回到旧会话", conversation: 150 }, api, {});
  assert.match(result.output[0].text, /已复用 web 的会话 #150 并发送任务/, "复用目标会话而非当前会话");
  assert.deepEqual(captured.tasks.at(-1).input, { name: "web", conversationId: 150, message: "回到旧会话", followUp: true });
  assert.deepEqual(captured.childIds, [], "不创建会话");
  assert.equal(state.agents.web.current, 151, "当前会话指针不动");
  assert.deepEqual(result.details, { name: "web", conversationId: 150 });
});

// ── AC-2：conversation 指向不属于该 Agent 的会话 / 不存在 → 报错并列出可选 ────

test("AC-2：强制 reuse 且 conversation 指向别的 Agent 名下的会话 → 报错并列出本 Agent 名下现有会话", async () => {
  await setAgentSpawnSession("lead", "reuse");
  const state = twoSessionState(); // 60 是 ops 名下的会话
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 400 });
  const before = JSON.stringify(state);
  const result = await tool.execute({ action: "spawn", name: "web", message: "串会话", conversation: 60 }, api, {});
  const text = result.output[0].text;
  assert.match(text, /强制会话模式为 reuse/);
  assert.match(text, /没有会话 #60/, "指明该会话不在本 Agent 名下");
  assert.match(text, /现有：#150、#151/, "列出 web 名下可选会话（不是 ops 的）");
  assert.deepEqual(captured.tasks, []);
  assert.deepEqual(captured.childIds, []);
  assert.equal(JSON.stringify(state), before, "不改任何状态");
});

test("AC-2：强制 reuse 且 conversation 指向不存在的会话 → 报错并列出可选会话", async () => {
  await setAgentSpawnSession("lead", "reuse");
  const state = twoSessionState();
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 500 });
  const result = await tool.execute({ action: "spawn", name: "web", message: "幽灵会话", conversation: 999 }, api, {});
  assert.match(result.output[0].text, /没有会话 #999/);
  assert.match(result.output[0].text, /现有：#150、#151/);
  assert.deepEqual(captured.childIds, []);
});

// ── AC-3：强制 new 维持现状 ──────────────────────────────────────────────────

test("AC-3：强制 new 不需要 conversation，每次 spawn 新建独立会话（现状不变）", async () => {
  await setAgentSpawnSession("lead", "new");
  const state = twoSessionState();
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 600 });
  const first = await tool.execute({ action: "spawn", name: "web", message: "新会话一" }, api, {});
  assert.match(first.output[0].text, /已启动 web（新会话 #600）/);
  const second = await tool.execute({ action: "spawn", name: "web", message: "新会话二" }, api, {});
  assert.match(second.output[0].text, /已启动 web（新会话 #601）/);
  assert.deepEqual(captured.childIds, [600, 601]);
  // 强制 new 下即使带了 conversation 也不影响新建（conversation 只在强制 reuse 下有意义）
  const withConv = await tool.execute({ action: "spawn", name: "web", message: "带会话号也无妨", conversation: 150 }, api, {});
  assert.match(withConv.output[0].text, /已启动 web（新会话 #602）/);
});

test("AC-3：强制值与调用声明的 session 冲突仍按 #61 报错（强制 new + session=reuse）", async () => {
  await setAgentSpawnSession("lead", "new");
  const { api, captured } = fakeApi({ cwd, meta, state: { agents: {}, reporters: {} }, firstChildId: 700 });
  const result = await tool.execute({ action: "spawn", name: "web", message: "冲突", session: "reuse" }, api, {});
  assert.match(result.output[0].text, /强制会话模式为 new/);
  assert.match(result.output[0].text, /请改用/);
  assert.deepEqual(captured.childIds, []);
});

// ── AC-4：未配置强制模式时维持现状回落 ──────────────────────────────────────

test("AC-4：未配置强制模式时维持现状（没有会话就新建；有当前会话就复用；缺 conversation 不报错）", async () => {
  await setAgentSpawnSession("lead", null);
  const state = { agents: {}, reporters: {} };
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 800 });
  const first = await tool.execute({ action: "spawn", name: "web", message: "第一件事" }, api, {});
  assert.match(first.output[0].text, /已启动 web（新会话 #800）/, "没有当前会话 → 新建（现状回落）");
  const second = await tool.execute({ action: "spawn", name: "web", message: "第二件事" }, api, {});
  assert.match(second.output[0].text, /已复用 web 的会话 #800 并发送任务/, "有当前会话 → 沿用（现状回落，不要求 conversation）");
  assert.deepEqual(captured.childIds, [800]);
});

// ── AC-5：强制值不影响 send / stop / status ─────────────────────────────────

test("AC-5：强制 reuse 下 send / stop / status 行为不变（含按 conversation 寻址）", async () => {
  await setAgentSpawnSession("lead", "reuse");
  const state = twoSessionState();
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 900 });

  // send 带 conversation：发到指定会话（与强制模式无关的既有行为）
  const sent = await tool.execute({ action: "send", name: "web", message: "跟进旧会话", conversation: 150 }, api, {});
  assert.match(sent.output[0].text, /已发送给 web（会话 #150）/);
  assert.deepEqual(captured.tasks.at(-1).input, { name: "web", conversationId: 150, message: "跟进旧会话", followUp: false });

  // send 不带 conversation：走当前会话（#151），不要求 conversation
  const sentDefault = await tool.execute({ action: "send", name: "web", message: "跟进当前" }, api, {});
  assert.match(sentDefault.output[0].text, /已发送给 web（会话 #151）/);

  // stop 带 conversation：只停那一场；不带：级联停全部（现状行为）
  const stopped = await tool.execute({ action: "stop", name: "web", message: "unused", conversation: 150 }, api, {});
  assert.match(stopped.output[0].text, /已停止 web 的会话 #150/);
  assert.ok(captured.aborted.includes(150));
  const stoppedAll = await tool.execute({ action: "stop", name: "web", message: "unused" }, api, {});
  assert.match(stoppedAll.output[0].text, /已停止 web/);

  // status：列出全部会话（现状行为）
  const status = await tool.execute({ action: "status", message: "unused" }, api, {});
  assert.match(status.output[0].text, /web: .*（会话 #150）/);
  assert.match(status.output[0].text, /（会话 #151）/);
});

// ── AC-6：强制状态注入上下文（Agent 注入段 + 助理 instructions） ─────────────

test("AC-6：describeForcedSpawnSession 文案含「只约束 spawn、不约束 send/stop/status」与 conversation=<id> 规则", () => {
  const reuseLine = describeForcedSpawnSession("reuse");
  assert.match(reuseLine, /只约束/);
  assert.match(reuseLine, /不约束 send \/ stop \/ status/);
  assert.match(reuseLine, /conversation=<id>/, "reuse 文案说明须带 conversation=<id>");
  const newLine = describeForcedSpawnSession("new");
  assert.match(newLine, /不约束 send \/ stop \/ status/);
  assert.equal(describeForcedSpawnSession(null), null, "未配置 → 无该行");
  assert.equal(describeForcedSpawnSession("bogus"), null, "非法值 → 无该行");
});

test("AC-6：renderAgentHierarchyPrompt 注入强制状态行（未配置时该行不出现）", () => {
  const withReuse = renderAgentHierarchyPrompt({ ownPath: "lead", parentName: "项目助理", children: [], spawnSession: "reuse" });
  assert.match(withReuse, /强制子会话模式（spawnSession=reuse）/);
  assert.match(withReuse, /conversation=<id>/);
  assert.match(withReuse, /不约束 send \/ stop \/ status/);
  const withNew = renderAgentHierarchyPrompt({ ownPath: "lead", parentName: "项目助理", children: [], spawnSession: "new" });
  assert.match(withNew, /强制子会话模式（spawnSession=new）/);
  for (const spawnSession of [undefined, null, "bogus"]) {
    const plain = renderAgentHierarchyPrompt({ ownPath: "lead", parentName: "项目助理", children: [], spawnSession });
    assert.doesNotMatch(plain, /强制子会话模式/, `spawnSession=${spawnSession} 时该行不出现`);
  }
});

test("AC-6：agent-hierarchy section 按发起方自己的定义注入强制状态行", async () => {
  const { extension } = createSubagentExtension();
  const render = extension.sections[0].render;
  const call = (meta) => render(
    { conversationId: 1, agent: { cwd, tools: [] }, env: undefined, shown: {}, read: { snapshot: async () => meta } },
    {},
  );
  // 未配置：无该行（先清掉前面用例留下的强制值，保证从干净状态开始）
  await setAgentSpawnSession("lead", null);
  const plain = await call(meta);
  assert.doesNotMatch(plain, /强制子会话模式/);
  // 强制 reuse：注入 reuse 行
  await setAgentSpawnSession("lead", "reuse");
  const reuse = await call(meta);
  assert.match(reuse, /强制子会话模式（spawnSession=reuse）/);
  assert.match(reuse, /conversation=<id>/);
  // 存储里的非法值（绕过保存校验写入）：视为未配置，该行不出现
  await restoreAgentDef(project, "lead", { ...(await getAgentDef(project, "lead")), spawnSession: "bogus" });
  const bogus = await call(meta);
  assert.doesNotMatch(bogus, /强制子会话模式/);
  await setAgentSpawnSession("lead", null);
});

test("AC-6：assistantInstructions 注入助理自己的强制状态行（未配置时该行不出现）", async () => {
  const agents = [{ name: "web", instructions: "第二层" }];
  const plain = await assistantInstructions(project, { instructions: "助理", spawnSession: null }, agents);
  assert.doesNotMatch(plain, /强制子会话模式/);
  const withReuse = await assistantInstructions(project, { instructions: "助理", spawnSession: "reuse" }, agents);
  assert.match(withReuse, /强制子会话模式（spawnSession=reuse）/);
  assert.match(withReuse, /conversation=<id>/);
  assert.match(withReuse, /不约束 send \/ stop \/ status/);
  const withNew = await assistantInstructions(project, { instructions: "助理", spawnSession: "new" }, agents);
  assert.match(withNew, /强制子会话模式（spawnSession=new）/);
});

// ── AC-7：subagent 工具 description 写清语义与强制模式的通用规则 ─────────────

test("AC-7：工具 description 写清强制模式通用规则（不写死强制值）、session 语义与 conversation 在 spawn 下的复用目标含义", () => {
  assert.match(tool.description, /强制/, "总描述提到强制模式的存在");
  assert.match(tool.description, /只约束 spawn/, "强制模式只约束 spawn");
  assert.match(tool.description, /send \/ stop \/ status/, "强制模式不约束 send/stop/status");
  assert.doesNotMatch(tool.description, /强制子会话模式为 (reuse|new)/, "总描述不写死具体强制值");

  const props = tool.parameters.properties;
  const sessionDesc = props.session.description;
  assert.match(sessionDesc, /强制/, "session 参数说明提到强制模式");
  assert.match(sessionDesc, /强制值优先/, "session 参数说明：强制值优先于本次声明");
  assert.doesNotMatch(sessionDesc, /强制值为 (reuse|new)/, "session 参数说明不写死具体强制值");

  const convDesc = props.conversation.description;
  assert.match(convDesc, /spawn/, "conversation 参数说明覆盖 spawn 场景");
  assert.match(convDesc, /复用目标会话/, "conversation 在 spawn 下表示复用目标会话");
});