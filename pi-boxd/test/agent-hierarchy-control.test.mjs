// S3 seam：级联 stop 与递归 status（票 #9）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-hierarchy-control-"));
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

const { makeSubagentTool, Subagents } = await import("../src/extension.mjs");
const { saveAgentFile } = await import("../src/agents.mjs");
const { LiveDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");

const project = "ctrl-tree";
const cwd = join(root, "workspace", project);
await mkdir(cwd, { recursive: true });
await saveAgentFile(project, "lead", "project", { tools: ["read"], instructions: "第一层" });
await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "第二层" }, "lead/web");
await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "第三层同名" }, "lead/web/web");

const tool = makeSubagentTool(() => ({}));

/** 按会话 id 维护文档快照的假 api。 */
function fakeApi({ state, subDocs = {}, live = {}, meta = {} }) {
  const aborted = [];
  return {
    aborted,
    api: {
      conversationId: 1,
      env: { cwd },
      snapshot: async (doc, id) => {
        if (doc === ConversationMeta) return { ...meta };
        if (doc === Subagents || doc?.kind === "pibox.subagents") {
          if (id === 1) return state;
          return subDocs[id] ?? { agents: {}, reporters: {} };
        }
        if (doc === LiveDoc) return live[id] ?? {};
        return state;
      },
      conversation: async (id) => ({ abort: async () => { aborted.push(id); } }),
      commit: async (change) => change({ doc: async () => state }),
    },
  };
}

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

test("status 递归展示整棵子树，带层级缩进与路径标签（区分同名 Agent）", async () => {
  const state = {
    agents: { lead: { conversationId: 24, reported: [], path: "lead" } },
    reporters: {},
  };
  const subDocs = {
    24: {
      agents: {
        web: { conversationId: 43, reported: [], path: "lead/web" },
        idle: { conversationId: 60, reported: [], path: "lead/idle" },
      },
    },
    43: { agents: { web: { conversationId: 50, reported: [], path: "lead/web/web" } } },
    60: { agents: {} },
    50: { agents: {} },
  };
  const live = { 43: { run: { id: 1 } }, 50: { run: { id: 2 } } };
  const { api } = fakeApi({ state, subDocs, live });
  const result = await tool.execute({ action: "status", name: "lead" }, api, {});
  const text = result.output[0].text;
  assert.match(text, /^lead: 空闲（会话 #24）$/m);
  assert.match(text, /^  lead\/web: 工作中（会话 #43）$/m);
  assert.match(text, /^    lead\/web\/web: 工作中（会话 #50）$/m);
  assert.match(text, /^  lead\/idle: 空闲（会话 #60）$/m);
  // 同名不同层级可区分
  assert.notEqual(
    text.indexOf("lead/web:"),
    text.indexOf("lead/web/web:"),
  );
});

test("stop 级联中止后代中正在运行的会话；已结束的后代不受影响", async () => {
  const state = {
    agents: { lead: { conversationId: 24, reported: [], path: "lead" } },
    reporters: {},
  };
  const subDocs = {
    24: {
      agents: {
        busy: { conversationId: 43, reported: [], path: "lead/busy" },
        idle: { conversationId: 60, reported: [], path: "lead/idle" },
      },
    },
    43: { agents: { deep: { conversationId: 50, reported: [], path: "lead/busy/deep" } } },
    60: { agents: { idleChild: { conversationId: 61, reported: [], path: "lead/idle/idleChild" } } },
    50: { agents: {} },
    61: { agents: {} },
  };
  const live = {
    24: { run: { id: 0 } },
    43: { run: { id: 1 } },
    50: { run: { id: 2 } },
  };
  const { api, aborted } = fakeApi({ state, subDocs, live });
  const result = await tool.execute({ action: "stop", name: "lead" }, api, {});
  assert.match(result.output[0].text, /已停止 lead/);
  // 目标自身 + 所有运行中的后代被中止；空闲后代不中止
  assert.deepEqual(aborted.sort(), [24, 43, 50]);
});

test("stop：后代全部已结束时只影响目标自身", async () => {
  const state = { agents: { lead: { conversationId: 24, reported: [], path: "lead" } }, reporters: {} };
  const subDocs = {
    24: { agents: { idle: { conversationId: 60, reported: [], path: "lead/idle" } } },
    60: { agents: {} },
  };
  const { api, aborted } = fakeApi({ state, subDocs, live: {} });
  await tool.execute({ action: "stop", name: "lead" }, api, {});
  assert.deepEqual(aborted, [24]);
});
