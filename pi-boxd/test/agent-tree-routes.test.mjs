// S2 seam：HTTP 路由的层级行为（列表返回树；保存/删除按路径定位）。
// 票 #156 起定义存储是数据库（agent-def-store），路由回归在真实 harness +
// 临时 DATA_DIR 沙箱内运行（pi-box-runtime-guard 规程）。
// 「同步失败」通过代理 harness 拦截 commit 制造：存储层绑定的是真实 harness，
// 路由传入的 harness 只用于引用迁移与配置同步。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-routes-tree-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

// 隔离断言：数据目录必须指向临时目录（pi-box-runtime-guard）。
if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
    || process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { listAgentTree, saveAgentFile, saveAssistantFile, setToolCatalog } = await import("../src/agents.mjs");
setToolCatalog([{ extension: { name: "pi-box-reports" }, tool: { name: "report_publish", parameters: {}, execute: async () => ({}) } }]);

await initProvider();
const { harness, context, mcpBridge } = await createHarness();

// 种子定义：直接走数据库形态的保存接口。
await saveAgentFile("demo", "research", "project", { tools: ["read"], instructions: "研究员" });
await saveAgentFile("demo", "web", "project", { tools: ["read"], instructions: "网页" }, "research/web");

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

/** 代理 harness：只用于路由的引用迁移/配置同步；可让 commit 失败以模拟同步故障。 */
function flakyHarness({ failCommitFrom = Infinity } = {}) {
  let calls = 0;
  return new Proxy(harness, {
    get(target, prop) {
      if (prop === "commit") {
        return async (fn, ctx) => {
          calls += 1;
          if (calls >= failCommitFrom) throw new Error("模拟会话同步失败");
          return target.commit(fn, ctx);
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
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

test("GET /api/agents 返回整棵树，条目带 path / parentPath / depth / children", async () => {
  const routes = buildExtraRoutes(flakyHarness(), {}, null);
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
  const routes = buildExtraRoutes(flakyHarness(), {}, null);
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
  assert.equal(res.status, 200);
  const tree = await listAgentTree("demo");
  const seo = tree.find((node) => node.path === "research/seo");
  assert.ok(seo, "嵌套定义应落在 research/seo");
  assert.equal(seo.parentPath, "research");
});

test("POST /api/agents 拒绝含 .. 的路径", async () => {
  const routes = buildExtraRoutes(flakyHarness(), {}, null);
  const res = await call(routes["/api/agents"], {
    method: "POST",
    headers: { host: "x" },
    body: JSON.stringify({
      project: "demo", name: "x", path: "../escape", scope: "project",
      model: null, tools: ["read"], instructions: "坏路径",
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.body, /escape the root/);
});

test("POST /api/agents 指定不存在的上级时拒绝，不产生孤儿定义", async () => {
  const routes = buildExtraRoutes(flakyHarness(), {}, null);
  const res = await call(routes["/api/agents"], {
    method: "POST",
    headers: { host: "x" },
    body: JSON.stringify({
      project: "demo", name: "seo", path: "ghost/seo", scope: "project",
      model: null, tools: ["read"], instructions: "上级不存在",
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.body, /Parent agent/);
  const tree = await listAgentTree("demo");
  assert.equal(tree.find((node) => node.path === "ghost/seo"), undefined);
});

test("POST /api/agents 带 oldPath 改上级时，定义搬进新上级名下", async () => {
  // 准备第二个上级 ops。
  await saveAgentFile("demo", "ops", "project", { tools: ["read"], instructions: "运维" });
  const routes = buildExtraRoutes(flakyHarness(), {}, null);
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
  assert.ok(moved, "应落到新上级名下");
  assert.equal(moved.parentPath, "ops");
});

test("元项目 Agent 可通过 API 创建/修改/删除（票 #156 废除禁写特例）", async () => {
  const routes = buildExtraRoutes(flakyHarness(), {}, null);
  const created = await call(routes["/api/agents"], {
    method: "POST",
    headers: { host: "x" },
    body: JSON.stringify({
      project: "meta", name: "admin", scope: "meta",
      model: null, tools: ["read"], instructions: "管理员",
    }),
  });
  assert.equal(created.status, 200);
  let tree = await listAgentTree("meta");
  assert.ok(tree.find((node) => node.path === "admin"), "元项目 Agent 应已创建");

  const updated = await call(routes["/api/agents"], {
    method: "POST",
    headers: { host: "x" },
    body: JSON.stringify({
      project: "meta", name: "admin", scope: "meta",
      model: null, tools: ["read", "bash"], instructions: "管理员v2",
    }),
  });
  assert.equal(updated.status, 200);
  tree = await listAgentTree("meta");
  const admin = tree.find((node) => node.path === "admin");
  assert.equal(admin.instructions, "管理员v2");
  assert.deepEqual(admin.tools, ["read", "bash"]);

  const deleted = await call(routes["/api/agents/delete"], {
    method: "POST",
    headers: { host: "x" },
    body: JSON.stringify({ project: "meta", name: "admin", scope: "meta" }),
  });
  assert.equal(deleted.status, 200);
  tree = await listAgentTree("meta");
  assert.equal(tree.find((node) => node.path === "admin"), undefined, "元项目 Agent 应已删除");
});

test("元项目助理可通过 API 修改（票 #156 废除文件保护特例）", async () => {
  const routes = buildExtraRoutes(flakyHarness(), {}, null);
  const res = await call(routes["/api/assistant"], {
    method: "POST",
    headers: { host: "x" },
    body: JSON.stringify({
      project: "meta", model: null, tools: ["read", "write", "edit", "bash"],
      instructions: "管理员助理v2",
    }),
  });
  assert.equal(res.status, 200);
  const got = await call(routes["/api/assistant"], {
    method: "GET", url: "/api/assistant?project=meta", headers: { host: "x" },
  });
  const payload = JSON.parse(got.body);
  assert.equal(payload.assistant.instructions, "管理员助理v2");
});

test("保存校验失败时不迁移子树也不更新会话引用", async () => {
  await saveAgentFile("demo", "move-src", "project", { tools: ["read"], instructions: "源" }, "research/move-src");
  const routes = buildExtraRoutes(flakyHarness(), {}, null);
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
  assert.match(res.body, /Report group not found/);
  const tree = await listAgentTree("demo");
  assert.ok(tree.find((node) => node.path === "research/move-src"), "校验失败时源定义应保持原位");
  assert.equal(tree.find((node) => node.path === "research/move-dst"), undefined, "不应产生迁移后的定义");
});

test("配置同步失败时回滚定义迁移、下级子树与会话引用", async () => {
  await saveAgentFile("demo", "rollback", "project", { tools: ["read"], instructions: "新上级" });
  await saveAgentFile("demo", "mv-src", "project", { tools: ["read"], instructions: "上级" });
  await saveAgentFile("demo", "kid", "project", { tools: ["read"], instructions: "下级" }, "mv-src/kid");
  // commit 计数：#1 = 引用迁移的会话扫描（成功，空库）；#2 = 同步阶段的扫描 → 失败。
  const routes = buildExtraRoutes(flakyHarness({ failCommitFrom: 2 }), {}, null);
  const res = await call(routes["/api/agents"], {
    method: "POST",
    headers: { host: "x" },
    body: JSON.stringify({
      project: "demo", name: "mv-src", oldName: "mv-src", oldPath: "mv-src",
      path: "rollback/mv-src", scope: "project", model: null, tools: ["read"], instructions: "目标",
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.body, /模拟会话同步失败/);
  const tree = await listAgentTree("demo");
  const restored = tree.find((node) => node.path === "mv-src");
  assert.ok(restored, "定义应回到旧位置");
  assert.equal(restored.instructions.trim(), "上级", "旧定义内容应保持不变");
  assert.ok(tree.find((node) => node.path === "mv-src/kid"), "下袋子树应随定义一起回滚");
  assert.equal(tree.find((node) => node.path === "rollback/mv-src"), undefined, "不应残留迁移后的定义");
});

test("新建 Agent 同步失败时删除刚落盘的定义", async () => {
  const routes = buildExtraRoutes(flakyHarness({ failCommitFrom: 1 }), {}, null);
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