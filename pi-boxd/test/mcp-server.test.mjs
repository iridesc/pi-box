// 票 #504：/mcp Streamable HTTP 端点（真实 durable harness + buildExtraRoutes 起真 HTTP 服务，不打桩）。
// 覆盖 AC-1（JSON-RPC + session）、AC-2（豁免 cookie 认证）、AC-3（401 形态、无 WWW-Authenticate）、
// AC-4（仅 cookie 不构成 MCP 授权）、AC-6（工具清单只含 10 个）、AC-7（工具真实完成操作）、
// AC-8（GET → 405、DELETE 清理 session）。
// 隔离纪律：helpers/isolated-env.mjs 在任何动态 import ../src/* 之前隔离 env。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

const root = createIsolatedTestEnv("pibox-mcp-server-");
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir()));
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"));

const { initProvider } = await import("../src/model.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { createMcpToken, setMcpTokenEnabled, deleteMcpToken } = await import("../src/mcp-tokens.mjs");
const { installSessionAuth, sessionCookie } = await import("../src/auth.mjs");
const { createSession } = await import("../src/auth-sessions.mjs");
const { isMcpEndpointRequest } = await import("../src/mcp-server.mjs");
const { isPublicReportRequest } = await import("../src/report-pages.mjs");
const { createGroup, publishReport } = await import("../src/reports.mjs");
const { setConversationMeta } = await import("../src/conversation-meta.mjs");
const { access } = await import("node:fs/promises");

await initProvider();
const { harness, context, mcpBridge } = await createHarness();
harness.resume();

const routes = buildExtraRoutes(harness, context, mcpBridge);

// 生产装配同款：/mcp 路由 + installSessionAuth（exempt 组合与 index.mjs 一致）。
const server = createServer((req, res) => {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  const route = routes[pathname];
  if (!route) {
    res.writeHead(404);
    return res.end("not found");
  }
  return route.handler(req, res);
});
installSessionAuth(server, {
  password: "test-password",
  exempt: (req) => isMcpEndpointRequest(req) || isPublicReportRequest(req),
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

// 测试 token：所有 MCP 请求都用它。
const { token } = await createMcpToken({ name: "test" });
const bearer = { Authorization: `Bearer ${token}` };

test.after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await harness.close(context);
  await mcpBridge.close();
  await rm(root, { recursive: true, force: true });
});

/** 发一条 MCP JSON-RPC 请求，返回 { status, headers, data }。 */
async function rpc(body, { headers = {}, sessionId } = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...bearer,
      ...(sessionId === undefined ? {} : { "Mcp-Session-Id": sessionId }),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, data: text === "" ? null : JSON.parse(text) };
}

let sessionId;

// ---------- AC-1：initialize / tools/list / tools/call + Mcp-Session-Id ----------

test("AC-1: initialize 返回合规 JSON-RPC 响应并下发 Mcp-Session-Id", async () => {
  const res = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(res.status, 200);
  assert.equal(res.data.jsonrpc, "2.0");
  assert.equal(res.data.id, 1);
  assert.equal(res.data.result.protocolVersion, "2025-03-26");
  assert.ok(res.data.result.capabilities.tools, "应声明 tools capability");
  assert.equal(res.data.result.serverInfo.name, "pi-box");
  sessionId = res.headers.get("mcp-session-id");
  assert.ok(sessionId, "响应头应下发 Mcp-Session-Id");
});

test("AC-1: notifications/initialized 通知返回 202 无响应体", async () => {
  const res = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, { sessionId });
  assert.equal(res.status, 202);
  assert.equal(res.data, null);
});

test("AC-1: 后续请求校验 Mcp-Session-Id（缺失 400 / 无效 404）", async () => {
  const missing = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(missing.status, 400);
  const invalid = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { sessionId: "no-such-session" });
  assert.equal(invalid.status, 404);
});

