// Agent 层级读取单测：目录结构 = 层级的唯一事实来源（ADR-0001）。
// 只断言外部可观察行为：读到的节点长什么样、路径身份怎么算、谁能被派发。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-tree-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const { listAgentTree, listAgents, listDirectAgents, listAgentCatalog, saveAgentFile, saveAssistantFile } =
  await import("../src/agents.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 在项目里放一个 Agent 定义（可带嵌套路径）。 */
async function define(project, agentPath, instructions = "do it") {
  const file = join(root, "workspace", project, ".pi", "agents", `${agentPath}.md`);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, `---\ntools: [read]\n---\n\n${instructions}\n`, "utf-8");
}

test("嵌套定义按目录读成一棵树，带路径 / 上级 / 深度 / 直属名单", async () => {
  const project = "tree-project";
  await define(project, "research");
  await define(project, "research/web");
  await define(project, "research/web/seo");

  const tree = await listAgentTree(project);
  const byPath = new Map(tree.map((node) => [node.path, node]));

  assert.deepEqual([...byPath.keys()].sort(), ["research", "research/web", "research/web/seo"]);

  const research = byPath.get("research");
  assert.equal(research.parentPath, null);
  assert.equal(research.depth, 1);
  assert.deepEqual(research.children, ["research/web"]);

  const web = byPath.get("research/web");
  assert.equal(web.parentPath, "research");
  assert.equal(web.depth, 2);
  assert.deepEqual(web.children, ["research/web/seo"]);

  const seo = byPath.get("research/web/seo");
  assert.equal(seo.parentPath, "research/web");
  assert.equal(seo.depth, 3);
  assert.deepEqual(seo.children, []);
});

test("第一层平铺定义天然就是助理的直属 Agent（存量行为不变）", async () => {
  const project = "flat-project";
  await define(project, "writer");
  await define(project, "reviewer");

  const tree = await listAgentTree(project);
  assert.deepEqual(
    tree.filter((node) => node.parentPath === null).map((node) => node.name).sort(),
    ["reviewer", "writer"],
  );
  assert.deepEqual((await listDirectAgents(project)).map((node) => node.name).sort(), ["reviewer", "writer"]);
});

test("同名 Agent 在不同路径下是不同 Agent，互不覆盖", async () => {
  const project = "same-name-project";
  await define(project, "a/web");
  await define(project, "b/web");

  const tree = await listAgentTree(project);
  const paths = tree.map((node) => node.path).sort();
  assert.deepEqual(paths, ["a/web", "b/web"]);
  assert.equal(new Set(paths).size, 2);
});

test("助理只能派发给直属 Agent：嵌套 Agent 不在直属名单里", async () => {
  const project = "dispatch-scope-project";
  await define(project, "research");
  await define(project, "research/web");

  const direct = await listDirectAgents(project);
  assert.deepEqual(direct.map((node) => node.path), ["research"]);
  // listAgents 是"助理能派发谁"的集合，与直属一致。
  assert.deepEqual((await listAgents(project)).map((node) => node.path), ["research"]);
});

test("上级定义被删后，下级被标记为上级失效而不是当作项目根", async () => {
  const project = "orphan-project";
  await define(project, "research/web");
  // 注意：故意不定义 research.md —— research/ 目录存在但上级没有定义。

  const tree = await listAgentTree(project);
  const web = tree.find((node) => node.path === "research/web");
  assert.ok(web, "下级应仍能被读到");
  assert.equal(web.parentPath, "research");
  assert.equal(web.parentMissing, true);
});

test("启用的全局 Agent 表现为助理的直属 Agent，且没有自己的下级", async () => {
  const project = "global-project";
  await define(project, "local");
  await saveAgentFile(null, "shared", "global", { tools: ["read"], instructions: "shared" });
  await saveAssistantFile(project, { agents: ["shared"], instructions: "main" });

  const tree = await listAgentTree(project);
  const shared = tree.find((node) => node.name === "shared");
  assert.ok(shared, "启用的全局 Agent 应出现在树里");
  assert.equal(shared.scope, "global");
  assert.equal(shared.parentPath, null);
  assert.deepEqual(shared.children, []);
});

test("未启用的全局 Agent 不出现在项目树里", async () => {
  const project = "global-off-project";
  await define(project, "local");
  await saveAgentFile(null, "unused", "global", { tools: ["read"], instructions: "unused" });
  await saveAssistantFile(project, { agents: [], instructions: "main" });

  const tree = await listAgentTree(project);
  assert.equal(tree.find((node) => node.name === "unused"), undefined);
});

test("项目里同名 Agent 优先于同名全局 Agent（全局被排除）", async () => {
  const project = "shadow-project";
  await define(project, "dup");
  await saveAgentFile(null, "dup", "global", { tools: ["read"], instructions: "global dup" });
  await saveAssistantFile(project, { agents: ["dup"], instructions: "main" });

  const tree = await listAgentTree(project);
  const matches = tree.filter((node) => node.name === "dup");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].scope, "project");
});

test("助理授权目录返回整棵树", async () => {
  const project = "catalog-tree-project";
  await define(project, "research");
  await define(project, "research/web");

  const catalog = await listAgentCatalog(project);
  const byPath = new Map(catalog.project.map((node) => [node.path, node]));
  assert.ok(byPath.has("research"));
  assert.ok(byPath.has("research/web"));
  assert.deepEqual(byPath.get("research").children, ["research/web"]);
});
