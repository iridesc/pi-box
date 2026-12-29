// 票 #284（父 spec #283，接管票 #85 的强制模式语义）：会话模式声明在被派发方定义上：
// - AC-1：目标声明 reuse（倾向/强制）时 spawn session=reuse 沿用当前会话；
//   显式 conversation 可指名复用哪一场（须为该 Agent 名下既有会话）；
// - AC-2：conversation 指向不属于该 Agent 的会话 / 不存在 → 报错并列出可选会话，不创建会话；
// - AC-3：强制声明（new! / reuse!）与本次 session 冲突 → 报错，不创建会话；
// - AC-4：未指定声明时维持现状（由调用方的 session 决定）；
// - AC-5：声明不影响 send / stop / status；
// - AC-6：层级段名单每条带声明摘要，自己的声明未配置也渲染「未指定」；
// - AC-7：subagent 工具 description 写明机制（spawn 必填 session、强制/倾向声明语义）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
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
  sessionModeSummary,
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

/** 直接改存储里目标 Agent 的会话模式声明（票 #156：数据库形态）。 */
async function setSessionMode(agentPath, value) {
  await updateAgentDef(project, agentPath, { sessionMode: value });
}

/** web 名下两场会话（current=151），ops 名下一场（60）。 */
const twoSessionState = () => ({
  agents: {
    web: { path: "lead/web", current: 151, sessions: { 150: { conversationId: 150, reported: [] }, 151: { conversationId: 151, reported: [] } } },
    ops: { path: "lead/ops", current: 60, sessions: { 60: { conversationId: 60, reported: [] } } },
  },
  reporters: {},
});

// ── AC-1：spawn session=reuse 沿用当前会话；conversation 可指名非当前会话 ────

test("AC-1：目标声明 reuse!（强制复用）且 spawn session=reuse 不带 conversation → 沿用当前会话", async () => {
  await setSessionMode("lead/web", "reuse!");
  const state = twoSessionState();
  const fresh = fakeApi({ cwd, meta, state, firstChildId: 200 });

  const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "接着干", session: "reuse" }, fresh.api, {});
  assert.match(result.output[0].text, /已复用 web 的会话 #151 并发送任务/, "沿用当前会话（current=151）");
  assert.deepEqual(fresh.captured.childIds, [], "不创建会话");
  assert.equal(state.agents.web.current, 151);
});

test("AC-1：声明 reuse! 但名下还没有任何会话 → 新建（没有可复用的，不报错）", async () => {
  await setSessionMode("lead/web", "reuse!");
  const state = { agents: {}, reporters: {} };
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 250 });
  const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "开工", session: "reuse" }, api, {});
  assert.match(result.output[0].text, /已启动 web（新会话 #250）/, "没有可复用会话时新建");
  assert.deepEqual(captured.childIds, [250]);
});

test("AC-1：spawn session=reuse 且 conversation 指向名下非当前会话 → 复用那一场，排队发送", async () => {
  await setSessionMode("lead/web", "reuse"); // 倾向复用
  const state = twoSessionState(); // current=151；显式复用 150
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 300 });
  const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "回到旧会话", session: "reuse", conversation: 150 }, api, {});
  assert.match(result.output[0].text, /已复用 web 的会话 #150 并发送任务/, "复用目标会话而非当前会话");
  assert.deepEqual(captured.tasks.at(-1).input, { name: "web", conversationId: 150, message: "回到旧会话", followUp: true });
  assert.deepEqual(captured.childIds, [], "不创建会话");
  assert.equal(state.agents.web.current, 151, "当前会话指针不动");
  assert.deepEqual(result.details, { name: "web", conversationId: 150 });
});

// ── AC-2：conversation 指向不属于该 Agent 的会话 / 不存在 → 报错并列出可选 ────

test("AC-2：spawn session=reuse 且 conversation 指向别的 Agent 名下的会话 → 报错并列出本 Agent 名下现有会话", async () => {
  await setSessionMode("lead/web", "reuse");
  const state = twoSessionState(); // 60 是 ops 名下的会话
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 400 });
  const before = JSON.stringify(state);
  const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "串会话", session: "reuse", conversation: 60 }, api, {});
  const text = result.output[0].text;
  assert.match(text, /No conversation #60/, "指明该会话不在本 Agent 名下");
  assert.match(text, /existing: #150、#151/, "列出 web 名下可选会话（不是 ops 的）");
  assert.deepEqual(captured.tasks, []);
  assert.deepEqual(captured.childIds, []);
  assert.equal(JSON.stringify(state), before, "不改任何状态");
});

