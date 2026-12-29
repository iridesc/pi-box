// 元项目嵌套规则（票 #13；票 #156 起「API 禁写」特例废除，定义在数据库）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-meta-nested-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
    || process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const {
  listAgentTree,
  loadDirectChildDef,
  loadActorAgentDef,
  loadRoleAgentDef,
  resolveSessionToolsForAgent,
  saveAgentFile,
  setToolCatalog,
  META_ASSISTANT_REQUIRED_TOOLS,
} = await import("../src/agents.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");

setToolCatalog([{ extension: { name: "pi-box-subagent" }, tool: { name: "subagent", parameters: {}, execute: async () => ({}) } }]);

await initProvider();
const { harness, context, mcpBridge } = await createHarness();

/** 通过数据库形态的保存接口创建元项目 Agent 定义。 */
async function defineMeta(agentPath, instructions = "meta agent") {
  await saveAgentFile("meta", agentPath.split("/").pop(), "meta", { tools: ["read"], instructions }, agentPath);
}

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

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
  // 元项目与业务项目同一套规则（票 #708）：嵌套 Agent 也可作为会话/定时任务角色。
  assert.equal((await loadRoleAgentDef("meta", "lead/web"))?.path, "lead/web");
  assert.equal((await loadRoleAgentDef("meta", "lead"))?.path, "lead");
});

test("元项目有直属 Agent 的 Agent 同样获得派发工具", async () => {
  await defineMeta("dispatch-lead", "有下级的上级");
  await defineMeta("dispatch-lead/web", "有下级的下级");
  await defineMeta("dispatch-lead/web/seo", "叶子");
  await defineMeta("dispatch-leaf", "叶子");

  const leadTools = (await resolveSessionToolsForAgent("meta", "dispatch-lead")).map((t) => t.name);
  assert.deepEqual(leadTools, ["read", "subagent"]);
  const webTools = (await resolveSessionToolsForAgent("meta", "dispatch-lead/web")).map((t) => t.name);
  assert.deepEqual(webTools, ["read", "subagent"], "web 有直属 → 有派发工具");
  const leafTools = (await resolveSessionToolsForAgent("meta", "dispatch-leaf")).map((t) => t.name);
  assert.deepEqual(leafTools, ["read"], "无直属 Agent → 无派发工具");
});

test("元项目 Agent 可通过 API 创建/修改/删除（票 #156 废除禁写特例）", async () => {
  const routes = buildExtraRoutes(harness, context, null);
  const call = async (route, body) => {
    const req = { method: "POST", headers: { host: "x" } };
    req[Symbol.asyncIterator] = async function* () { yield JSON.stringify(body); };
    const res = { status: null, body: "", writeHead(c) { this.status = c; }, end(c) { this.body += c ?? ""; } };
    await route.handler(req, res);
    return { status: res.status, json: JSON.parse(res.body || "{}") };
  };
  const create = await call(routes["/api/agents"], {
    project: "meta", name: "api-agent", scope: "meta", model: null, tools: ["read"], instructions: "x",
  });
  assert.equal(create.status, 200);
  let tree = await listAgentTree("meta");
  assert.ok(tree.find((n) => n.path === "api-agent"));

  const del = await call(routes["/api/agents/delete"], { project: "meta", name: "api-agent", scope: "meta" });
  assert.equal(del.status, 200);
  tree = await listAgentTree("meta");
  assert.equal(tree.find((n) => n.path === "api-agent"), undefined);

  // 元项目助理的强制工具清单保持不变
  assert.deepEqual(META_ASSISTANT_REQUIRED_TOOLS, ["read", "write", "edit", "bash"]);
});