test("AC-1: 非法 JSON → -32700；未知方法 → -32601", async () => {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...bearer, "Mcp-Session-Id": sessionId },
    body: "{not json",
  });
  assert.equal(res.status, 200);
  const parsed = await res.json();
  assert.equal(parsed.error.code, -32700);

  const method = await rpc({ jsonrpc: "2.0", id: 3, method: "no/such-method" }, { sessionId });
  assert.equal(method.data.error.code, -32601);
});

// ---------- AC-2 / AC-3 / AC-4：认证边界 ----------

test("AC-3: 无 Bearer / 无效 / 已停用 / 已删除 → 401 {error:unauthorized} 且不带 WWW-Authenticate", async () => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" });
  const post = async (headers) => {
    const res = await fetch(`${base}/mcp`, { method: "POST", headers, body });
    return { status: res.status, www: res.headers.get("www-authenticate"), data: await res.json() };
  };

  const missing = await post({ "Content-Type": "application/json" });
  assert.deepEqual(missing, { status: 401, www: null, data: { error: "unauthorized" } });

  const invalid = await post({ "Content-Type": "application/json", Authorization: "Bearer garbage" });
  assert.equal(invalid.status, 401);
  assert.equal(invalid.www, null);

  const { token: disabledToken, record: disabledRecord } = await createMcpToken({ name: "disabled" });
  await setMcpTokenEnabled(disabledRecord.id, false);
  const disabled = await post({ "Content-Type": "application/json", Authorization: `Bearer ${disabledToken}` });
  assert.equal(disabled.status, 401, "已停用 token → 401");

  const { token: deletedToken, record: deletedRecord } = await createMcpToken({ name: "deleted" });
  await deleteMcpToken(deletedRecord.id);
  const deleted = await post({ "Content-Type": "application/json", Authorization: `Bearer ${deletedToken}` });
  assert.equal(deleted.status, 401, "已删除 token → 401");
});

test("AC-4: 只带 pisid cookie、无 Bearer token → 401（cookie 会话不构成 MCP 授权）", async () => {
  const { token: sid } = await createSession({ username: "pi" });
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: sessionCookie(sid) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "unauthorized" });
});

test("AC-2: /mcp 豁免 cookie 认证 —— 有效 Bearer 无 cookie 也能通过认证层到达路由", async () => {
  // 上面的所有测试都没有 cookie：若豁免失效，installSessionAuth 会对 /mcp 回 302 到 /login。
  const res = await rpc({ jsonrpc: "2.0", id: 9, method: "ping" }, { sessionId });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.result, {});
  // exempt 判定本身：只认精确 /mcp 路径。
  assert.ok(isMcpEndpointRequest({ url: "/mcp" }));
  assert.ok(!isMcpEndpointRequest({ url: "/mcp/x" }));
  assert.ok(isPublicReportRequest({ url: "/r/abc" }));
});

// ---------- AC-6 / AC-7：工具清单与真实执行 ----------

const PROJECT = "mcp-demo";
const projectDir = join(process.env.PI_BOX_PROJECTS_DIR, PROJECT);

test("AC-6: tools/list 只含 29 个既定工具（含 #557 会话树 3 个、#589 文件领域 4 个、#590 Agent 领域 7 个、#591 系统配置 3 个、#593 项目/会话领域 3 个、#592 定时任务 2 个）", async () => {
  const res = await rpc({ jsonrpc: "2.0", id: 10, method: "tools/list" }, { sessionId });
  assert.equal(res.status, 200);
  const names = res.data.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "abort_conversation",
    "create_project",
    "get_agent",
    "get_conversation",
    "get_heredity",
    "get_settings",
    "get_system",
    "list_agents",
    "list_alive_conversation_trees",
    "list_conversations",
    "list_files",
    "list_projects",
    "list_reports",
    "list_schedules",
    "mkdir",
    "read_file",
    "read_report",
    "rename_agent",
    "rename_conversation",
    "rename_file",
    "rename_project",
    "save_agent",
    "save_assistant",
    "save_heredity",
    "save_schedule",
    "save_settings",
    "send_message",
    "set_schedule_enabled",
    "show_conversation_tree",
  ]);
  for (const tool of res.data.result.tools) {
    assert.ok(tool.description, `${tool.name} 应有 description`);
    assert.equal(tool.inputSchema.type, "object", `${tool.name} 应有 object inputSchema`);
  }
});

