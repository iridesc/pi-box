// 派发工具的路径纪律（S3 seam）：跨层与路径逃逸在工具入口就被拒。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-dispatch-paths-"));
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

const { makeSubagentTool } = await import("../src/extension.mjs");
const { saveAgentFile } = await import("../src/agents.mjs");

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

/** 一个最小可用的假 api：能 snapshot / commit，但不会真的建会话。 */
function fakeApi(cwd, state = { agents: {}, reporters: {} }) {
  return {
    conversationId: 44,
    env: { cwd },
    snapshot: async () => state,
    commit: async (change) => change({
      doc: async () => state,
      createTask: async () => 901,
      createConversation: async () => ({ id: 77 }),
    }),
  };
}

test("派发跨层路径被拒绝，并说明只能派发给直属 Agent", async () => {
  const project = "cross-layer";
  const cwd = join(process.env.PI_BOX_WORKSPACE, project);
  await mkdir(cwd, { recursive: true });
  await saveAgentFile(project, "research", "project", { tools: ["read"], instructions: "研究" });
  await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "抓取" }, "research/web");

  const tool = makeSubagentTool(() => ({}));
  const result = await tool.execute(
    { action: "spawn", title: "干活", name: "research/web", message: "抓取网页" },
    fakeApi(cwd),
    {},
  );
  assert.match(result.output[0].text, /cross-level/);
});

test("派发含 .. 的路径被拒绝（路径逃逸）", async () => {
  const project = "escape";
  const cwd = join(process.env.PI_BOX_WORKSPACE, project);
  await mkdir(cwd, { recursive: true });

  const tool = makeSubagentTool(() => ({}));
  const result = await tool.execute(
    { action: "spawn", title: "干活", name: "../outside", message: "读点不该读的" },
    fakeApi(cwd),
    {},
  );
  assert.match(result.output[0].text, /escape the root/);
});

test("派发绝对路径被拒绝", async () => {
  const project = "absolute";
  const cwd = join(process.env.PI_BOX_WORKSPACE, project);
  await mkdir(cwd, { recursive: true });

  const tool = makeSubagentTool(() => ({}));
  const result = await tool.execute(
    { action: "spawn", title: "干活", name: "/etc/passwd", message: "读点不该读的" },
    fakeApi(cwd),
    {},
  );
  assert.match(result.output[0].text, /must be relative/);
});

test("派发直属 Agent 仍然可用（未被路径规则误伤）", async () => {
  const project = "direct-ok";
  const cwd = join(process.env.PI_BOX_WORKSPACE, project);
  await mkdir(cwd, { recursive: true });
  await saveAgentFile(project, "research", "project", { tools: ["read"], instructions: "研究" });

  const state = { agents: { research: { conversationId: 58, reported: [] } }, reporters: {} };
  const tool = makeSubagentTool(() => ({}));
  const result = await tool.execute(
    { action: "spawn", title: "干活", name: "research", message: "做研究", session: "reuse" },
    fakeApi(cwd, state),
    {},
  );
  assert.deepEqual(result.output, [{ type: "text", text: "已复用 research 的会话 #58 并发送任务" }]);
});
