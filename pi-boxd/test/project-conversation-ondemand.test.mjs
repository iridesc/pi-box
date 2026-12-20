// 项目主会话按需新建：主会话被人工删掉后，不再抛「找不到项目…的助理会话 / 主会话」，
// 而是就地新建一个同 cwd 的主会话（与新建项目同一套创建逻辑）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-project-conversation-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await mkdir(join(root, "data"), { recursive: true });

const { initProvider } = await import("../src/model.mjs");
const { triggerSchedule } = await import("../src/schedules.mjs");
const { createHarness, createRoleConversation } = await import("../src/harness.mjs");
const { saveAgentFile } = await import("../src/agents.mjs");
const { projectCwd } = await import("../src/paths.mjs");

// Agent 定义存在数据库（票 #156）：绑定一个空数据库的 harness，供 loadAssistant / saveAgentFile 用。
await initProvider();
const shared = await createHarness();

test.after(async () => {
  await shared.harness.close(shared.context).catch(() => {});
  await shared.mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

/** 假 harness：没有任何已存在会话（scan 返回空），记录按需新建的会话与任务。 */
function emptyHarness() {
  const calls = { created: [], tasks: [] };
  let commitCount = 0;
  const harness = {
    calls,
    async commit(operation) {
      commitCount += 1;
      const tx = {
        scanConversations: async () => ({ items: [] }),
        createTask: async (definition, input, options) => {
          calls.tasks.push({ definition, input, options });
          return 77;
        },
        createConversation: async (options) => {
          calls.created.push(options);
          return { id: 99 };
        },
        doc: async () => ({}),
      };
      return operation(tx);
    },
    async snapshot() {
      return undefined;
    },
    async createConversation(options) {
      calls.created.push(options);
      return { id: 501 };
    },
    async conversation(id) {
      return { id, submit: async () => ({ id: 7, wait: async () => ({ status: "done" }) }) };
    },
  };
  return harness;
}

test("定时任务找不到项目助理会话时：按需新建主会话并继续提交任务", async () => {
  const project = "demo";
  const harness = emptyHarness();
  const schedule = {
    id: "sched-ondemand",
    name: "巡检",
    enabled: true,
    prompt: "检查项目",
    rule: { type: "interval", minutes: 5 },
    sessionMode: "assistant",
    execution: { kind: "llm", llm: { prompt: "检查项目", session: "persistent", agent: "assistant" } },
  };
  const run = await triggerSchedule(harness, {}, project, schedule, { scheduledAt: "2026-12-20T19:00:00.000Z" });
  assert.equal(run.taskId, "77");
  const created = harness.calls.created.find((options) => options.ownership?.kind === "ownerless");
  assert.ok(created, "应按需新建一个 ownerless 的项目主会话");
  assert.equal(created.agent.cwd, projectCwd(project));
  assert.equal(harness.calls.tasks[0].input.mainConversationId, 501, "任务要落在新建的主会话上");
});

test("页面给角色建会话时缺主会话：按需新建主会话并从它派生角色会话", async () => {
  const project = "demo";
  const name = "按需主会话Agent";
  const cwd = projectCwd(project);
  await saveAgentFile(project, name, "project", { tools: ["read"], instructions: "处理手动会话" });
  const harness = emptyHarness();
  const id = await createRoleConversation(harness, project, "agent", name);
  assert.equal(id, "99");
  const created = harness.calls.created.find((options) => options.ownership?.kind === "ownerless");
  assert.ok(created, "应按需新建一个 ownerless 的项目主会话");
  assert.equal(created.agent.cwd, cwd);
  assert.equal(harness.calls.tasks[0].options.conversationId, 501, "anchor 归到新建的主会话");
  const child = harness.calls.created.find((options) => options.ownership?.kind === "task");
  assert.ok(child, "角色会话仍以 task 归属创建");
});
