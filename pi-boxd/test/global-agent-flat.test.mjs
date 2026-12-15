// 全局 Agent 扁平隔离与启用后的直属身份（票 #12 / ADR-0002）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-global-flat-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const {
  saveAgentFile,
  saveAssistantFile,
  listGlobalAgents,
  listAgentTree,
  listDirectAgents,
  loadAgentDef,
  resolveSessionToolsForAgent,
  setToolCatalog,
} = await import("../src/agents.mjs");

setToolCatalog([{ extension: { name: "pi-box-subagent" }, tool: { name: "subagent", parameters: {}, execute: async () => ({}) } }]);

test.after(async () => { await rm(root, { recursive: true, force: true }); });

/** 在项目里写一个定义（可为嵌套路径）。 */
async function define(project, agentPath, instructions = "do it") {
  const file = join(root, "workspace", project, ".pi", "agents", `${agentPath}.md`);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, `---\ntools: [read]\n---\n\n${instructions}\n`, "utf-8");
}

test("全局 Agent 库保持扁平：拒绝嵌套路径写入，列表只有一层", async () => {
  await saveAgentFile(null, "shared", "global", { tools: ["read"], instructions: "全局 shared" });
  await assert.rejects(
    () => saveAgentFile(null, "child", "global", { tools: ["read"], instructions: "嵌套" }, "shared/child"),
    /全局 Agent 库保持扁平/,
  );
  const globals = await listGlobalAgents();
  assert.deepEqual(globals.map((agent) => agent.name), ["shared"]);
  assert.ok(globals.every((agent) => agent.parentPath === undefined || agent.parentPath === null));
});

test("启用的全局 Agent 表现为助理直属 Agent，但没有直属 Agent 也不获得派发工具", async () => {
  const project = "global-enabled";
  await define(project, "local");
  await saveAssistantFile(project, { agents: ["shared"], instructions: "main" });

  const tree = await listAgentTree(project);
  const shared = tree.find((node) => node.path === "shared");
  assert.ok(shared, "启用的全局 Agent 应在助理直属名单里");
  assert.equal(shared.scope, "global");
  assert.equal(shared.parentPath, null);
  assert.equal(shared.depth, 1);
  assert.deepEqual(shared.children, []);
  assert.ok((await listDirectAgents(project)).some((node) => node.path === "shared"));

  const tools = (await resolveSessionToolsForAgent(project, "shared")).map((tool) => tool.name);
  assert.deepEqual(tools, ["read"], "全局 Agent 不应获得 subagent 派发工具");
});

test("项目里同名的孤儿目录不会被全局 Agent 认领", async () => {
  const project = "global-orphan";
  // 项目里只有 shared/orphan.md（没有 shared.md），同时启用了全局 shared。
  await define(project, "shared/orphan");
  await saveAssistantFile(project, { agents: ["shared"], instructions: "main" });

  const tree = await listAgentTree(project);
  const shared = tree.find((node) => node.path === "shared");
  assert.equal(shared.scope, "global");
  assert.deepEqual(shared.children, [], "全局 Agent 永远没有直属 Agent");
  const orphan = tree.find((node) => node.path === "shared/orphan");
  assert.ok(orphan, "孤儿项目节点仍在树里");
  assert.equal(orphan.parentMissing, true, "其上级是全局 Agent，不算存在");
  const tools = (await resolveSessionToolsForAgent(project, "shared")).map((tool) => tool.name);
  assert.deepEqual(tools, ["read"]);
});

test("启用语义不变：启用只影响助理能否派发，不建立父子关系；停用只是从直属名单消失", async () => {
  const project = "global-toggle";
  await saveAssistantFile(project, { agents: [], instructions: "main" });
  assert.equal((await listAgentTree(project)).find((node) => node.path === "shared"), undefined);
  assert.ok((await listGlobalAgents()).some((agent) => agent.name === "shared"), "停用不影响全局库本身");

  await saveAssistantFile(project, { agents: ["shared"], instructions: "main" });
  const shared = (await listAgentTree(project)).find((node) => node.path === "shared");
  assert.equal(shared.parentPath, null, "启用不建立父子关系，它只是助理的直属 Agent");
  assert.equal(shared.scope, "global");
});

test("项目内 Agent 与全局 Agent 同名时各自独立，不互相覆盖", async () => {
  const project = "global-dup";
  await define(project, "dup", "项目内 dup");
  await saveAgentFile(null, "dup", "global", { tools: ["read"], instructions: "全局 dup" });
  await saveAssistantFile(project, { agents: ["dup"], instructions: "main" });

  const local = await loadAgentDef(project, "dup");
  assert.equal(local.scope, "project");
  assert.match(local.instructions, /项目内 dup/);
  const globalDef = (await listGlobalAgents()).find((agent) => agent.name === "dup");
  assert.match(globalDef.instructions, /全局 dup/);
  // 项目树里只出现项目定义（助理派发目标唯一）
  const matches = (await listAgentTree(project)).filter((node) => node.path === "dup");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].scope, "project");
  assert.equal(matches[0].shadowsGlobal, true, "项目定义优先遮蔽同名全局 Agent 时应显式标记");
});
