// 「Agent 定义候选校验」单一入口（票 #323）的直接调用回归测试：
// 不经过 HTTP，直接调用 validateAgentCandidate，逐条断言规则的通过与拒绝。
// 全部在临时 DATA_DIR 沙箱内运行（env 在动态 import 之前设置）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-candidate-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
    || process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { validateAgentCandidate, setToolCatalog, setMcpToolsByServer, DEFAULT_COMPACTION } = await import("../src/agents.mjs");
const { createAgentDef } = await import("../src/agent-def-store.mjs");

await initProvider();
const { harness, context, mcpBridge } = await createHarness();

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

// 造一份确定性工具目录（与 tools.test 同口径）：内置 4 个 + 报告 4 个 + subagent。
const tool = (name) => ({ name });
setToolCatalog([
  { extension: { name: "pi-box-reports" }, tool: tool("report_publish") },
  { extension: { name: "pi-box-reports" }, tool: tool("report_list") },
  { extension: { name: "pi-box" }, tool: tool("subagent") },
]);
// MCP server 目录：让 validateAgentConfig 的「MCP 未连接」检查放行，
// 以便单独测「MCP 不存在或已停用」（候选入口里 loadMcpConfig 那一条）。
setMcpToolsByServer([["demo-mcp", []], ["off-mcp", []]]);

/** 一份默认合法的输入：各用例只覆盖自己要测的字段。 */
const validInput = (overrides = {}) => ({
  project: "demo",
  scope: "project",
  name: "worker",
  path: null,
  tools: ["read"],
  instructions: "你是 worker",
  ...overrides,
});

// ── 名字正则 ────────────────────────────────────────────────

test("非法名（含空格）被拒绝", async () => {
  await assert.rejects(
    () => validateAgentCandidate(validInput({ name: "bad name" })),
    /Agent name may only contain letters \(any language\), digits/,
  );
});

test("空名字被拒绝", async () => {
  await assert.rejects(
    () => validateAgentCandidate(validInput({ name: "" })),
    /Agent name may only contain/,
  );
});

// ── 路径规范化与越界拒绝 ────────────────────────────────────

test("路径逃逸（..）被拒绝", async () => {
  await assert.rejects(
    () => validateAgentCandidate(validInput({ name: "x", path: "../evil" })),
    /escape the root/,
  );
});

test("绝对路径被拒绝", async () => {
  await assert.rejects(
    () => validateAgentCandidate(validInput({ name: "x", path: "/etc/passwd" })),
    /must be relative/,
  );
});

// ── 项目参数 ────────────────────────────────────────────────

test("项目级 agent 缺 project 参数被拒绝", async () => {
  await assert.rejects(
    () => validateAgentCandidate(validInput({ project: undefined })),
    /requires the project parameter/,
  );
});

// ── 上级必须存在 ────────────────────────────────────────────

test("嵌套到不存在的上级被拒绝", async () => {
  await assert.rejects(
    () => validateAgentCandidate(validInput({ name: "web", path: "ghost/web" })),
    /Parent agent "ghost" does not exist/,
  );
});

test("上级自身孤儿（parentMissing）同样被拒绝", async () => {
  // 直接写库造一个没有上级的嵌套定义，绕过入口校验（模拟历史脏数据）。
  await createAgentDef("demo", "orphan/child", { instructions: "x", tools: [] });
  await assert.rejects(
    () => validateAgentCandidate(validInput({ name: "grand", path: "orphan/child/grand" })),
    /Parent agent "orphan\/child" does not exist/,
  );
});

test("嵌套到全局（库外）Agent 上被拒绝：上级只存在于别的项目", async () => {
  // 全局 Agent 库已废除（票 #156）：库外上级在本项目树里查不到，
  // 与「上级不存在」同一规则拒绝，不会造出跨项目孤儿。
  await createAgentDef("other", "global-lead", { instructions: "x", tools: [] });
  await assert.rejects(
    () => validateAgentCandidate(validInput({ name: "web", path: "global-lead/web" })),
    /Parent agent "global-lead" does not exist/,
  );
});

// ── 提示词 ──────────────────────────────────────────────────

test("提示词为空被拒绝", async () => {
  await assert.rejects(
    () => validateAgentCandidate(validInput({ instructions: "   " })),
    /Prompt must not be empty/,
  );
});

// ── 模型引用格式 ────────────────────────────────────────────

test("模型简写（无 provider/）被拒绝", async () => {
  await assert.rejects(
    () => validateAgentCandidate(validInput({ model: "gpt-4o" })),
    /provider\/modelId/,
  );
});