test("AC-7: tools/call 真实执行 7 个工具（复用既有实现）", async () => {
  await mkdir(projectDir, { recursive: true });
  const call = async (name, args) => {
    const res = await rpc(
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name, arguments: args } },
      { sessionId },
    );
    assert.equal(res.status, 200);
    const result = res.data.result;
    assert.ok(!result.isError, `${name} 不应 isError：${JSON.stringify(result)}`);
    return JSON.parse(result.content[0].text);
  };

  // 1. list_projects：真实扫描 PROJECTS_DIR。
  const projects = await call("list_projects", {});
  assert.ok(projects.projects.includes(PROJECT), "新建项目应出现在列表里");

  // 2. 建一个真实会话供 list_conversations / get_conversation / send_message 使用。
  const conversation = await harness.createConversation(
    { ownership: { kind: "ownerless" }, agent: { cwd: projectDir } },
    context,
  );
  const convId = String(conversation.id);

  // 3. list_conversations：按项目过滤能查到该会话。
  const conversations = await call("list_conversations", { project: PROJECT });
  assert.ok(
    conversations.conversations.some((c) => String(c.id) === convId),
    "新建会话应出现在按项目的列表里",
  );

  // 4. get_conversation：真实读取详情。
  const detail = await call("get_conversation", { conversationId: convId });
  assert.ok(detail, "详情不应为空");

  // 5. send_message：真实提交（faux 模型后台生成，不等完成）。
  const sent = await call("send_message", { conversationId: convId, content: "你好（MCP）" });
  assert.equal(sent.ok, true);
  assert.ok(sent.submissionId, "应返回 submissionId");

  // 6. list_schedules：真实读 store（新项目 → 空列表）。
  const schedules = await call("list_schedules", { project: PROJECT });
  assert.deepEqual(schedules.schedules, []);
  assert.deepEqual(schedules.runs, []);

  // 7. list_reports / read_report：建组 → 发布 → 读取。
  const group = await createGroup(PROJECT, { name: "MCP 组" });
  const listed = await call("list_reports", { project: PROJECT });
  assert.ok(listed.groups.some((g) => g.slug === group.slug), "新建报告组应出现");
  const stamp = await publishReport(PROJECT, group.slug, { title: "MCP 报告", content: "# 报告\n\n正文内容" });
  const inGroup = await call("list_reports", { project: PROJECT, slug: group.slug });
  assert.ok(inGroup.reports.length >= 1, "组内应能列出报告");
  const report = await call("read_report", { project: PROJECT, slug: group.slug, stamp: stamp.stamp ?? stamp });
  assert.ok(report.report.content.includes("正文内容"), "报告正文应可读");
});

test("AC-7 边界：未知工具 → -32602；工具执行失败 → isError 结果", async () => {
  const unknown = await rpc(
    { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "delete_everything", arguments: {} } },
    { sessionId },
  );
  assert.equal(unknown.data.error.code, -32602);

  const failed = await rpc(
    { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "get_conversation", arguments: { conversationId: 999999 } } },
    { sessionId },
  );
  assert.equal(failed.data.result.isError, true, "不存在的会话应返回 isError 工具结果");
});

// ---------- 票 #593：项目 / 会话领域工具 + list_conversations 过滤参数 ----------

/** 调一个工具并断言成功，返回解析后的 payload。 */
async function callTool(name, args) {
  const res = await rpc(
    { jsonrpc: "2.0", id: 30, method: "tools/call", params: { name, arguments: args } },
    { sessionId },
  );
  assert.equal(res.status, 200);
  const result = res.data.result;
  assert.ok(!result.isError, `${name} 不应 isError：${JSON.stringify(result)}`);
  return JSON.parse(result.content[0].text);
}

