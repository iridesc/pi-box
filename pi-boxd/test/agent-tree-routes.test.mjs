// S2 seam：HTTP 路由的层级行为（列表返回树；保存/删除按路径定位）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-routes-tree-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace", "demo", ".pi", "agents", "research"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const write = async (p, s) => writeFile(p, s, "utf-8");
await write(join(root, "workspace", "demo", ".pi", "agents", "research.md"), "---\ntools: [read]\n---\n\n研究员\n");
await write(join(root, "workspace", "demo", ".pi", "agents", "research", "web.md"), "---\ntools: [read]\n---\n\n网页\n");

const { buildExtraRoutes } = await import("../src/routes.mjs");
const { listAgentTree, saveAgentFile, saveAssistantFile, setToolCatalog } = await import("../src/agents.mjs");
setToolCatalog([{ extension: { name: "pi-box-reports" }, tool: { name: "report_publish", parameters: {}, execute: async () => ({}) } }]);

function fakeHarness({ failOn = null } = {}) {
  let calls = 0;
  return {
    async commit(fn) {
      calls += 1;
      if (failOn !== null && calls === failOn) throw new Error("模拟会话同步失败");
      return fn({ scanConversations: () => ({ items: [] }) });
    },
    async snapshot() { return null; },
  };
}

function mockRes() {
  return {
    status: null, headers: null, body: "", ended: false,
    writeHead(code, headers) { this.status = code; this.headers = headers; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; this.ended = true; return this; },
  };
}

async function call(route, req) {
  const res = mockRes();
  // readBody 用 for await 读请求体 → req 必须是异步可迭代的。
  if (req.body !== undefined) {
    const payload = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    req[Symbol.asyncIterator] = async function* () { yield payload; };
  }
  await route.handler(req, res);
  return res;
}

test.after(async () => { await rm(root, { recursive: true, force: true }); });

test("GET /api/agents 返回整棵树，条目带 path / parentPath / depth / children", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  const res = await call(routes["/api/agents"], {
    method: "GET", url: "/api/agents?project=demo", headers: { host: "x" },
  });
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.body);
  const byPath = new Map(payload.agents.map((a) => [a.path, a]));
  assert.ok(byPath.has("research"));
  assert.ok(byPath.has("research/web"));
  assert.deepEqual(byPath.get("research").children, ["research/web"]);
  assert.equal(byPath.get("research/web").parentPath, "research");
  assert.equal(byPath.get("research/web").depth, 2);
});

test("POST /api/agents 传 path 时写到嵌套位置，不落到根层", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  const res = await call(routes["/api/agents"], {
    method: "POST",
    headers: { host: "x" },
    body: JSON.stringify({
      project: "demo",
      name: "seo",
      path: "research/seo",
      scope: "project",
      model: null,
      tools: ["read"],
      instructions: "搜索引擎优化",
    }),
  });
  // route 需要 harness 做同步，可能因无 runtime 报错；关键是文件落位。
  const tree = await listAgentTree("demo");
  const seo = tree.find((node) => node.path === "research/seo");
  assert.ok(seo, "嵌套定义应落在 research/seo.md");
  assert.equal(seo.parentPath, "research");
});

