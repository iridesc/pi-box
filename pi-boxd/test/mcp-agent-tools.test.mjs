// 票 #590：Agent / 助理 / heredity 领域 7 个 MCP 工具
// （list_agents / get_agent / save_agent / rename_agent / get_heredity / save_heredity / save_assistant）。
// 覆盖 AC-1（层级树含助理节点、与 /api/agents 同口径）、AC-2（get_agent 完整定义、
// path 缺省返回助理）、AC-3（save_agent 复用校验+回滚链、rename_agent 树里可见新名）、
// AC-4（heredity 读写：系统级 / 项目级、生效链外→内、读回一致）、
// AC-5（save_assistant 复用助理校验链）、AC-6（定义进入共享清单、失败走 isError）。
//
// 底层校验语义已由 agent-candidate-validation / agent-heredity 等测试覆盖，
// 本文件只测 MCP 层的定义、透传与错误映射。
// 隔离纪律：helpers/isolated-env.mjs 在任何动态 import ../src/* 之前隔离 env。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

const root = createIsolatedTestEnv("pibox-mcp-agent-tools-");
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir()));
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"));

// Agent 工具需要真实 harness（agent-def-store 在 createHarness 内绑定、
// 保存链的引用迁移 / 配置同步都走 harness）。
const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { PI_BOX_MCP_TOOL_DEFINITIONS, createPiBoxToolCallers, executePiBoxTool } = await import("../src/mcp-server.mjs");
const { listAgentTree } = await import("../src/agents.mjs");
const { PROJECTS_DIR } = await import("../src/paths.mjs");

await initProvider();
const { harness, context, mcpBridge } = await createHarness();

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

// ── fixture：项目 agentdemo + 基础 Agent 层级（research → research/web）──
const PROJECT = "agentdemo";
await mkdir(join(PROJECTS_DIR, PROJECT), { recursive: true });

const callers = createPiBoxToolCallers({ harness, context });

// 成功调用：返回解析后的 payload；失败调用：断言 isError + 可读文案。
async function call(name, args) {
  const result = await executePiBoxTool(callers, name, args);
  assert.ok(!result.isError, `${name} 不应 isError：${result.content?.[0]?.text}`);
  return JSON.parse(result.content[0].text);
}

async function expectError(name, args) {
  const result = await executePiBoxTool(callers, name, args);
  assert.equal(result.isError, true, `${name} 应返回 isError 结果`);
  const message = result.content[0].text;
  assert.ok(message.length > 0 && !message.includes("undefined"), `错误文案应可读：${message}`);
  return message;
}

await call("save_agent", { project: PROJECT, fields: { name: "research", instructions: "研究员" } });
await call("save_agent", { project: PROJECT, path: "research/web", fields: { name: "web", instructions: "网页调研" } });

// ---------- AC-6：定义进入共享清单（内外同源的唯一事实来源） ----------

test("AC-6: 7 个工具都在 PI_BOX_MCP_TOOL_DEFINITIONS 里且 schema 完整", () => {
  const byName = new Map(PI_BOX_MCP_TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));
  for (const [name, required] of [
    ["list_agents", ["project"]],
    ["get_agent", ["project"]],
    ["save_agent", ["project", "fields"]],
    ["rename_agent", ["project", "path", "name"]],
    ["get_heredity", []],
    ["save_heredity", ["entries"]],
    ["save_assistant", ["project", "fields"]],
  ]) {
    const tool = byName.get(name);
    assert.ok(tool, `${name} 应在共享定义里`);
    assert.ok(tool.description, `${name} 应有 description`);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual([...(tool.inputSchema.required ?? [])].sort(), [...required].sort());
  }
  assert.equal(byName.size, PI_BOX_MCP_TOOL_DEFINITIONS.length, "工具名不重复");
});

test("AC-6: 失败经 executePiBoxTool 返回 isError:true 而非抛出", async () => {
  const result = await executePiBoxTool(callers, "get_agent", { project: PROJECT, path: "no-such" });
  assert.equal(result.isError, true);
  assert.ok(Array.isArray(result.content));
  assert.equal(result.content[0].type, "text");
});

// ---------- AC-1：list_agents 层级树含助理节点、与 /api/agents 同口径 ----------