/** 调一个工具并断言返回 isError（AC-6：失败一律 isError）。 */
async function callToolErr(name, args) {
  const res = await rpc(
    { jsonrpc: "2.0", id: 31, method: "tools/call", params: { name, arguments: args } },
    { sessionId },
  );
  assert.equal(res.status, 200);
  const result = res.data.result;
  assert.equal(result.isError, true, `${name} 应返回 isError：${JSON.stringify(result)}`);
  assert.ok(result.content[0].text.length > 0, `${name} 应带可读错误文案`);
}

test("#593 AC-1：list_conversations 的 actorType / agentPath 过滤与组合、不传不回归", async () => {
  // 在同一项目下造三条归属不同的会话（复用 AC-7 建的真实项目目录）。
  const makeConv = async (meta) => {
    const conv = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { cwd: projectDir } },
      context,
    );
    await harness.commit((tx) => setConversationMeta(tx, conv.id, {
      project: PROJECT, createdAt: new Date().toISOString(), ...meta,
    }), context);
    return String(conv.id);
  };
  const assistantId = await makeConv({ actorType: "assistant", actorName: "助理", title: "过滤-助理" });
  const researcherId = await makeConv({ actorType: "agent", actorName: "researcher", agentPath: "researcher", title: "过滤-researcher" });
  await makeConv({ actorType: "agent", actorName: "reviewer", agentPath: "reviewer", title: "过滤-reviewer" });

  const ids = (page) => page.conversations.map((c) => String(c.id));

  // actorType 过滤：只返回该类型的会话。
  const byActor = await callTool("list_conversations", { project: PROJECT, actorType: "agent" });
  assert.ok(ids(byActor).includes(researcherId), "actorType=agent 应含 agent 会话");
  assert.ok(!ids(byActor).includes(assistantId), "actorType=agent 不应含助会话");

  // agentPath 过滤：只返回该 Agent 的会话。
  const byPath = await callTool("list_conversations", { project: PROJECT, agentPath: "researcher" });
  assert.deepEqual(ids(byPath), [researcherId]);

  // 组合：project + actorType + agentPath + limit（limit=1 触发游标）。
  const combined = await callTool("list_conversations", {
    project: PROJECT, actorType: "agent", agentPath: "researcher", limit: 1,
  });
  assert.deepEqual(ids(combined), [researcherId]);
  assert.equal(combined.nextCursor, null, "单条结果不应有下一页");

  // 不传新参数时行为与之前一致（回归）：仍能看到无归属的历史会话。
  const plain = await callTool("list_conversations", { project: PROJECT });
  assert.ok(plain.conversations.length >= 4, "不传过滤参数应返回全部项目会话");

  // 非法 actorType → isError（入口拒绝，不隐式当「不过滤」）。
  await callToolErr("list_conversations", { project: PROJECT, actorType: "human" });
});

test("#593 AC-2：create_project 与 POST /api/projects 同一条链路；list_projects 可读回", async () => {
  const created = await callTool("create_project", { name: "mcp-created" });
  assert.equal(created.ok, true);
  assert.equal(created.project, "mcp-created");
  assert.ok(created.conversationId, "应返回主会话 id");

  // 目录已建。
  await access(join(process.env.PI_BOX_PROJECTS_DIR, "mcp-created"));

  // list_projects 能读到。
  const projects = await callTool("list_projects", {});
  assert.ok(projects.projects.includes("mcp-created"), "新建项目应出现在 list_projects 里");

  // 主会话元数据已写（建目录 + 主会话 + 元数据同一条链路）。
  const convs = await callTool("list_conversations", { project: "mcp-created" });
  assert.equal(convs.conversations.length, 1, "新项目应恰好有一个主会话");
  assert.equal(convs.conversations[0].title, "项目主会话");
  assert.equal(String(convs.conversations[0].id), String(created.conversationId));

  // 非法名 / 保留字 / 已存在 → isError。
  await callToolErr("create_project", { name: "bad name!" });
  await callToolErr("create_project", { name: "meta" });
  await callToolErr("create_project", { name: "mcp-created" });
});