test("AC-2：spawn session=reuse 且 conversation 指向不存在的会话 → 报错并列出可选会话", async () => {
  await setSessionMode("lead/web", "reuse");
  const state = twoSessionState();
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 500 });
  const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "幽灵会话", session: "reuse", conversation: 999 }, api, {});
  assert.match(result.output[0].text, /No conversation #999/);
  assert.match(result.output[0].text, /existing: #150、#151/);
  assert.deepEqual(captured.childIds, []);
});

// ── AC-3：强制声明与本次 session 冲突 → 报错 ────────────────────────────────

test("AC-3：目标声明 new!（强制新会话）且本次 session=reuse → 报错（含目标名、声明值、应改用的值），不创建会话", async () => {
  await setSessionMode("lead/web", "new!");
  const state = twoSessionState();
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 600 });
  const before = JSON.stringify(state);
  const result = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "冲突", session: "reuse" }, api, {});
  const text = result.output[0].text;
  assert.match(text, /web/, "写明目标 Agent 名");
  assert.match(text, /new!/, "写明它的声明值");
  assert.match(text, /use session=new instead/, "写明应改用的值");
  assert.deepEqual(captured.childIds, []);
  assert.equal(JSON.stringify(state), before, "不改任何状态");
});

test("AC-3：目标声明 reuse! 且本次 session=new → 报错；声明一致（new! + session=new）放行", async () => {
  await setSessionMode("lead/web", "reuse!");
  const state = { agents: {}, reporters: {} };
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 650 });
  const conflict = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "冲突", session: "new" }, api, {});
  assert.match(conflict.output[0].text, /reuse!/);
  assert.match(conflict.output[0].text, /use session=reuse instead/);
  assert.deepEqual(captured.childIds, [], "冲突不创建会话");

  // 声明一致：new! + session=new → 新建
  await setSessionMode("lead/web", "new!");
  const same = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "一致放行", session: "new" }, api, {});
  assert.match(same.output[0].text, /已启动 web（新会话 #650）/);
});

// ── AC-4：未指定声明时维持现状（由调用方的 session 决定） ────────────────────────

test("AC-4：目标未指定声明时，session=new 新建、session=reuse 沿用 / 没有就新建", async () => {
  await setSessionMode("lead/web", null);
  const state = { agents: {}, reporters: {} };
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 800 });
  const first = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "第一件事", session: "new" }, api, {});
  assert.match(first.output[0].text, /已启动 web（新会话 #800）/, "session=new → 新建");
  const second = await tool.execute({ action: "spawn", title: "干活", name: "web", message: "第二件事", session: "reuse" }, api, {});
  assert.match(second.output[0].text, /已复用 web 的会话 #800 并发送任务/, "session=reuse → 沿用当前");
  assert.deepEqual(captured.childIds, [800]);
});

// ── AC-5：声明不影响 send / stop / status ─────────────────────────────────