// ── tool 与角色匹配 ─────────────────────────────────────────

test("未知工具名被拒绝", async () => {
  await assert.rejects(
    () => validateAgentCandidate(validInput({ tools: ["no_such_tool"] })),
    /Unknown tool: no_such_tool/,
  );
});

test("启用 Skill 但没有 read/bash 工具被拒绝", async () => {
  await assert.rejects(
    () => validateAgentCandidate(validInput({ tools: ["write"], skills: ["some-skill"] })),
    /read\/bash tool is missing/,
  );
});

// ── MCP 存在性与停用 ────────────────────────────────────────

test("未知 MCP 被拒绝（MCP 不存在或已停用）", async () => {
  // mcp.json 未创建 → 配置里没有任何 server。
  await assert.rejects(
    () => validateAgentCandidate(validInput({ mcps: ["demo-mcp"] })),
    /MCP not found or disabled: demo-mcp/,
  );
});

test("已停用的 MCP 被拒绝", async () => {
  await writeFile(
    process.env.PI_BOX_MCP_CONFIG,
    JSON.stringify({ mcpServers: { "off-mcp": { enabled: false } } }),
  );
  await assert.rejects(
    () => validateAgentCandidate(validInput({ mcps: ["off-mcp"] })),
    /MCP not found or disabled: off-mcp/,
  );
  // 恢复空配置，避免影响其它用例。
  await writeFile(process.env.PI_BOX_MCP_CONFIG, JSON.stringify({ mcpServers: {} }));
});

// ── Skill 解析 ──────────────────────────────────────────────

test("未知 Skill 被拒绝", async () => {
  await assert.rejects(
    () => validateAgentCandidate(validInput({ skills: ["no-such-skill"] })),
    /Unknown skill: no-such-skill/,
  );
});

// ── 报告组存在性 ────────────────────────────────────────────

test("未知报告组被拒绝", async () => {
  await assert.rejects(
    () => validateAgentCandidate(validInput({
      tools: ["read", "report_publish"],
      reports: ["no-such-group"],
    })),
    /Report group not found: no-such-group/,
  );
});

// ── 强制会话模式取值 ────────────────────────────────────────

test("非法 sessionMode 被拒绝", async () => {
  await assert.rejects(
    () => validateAgentCandidate(validInput({ sessionMode: "sometimes" })),
    /Invalid sessionMode/,
  );
});

test("合法 sessionMode（含强制 !）通过", async () => {
  const candidate = await validateAgentCandidate(validInput({ sessionMode: "new!" }));
  assert.equal(candidate.fields.sessionMode, "new!");
});

// ── 通过路径：返回解析后的字段 ──────────────────────────────

test("合法输入通过并返回解析后的字段", async () => {
  await createAgentDef("demo", "leader", { instructions: "x", tools: [] });
  const candidate = await validateAgentCandidate(validInput({
    name: "web",
    path: "leader/web",
    tools: ["read", "subagent"],   // subagent 应被剔除，不落盘
    sessionMode: "reuse",
    compaction: { enabled: true, threshold: 80 },
    icon: "🤖",
  }));
  assert.equal(candidate.project, "demo");
  assert.equal(candidate.scope, "project");
  assert.equal(candidate.name, "web");
  assert.equal(candidate.agentPath, "leader/web");
  assert.deepEqual(candidate.fields.tools, ["read"]);   // subagent 已剔除
  assert.deepEqual(candidate.fields.mcps, []);          // 缺失 → 空数组
  assert.equal(candidate.fields.mcpTools, null);
  assert.equal(candidate.fields.skills, null);
  assert.equal(candidate.fields.reports, null);
  assert.equal(candidate.fields.sessionMode, "reuse");
  assert.deepEqual(candidate.fields.compaction, { enabled: true, threshold: 80 });
});

test("未传 compaction / sessionMode 时保留未指定语义（undefined）", async () => {
  const candidate = await validateAgentCandidate(validInput());
  assert.equal(candidate.fields.compaction, undefined);
  assert.equal(candidate.fields.sessionMode, undefined);
  assert.equal(candidate.fields.icon, undefined);
});

test("scope=meta 时项目固定为元项目", async () => {
  const candidate = await validateAgentCandidate(validInput({ scope: "meta", project: undefined }));
  assert.equal(candidate.project, "meta");
});

test("compaction 端点值（100）被拒绝", async () => {
  await assert.rejects(
    () => validateAgentCandidate(validInput({ compaction: { threshold: 100 } })),
    /compaction/,
  );
  assert.ok(DEFAULT_COMPACTION);
});