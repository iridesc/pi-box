// 工具目录模块（票 #325）的直接调用回归测试：
// 运行时状态搬家到 tool-catalog.mjs 后，连续注入不同目录时
// 解析/目录输出必须各自对应最近一次注入，不依赖残留状态或测试顺序；
// 同时锁定 agents.mjs 的转发契约与「派发工具按有无直属 Agent 判定」规则（票 #8）。
// 在临时 DATA_DIR 沙箱内运行（env 在动态 import 之前设置）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-tool-catalog-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
    || process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const catalog = await import("../src/tool-catalog.mjs");
const agents = await import("../src/agents.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

const tool = (name, extra = {}) => ({ name, ...extra });

// ── 转发契约（AC-4）─────────────────────────────────────────────────────

test("agents.mjs 转发工具目录 API，导出契约保持可用", () => {
  const names = [
    "setToolCatalog", "setMcpToolsByServer", "setAssistantRequiredTools",
    "availableToolNames", "resolveAgentTools", "resolveAssistantTools",
    "toolCatalog", "mcpToolEntry", "mcpCatalog", "ensureSkillReadTool",
  ];
  for (const name of names) {
    assert.equal(typeof agents[name], "function", `agents.mjs 应转发 ${name}`);
    assert.equal(agents[name], catalog[name], `${name} 应与工具目录模块同一实现`);
  }
});

// ── 连续注入（AC-5）─────────────────────────────────────────────────────

test("连续两次注入不同目录：解析结果各自对应，无残留", () => {
  // 目录 A：报告工具 + subagent，MCP server srv-a，助理必需工具 subagent。
  catalog.setToolCatalog([
    { extension: { name: "pi-box-reports" }, tool: tool("report_publish") },
    { extension: { name: "pi-box" }, tool: tool("subagent") },
  ]);
  catalog.setMcpToolsByServer([["srv-a", [tool("mcp__srv-a__do_a")]]]);
  catalog.setAssistantRequiredTools([tool("subagent")]);

  assert.deepEqual(
    catalog.resolveAgentTools(["report_publish", "subagent"]).map((t) => t.name),
    ["report_publish", "subagent"]);
  assert.deepEqual(
    catalog.resolveAgentTools([], ["srv-a"]).map((t) => t.name),
    ["mcp__srv-a__do_a"]);
  assert.deepEqual(
    catalog.resolveAssistantTools([]).map((t) => t.name),
    ["subagent"]);
  assert.ok(catalog.availableToolNames().includes("report_publish"));

  // 目录 B：另一组工具、另一 server、另一必需工具；A 的工具必须解析不到。
  catalog.setToolCatalog([
    { extension: { name: "tool-search" }, tool: tool("search_helper") },
  ]);
  catalog.setMcpToolsByServer([["srv-b", [tool("mcp__srv-b__do_b")]]]);
  catalog.setAssistantRequiredTools([tool("required_b")]);

  assert.throws(() => catalog.resolveAgentTools(["report_publish"]), /Unknown tool/);
  assert.throws(() => catalog.resolveAgentTools(["subagent"]), /Unknown tool/);
  // srv-a 已不在目录里：运行时宽松，跳过并报错信息不阻断（不抛异常）。
  assert.deepEqual(catalog.resolveAgentTools([], ["srv-a"]), []);
  assert.deepEqual(
    catalog.resolveAgentTools(["search_helper"]).map((t) => t.name),
    ["search_helper"]);
  assert.deepEqual(
    catalog.resolveAgentTools([], ["srv-b"]).map((t) => t.name),
    ["mcp__srv-b__do_b"]);
  assert.deepEqual(
    catalog.resolveAssistantTools([]).map((t) => t.name),
    ["required_b"]);
  assert.ok(!catalog.availableToolNames().includes("report_publish"));
  assert.ok(catalog.availableToolNames().includes("search_helper"));
});

// ── 行为保持（AC-3）─────────────────────────────────────────────────────

test("toolCatalog：派发工具按有无直属 Agent 判定（票 #8 锁定规则）", () => {
  catalog.setToolCatalog([{ extension: { name: "pi-box" }, tool: tool("subagent") }]);
  const subagentOf = (groups) =>
    groups.find((g) => g.name === "系统").tools.find((t) => t.name === "subagent");

  const noChild = subagentOf(catalog.toolCatalog({ role: "agent", hasChildren: false }));
  assert.equal(noChild.available, false);
  assert.equal(noChild.locked, false);
  assert.equal(noChild.reason, "该 Agent 没有直属 Agent，不装配派发工具");

  const withChild = subagentOf(catalog.toolCatalog({ role: "agent", hasChildren: true }));
  assert.equal(withChild.available, true);
  assert.equal(withChild.locked, true);

  const assistant = subagentOf(catalog.toolCatalog({ role: "assistant" }));
  assert.equal(assistant.available, true);
  assert.equal(assistant.locked, true);
});

test("MCP 目录与暴露方式：mcpCatalog 按 server 分组，支持工具按需追加", () => {
  catalog.setMcpToolsByServer(
    [["demo", [tool("mcp__demo__go", { callers: ["tools"] }), tool("mcp__demo__plain")]]],
    [tool("codemode"), tool("tool_search")]);

  assert.deepEqual(catalog.mcpCatalog(), [{
    server: "demo",
    tools: [
      { name: "mcp__demo__go", label: "go", exposure: "codemode" },
      { name: "mcp__demo__plain", label: "plain", exposure: "direct" },
    ],
  }]);
  // callers:["tools"] 的 MCP 工具需要 codemode 支持工具；tool_search 仅在 deferred 时追加。
  assert.deepEqual(
    catalog.resolveAgentTools([], ["demo"]).map((t) => t.name),
    ["mcp__demo__go", "mcp__demo__plain", "codemode"]);
  // 老配置兼容：MCP 工具名直接写在 tools 里也能解析（同样会追加所需支持工具）。
  assert.deepEqual(
    catalog.resolveAgentTools(["mcp__demo__go"]).map((t) => t.name),
    ["mcp__demo__go", "codemode"]);
});

test("ensureSkillReadTool 与 validateAgentConfig 行为保持", () => {
  assert.throws(
    () => catalog.ensureSkillReadTool([tool("write")], 1),
    /requires also enabling the read tool/);
  catalog.ensureSkillReadTool([tool("read")], 1);   // 不抛
  catalog.ensureSkillReadTool(undefined, 1);        // 防御分支不抛

  catalog.setMcpToolsByServer([["srv", [tool("mcp__srv__go")]]], []);
  assert.throws(
    () => agents.validateAgentConfig({ mcps: ["offline"] }),
    /MCP not connected or not found/);
  agents.validateAgentConfig({ mcps: ["srv"], mcpTools: ["mcp__srv__go"], tools: [] });
});