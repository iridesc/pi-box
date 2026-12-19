// 定时任务保持单层能力：指定 Agent 即使有直属 Agent，也不额外装配派发工具。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-schedule-role-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const { saveAgentFile, setToolCatalog } = await import("../src/agents.mjs");
const { resolveScheduleRole } = await import("../src/extension.mjs");

setToolCatalog([{ extension: { name: "pi-box-subagent" }, tool: { name: "subagent", parameters: {}, execute: async () => ({}) } }]);

// 票 #156：定义存储在数据库；绑定真实 harness（临时 DATA_DIR）。
const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
await initProvider();
const { harness, context, mcpBridge } = await createHarness();

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

test("定时任务指定有直属 Agent 的 Agent 时，不装配 subagent 工具且记录正确层级", async () => {
  const project = "sched-role";
  await saveAgentFile(project, "lead", "project", { tools: ["read"], instructions: "lead" });
  await saveAgentFile(project, "child", "project", { tools: ["read"], instructions: "child" }, "lead/child");
  const role = await resolveScheduleRole(project, "agent:lead");
  assert.equal(role.actorType, "agent");
  assert.equal(role.agentPath, "lead");
  assert.equal(role.agentDepth, 1);
  assert.equal(role.config.tools.some((tool) => tool.name === "subagent"), false);
});
