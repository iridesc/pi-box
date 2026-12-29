// 票 #179：助理名进定义（唯一名字）+ 只改名字的写入入口。
// 隔离：数据目录/工作区/MCP 配置全部指向 mkdtemp 临时目录（pi-box-runtime-guard 2.3）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-assistant-name-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace", "name-proj"), { recursive: true });
await mkdir(join(root, "workspace", "actor-proj"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

// 隔离断言：数据目录必须指向临时目录（pi-box-runtime-guard）。
if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
    || process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const agents = await import("../src/agents.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { actorOf } = await import("../src/report-tools.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");

const {
  loadAssistant,
  assistantDefaultName,
  assistantDisplayName,
  normalizeAssistantName,
  renameAssistant,
  saveAssistantFile,
  saveAgentFile,
  assistantInstructions,
} = agents;
const { createRoleConversation } = await import("../src/harness.mjs");
const { createProjectConversation } = await import("../src/project-conversation.mjs");

await initProvider();
const { harness, context, mcpBridge } = await createHarness();
// 为临时工作区里的项目建主会话（启动对账不再补建；生产里按需新建 / 新建项目时创建）。
for (const project of ["name-proj", "actor-proj", "meta"]) {
  await createProjectConversation(harness, project, context);
}

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

test("AC-1：未写入名字时读取回落默认名；保存的名字能再次读出", async () => {
  const fresh = await loadAssistant("name-proj");
  assert.equal(fresh.name, null, "未配置定义时 name 为 null");
  assert.equal(assistantDefaultName("name-proj"), "助理");
  assert.equal(assistantDefaultName("meta"), "元项目助理");
  assert.equal(assistantDisplayName("name-proj", fresh), "助理", "回落业务项目默认名");
  assert.equal(assistantDisplayName("meta", fresh), "元项目助理", "回落元项目默认名");

  await saveAssistantFile("name-proj", { tools: ["read"], instructions: "干活" });
  await renameAssistant("name-proj", "小帮");
  const named = await loadAssistant("name-proj");
  assert.equal(named.name, "小帮", "写入的名字能再次读出");
  assert.equal(assistantDisplayName("name-proj", named), "小帮");
});

test("AC-2：GET /api/assistant 响应里带名字字段", async () => {
  const routes = buildExtraRoutes(harness, {}, null);
  const res = {
    status: null, body: "",
    writeHead(code) { this.status = code; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; return this; },
  };
  const req = { method: "GET", url: "/api/assistant?project=name-proj", headers: { host: "x" } };
  await routes["/api/assistant"].handler(req, res);
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.assistant.name, "小帮", "读取入口响应带 name 字段");
});

test("AC-3：只改名字不动其它字段（不经整份助理保存链路）", async () => {
  await saveAssistantFile("actor-proj", {
    model: null,
    tools: ["read", "bash"],
    mcps: [],
    skills: null,
    agents: [],
    reports: null,
    instructions: "专属提示词",
    icon: "🤖",
  });
  const before = await loadAssistant("actor-proj");
  await renameAssistant("actor-proj", "阿富");
  const after = await loadAssistant("actor-proj");
  assert.equal(after.name, "阿富");
  assert.deepEqual(after.tools, before.tools, "工具不动");
  assert.equal(after.instructions, before.instructions, "提示词不动");
  assert.equal(after.model, before.model, "模型不动");
  assert.equal(after.icon, before.icon, "图标不动");
  assert.deepEqual(after.agents, before.agents, "直属 Agent 不动");
  assert.equal(after.reports, before.reports, "报告组不动");
  assert.equal(after.skills, before.skills, "Skills 不动");
});

test("AC-4：合法名字（中日韩/数字/空格/常见标点）保存成功；清空回落默认名", async () => {
  assert.equal(normalizeAssistantName("小帮 1号 · dev"), "小帮 1号 · dev");
  assert.equal(normalizeAssistantName("  两侧去空白  "), "两侧去空白");
  assert.equal(normalizeAssistantName(""), null, "空字符串 = 清空");
  await renameAssistant("name-proj", "小帮 1号 · dev");
  assert.equal((await loadAssistant("name-proj")).name, "小帮 1号 · dev", "中文/数字/空格/标点可用");
  await renameAssistant("name-proj", "");
  const cleared = await loadAssistant("name-proj");
  assert.equal(cleared.name, null, "清空后 name 为 null");
  assert.equal(assistantDisplayName("name-proj", cleared), "助理", "清空回落默认名");
  await renameAssistant("name-proj", "小帮"); // 复位，供后续用例
});

test("AC-5：非法名字被拒绝并返回可读错误", async () => {
  await assert.rejects(() => renameAssistant("name-proj", "一".repeat(33)), /must not exceed 32 characters/);
  await assert.rejects(() => renameAssistant("name-proj", "   "), /must not be blank/);
  await assert.rejects(() => renameAssistant("name-proj", "小帮\n二号"), /control characters/);
  // 32 字符边界合法。
  assert.equal(normalizeAssistantName("一".repeat(32)).length, 32);
  assert.equal((await loadAssistant("name-proj")).name, "小帮", "被拒绝的改名不生效");
});

test("AC-6：与项目内 Agent 重名被拒绝并说明与谁冲突（根层与嵌套末段）", async () => {
  await saveAgentFile("name-proj", "研究员", "project", { tools: ["read"], instructions: "研究" });
  await saveAgentFile("name-proj", "web", "project", { tools: ["read"], instructions: "网页" }, "research/web");
  await assert.rejects(
    () => renameAssistant("name-proj", "研究员"),
    (error) => /研究员/.test(error.message) && /clashes/.test(error.message),
    "根层 Agent 冲突要说明与谁冲突",
  );
  await assert.rejects(
    () => renameAssistant("name-proj", "web"),
    /research\/web/,
    "嵌套 Agent 的路径末段同名也算冲突",
  );
});

test("AC-7/AC-9：新建助理会话 actorName 与提示词带当前名字；改名后旧会话不热更新", async () => {
  await renameAssistant("actor-proj", "阿福一号");
  const convId = await createRoleConversation(harness, "actor-proj", "assistant");
  const meta = await harness.snapshot(ConversationMeta, Number(convId), context);
  assert.equal(meta.actorName, "阿福一号", "会话元数据 actorName 写助理当前名字");

  const doc = await harness.snapshot(AgentDoc, Number(convId), context);
  assert.match(doc.instructions, /阿福一号/, "会话提示词包含创建时的助理名");

  // 改名后：新会话提示词变化；旧会话（运行中语义）不被热更新。
  await renameAssistant("actor-proj", "阿福二号");
  const nextId = await createRoleConversation(harness, "actor-proj", "assistant");
  const nextDoc = await harness.snapshot(AgentDoc, Number(nextId), context);
  assert.match(nextDoc.instructions, /阿福二号/, "新会话用新名字");
  const oldDoc = await harness.snapshot(AgentDoc, Number(convId), context);
  assert.match(oldDoc.instructions, /阿福一号/, "旧会话提示词不变（不热更新）");
  assert.doesNotMatch(oldDoc.instructions, /阿福二号/);
});

test("AC-9：自定义 instructions 时提示词同样带名字；默认文案也带名字", async () => {
  await saveAssistantFile("name-proj", { tools: ["read"], instructions: "自定义指令" });
  const assistant = await loadAssistant("name-proj");
  const withCustom = await assistantInstructions("name-proj", assistant, []);
  assert.match(withCustom, /小帮/, "自定义 instructions 也注入名字");
  assert.match(withCustom, /自定义指令/);

  await renameAssistant("name-proj", "");
  const plain = await loadAssistant("name-proj");
  const withDefault = await assistantInstructions("name-proj", plain, []);
  assert.match(withDefault, /助理「助理」/, "默认文案嵌名字");
});

test("AC-8：报告的 actor 取助理名（不再是字面量「助理」）", async () => {
  // 票 #452：报告工具调用时检查项目开关，这里先启用。
  await agents.saveProjectReportsEnabled("actor-proj", true);
  // 桩 api：actorOf 只读 ConversationMeta 与助理定义。
  const stubApi = {
    conversationId: 1,
    async snapshot() {
      return { project: "actor-proj", actorType: "assistant", actorName: null };
    },
    env: {},
  };
  const actor = await actorOf(stubApi, context);
  assert.equal(actor.actor, "阿福二号", "报告 actor 取助理当前名字");
});

test("AC-10：元项目助理可改名，且受同样的校验与唯一性约束", async () => {
  await saveAgentFile("meta", "管理员", "meta", { tools: ["read"], instructions: "管理" });
  await saveAssistantFile("meta", { tools: ["read"], instructions: "元项目助理" });
  await assert.rejects(
    () => renameAssistant("meta", "管理员"),
    /管理员/,
    "元项目助理同样受唯一性约束",
  );
  await assert.rejects(() => renameAssistant("meta", "  "), /must not be blank/);
  await assert.rejects(() => renameAssistant("meta", "一".repeat(33)), /32 characters/);
  await renameAssistant("meta", "元管家");
  const metaAssistant = await loadAssistant("meta");
  assert.equal(metaAssistant.name, "元管家");
  assert.equal(assistantDefaultName("meta"), "元项目助理", "默认名口径不变");
});