// 实体图标（项目 / 助理 / Agent）单测：
// - 项目图标存 .pi/project.json（仍是文件）；助理/Agent 图标在数据库定义里
// - 只改图标不能丢其它配置
// - 元项目的项目图标不可改；助理/Agent 图标票 #156 起可改（禁写特例废除）
// - 长度与换行注入要挡住
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-icon-"));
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
const {
  parseAgentDef,
  serializeAgentDef,
  normalizeIcon,
  loadProjectIcon,
  saveProjectIcon,
  setAssistantIcon,
  setAgentIcon,
  saveAssistantFile,
  saveAgentFile,
} = await import("../src/agents.mjs");
const { getAgentDef } = await import("../src/agent-def-store.mjs");
// 票 #528：项目元信息存 durable 文档 ProjectMetas。
const { ProjectMetas, snapshotConfigDoc, writeFamilyDoc } = await import("../src/config-docs.mjs");

await initProvider();
const { harness, context, mcpBridge } = await createHarness();

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

test("icon 能往返 frontmatter，且不影响其它字段", () => {
  const md = serializeAgentDef({
    icon: "🔬",
    model: "x/y",
    tools: ["read"],
    mcps: [],
    skills: null,
    agents: ["a"],
    instructions: "干活",
  });
  assert.match(md, /^---\nicon: 🔬\n/);
  const def = parseAgentDef(md);
  assert.equal(def.icon, "🔬");
  assert.equal(def.model, "x/y");
  assert.deepEqual(def.tools, ["read"]);
  assert.deepEqual(def.agents, ["a"]);
  assert.equal(def.instructions, "干活");
  // 没有 icon 时不应该写空行，避免把已有图标冲掉。
  assert.doesNotMatch(serializeAgentDef({ model: null, tools: null, instructions: "x" }), /icon:/);
});

test("normalizeIcon 校验长度并剥离换行（防 frontmatter 注入）", () => {
  assert.equal(normalizeIcon("🎯"), "🎯");
  assert.equal(normalizeIcon("  🎯  "), "🎯");
  assert.equal(normalizeIcon(""), null);
  assert.equal(normalizeIcon(null), null);
  assert.equal(normalizeIcon(undefined), null);
  // 换行被剥离后不会产生新的 frontmatter 行（短注入能过长度校验但换行已消失）
  assert.equal(normalizeIcon("🎯\nm"), "🎯m");
  assert.throws(() => normalizeIcon("🎯\nmodel: evil"), /must not exceed 8 characters/);
  assert.throws(() => normalizeIcon("abcdefghij"), /must not exceed 8 characters/);
});

test("项目图标存元信息文档；恢复默认只删 icon 字段", async () => {
  // 票 #528：project.json 迁 durable 文档 ProjectMetas（原「文件删除」语义
  // 等义为「写入空对象」——各读路径对空对象与无文档的回落一致）。
  assert.equal(await loadProjectIcon("demo"), null);
  await saveProjectIcon("demo", "🗂️");
  assert.equal(await loadProjectIcon("demo"), "🗂️");
  let meta = await snapshotConfigDoc(ProjectMetas, "demo");
  assert.equal(meta.icon, "🗂️");
  // 保留文档里其它字段（后续可能扩展 description 等）
  await writeFamilyDoc(ProjectMetas, "demo", { icon: "🗂️", description: "x" });
  await saveProjectIcon("demo", "📦");
  meta = await snapshotConfigDoc(ProjectMetas, "demo");
  assert.equal(meta.icon, "📦");
  assert.equal(meta.description, "x");
  // 恢复默认：只删 icon 字段，其它字段保留（票 #452：不能把 reportsEnabled 一起删掉）。
  assert.equal(await saveProjectIcon("demo", null), null);
  meta = await snapshotConfigDoc(ProjectMetas, "demo");
  assert.equal(meta.icon, undefined, "icon 字段应被删掉");
  assert.equal(meta.description, "x", "其它字段应保留");
  assert.equal(await loadProjectIcon("demo"), null);
  // 只剩图标时，恢复默认写入空元信息。
  await writeFamilyDoc(ProjectMetas, "demo", { icon: "🗂️" });
  assert.equal(await saveProjectIcon("demo", null), null);
  meta = await snapshotConfigDoc(ProjectMetas, "demo");
  assert.deepEqual(meta, {});
  assert.equal(await loadProjectIcon("demo"), null);
});

test("只改图标不会丢助理/Agent 的其它配置", async () => {
  await saveAssistantFile("demo", {
    model: "m1", tools: ["read"], agents: ["x"], instructions: "助理提示词",
  });
  await setAssistantIcon("demo", "✨");
  const assistant = await getAgentDef("demo", null);
  assert.equal(assistant.icon, "✨");
  assert.equal(assistant.model, "m1");
  assert.deepEqual(assistant.tools, ["read"]);
  assert.deepEqual(assistant.agents, ["x"]);
  assert.equal(assistant.instructions, "助理提示词");

  await saveAgentFile("demo", "研究员", "project", { model: "m2", instructions: "研究" });
  await setAgentIcon("demo", "研究员", "project", "🧪");
  const agent = await getAgentDef("demo", "研究员");
  assert.equal(agent.icon, "🧪");
  assert.equal(agent.model, "m2");
  assert.equal(agent.instructions, "研究");
});

// 票 #330 AC-4 反向：保存其它字段（payload 不带 icon）不得把已自定义图标冲回默认。
test("只改其它字段不会把已自定义图标冲回默认（票 #330 AC-4）", async () => {
  await saveAgentFile("demo", "档案员", "project", { model: "m9", instructions: "整理" });
  await setAgentIcon("demo", "档案员", "project", "📎");
  // 模拟 openAgentEditor 保存：payload 里没有 icon 字段。
  await saveAgentFile("demo", "档案员", "project", { instructions: "整理 v2" });
  const agent = await getAgentDef("demo", "档案员");
  assert.equal(agent.icon, "📎", "未传 icon 时保留现有图标");
  assert.equal(agent.instructions, "整理 v2");

  await setAssistantIcon("demo", "✨");
  await saveAssistantFile("demo", { instructions: "助理 v2" });
  const assistant = await getAgentDef("demo", null);
  assert.equal(assistant.icon, "✨", "助理同样：未传 icon 保留现有图标");
  assert.equal(assistant.instructions, "助理 v2");
});

test("元项目：项目图标仍固定，助理/Agent 图标可改（票 #156）", async () => {
  await assert.rejects(saveProjectIcon("meta", "🎯"), /Meta-project/);
  assert.equal(await loadProjectIcon("meta"), null);

  await saveAgentFile("meta", "meta-icon-agent", "meta", { instructions: "x" });
  assert.equal(await setAgentIcon("meta", "meta-icon-agent", "meta", "🎯"), "🎯");
  const agent = await getAgentDef("meta", "meta-icon-agent");
  assert.equal(agent.icon, "🎯");
});