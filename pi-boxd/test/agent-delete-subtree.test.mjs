// S2 seam：删除带后代的 Agent 前先返回影响面，确认后递归清理，locked 后代整次拒绝（票 #10）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-delete-subtree-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });

const { buildExtraRoutes } = await import("../src/routes.mjs");
const { saveAgentFile, planAgentDeletion, deleteAgentSubtree, listAgentTree } = await import("../src/agents.mjs");

const project = "tree-del";
const cwd = join(root, "workspace", project);
await mkdir(cwd, { recursive: true });

function mockRes() {
  return {
    status: null, body: "", ended: false,
    writeHead(code, headers) { this.status = code; this.headers = headers; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; this.ended = true; return this; },
  };
}
async function call(route, req) {
  const res = mockRes();
  if (req.body !== undefined) {
    const payload = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    req[Symbol.asyncIterator] = async function* () { yield payload; };
  }
  await route.handler(req, res);
  return res;
}
const fakeHarness = {
  commit: async (fn) => fn({ scanConversations: async () => ({ items: [] }) }),
  snapshot: async () => null,
};
const routes = buildExtraRoutes(fakeHarness, {}, { statusCatalog: async () => [] });

const exists = async (p) => {
  try { await stat(p); return true; } catch { return false; }
};

test.after(async () => { await rm(root, { recursive: true, force: true }); });

test("不带 recursive 的删除请求只返回影响面清单，不改动任何文件", async () => {
  await saveAgentFile(project, "lead", "project", { tools: ["read"], instructions: "第一层" });
  await saveAgentFile(project, "web", "project", { tools: ["read"], instructions: "第二层" }, "lead/web");
  await saveAgentFile(project, "seo", "project", { tools: ["read"], instructions: "第三层" }, "lead/web/seo");

  const plan = await planAgentDeletion(project, "lead", "project");
  assert.deepEqual(plan.targets.map((t) => t.path), ["lead", "lead/web", "lead/web/seo"]);
  assert.deepEqual(plan.locked, []);

  const res = await call(routes["/api/agents/delete"], {
    method: "POST", headers: { host: "x" },
    body: { project, name: "lead", path: "lead", scope: "project" },
  });
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.needsConfirm, true);
  assert.deepEqual(payload.affected.map((t) => t.path), ["lead", "lead/web", "lead/web/seo"]);
  // 文件原封不动
  assert.ok(await exists(join(cwd, ".pi/agents/lead.md")));
  assert.ok(await exists(join(cwd, ".pi/agents/lead/web.md")));
  assert.ok(await exists(join(cwd, ".pi/agents/lead/web/seo.md")));
  assert.deepEqual((await listAgentTree(project)).map((n) => n.path), ["lead", "lead/web", "lead/web/seo"]);
});

test("确认后递归删除整棵子树，磁盘上不留孤儿目录", async () => {
  const res = await call(routes["/api/agents/delete"], {
    method: "POST", headers: { host: "x" },
    body: { project, name: "lead", path: "lead", scope: "project", recursive: true },
  });
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.deleted, ["lead", "lead/web", "lead/web/seo"]);
  assert.equal(await exists(join(cwd, ".pi/agents/lead.md")), false);
  assert.equal(await exists(join(cwd, ".pi/agents/lead")), false, "下级目录也应被清除，不留孤儿目录");
  assert.deepEqual(await listAgentTree(project), []);
});

test("删除单个无后代的 Agent：行为与改造前一致，直接删除", async () => {
  await saveAgentFile(project, "solo", "project", { tools: ["read"], instructions: "单独" });
  const res = await call(routes["/api/agents/delete"], {
    method: "POST", headers: { host: "x" },
    body: { project, name: "solo", path: "solo", scope: "project" },
  });
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.needsConfirm, undefined);
  assert.equal(await exists(join(cwd, ".pi/agents/solo.md")), false);
});

test("子树中存在 locked 后代时删除被拒绝，并列出被锁节点", async () => {
  await saveAgentFile(project, "boss", "project", { tools: ["read"], instructions: "上级" });
  await saveAgentFile(project, "lockedChild", "project", { tools: ["read"], instructions: "锁住的下级" }, "boss/lockedChild");
  // 直接写 locked: true 到定义文件（saveAgentFile 不暴露 locked 写入语义）
  await writeFile(
    join(cwd, ".pi/agents/boss/lockedChild.md"),
    "---\nlocked: true\ntools: [read]\n---\n\n锁住的下级\n",
    "utf-8",
  );

  const res = await call(routes["/api/agents/delete"], {
    method: "POST", headers: { host: "x" },
    body: { project, name: "boss", path: "boss", scope: "project", recursive: true },
  });
  assert.equal(res.status, 400);
  const payload = JSON.parse(res.body);
  assert.match(payload.error, /boss\/lockedChild/);
  assert.deepEqual(payload.locked, ["boss/lockedChild"]);
  // 整次拒绝：上级与下级都还在
  assert.ok(await exists(join(cwd, ".pi/agents/boss.md")));
  assert.ok(await exists(join(cwd, ".pi/agents/boss/lockedChild.md")));

  await assert.rejects(
    () => deleteAgentSubtree(project, "boss", "project"),
    /被锁定.*boss\/lockedChild/,
  );
});
