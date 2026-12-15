// 元项目嵌套规则与不可改写保护（票 #13）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-meta-nested-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const {
  listAgentTree,
  loadDirectChildDef,
  loadActorAgentDef,
  loadEnabledAgentDef,
  resolveSessionToolsForAgent,
  setToolCatalog,
  META_ASSISTANT_REQUIRED_TOOLS,
} = await import("../src/agents.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");

setToolCatalog([{ extension: { name: "pi-box-subagent" }, tool: { name: "subagent", parameters: {}, execute: async () => ({}) } }]);

/** 在元项目 Agent 目录写定义（模拟宿主机手工编辑）。 */
async function defineMeta(agentPath, instructions = "meta agent") {
  const file = join(root, "meta", "agents", `${agentPath}.md`);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, `---\ntools: [read]\n---\n\n${instructions}\n`, "utf-8");
}

test.after(async () => { await rm(root, { recursive: true, force: true }); });

test("元项目支持与业务项目一致的嵌套读取与路径规则", async () => {
  await defineMeta("lead", "元项目第一层");
  await defineMeta("lead/web", "元项目第二层");
  await defineMeta("lead/web/seo", "元项目第三层");

  const tree = await listAgentTree("meta");
  assert.deepEqual(
    tree.map((n) => [n.path, n.parentPath, n.depth]),
    [
      ["lead", null, 1],
      ["lead/web", "lead", 2],
      ["lead/web/seo", "lead/web", 3],
    ],
  );

  const child = await loadDirectChildDef("meta", "lead", "web");
  assert.equal(child?.path, "lead/web");
  assert.equal(child?.scope, "meta");
  const grandchild = await loadDirectChildDef("meta", "lead/web", "seo");
  assert.equal(grandchild?.path, "lead/web/seo");
  // 跨层仍被拒（与业务项目同一套 assertDirectChild 规则）
  assert.equal(await loadDirectChildDef("meta", "lead", "lead/web/seo"), null);

  const actor = await loadActorAgentDef("meta", {
    actorType: "agent", actorName: "web", agentPath: "lead/web",
  });
  assert.equal(actor?.path, "lead/web");
  // 元项目与业务项目同一套规则：只有助理直属 Agent 可直接作为会话/定时任务角色。
  assert.equal(await loadEnabledAgentDef("meta", "lead/web"), null);
  assert.equal((await loadEnabledAgentDef("meta", "lead"))?.path, "lead");
});

test("元项目有直属 Agent 的 Agent 同样获得派发工具", async () => {
  const leadTools = (await resolveSessionToolsForAgent("meta", "lead")).map((t) => t.name);
  assert.deepEqual(leadTools, ["read", "subagent"]);
  const webTools = (await resolveSessionToolsForAgent("meta", "lead/web")).map((t) => t.name);
  assert.deepEqual(webTools, ["read", "subagent"], "web 有直属 seo → 有派发工具");
  const seoTools = (await resolveSessionToolsForAgent("meta", "lead/web/seo")).map((t) => t.name);
  assert.deepEqual(seoTools, ["read"], "seo 无直属 Agent → 无派发工具");
});

test("元项目 Agent 定义仍不可通过 API 创建/修改/删除", async () => {
  const routes = buildExtraRoutes(null, null, null);
  const call = async (route, body) => {
    const req = { method: "POST", headers: { host: "x" } };
    req[Symbol.asyncIterator] = async function* () { yield JSON.stringify(body); };
    const res = { status: null, body: "", writeHead(c) { this.status = c; }, end(c) { this.body += c ?? ""; } };
    await route.handler(req, res);
    return { status: res.status, json: JSON.parse(res.body || "{}") };
  };
  const create = await call(routes["/api/agents"], {
    project: "meta", name: "x", path: "x", scope: "meta", model: null, tools: ["read"], instructions: "x",
  });
  assert.equal(create.status, 400);
  assert.match(create.json.error, /元项目/);

  const del = await call(routes["/api/agents/delete"], { project: "meta", name: "lead", path: "lead", scope: "meta" });
  assert.equal(del.status, 400);
  assert.match(del.json.error, /元项目/);
  // 元项目助理的强制工具清单保持不变
  assert.deepEqual(META_ASSISTANT_REQUIRED_TOOLS, ["read", "write", "edit", "bash"]);
});