test("AC-5：目标声明 reuse! 时 send / stop / status 行为不变（含按 conversation 寻址）", async () => {
  await setSessionMode("lead/web", "reuse!");
  const state = twoSessionState();
  const { api, captured } = fakeApi({ cwd, meta, state, firstChildId: 900 });

  // send 带 conversation：发到指定会话（与声明无关的既有行为）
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

// ── AC-6：声明注入层级段（名单摘要 + 自己的声明，未配置也渲染未指定） ─────────

test("AC-6：sessionModeSummary 摘要口径（强制/倾向新会话、强制/倾向复用、未指定）", () => {
  assert.equal(sessionModeSummary("new!"), "强制新会话");
  assert.equal(sessionModeSummary("reuse!"), "强制复用");
  assert.equal(sessionModeSummary("new"), "倾向新会话");
  assert.equal(sessionModeSummary("reuse"), "倾向复用");
  assert.equal(sessionModeSummary(null), "未指定");
  assert.equal(sessionModeSummary("bogus"), "未指定", "非法值按未指定渲染");
});

test("AC-6：renderAgentHierarchyPrompt 名单带声明摘要，自己的声明未配置也渲染「未指定」", () => {
  const children = [
    { name: "web", instructions: "第二层", sessionMode: "new!" },
    { name: "ops", instructions: "运维", sessionMode: null },
  ];
  const plain = renderAgentHierarchyPrompt({ ownPath: "lead", parentName: "项目助理", children });
  assert.match(plain, /- web（会话模式：强制新会话）：第二层/);
  assert.match(plain, /- ops（会话模式：未指定）：运维/, "未配置的名单行也渲染未指定");
  assert.match(plain, /你的会话模式声明：未指定/, "自己未配置也渲染未指定");

  const withMode = renderAgentHierarchyPrompt({ ownPath: "lead", parentName: "项目助理", children: [], sessionMode: "reuse" });
  assert.match(withMode, /你的会话模式声明：倾向复用/);
});

test("AC-6：agent-hierarchy section 按目标自己的定义注入声明行（未配置也是「未指定」）", async () => {
  const { extension } = createSubagentExtension();
  const render = extension.sections[0].render;
  const call = (meta) => render(
    { conversationId: 1, agent: { cwd, tools: [] }, env: undefined, shown: {}, read: { snapshot: async () => meta } },
    {},
  );
  // 未配置：渲染「未指定」（先清掉前面用例留下的声明，保证从干净状态开始）
  await setSessionMode("lead", null);
  const plain = await call(meta);
  assert.match(plain, /你的会话模式声明：未指定/);
  // 强制新会话：注入对应摘要
  await setSessionMode("lead", "new!");
  const forced = await call(meta);
  assert.match(forced, /你的会话模式声明：强制新会话/);
  // 存储里的非法值（绕过保存校验写入）：按未指定渲染
  await restoreAgentDef(project, "lead", { ...(await getAgentDef(project, "lead")), sessionMode: "bogus" });
  const bogus = await call(meta);
  assert.match(bogus, /你的会话模式声明：未指定/);
  await setSessionMode("lead", null);
});

test("AC-6：assistantInstructions 的直属名单每条带声明摘要（未指定也渲染）", async () => {
  await setSessionMode("lead/web", "new!");
  const agents = [{ name: "web", instructions: "第二层", sessionMode: "new!" }, { name: "ops", instructions: "运维", sessionMode: null }];
  const text = await assistantInstructions(project, { instructions: "助理" }, agents);
  assert.match(text, /- web（会话模式：强制新会话）：第二层/);
  assert.match(text, /- ops（会话模式：未指定）：运维/);
  // 助理定义本身不再有 spawnSession 字段（票 #284 删除）
  const assistant = await loadAssistant(project);
  assert.equal(assistant.spawnSession, undefined);
  assert.doesNotMatch(text, /强制子会话模式/, "旧的强制子会话模式行不再出现");
});

// ── AC-7：subagent 工具 description 写明新机制 ─────────────────────────────

test("AC-7：工具 description 写明 spawn 必填 session 与强制/倾向声明机制；session/conversation 参数说明同步", () => {
  assert.match(tool.description, /spawn 必须声明 session/, "总描述写明 spawn 必填 session");
  assert.match(tool.description, /强制声明/, "总描述提到强制声明");
  assert.match(tool.description, /倾向声明/, "总描述提到倾向声明");
  assert.match(tool.description, /注入在你的层级段里/, "总描述说明声明注入位置");

  const props = tool.parameters.properties;
  const sessionDesc = props.session.description;
  assert.match(sessionDesc, /spawn 必填/, "session 参数说明写明 spawn 必填");
  // 票 #69（F-1）：send 携带 session 不再静默忽略，说明写明会报错；stop / status 仍不需要。
  assert.match(sessionDesc, /send 携带 session 会报错/, "session 参数说明写明 send 携带会报错（票 #69）");
  assert.match(sessionDesc, /stop \/ status 不需要/, "session 参数说明写明 stop / status 不需要");
  assert.match(sessionDesc, /冲突时报错/, "强制声明冲突报错");
  assert.match(sessionDesc, /放行/, "倾向声明冲突放行");

  const convDesc = props.conversation.description;
  assert.match(convDesc, /spawn/, "conversation 参数说明覆盖 spawn 场景");
  assert.match(convDesc, /session=reuse/, "conversation 在 spawn 下与 session=reuse 配合");
});

// ── 票 #497：description 写明 spawn/send 异步语义与禁止等待 ────────────────

test("票 #497：工具 description 写明 spawn/send 异步、结果自动回流、禁止 sleep/反复 status 轮询等待", () => {
  assert.match(tool.description, /spawn\/send 是异步的/, "总描述写明 spawn/send 异步语义");
  assert.match(tool.description, /调用立刻返回/, "总描述写明调用立刻返回");
  assert.match(tool.description, /自动回流到你的会话/, "总描述写明结果自动回流");
  assert.match(tool.description, /不可能在同一次工具调用里等到结果/, "总描述写明同一次调用内不可能等到结果");
  assert.match(tool.description, /禁止用 sleep \/ 自旋 \/ 反复 status 轮询等待/, "总描述明确禁止 sleep/自旋/反复 status 轮询");
  assert.match(tool.description, /白占一个并发槽位/, "总描述说明禁止等待的原因（并发槽位）");
});
