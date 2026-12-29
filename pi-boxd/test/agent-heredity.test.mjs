// 遗传提示词 heredity（票 #89）：字段解析/序列化往返、保存保留、非法值报错、
// 系统级配置读写、「外→内」拼接顺序、作用域（兄弟/祖先不可见）、空时不渲染、缺失层跳过。
// 隔离写法沿用仓库既有约定：mkdtemp + env 在动态 import 之前赋值，绝不触生产数据目录。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-heredity-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await mkdir(process.env.PI_BOXD_DATA_DIR, { recursive: true });
if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const {
  parseAgentDef,
  serializeAgentDef,
  normalizeHeredity,
  saveAgentFile,
  saveAssistantFile,
  loadAssistant,
  listAgentTree,
  assistantInstructions,
} = await import("../src/agents.mjs");
const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
await initProvider();
const { harness, context, mcpBridge } = await createHarness();

const {
  loadSystemHeredity,
  saveSystemHeredity,
  buildHeredityChain,
  renderAgentHeredityPrompt,
} = await import("../src/heredity.mjs");
// 票 #528：系统级遗传提示词存 durable 文档 HeredityDoc。
const { HeredityDoc, writeSingletonDoc } = await import("../src/config-docs.mjs");
const { createSubagentExtension } = await import("../src/subagent-extension.mjs");
const { extension: SubagentExtension } = createSubagentExtension();

const hereditySection = SubagentExtension.sections.find((s) => s.key === "agent-heredity");

// ── 拼接与注入的公共夹具 ──────────────────────────────────────────────────

const chainProject = "hered-chain";
const chainCwd = join(root, "workspace", chainProject);
await mkdir(chainCwd, { recursive: true });
await saveAssistantFile(chainProject, { tools: ["read"], instructions: "我是助理", heredity: ["助理约定A"] });
await saveAgentFile(chainProject, "lead", "project", { tools: ["read"], instructions: "第一层", heredity: ["Lead约定"] });
await saveAgentFile(chainProject, "sibling", "project", { tools: ["read"], instructions: "兄弟", heredity: ["兄弟约定"] });
await saveAgentFile(chainProject, "worker", "project", { tools: ["read"], instructions: "第二层", heredity: ["Worker约定"] }, "lead/worker");
const project = "hered-tree";
const cwd = join(root, "workspace", project);
await mkdir(cwd, { recursive: true });

const callSection = (meta) => hereditySection.render(
  { conversationId: 1, agent: { cwd, tools: [] }, env: undefined, shown: {}, read: { snapshot: async () => meta } },
  {},
);

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

// ── AC-1：解析 / 序列化往返一致 ────────────────────────────────────────────

