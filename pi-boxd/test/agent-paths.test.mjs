// 路径规范化单测（S1 seam）：读 / 写 / 派发三条路径必须给出相同答案。
// 规则集中实现见 src/agent-paths.mjs —— 这里是它对外承诺的行为。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-paths-"));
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

const { normalizeAgentPath, canonicalAgentPath, assertDirectChild, AgentPathError } =
  await import("../src/agent-paths.mjs");
const { saveAgentFile, loadAgentDef, listAgentTree } =
  await import("../src/agents.mjs");

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

// ── 规范化：拒绝路径逃逸 ─────────────────────────────────────────────────

test("含 .. 的路径被拒绝，并说明是路径逃逸", () => {
  assert.throws(() => normalizeAgentPath("../escape"), (error) => {
    assert.ok(error instanceof AgentPathError);
    assert.match(error.message, /escape the root/);
    return true;
  });
  assert.throws(() => normalizeAgentPath("a/../b"), /escape the root/);
});

test("绝对路径被拒绝，并说明只接受相对路径", () => {
  assert.throws(() => normalizeAgentPath("/etc/passwd"), (error) => {
    assert.match(error.message, /must be relative/);
    return true;
  });
  assert.throws(() => normalizeAgentPath("C:\\Windows\\x"), /must be relative/);
});

test("空段被拒绝", () => {
  assert.throws(() => normalizeAgentPath("a//b"), /empty segments/);
  assert.throws(() => normalizeAgentPath("/"), /must be relative/);
});

test("非法字符的段被拒绝", () => {
  assert.throws(() => normalizeAgentPath("a b"), /Invalid agent path segment/);
  assert.throws(() => normalizeAgentPath("a/../b"), /escape the root/);
  assert.throws(() => normalizeAgentPath("a;b"), /Invalid agent path segment/);
});

test("合法路径原样通过（含中文名与多层）", () => {
  assert.deepEqual(normalizeAgentPath("research"), ["research"]);
  assert.deepEqual(normalizeAgentPath("research/web"), ["research", "web"]);
  assert.deepEqual(normalizeAgentPath("研究员"), ["研究员"]);
  assert.deepEqual(normalizeAgentPath("a-b_c"), ["a-b_c"]);
  assert.equal(canonicalAgentPath("research/web"), "research/web");
});

// ── 跨层：只能指派直属 Agent ─────────────────────────────────────────────

test("助理只能指派根层单段路径，跨层被拒", () => {
  assert.equal(assertDirectChild(null, "research"), "research");
  assert.throws(() => assertDirectChild(null, "research/web"), (error) => {
    assert.match(error.message, /cross-level/);
    return true;
  });
});

test("上级只能指派自己的直属 Agent，兄弟与祖先都被拒", () => {
  assert.equal(assertDirectChild("research", "research/web"), "web");
  assert.throws(() => assertDirectChild("research", "other/web"), /no cross-level or upward paths/);
  assert.throws(() => assertDirectChild("research", "research/web/seo"), /cross-level/);
  assert.throws(() => assertDirectChild("research", "research"), /no cross-level or upward paths/);
  assert.throws(() => assertDirectChild("research", "sibling"), /no cross-level or upward paths/);
});

// ── 三条路径同一实现 ─────────────────────────────────────────────────────

test("读 / 写 / 派发查找用同一个解析器：非法路径三处都报错", async () => {
  const project = "same-rule-project";
  await mkdir(join(root, "workspace", project), { recursive: true });
  // 写
  await assert.rejects(
    () => saveAgentFile(project, "x", "project", { tools: ["read"], instructions: "x" }, "../escape"),
    /escape the root/,
  );
  // 读
  await assert.rejects(() => loadAgentDef(project, "../escape"), /escape the root/);
  // 路径解析本身（票 #157：文件层 agentFilePath 已删，规则入口是 agent-paths.mjs）
  assert.throws(() => normalizeAgentPath("../escape"), /escape the root/);
});

test("合法路径在读 / 写 / 派发查找上一致", async () => {
  const project = "same-rule-ok";
  await mkdir(join(root, "workspace", project), { recursive: true });
  // 票 #156：数据库形态下保存返回定义的规范路径（文件时代返回落盘路径）。
  // 票 #708：角色查找要求上级存在（孤儿不可当角色），先建根层定义再建嵌套。
  await saveAgentFile(project, "research", "project", { tools: ["read"], instructions: "上级" });
  const file = await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "抓取" }, "research/web");
  assert.equal(file, "research/web");
  const def = await loadAgentDef(project, "research/web");
  assert.equal(def.path, "research/web");
  assert.equal(def.name, "web");
  // 角色查找（loadRoleAgentDef 走同一套规范化；票 #708：嵌套 Agent 也能当角色）
  const { loadRoleAgentDef } = await import("../src/agents.mjs");
  assert.equal((await loadRoleAgentDef(project, "research/web"))?.path, "research/web", "嵌套 Agent 可作为会话角色");
  const tree = await listAgentTree(project);
  assert.ok(tree.find((node) => node.path === "research/web"));
});

// 符号链接逃逸防护是文件层语义；票 #156 起定义在数据库里，不再有目录扫描/符号链接面，
// 文件层代码已在票 #157 删除（含对应用例）。
