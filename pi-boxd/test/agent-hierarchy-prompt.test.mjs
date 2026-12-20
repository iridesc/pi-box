// 层级提示词（票 #7）：模型只看到自己、直接上级一层、直属 Agent 名单。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-hierarchy-prompt-"));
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

const { saveAgentFile } = await import("../src/agents.mjs");
const { createSubagentExtension, renderAgentHierarchyPrompt } = await import("../src/subagent-extension.mjs");
const { extension: SubagentExtension } = createSubagentExtension();

const project = "prompt-tree";
const cwd = join(root, "workspace", project);
await mkdir(cwd, { recursive: true });
await saveAgentFile(project, "lead", "project", { tools: ["read"], instructions: "第一层负责人" });
await saveAgentFile(project, "sibling", "project", { tools: ["read"], instructions: "兄弟节点", sessionMode: "new!" });
await saveAgentFile(project, "worker", "project", { tools: ["read"], instructions: "干具体活的" }, "lead/worker");
await saveAgentFile(project, "seo", "project", { tools: ["read"], instructions: "搜索引擎优化" }, "lead/worker/seo");
await saveAgentFile(project, "plain", "project", { tools: ["read"], instructions: "末端节点", sessionMode: "reuse!" }, "lead/plain");

const render = SubagentExtension.sections[0].render;
const call = (meta) => render(
  { conversationId: 1, agent: { cwd, tools: [] }, env: undefined, shown: {}, read: { snapshot: async () => meta } },
  {},
);

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

test("第一层 Agent：自己的名字 + 上级（项目助理）+ 直属名单，不含兄弟与孙辈", async () => {
  const text = await call({ project, actorType: "agent", actorName: "lead", agentPath: "lead", agentDepth: 1 });
  assert.match(text, /你的身份：lead/);
  assert.match(text, /直接上级：项目助理/);
  assert.match(text, /- worker（会话模式：未指定）：干具体活的/);
  assert.match(text, /- plain（会话模式：强制复用）：末端节点/, "名单行带会话模式声明摘要（票 #284 AC-6）");
  assert.doesNotMatch(text, /sibling|兄弟节点/, "兄弟节点不可见");
  assert.doesNotMatch(text, /seo/, "孙辈不可见");
  assert.doesNotMatch(text, /lead\/worker/, "下级路径不展开");
});

test("自己的声明注入层级段：未配置也渲染「未指定」（票 #284 AC-6，不新增独立段落）", async () => {
  // 未配置：渲染「未指定」
  const plain = await call({ project, actorType: "agent", actorName: "lead", agentPath: "lead", agentDepth: 1 });
  assert.match(plain, /你的会话模式声明：未指定/);
  // 配置了：渲染对应摘要
  const forced = await call({ project, actorType: "agent", actorName: "plain", agentPath: "lead/plain", agentDepth: 2 });
  assert.match(forced, /你的会话模式声明：强制复用/);
  // 仍只有一个 <agent_hierarchy> 段（不新增独立段落）
  assert.equal((plain.match(/<agent_hierarchy>/g) ?? []).length, 1);
});

test("第二层 Agent：只看到直接上级一层，不含更上层与别的分支", async () => {
  const text = await call({ project, actorType: "agent", actorName: "worker", agentPath: "lead/worker", agentDepth: 2 });
  assert.match(text, /你的身份：lead\/worker/);
  assert.match(text, /直接上级：lead/);
  assert.match(text, /- seo（会话模式：未指定）：搜索引擎优化/);
  assert.doesNotMatch(text, /项目助理/, "更上层祖先不可见");
  assert.doesNotMatch(text, /sibling|plain/, "别的分支不可见");
});

test("没有直属 Agent 的末端 Agent：明确说明没有直属 Agent", async () => {
  const text = await call({ project, actorType: "agent", actorName: "plain", agentPath: "lead/plain", agentDepth: 2 });
  assert.match(text, /你的身份：lead\/plain/);
  assert.match(text, /直接上级：lead/);
  assert.match(text, /当前没有直属 Agent/);
});

test("项目助理：不注入本段（也就不会出现上级字段）", async () => {
  assert.equal(await call({ project, actorType: "assistant", actorName: "助理", agentPath: null, agentDepth: 0 }), undefined);
  assert.equal(await call({ project, actorType: null }), undefined);
});

test("renderAgentHierarchyPrompt：无上级时不出现上级字段；自己的声明未传也渲染未指定", () => {
  const text = renderAgentHierarchyPrompt({ ownPath: "lead", parentName: null, children: [] });
  assert.doesNotMatch(text, /直接上级/);
  assert.match(text, /你的身份：lead/);
  assert.match(text, /你的会话模式声明：未指定/);
  const withMode = renderAgentHierarchyPrompt({ ownPath: "lead", parentName: null, children: [{ name: "w", instructions: "干活", sessionMode: "new!" }] });
  assert.match(withMode, /- w（会话模式：强制新会话）：干活/);
});