test("AC-1：heredity 序列化→解析往返一致（含逗号/引号的条目）", () => {
  const md = serializeAgentDef({ instructions: "正文", heredity: ["约定A", "约定B", "含, 逗号", '含"引号"'] });
  assert.match(md, /heredity: \[/);
  assert.deepEqual(parseAgentDef(md).heredity, ["约定A", "约定B", "含, 逗号", '含"引号"']);
});

test("AC-1：手写裸数组写法也能解析", () => {
  const def = parseAgentDef("---\nheredity: [约定A, 约定B]\n---\n\n正文\n");
  assert.deepEqual(def.heredity, ["约定A", "约定B"]);
});

test("AC-1：没有 heredity 字段时解析为 null，序列化不出现该行", () => {
  assert.equal(parseAgentDef("---\nmodel: x/y\n---\n\n正文\n").heredity, null);
  const md = serializeAgentDef({ instructions: "正文" });
  assert.doesNotMatch(md, /heredity/);
});

// ── AC-2：保存保留 + 非法值报错 ────────────────────────────────────────────

const { getAgentDef } = await import("../src/agent-def-store.mjs");

test("AC-2：saveAgentFile 未传 heredity 时保留已有定义里的值", async () => {
  await saveAgentFile(project, "keeper", "project", { tools: ["read"], instructions: "初版", heredity: ["约定K"] });
  // 页面上改别的字段（不带 heredity）→ 不被冲掉
  await saveAgentFile(project, "keeper", "project", { tools: ["read", "write"], instructions: "改过了" });
  const def = await getAgentDef(project, "keeper");
  assert.deepEqual(def.heredity, ["约定K"]);
  assert.equal(def.instructions, "改过了");
});

test("AC-2：显式传 heredity 写入；传 null 清空", async () => {
  await saveAgentFile(project, "clearrer", "project", { tools: ["read"], instructions: "x", heredity: ["约定C"] });
  assert.deepEqual((await getAgentDef(project, "clearrer")).heredity, ["约定C"]);
  await saveAgentFile(project, "clearrer", "project", { tools: ["read"], instructions: "x", heredity: null });
  assert.equal((await getAgentDef(project, "clearrer")).heredity, null);
});

test("AC-2：非法取值（非数组 / 空项 / 非字符串条目）保存时明确报错", async () => {
  assert.throws(() => normalizeHeredity("一句话"), /array of short strings/);
  assert.throws(() => normalizeHeredity(["约定A", "  "]), /must not be empty/);
  assert.throws(() => normalizeHeredity([1]), /short strings/);
  await assert.rejects(
    saveAgentFile(project, "bad", "project", { tools: ["read"], instructions: "x", heredity: "一句话" }),
    /array of short strings/,
  );
  await assert.rejects(
    saveAssistantFile(project, { tools: ["read"], instructions: "x", heredity: [""] }),
    /must not be empty/,
  );
  // undefined = 未传 → 保留语义，不报错
  assert.equal(normalizeHeredity(undefined), undefined);
});

test("AC-2：saveAssistantFile 未传 heredity 时同样保留", async () => {
  await saveAssistantFile(project, { tools: ["read"], instructions: "助理", heredity: ["助理约定"] });
  await saveAssistantFile(project, { tools: ["read", "write"], instructions: "助理v2" });
  const assistant = await loadAssistant(project);
  assert.deepEqual(assistant.heredity, ["助理约定"]);
  assert.equal(assistant.instructions, "助理v2");
});

// ── AC-3：系统级配置读写 ──────────────────────────────────────────────────

test("AC-3：系统遗传提示词读写往返；清空后为 null；非法值报错", async () => {
  // 起点：清空（票 #528：durable 文档 HeredityDoc，不再有 heredity.json 文件）
  await saveSystemHeredity(null);
  assert.equal(await loadSystemHeredity(), null);

  assert.deepEqual(await saveSystemHeredity(["系统约定S1", "系统约定S2"]), ["系统约定S1", "系统约定S2"]);
  assert.deepEqual(await loadSystemHeredity(), ["系统约定S1", "系统约定S2"]);

  // 清空
  assert.equal(await saveSystemHeredity(null), null);
  assert.equal(await loadSystemHeredity(), null);

  // 非法值与 Agent 定义同规则
  await assert.rejects(saveSystemHeredity("一句话"), /array of short strings/);
  await assert.rejects(saveSystemHeredity(["", "x"]), /must not be empty/);
});


// ── AC-4：Agent 会话注入段 = 系统 → 项目根 → 祖先链 → 自己（外→内） ──────
// 注意：系统级配置在 AC-3 用例里被清空过且不会自动恢复，链路断言依赖它，
// 所以每个依赖系统层的用例开头都显式写入（见 restoreSystem 用法）。
test("AC-4：深层 Agent 的注入段按外→内排列，自己的条目在最后", async () => {
  await saveSystemHeredity(["系统约定"]);
  const text = await callSection({ project: chainProject, actorType: "agent", actorName: "worker", agentPath: "lead/worker", agentDepth: 2 });
  assert.ok(text, "有 heredity 时必须渲染该段");
  const at = (s) => text.indexOf(s);
  assert.ok(at("系统约定") < at("助理约定A"), "系统在最外");
  assert.ok(at("助理约定A") < at("Lead约定"), "项目根在祖先之前");
  assert.ok(at("Lead约定") < at("Worker约定"), "祖先在自己之前");
  assert.match(text, /- \[lead\/worker\] Worker约定（你自己这一层）/);
  assert.match(text, /<agent_heredity>/);
});

test("AC-4：根层 Agent 的注入段 = 系统 → 项目根 → 自己", async () => {
  await saveSystemHeredity(["系统约定"]);
  const text = await callSection({ project: chainProject, actorType: "agent", actorName: "lead", agentPath: "lead", agentDepth: 1 });
  const at = (s) => text.indexOf(s);
  assert.ok(at("系统约定") < at("助理约定A"));
  assert.ok(at("助理约定A") < at("Lead约定"));
  assert.match(text, /- \[lead\] Lead约定（你自己这一层）/);
});

test("AC-4：Agent 树节点携带 heredity 字段（解析贯通到运行时查询）", async () => {
  const tree = await listAgentTree(chainProject);
  const worker = tree.find((node) => node.path === "lead/worker");
  assert.deepEqual(worker.heredity, ["Worker约定"]);
  const assistant = await loadAssistant(chainProject);
  assert.deepEqual(assistant.heredity, ["助理约定A"]);
});

// ── AC-5：助理 instructions 注入 heredity 链（系统 → 助理自己） ───────────

test("AC-5：assistantInstructions 含系统→助理的 heredity 链，不含 Agent 层条目", async () => {
  await saveSystemHeredity(["系统约定"]);
  const assistant = await loadAssistant(chainProject);
  const agents = [];
  const text = await assistantInstructions(chainProject, assistant, agents);
  assert.match(text, /<agent_heredity>/);
  const at = (s) => text.indexOf(s);
  assert.ok(at("系统约定") < at("助理约定A"), "系统在外、助理在内");
  assert.match(text, /- \[项目助理\] 助理约定A（你自己这一层）/);
  assert.doesNotMatch(text, /Lead约定|Worker约定/, "Agent 层条目不进助理 instructions");
});

// ── AC-6：作用域 = 自己 + 自己的后代 ──────────────────────────────────────

test("AC-6：兄弟分支与祖先看不到别人的 heredity", async () => {
  await saveSystemHeredity(["系统约定"]);
  // lead（sibling 的兄弟、worker 的祖先）看不到 worker 的条目
  const leadText = await callSection({ project: chainProject, actorType: "agent", actorName: "lead", agentPath: "lead", agentDepth: 1 });
  assert.doesNotMatch(leadText, /Worker约定/);
  // worker 看不到兄弟 sibling 的条目
  const workerText = await callSection({ project: chainProject, actorType: "agent", actorName: "worker", agentPath: "lead/worker", agentDepth: 2 });
  assert.doesNotMatch(workerText, /兄弟约定/);
  // sibling 也看不到 lead/worker 分支的条目
  const siblingText = await callSection({ project: chainProject, actorType: "agent", actorName: "sibling", agentPath: "sibling", agentDepth: 1 });
  assert.doesNotMatch(siblingText, /Worker约定|Lead约定/);
  assert.match(siblingText, /- \[sibling\] 兄弟约定（你自己这一层）/);
  // 祖先链自身：lead 的链里没有 lead/worker 之外的分支路径
  const chain = await buildHeredityChain({ projectName: chainProject, agentPath: "lead/worker" });
  assert.deepEqual(chain.map((layer) => layer.source), ["系统", "项目助理", "lead", "lead/worker"]);
});

// ── AC-7：全空不渲染、缺失层跳过 ──────────────────────────────────────────

test("AC-7：所有层都没有 heredity 时不渲染该段、instructions 不含 heredity", async () => {
  await saveSystemHeredity(null);
  const emptyProject = "hered-empty";
  await mkdir(join(root, "workspace", emptyProject), { recursive: true });
  await saveAgentFile(emptyProject, "solo", "project", { tools: ["read"], instructions: "没有约定" });
  const text = await callSection({ project: emptyProject, actorType: "agent", actorName: "solo", agentPath: "solo", agentDepth: 1 });
  assert.equal(text, undefined);
  const assistant = await loadAssistant(emptyProject);
  const instructions = await assistantInstructions(emptyProject, assistant, []);
  assert.doesNotMatch(instructions, /<agent_heredity>/);
  assert.deepEqual(await buildHeredityChain({ projectName: emptyProject, agentPath: "solo" }), []);
});

test("AC-7：某层定义文件缺失时跳过该层，不阻断会话", async () => {
  const gappyProject = "hered-gappy";
  const gappyCwd = join(root, "workspace", gappyProject);
  await mkdir(gappyCwd, { recursive: true });
  // 只建 a/b.md，不建 a.md（上级定义文件缺失）
  await saveAgentFile(gappyProject, "b", "project", { tools: ["read"], instructions: "深层", heredity: ["B约定"] }, "a/b");
  const chain = await buildHeredityChain({ projectName: gappyProject, agentPath: "a/b" });
  assert.deepEqual(chain.map((layer) => layer.source), ["a/b"], "缺失的中间层被跳过");
  const text = await callSection({ project: gappyProject, actorType: "agent", actorName: "b", agentPath: "a/b", agentDepth: 2 });
  assert.match(text, /B约定/);
});

test("AC-7：系统配置内容非法时按空处理，不阻断其它层", async () => {
  // 票 #528：文档里不再有「坏 JSON 文件」；等义注入 = 文档值结构非法。
  await saveSystemHeredity(["系统约定"]);
  await writeSingletonDoc(HeredityDoc, { entries: [42] });
  assert.equal(await loadSystemHeredity(), null);
  const chain = await buildHeredityChain({ projectName: chainProject, agentPath: "lead/worker" });
  assert.deepEqual(chain.map((layer) => layer.source), ["项目助理", "lead", "lead/worker"]);
  await saveSystemHeredity(null); // 复原，避免影响后续断言
});

// ── 渲染函数的直接断言 ────────────────────────────────────────────────────

test("renderAgentHeredityPrompt：空链返回 undefined；顺序即数组顺序", () => {
  assert.equal(renderAgentHeredityPrompt([]), undefined);
  assert.equal(renderAgentHeredityPrompt(null), undefined);
  const text = renderAgentHeredityPrompt([
    { source: "系统", entries: ["S"], self: false },
    { source: "x/y", entries: ["M"], self: true },
  ]);
  assert.ok(text.indexOf("S") < text.indexOf("M"));
  assert.match(text, /（你自己这一层）/);
});