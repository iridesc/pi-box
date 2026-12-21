// 票 #201：项目改名后既有会话不得从状态/界面消失（会话归属未跟随改名）。
//
// 活体回归（真实 durable harness + 真实改名/状态/新建会话路由，隔离数据目录 + 独立端口）：
// - AC-1：建项目 → 生成主会话 + 派生子会话 → 改名 → 快照仍包含既有会话、
//   role-conversations 不再报「找不到项目的主会话」、会话 cwd 指向新目录；
// - AC-4：改名接口 updatedConversations 计数正确；孤儿会话过滤语义不变。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-project-rename-"));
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
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { boxSnapshot } = await import("../src/box-snapshot.mjs");
const { createProjectConversation, ensureProjectConversation } = await import("../src/project-conversation.mjs");

const { buildExtraRoutes } = await import("../src/routes.mjs");
const { AgentDoc } = await import("@earendil-works/pi-durable");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");
const { projectCwd } = await import("../src/paths.mjs");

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

test("AC-1/AC-4：项目改名后既有会话继续出现在快照里，主会话可查，cwd/meta 跟随改名", async () => {
  // 1) 建项目 demo 的主会话 + 一个派生会话（走真实 role-conversations 路由）。
  await createProjectConversation(harness, "demo", context);
  const derived = await post("/api/role-conversations", { project: "demo", actorType: "assistant" });
  assert.equal(derived.status, 200, `派生会话应成功: ${JSON.stringify(derived.data)}`);

  const before = await boxSnapshot(harness);
  const demoConvs = before.conversations.filter((c) => c.project === "demo");
  assert.ok(demoConvs.length >= 2, `改名前应有主会话+派生会话，实际 ${demoConvs.length}`);
  const demoIds = new Set(demoConvs.map((c) => c.id));

  // 2) 真实改名路由。
  const renamed = await post("/api/projects/rename", { oldName: "demo", newName: "market-research" });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.data));
  assert.ok(renamed.data.ok);
  // AC-4：计数 = 实际更新的会话数（主会话 + 派生会话）。
  assert.equal(renamed.data.updatedConversations, demoIds.size,
    `updatedConversations 应为 ${demoIds.size}，实际 ${renamed.data.updatedConversations}`);

  // 3) 状态快照仍包含既有会话，且归属到新项目名。
  const after = await boxSnapshot(harness);
  const kept = after.conversations.filter((c) => demoIds.has(c.id));
  assert.equal(kept.length, demoIds.size,
    `改名后快照应仍包含全部既有会话（AC-1，不得静默消失），实际 ${kept.length}/${demoIds.size}`);
  for (const c of kept) {
    assert.equal(c.project, "market-research", `会话 #${c.id} 归属应跟随改名`);
  }

  // 4) 会话 cwd 指向新目录（AgentDoc 持久层）。
  for (const id of demoIds) {
    const doc = await harness.snapshot(AgentDoc, Number(id), context);
    assert.equal(doc?.cwd, projectCwd("market-research"), `会话 #${id} cwd 应指向新目录`);
    const meta = await harness.snapshot(ConversationMeta, Number(id), context);
    assert.equal(meta?.project, "market-research", `会话 #${id} meta.project 应跟随改名`);
  }

  // 5) 改名后为该项目新建会话：不再报「找不到项目的主会话」。
  const fresh = await post("/api/role-conversations", { project: "market-research", actorType: "assistant" });
  assert.equal(fresh.status, 200, `应能继续为改名后的项目建会话: ${JSON.stringify(fresh.data)}`);
  assert.ok(fresh.data.conversationId);
});