test("#593 AC-3：rename_project 目录与会话归属跟随；非法名/已存在/不存在 → isError", async () => {
  const renamed = await callTool("rename_project", { oldName: "mcp-created", newName: "mcp-renamed" });
  assert.equal(renamed.ok, true);
  assert.equal(renamed.project, "mcp-renamed");
  assert.equal(renamed.updatedConversations, 1, "主会话应跟随改名");

  // 目录跟随：新目录在、旧目录不在。
  await access(join(process.env.PI_BOX_PROJECTS_DIR, "mcp-renamed"));
  await assert.rejects(access(join(process.env.PI_BOX_PROJECTS_DIR, "mcp-created")));

  // 会话归属跟随：新名下能查到主会话，旧名下为空。
  const convs = await callTool("list_conversations", { project: "mcp-renamed" });
  assert.ok(convs.conversations.some((c) => c.title === "项目主会话"), "主会话应随项目改名");
  const oldName = await callTool("list_conversations", { project: "mcp-created" });
  assert.equal(oldName.total, 0, "旧项目名下不应再有会话");

  // 非法名 / 已存在 / 不存在 → isError。
  await callToolErr("rename_project", { oldName: "mcp-renamed", newName: "bad name" });
  await callToolErr("rename_project", { oldName: "mcp-renamed", newName: PROJECT });
  await callToolErr("rename_project", { oldName: "no-such-project", newName: "whatever-ok" });
});

test("#593 AC-4：rename_conversation 改标题；非法 id/空标题/超长 → isError", async () => {
  const convs = await callTool("list_conversations", { project: "mcp-renamed" });
  const id = convs.conversations[0].id;

  const renamed = await callTool("rename_conversation", { conversationId: String(id), title: "新标题" });
  assert.equal(renamed.ok, true);
  assert.equal(renamed.title, "新标题");

  // 读回：标题已更新。
  const after = await callTool("list_conversations", { project: "mcp-renamed" });
  assert.ok(after.conversations.some((c) => String(c.id) === String(id) && c.title === "新标题"),
    "标题应能读回");

  // 非法 id / 空标题 / 超过 120 字符 → isError。
  await callToolErr("rename_conversation", { conversationId: 999999, title: "x" });
  await callToolErr("rename_conversation", { conversationId: id, title: "   " });
  await callToolErr("rename_conversation", { conversationId: id, title: "a".repeat(121) });
});

// ---------- AC-8：GET 405 / DELETE 清理 session ----------

test("AC-8: GET /mcp → 405（不提供 SSE 流）；DELETE 清理 session 后旧 session 失效", async () => {
  const init = await rpc({ jsonrpc: "2.0", id: 20, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  const tempSession = init.headers.get("mcp-session-id");
  assert.ok(tempSession);

  const get = await fetch(`${base}/mcp`, { method: "GET", headers: bearer });
  assert.equal(get.status, 405);

  const del = await fetch(`${base}/mcp`, {
    method: "DELETE",
    headers: { ...bearer, "Mcp-Session-Id": tempSession },
  });
  assert.equal(del.status, 200);

  // 清理后同一 session 再请求 → 404（session 已不存在）。
  const after = await rpc({ jsonrpc: "2.0", id: 21, method: "tools/list" }, { sessionId: tempSession });
  assert.equal(after.status, 404);

  // DELETE 不存在的 session → 404；缺 header → 400。
  const missing = await fetch(`${base}/mcp`, { method: "DELETE", headers: bearer });
  assert.equal(missing.status, 400);
  const unknown = await fetch(`${base}/mcp`, {
    method: "DELETE",
    headers: { ...bearer, "Mcp-Session-Id": "nope" },
  });
  assert.equal(unknown.status, 404);

  // 主测试 session 仍然有效（DELETE 只清理目标 session）。
  const alive = await rpc({ jsonrpc: "2.0", id: 22, method: "tools/list" }, { sessionId });
  assert.equal(alive.status, 200);
});