test("AC-1: list_agents 首节点为助理（path=null/depth=0/children=直属 Agent），其余与 listAgentTree 同构", async () => {
  const result = await call("list_agents", { project: PROJECT });
  assert.equal(result.project, PROJECT);
  const [assistantNode, ...agentNodes] = result.agents;
  assert.equal(assistantNode.isAssistant, true);
  assert.equal(assistantNode.path, null);
  assert.equal(assistantNode.depth, 0);
  assert.deepEqual(assistantNode.children, ["research"]);
  // Agent 节点与 GET /api/agents 的实现（listAgentTree）逐字段一致。
  assert.deepEqual(agentNodes, await listAgentTree(PROJECT));
  const research = agentNodes.find((node) => node.path === "research");
  const web = agentNodes.find((node) => node.path === "research/web");
  assert.equal(research.depth, 1);
  assert.equal(research.parentPath, null);
  assert.deepEqual(research.children, ["research/web"]);
  assert.equal(web.depth, 2);
  assert.equal(web.parentPath, "research");
  assert.deepEqual(web.children, []);
  assert.ok(result.compactionDefaults, "应带 compactionDefaults（与 /api/agents 同口径）");
});

// ---------- AC-2：get_agent 完整定义；path 缺省返回项目助理 ----------

test("AC-2: get_agent 带 path 返回完整定义（tools/instructions/heredity/compaction/sessionMode/icon 等）", async () => {
  await call("save_agent", {
    project: PROJECT,
    path: "research/editor",
    fields: {
      name: "editor",
      instructions: "编辑",
      model: null,
      tools: ["read"],
      heredity: ["编辑约定"],
      thinkingLevel: "medium",
      compaction: { enabled: true, threshold: 80 },
      icon: "📝",
    },
  });
  const { path, agent } = await call("get_agent", { project: PROJECT, path: "research/editor" });
  assert.equal(path, "research/editor");
  assert.equal(agent.name, "editor");
  assert.equal(agent.instructions, "编辑");
  assert.deepEqual(agent.tools, ["read"]);
  assert.deepEqual(agent.heredity, ["编辑约定"]);
  assert.equal(agent.thinkingLevel, "medium");
  assert.equal(agent.compaction.threshold, 80);
  assert.equal(agent.icon, "📝");
  // 未配置的字段也要在（完整定义口径）。
  for (const key of ["mcps", "mcpTools", "skills", "reports", "sessionMode"]) {
    assert.ok(key in agent, `定义应包含字段 ${key}`);
  }
});

test("AC-2: get_agent 不带 path 返回项目助理（同一种 AgentDef，key/path 为 null）", async () => {
  await call("save_assistant", { project: PROJECT, fields: { instructions: "你是演示助理", model: null, tools: ["read", "write"] } });
  const { path, agent } = await call("get_agent", { project: PROJECT });
  assert.equal(path, null);
  assert.equal(agent.instructions, "你是演示助理");
  assert.deepEqual(agent.tools, ["read", "write"]);
  for (const key of ["model", "mcps", "mcpTools", "skills", "reports", "heredity", "compaction", "thinkingLevel", "icon"]) {
    assert.ok(key in agent, `助理定义应包含字段 ${key}`);
  }
});

test("AC-2: get_agent 路径不存在 → isError 可读错误", async () => {
  const message = await expectError("get_agent", { project: PROJECT, path: "no-such-agent" });
  assert.match(message, /not found/);
});

// ---------- AC-3：save_agent 校验+回滚链；rename_agent 改名 ----------

test("AC-3: save_agent 非法输入被拒且不留半提交", async () => {
  // 空提示词被拒。
  await expectError("save_agent", { project: PROJECT, fields: { name: "ghost", instructions: "  " } });
  // 非法名字被拒。
  await expectError("save_agent", { project: PROJECT, fields: { name: "bad name!", instructions: "x" } });
  // 上级不存在的嵌套路径被拒。
  const nested = await expectError("save_agent", { project: PROJECT, path: "no-parent/child", fields: { name: "child", instructions: "x" } });
  assert.match(nested, /Parent agent/);
  // 以上失败都不留痕：树里查无此节点。
  const tree = await call("list_agents", { project: PROJECT });
  const paths = tree.agents.map((node) => node.path);
  assert.ok(!paths.includes("ghost"));
  assert.ok(!paths.includes("no-parent/child"));
});

test("AC-3: rename_agent 改名成功、子树随迁、树里可见新名", async () => {
  const renamed = await call("rename_agent", { project: PROJECT, path: "research", name: "study" });
  assert.equal(renamed.ok, true);
  assert.equal(renamed.path, "study");
  const tree = await call("list_agents", { project: PROJECT });
  const paths = tree.agents.map((node) => node.path);
  assert.ok(paths.includes("study"), "树里可见新名");
  assert.ok(paths.includes("study/web"), "子树随路径迁移");
  assert.ok(!paths.includes("research"), "旧路径不再存在");
  const web = await call("get_agent", { project: PROJECT, path: "study/web" });
  assert.equal(web.agent.instructions, "网页调研", "改名不改配置字段");
  // 非法新名字被拒。
  await expectError("rename_agent", { project: PROJECT, path: "study", name: "bad name!" });
  // 不存在的路径改名被拒。
  await expectError("rename_agent", { project: PROJECT, path: "no-such", name: "x" });
});

