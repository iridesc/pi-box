// 预重构回归：项目上下文解析只有一份实现；元项目目录被覆盖成任意路径时仍能正确解析。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-project-context-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
// 关键：basename 不是 "meta"，旧实现用 basename(cwd) 会解析出错误项目名。
process.env.PI_BOX_META_DIR = join(root, "admin-console");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "admin-console"), { recursive: true });

const { META_DIR, META_PROJECT, PROJECTS_DIR, projectCwd, projectFromCwd } = await import("../src/paths.mjs");
const { saveAgentFile, saveAssistantFile, loadAssistant, renameAgentSubtree } = await import("../src/agents.mjs");
const { makeSubagentTool, Subagents } = await import("../src/subagent-extension.mjs");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("工作目录 → 项目名统一解析：自定义 PROJECTS_DIR 与元项目路径都能识别", () => {
  assert.equal(projectFromCwd(META_DIR), META_PROJECT);
  assert.equal(projectFromCwd(join(PROJECTS_DIR, "alpha")), "alpha");
  assert.equal(projectFromCwd(PROJECTS_DIR), null, "PROJECTS_DIR 本身不是项目");
  assert.equal(projectFromCwd(join(PROJECTS_DIR, "alpha", "nested")), null, "只认直接子目录");
  assert.equal(projectFromCwd(null), null);
  assert.equal(projectCwd(META_PROJECT), META_DIR);
  assert.equal(projectCwd("alpha"), join(PROJECTS_DIR, "alpha"));
});

test("元项目路径自定义后，元项目 Agent 仍能正确解析项目并派发直属 Agent", async () => {
  await saveAgentFile(META_PROJECT, "lead", "meta", { tools: ["read"], instructions: "元项目第一层" });
  await saveAgentFile(META_PROJECT, "child", "meta", { tools: ["read"], instructions: "元项目第二层" }, "lead/child");

  const state = { agents: {}, reporters: {} };
  const childMeta = {};
  const api = {
    conversationId: 44,
    env: { cwd: META_DIR },
    snapshot: async (def, id) => {
      if (def === ConversationMeta) return { project: META_PROJECT, actorType: "agent", actorName: "lead", agentPath: "lead", agentDepth: 1 };
      if (def === Subagents || def?.kind === "pibox.subagents") return structuredClone(state);
      return {};
    },
    commit: async (change) => change({
      doc: async (def) => {
        if (def === Subagents || def?.kind === "pibox.subagents") return state;
        return childMeta;
      },
      entry: async () => null,
      createTask: async () => 901,
      createConversation: async () => ({ id: 77 }),
    }),
  };

  const tool = makeSubagentTool(() => ({ name: "pi-box" }));
  const result = await tool.execute({ action: "spawn", name: "child", message: "干活" }, api, {});
  assert.equal(result.output[0].text, "已启动 child（新会话 #77）");
  assert.equal(state.agents.child.path, "lead/child");
});

test("全局 Agent 改名后的项目助理授权引用迁移只有一份实现", async () => {
  const project = "alpha";
  await mkdir(join(PROJECTS_DIR, project), { recursive: true });
  await saveAgentFile(null, "旧全局", "global", { tools: ["read"], instructions: "global" });
  await saveAssistantFile(project, { agents: ["旧全局"], instructions: "main" });

  await renameAgentSubtree(null, "旧全局", "新全局", "global");
  assert.deepEqual((await loadAssistant(project)).agents, ["新全局"]);
});