test("POST /api/agents 拒绝含 .. 的路径", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  const res = await call(routes["/api/agents"], {
    method: "POST",
    headers: { host: "x" },
    body: JSON.stringify({
      project: "demo", name: "x", path: "../escape", scope: "project",
      model: null, tools: ["read"], instructions: "坏路径",
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.body, /路径逃逸/);
});

test("POST /api/agents 指定不存在的上级时拒绝，不产生孤儿定义", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  const res = await call(routes["/api/agents"], {
    method: "POST",
    headers: { host: "x" },
    body: JSON.stringify({
      project: "demo", name: "seo", path: "ghost/seo", scope: "project",
      model: null, tools: ["read"], instructions: "上级不存在",
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.body, /上级 Agent/);
  const tree = await listAgentTree("demo");
  assert.equal(tree.find((node) => node.path === "ghost/seo"), undefined);
});

test("POST /api/agents 带 oldPath 改上级时，文件搬进新上级目录并清理旧位置", async () => {
  // 准备第二个上级 ops 和它的目录。
  await write(join(root, "workspace", "demo", ".pi", "agents", "ops.md"), "---\ntools: [read]\n---\n\n运维\n");
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  await call(routes["/api/agents"], {
    method: "POST",
    headers: { host: "x" },
    body: JSON.stringify({
      project: "demo", name: "web", oldName: "web", oldPath: "research/web", path: "ops/web",
      scope: "project", model: null, tools: ["read"], instructions: "网页抓取",
    }),
  });
  const tree = await listAgentTree("demo");
  assert.equal(tree.find((node) => node.path === "research/web"), undefined, "旧位置应已搬走");
  const moved = tree.find((node) => node.path === "ops/web");
  assert.ok(moved, "应落到新上级目录");
  assert.equal(moved.parentPath, "ops");
});

test("POST /api/agents 拒绝把全局 Agent 当作上级（全局库保持扁平）", async () => {
  await saveAgentFile(null, "shared-global", "global", { tools: ["read"], instructions: "全局" });
  await saveAssistantFile("demo", { agents: ["shared-global"], instructions: "main" });
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  const res = await call(routes["/api/agents"], {
    method: "POST",
    headers: { host: "x" },
    body: JSON.stringify({
      project: "demo", name: "child", path: "shared-global/child", scope: "project",
      model: null, tools: ["read"], instructions: "不应落盘",
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.body, /全局 Agent 不参与嵌套/);
  const tree = await listAgentTree("demo");
  assert.equal(tree.find((node) => node.path === "shared-global/child"), undefined);
});

test("保存校验失败时不迁移子树也不更新会话引用", async () => {
  await saveAgentFile("demo", "move-src", "project", { tools: ["read"], instructions: "源" }, "research/move-src");
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  const res = await call(routes["/api/agents"], {
    method: "POST",
    headers: { host: "x" },
    body: JSON.stringify({
      project: "demo", name: "move-dst", oldName: "move-src", oldPath: "research/move-src",
      path: "research/move-dst", scope: "project", model: null, tools: ["read", "report_publish"],
      reports: ["不存在的报告组"], instructions: "目标",
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.body, /报告组不存在/);
  const tree = await listAgentTree("demo");
  assert.ok(tree.find((node) => node.path === "research/move-src"), "校验失败时源定义应保持原位");
  assert.equal(tree.find((node) => node.path === "research/move-dst"), undefined, "不应产生迁移后的定义");
});

test("配置同步失败时回滚定义迁移、下级目录与会话引用", async () => {
  await write(join(root, "workspace", "demo", ".pi", "agents", "rollback.md"), "---\ntools: [read]\n---\n\n上级\n");
  await saveAgentFile("demo", "mv-src", "project", { tools: ["read"], instructions: "源" }, "research/mv-src");
  await saveAgentFile("demo", "kid", "project", { tools: ["read"], instructions: "下级" }, "research/mv-src/kid");
  const routes = buildExtraRoutes(fakeHarness({ failOn: 2 }), {}, null);
  const res = await call(routes["/api/agents"], {
    method: "POST",
    headers: { host: "x" },
    body: JSON.stringify({
      project: "demo", name: "mv-src", oldName: "mv-src", oldPath: "research/mv-src",
      path: "rollback/mv-src", scope: "project", model: null, tools: ["read"], instructions: "目标",
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.body, /模拟会话同步失败/);
  const tree = await listAgentTree("demo");
  const restored = tree.find((node) => node.path === "research/mv-src");
  assert.ok(restored, "定义应回到旧位置");
  assert.equal(restored.instructions.trim(), "源", "旧定义内容应保持不变");
  assert.ok(tree.find((node) => node.path === "research/mv-src/kid"), "下级目录应随定义一起回滚");
  assert.equal(tree.find((node) => node.path === "rollback/mv-src"), undefined, "不应残留迁移后的定义");
});

test("新建 Agent 同步失败时删除刚落盘的定义文件", async () => {
  const routes = buildExtraRoutes(fakeHarness({ failOn: 1 }), {}, null);
  const res = await call(routes["/api/agents"], {
    method: "POST",
    headers: { host: "x" },
    body: JSON.stringify({
      project: "demo", name: "failing-new", scope: "project", model: null,
      tools: ["read"], instructions: "新建失败",
    }),
  });
  assert.equal(res.status, 400);
  const tree = await listAgentTree("demo");
  assert.equal(tree.find((node) => node.path === "failing-new"), undefined);
});
