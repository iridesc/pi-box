// 票 #708：放开「嵌套 Agent 不能作为会话角色」限制（三入口）。
// 逐条对应 AC：
// - AC-1：人工新建会话——createRoleConversation 以嵌套 Agent 为角色成功，
//         meta 记录正确 agentPath / agentDepth；前端「＋ 新建会话」按钮不再因嵌套禁用。
// - AC-2：定时任务角色——upsertSchedule 接受嵌套 Agent 角色（创建与更新同口径），
//         前端角色下拉不再过滤嵌套 Agent。
// - AC-3：extension 派发入口——resolveScheduleRole 不再拒绝嵌套 Agent。
// - AC-4 回归：层级纪律不变——assertDirectChild / loadDirectChildDef 行为原样。
// - AC-7：manual 会话的 sessionSourceLabel 显示「手动创建」，不出现「由上级 … 派发」。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

// 票 #102：在任何动态 import("../src/...") 之前完成环境隔离（临时 DATA_DIR 等），
// 绝不指向生产数据目录。
const root = mkdtempSync(join(tmpdir(), "pibox-nested-role-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
assert.ok(!process.env.PI_BOXD_DATA_DIR.startsWith("/home/agent/.pi-boxd"), "数据目录不得指向生产路径");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const { initProvider } = await import("../src/model.mjs");
const { createHarness, createRoleConversation } = await import("../src/harness.mjs");
await initProvider();
const {
  saveAssistantFile,
  saveAgentFile,
  loadRoleAgentDef,
  loadDirectChildDef,
} = await import("../src/agents.mjs");
const { assertDirectChild } = await import("../src/agent-paths.mjs");
const { createProjectConversation } = await import("../src/project-conversation.mjs");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { upsertSchedule, deleteSchedule, listSchedules } = await import("../src/schedules.mjs");
const { resolveScheduleRole } = await import("../src/extension.mjs");
const frontendSource = await loadFrontendSource();

const project = "nested-role-project";
await mkdir(join(root, "workspace", project), { recursive: true });

// 票 #156：定义存储在数据库；绑定真实 harness（临时 DATA_DIR），种子写入必须在其后。
const { harness, context, mcpBridge } = await createHarness();
await saveAssistantFile(project, { tools: ["read"], mcps: [], agents: [], instructions: "助理PROMPT" });
await saveAgentFile(project, "research", "project", { tools: ["read"], instructions: "上级" });
await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "嵌套网页抓取" }, "research/web");
const mainConversation = await createProjectConversation(harness, project, context);

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

test("AC-1：嵌套 Agent 可作为会话角色创建 manual 会话，meta 层级正确", async () => {
  const conversationId = await createRoleConversation(harness, project, "agent", "research/web");
  assert.ok(conversationId, "嵌套 Agent 建会话应成功");
  const meta = await harness.snapshot(ConversationMeta, Number(conversationId), context);
  assert.equal(meta.agentPath, "research/web");
  assert.equal(meta.agentDepth, 2, "agentDepth = 路径段数");
  assert.equal(meta.source, "manual", "AC-7：source 保持 manual");
  assert.equal(meta.parentConversationId, String(mainConversation.id), "AC-7：父会话指向项目主会话");
});

test("AC-1：不存在的 Agent 仍被拒绝", async () => {
  await assert.rejects(
    () => createRoleConversation(harness, project, "agent", "research/nope"),
    /does not exist or is not enabled in the current project/,
  );
});

test("AC-2：定时任务角色可用嵌套 Agent（创建与更新同口径）", async () => {
  const created = await upsertSchedule(project, {
    name: "嵌套角色巡检",
    rule: { type: "daily", time: "09:30" },
    timezone: "Asia/Shanghai",
    llm: { prompt: "检查网页", agent: "agent:research/web", session: "ephemeral" },
  });
  assert.ok(created.id);
  const updated = await upsertSchedule(project, {
    id: created.id,
    name: "嵌套角色巡检",
    rule: { type: "daily", time: "10:30" },
    timezone: "Asia/Shanghai",
    llm: { prompt: "再查一次", agent: "agent:research/web", session: "ephemeral" },
  });
  assert.equal(updated.id, created.id);
  const listed = (await listSchedules(project)).schedules.find((item) => item.id === created.id);
  assert.equal(listed.llm.agent, "agent:research/web");
  await assert.rejects(
    () => upsertSchedule(project, {
      name: "坏角色", rule: { type: "daily", time: "09:30" }, timezone: "Asia/Shanghai",
      llm: { prompt: "x", agent: "agent:research/nope", session: "ephemeral" },
    }),
    /does not exist or is not enabled in the current project/,
  );
  await deleteSchedule(project, created.id);
});

test("AC-3：resolveScheduleRole 接受嵌套 Agent 并按定义解析", async () => {
  const role = await resolveScheduleRole(project, "agent:research/web");
  assert.equal(role.actorType, "agent");
  assert.equal(role.agentPath, "research/web");
  assert.equal(role.agentDepth, 2);
  assert.equal(role.config.instructions, "嵌套网页抓取");
  // 定时任务保持单层能力：不装配 subagent 工具（票 #156 语义不变）。
  assert.equal(role.config.tools.some((tool) => tool.name === "subagent"), false);
});

test("AC-4：层级纪律不变——派发仍只认直属子 Agent", async () => {
  assert.equal(assertDirectChild("research", "research/web"), "web");
  assert.throws(() => assertDirectChild("research", "research/web/seo"), /cross-level/);
  assert.equal((await loadDirectChildDef(project, "research", "web"))?.path, "research/web");
  assert.equal(await loadDirectChildDef(project, "research", "research/web"), null);
  // 角色口径与派发口径分离：嵌套 Agent 能当角色，但不是助理的直属。
  assert.equal((await loadRoleAgentDef(project, "research/web"))?.path, "research/web");
});

test("AC-1 前端：嵌套 Agent 选中时「＋ 新建会话」按钮可用且 title 正常", () => {
  const button = { disabled: true, title: "" };
  const sandbox = { t,
    document: { getElementById: () => button },
    actorFromSelection: () => ({
      project, actorType: "agent", actorName: "research/web",
      agentPath: "research/web", agentDepth: 2,
    }),
    assistantDisplayNameFor: () => "项目助理",
  };
  vm.createContext(sandbox);
  vm.runInContext(sliceFunction(frontendSource, "syncNewConversationButton"), sandbox);
  vm.runInContext("syncNewConversationButton()", sandbox);
  assert.equal(button.disabled, false, "嵌套 Agent 不再禁用新建会话");
  assert.equal(button.title, "为 Agent research/web新建独立会话");
});

test("AC-2 前端：定时任务角色下拉不再按 parentPath 过滤", () => {
  assert.ok(!frontendSource.includes("filter((a) => a.parentPath === null)"),
    "schedules.js 不应再过滤掉嵌套 Agent");
});

test("AC-7：manual 会话的来源标签是「手动创建」，不串成「由上级 … 派发」", () => {
  const sandbox = { t,};
  vm.createContext(sandbox);
  vm.runInContext(sliceFunction(frontendSource, "sessionSourceLabel"), sandbox);
  const label = (conversation) => vm.runInContext(`sessionSourceLabel(${JSON.stringify(conversation)})`, sandbox);
  assert.equal(label({ source: "manual", agentPath: "research/web", agentDepth: 2, parentConversationId: "42" }), "手动创建");
});