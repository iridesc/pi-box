// 票 #782（AC-5）：后端 rename/delete 的元项目 "meta" 保留字防线。
//
// - rename：oldName 或 newName 为 "meta" → 400 + 明确错误信息；
// - delete：name 为 "meta" → 400 + 明确错误信息（先于一切校验，
//   消除误删 META_DIR 的风险）；
// - 普通项目两条接口行为不变（改名 200、删除 200 且目录销毁、
//   不存在项目 400 口径不变）。
//
// 活体回归（真实 durable harness + 真实路由，隔离数据目录 + 独立端口，
// 同 project-rename-conversations.test.mjs 口径）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-project-meta-guard-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())) {
  throw new Error("数据目录未隔离，拒绝执行");
}
await mkdir(join(root, "workspace", "guard-proj"), { recursive: true });
await mkdir(join(root, "workspace", "guard-del"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

const WORKSPACE = join(root, "workspace");

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");

await initProvider();
const { harness, context, mcpBridge } = await createHarness();

// 起一个只挂真实 extraRoutes 的 HTTP 服务（与线上同一 handler，独立端口）。
const routes = buildExtraRoutes(harness, context, mcpBridge);
const server = createServer((req, res) => {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  const route = routes[pathname];
  if (!route) {
    res.writeHead(404);
    return res.end("not found");
  }
  return route.handler(req, res);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const post = async (path, body) => {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
};

test.after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await harness.close(context);
  await mcpBridge.close();
  await rm(root, { recursive: true, force: true });
});

// ── AC-5：元项目防线 ────────────────────────────────────────────────────────

test("AC-5：rename oldName 为 meta → 400 + 明确错误信息", async () => {
  const { status, data } = await post("/api/projects/rename", { oldName: "meta", newName: "meta2" });
  assert.equal(status, 400, `应返回 400，实际 ${status}: ${JSON.stringify(data)}`);
  assert.match(String(data.error), /meta/, "错误信息应点名 meta");
  assert.match(String(data.error), /meta-project/, "错误信息应说明是系统元项目");
});

test("AC-5：rename newName 为 meta → 400 + 明确错误信息", async () => {
  const { status, data } = await post("/api/projects/rename", { oldName: "guard-proj", newName: "meta" });
  assert.equal(status, 400, `应返回 400，实际 ${status}: ${JSON.stringify(data)}`);
  assert.match(String(data.error), /meta-project/);
});

test("AC-5：delete name 为 meta → 400 + 明确错误信息（confirmation 一致也不放行）", async () => {
  const { status, data } = await post("/api/projects/delete", { name: "meta", confirmation: "meta" });
  assert.equal(status, 400, `应返回 400，实际 ${status}: ${JSON.stringify(data)}`);
  assert.match(String(data.error), /meta-project/);
  // 元项目目录仍在（未被触碰）。
  const metaStat = await stat(join(root, "meta"));
  assert.ok(metaStat.isDirectory(), "meta 目录应原样保留");
});

// ── AC-5：普通项目行为不变 ──────────────────────────────────────────────────

test("AC-5：普通项目改名照常成功（200，无会话时 updatedConversations=0）", async () => {
  const { status, data } = await post("/api/projects/rename", { oldName: "guard-proj", newName: "guard-renamed" });
  assert.equal(status, 200, `应返回 200，实际 ${status}: ${JSON.stringify(data)}`);
  assert.equal(data.ok, true);
  assert.equal(data.updatedConversations, 0, "无会话项目改名计数为 0");
});

test("AC-5：普通项目删除照常成功（200 + 目录销毁）；不存在项目 400 口径不变", async () => {
  const del = await post("/api/projects/delete", { name: "guard-del", confirmation: "guard-del" });
  assert.equal(del.status, 200, `应返回 200，实际 ${del.status}: ${JSON.stringify(del.data)}`);
  assert.equal(del.data.ok, true);
  assert.equal(del.data.destroyed, true, "应记账销毁");
  const gone = await stat(join(WORKSPACE, "guard-del")).catch(() => null);
  assert.equal(gone, null, "项目目录应被物理删除");

  const ghost = await post("/api/projects/delete", { name: "ghost", confirmation: "ghost" });
  assert.equal(ghost.status, 400, "不存在项目仍按原口径 400");
});