// ---------- AC-4：heredity 读写（系统级 / 项目级、生效链、读回一致） ----------

test("AC-4: save_heredity 不带 project 写系统级；get_heredity 不带 project 读回一致", async () => {
  const saved = await call("save_heredity", { entries: ["全局约定A", "全局约定B"] });
  assert.equal(saved.level, "system");
  assert.deepEqual(saved.entries, ["全局约定A", "全局约定B"]);
  const read = await call("get_heredity", {});
  assert.equal(read.level, "system");
  assert.deepEqual(read.entries, ["全局约定A", "全局约定B"]);
  // 非法条目被拒。
  await expectError("save_heredity", { entries: ["ok", 42] });
  await expectError("save_heredity", { entries: ["ok", "  "] });
});

test("AC-4: save_heredity 带 project 写项目助理层；get_heredity 生效链外→内、含 source 与 entries", async () => {
  // 给深层 Agent 自己的 heredity 条目，链上才可见它自己这一层。
  await call("save_agent", { project: PROJECT, path: "study/web", fields: { name: "web", instructions: "网页调研", heredity: ["网页约定"] } });
  const saved = await call("save_heredity", { project: PROJECT, entries: ["项目根约定"] });
  assert.deepEqual(saved.entries, ["项目根约定"]);
  // 助理层读回一致。
  const assistantChain = await call("get_heredity", { project: PROJECT });
  const assistantLayer = assistantChain.chain.find((layer) => layer.source === "项目助理");
  assert.deepEqual(assistantLayer.entries, ["项目根约定"]);
  // 深层 Agent 的链：系统 → 项目助理 → 自己（外→内有序，self 标注）。
  const deepChain = await call("get_heredity", { project: PROJECT, path: "study/web" });
  assert.deepEqual(deepChain.chain.map((layer) => layer.source), ["系统", "项目助理", "study/web"]);
  assert.equal(deepChain.chain.at(-1).self, true);
  assert.deepEqual(deepChain.chain.find((layer) => layer.source === "study/web").entries, ["网页约定"]);
  assert.deepEqual(deepChain.chain.find((layer) => layer.source === "系统").entries, ["全局约定A", "全局约定B"]);
  // 清空：null → 系统级读回空数组。
  const cleared = await call("save_heredity", { entries: null });
  assert.deepEqual(cleared.entries, []);
  assert.deepEqual((await call("get_heredity", {})).entries, []);
});

// ---------- AC-5：save_assistant 复用助理校验链 ----------

test("AC-5: save_assistant 非法模型引用 / 未知报告组 → isError（复用校验链）", async () => {
  const modelMessage = await expectError("save_assistant", { project: PROJECT, fields: { model: "no-slash", instructions: "x" } });
  assert.match(modelMessage, /provider\/modelId/);
  // 未勾 report_publish 先被配置一致性校验拦住（同一条链上的前一道门）。
  const bindMessage = await expectError("save_assistant", { project: PROJECT, fields: { reports: ["no-such-group"] } });
  assert.match(bindMessage, /report_publish/);
  // 勾上报告工具后，才会走到报告组存在性校验。
  const reportMessage = await expectError("save_assistant", { project: PROJECT, fields: { tools: ["report_publish"], reports: ["no-such-group"] } });
  assert.match(reportMessage, /Report group not found/);
});

test("AC-5: save_assistant 合法保存后 get_agent 可读回（heredity/compaction/thinkingLevel）", async () => {
  const saved = await call("save_assistant", {
    project: PROJECT,
    fields: {
      instructions: "更新后的助理",
      model: null,
      tools: ["read"],
      heredity: ["助理约定"],
      compaction: { enabled: true, threshold: 70 },
      thinkingLevel: "high",
    },
  });
  assert.equal(saved.ok, true);
  const { agent } = await call("get_agent", { project: PROJECT });
  assert.equal(agent.instructions, "更新后的助理");
  assert.deepEqual(agent.heredity, ["助理约定"]);
  assert.equal(agent.compaction.threshold, 70);
  assert.equal(agent.thinkingLevel, "high");
  // 非法 thinkingLevel 被拒。
  await expectError("save_assistant", { project: PROJECT, fields: { thinkingLevel: "ultra" } });
  // fields 非对象被拒。
  await expectError("save_assistant", { project: PROJECT, fields: "oops" });
  await expectError("save_agent", { project: PROJECT, fields: null });
});