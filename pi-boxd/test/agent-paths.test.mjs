// 路径规范化单测（S1 seam）：读 / 写 / 派发三条路径必须给出相同答案。
// 规则集中实现见 src/agent-paths.mjs —— 这里是它对外承诺的行为。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-paths-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const { normalizeAgentPath, canonicalAgentPath, assertDirectChild, AgentPathError } =
  await import("../src/agent-paths.mjs");
const { agentFilePath, agentRootDir, saveAgentFile, loadAgentDef, listAgentTree } =
  await import("../src/agents.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

// ── 规范化：拒绝路径逃逸 ─────────────────────────────────────────────────

test("含 .. 的路径被拒绝，并说明是路径逃逸", () => {
  assert.throws(() => normalizeAgentPath("../escape"), (error) => {
    assert.ok(error instanceof AgentPathError);
    assert.match(error.message, /路径逃逸/);
    return true;
  });
  assert.throws(() => normalizeAgentPath("a/../b"), /路径逃逸/);
});

test("绝对路径被拒绝，并说明只接受相对路径", () => {
  assert.throws(() => normalizeAgentPath("/etc/passwd"), (error) => {
    assert.match(error.message, /相对路径/);
    return true;
  });
  assert.throws(() => normalizeAgentPath("C:\\Windows\\x"), /相对路径/);
});

test("空段被拒绝", () => {
  assert.throws(() => normalizeAgentPath("a//b"), /空段/);
  assert.throws(() => normalizeAgentPath("/"), /相对路径/);
});

test("非法字符的段被拒绝", () => {
  assert.throws(() => normalizeAgentPath("a b"), /片段非法/);
  assert.throws(() => normalizeAgentPath("a/../b"), /路径逃逸/);
  assert.throws(() => normalizeAgentPath("a;b"), /片段非法/);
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
    assert.match(error.message, /跨层/);
    return true;
  });
});

test("上级只能指派自己的直属 Agent，兄弟与祖先都被拒", () => {
  assert.equal(assertDirectChild("research", "research/web"), "web");
  assert.throws(() => assertDirectChild("research", "other/web"), /不能跨层或指向上级/);
  assert.throws(() => assertDirectChild("research", "research/web/seo"), /跨层/);
  assert.throws(() => assertDirectChild("research", "research"), /不能跨层或指向上级/);
  assert.throws(() => assertDirectChild("research", "sibling"), /不能跨层或指向上级/);
});

// ── 三条路径同一实现 ─────────────────────────────────────────────────────

test("读 / 写 / 派发查找用同一个解析器：非法路径三处都报错", async () => {
  const project = "same-rule-project";
  await mkdir(join(root, "workspace", project), { recursive: true });
  // 写
  await assert.rejects(
    () => saveAgentFile(project, "x", "project", { tools: ["read"], instructions: "x" }, "../escape"),
    /路径逃逸/,
  );
  // 读
  await assert.rejects(() => loadAgentDef(project, "../escape"), /路径逃逸/);
  // 路径解析本身
  assert.throws(() => agentFilePath(project, "../escape", "project"), /路径逃逸/);
});

test("合法路径在读 / 写 / 派发查找上一致", async () => {
  const project = "same-rule-ok";
  await mkdir(join(root, "workspace", project), { recursive: true });
  const file = await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "抓取" }, "research/web");
  assert.equal(file, join(agentRootDir(project, "project"), "research", "web.md"));
  const def = await loadAgentDef(project, "research/web");
  assert.equal(def.path, "research/web");
  assert.equal(def.name, "web");
  // 派发查找（loadEnabledAgentDef 走同一套规范化）
  const { loadEnabledAgentDef } = await import("../src/agents.mjs");
  assert.equal(await loadEnabledAgentDef(project, "research/web"), null, "嵌套 Agent 不是助理的直属");
  const tree = await listAgentTree(project);
  assert.ok(tree.find((node) => node.path === "research/web"));
});

test("符号链接指向 agent 根目录之外时，写入被拒绝", async () => {
  const project = "symlink-project";
  const agentsDir = join(root, "workspace", project, ".pi", "agents");
  const outside = join(root, "outside");
  await mkdir(agentsDir, { recursive: true });
  await mkdir(outside, { recursive: true });
  // agents/escape → 根目录之外
  await symlink(outside, join(agentsDir, "escape"));
  await assert.rejects(
    () => saveAgentFile(project, "x", "project", { tools: ["read"], instructions: "x" }, "escape/x"),
    (error) => {
      assert.match(error.message, /越出了 Agent 根目录/);
      return true;
    },
  );
});

test("符号链接指向根目录之外时，读取不会把外部文件当成 Agent 定义", async () => {
  const project = "symlink-read";
  const agentsDir = join(root, "workspace", project, ".pi", "agents");
  const outside = join(root, "outside2");
  await mkdir(agentsDir, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "secret.md"), "---\ntools: [read]\n---\n\n外部秘密\n", "utf-8");
  await symlink(outside, join(agentsDir, "leak"));
  const tree = await listAgentTree(project);
  // 目录扫描只认真实目录，符号链接目录不被跟进 → 外部定义不进入树。
  assert.equal(tree.find((node) => node.path === "leak/secret"), undefined);
});
