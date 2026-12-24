// 票 #507：MCP 调用审计日志（JSON Lines 落 <DATA_DIR>/mcp-audit.log）。
// 覆盖 AC-1（每次 tools/call 结束追加一行，成功与失败都记）、
// AC-2（caller 区分 token/internal）、AC-3（失败带截断 error）、
// AC-4（只写日志文件：不进会话转录、模块无 sqlite/SSE 依赖）、
// AC-5（写入失败不打断调用，只 console.error）、
// AC-6（不记 token 明文，只记 tokenId）。
// 隔离纪律：helpers/isolated-env.mjs 在任何动态 import ../src/* 之前隔离 env。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

const root = createIsolatedTestEnv("pibox-mcp-audit-");
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir()));
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"));

// 内部 server 配置（internal://pi-box）：必须在 import src/* 之前写入隔离的 mcp.json，
// createHarness 才会像生产一样把内部直连工具装进 bridge。
await writeFile(process.env.PI_BOX_MCP_CONFIG, JSON.stringify({ mcpServers: { pibox: { url: "internal://pi-box" } } }, null, 2));

const { initProvider } = await import("../src/model.mjs");
await initProvider();
const { createHarness, createRoleConversation } = await import("../src/harness.mjs");
const { saveAgentFile } = await import("../src/agents.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { installSessionAuth } = await import("../src/auth.mjs");
const { isMcpEndpointRequest } = await import("../src/mcp-server.mjs");
const { isPublicReportRequest } = await import("../src/report-pages.mjs");
const { createMcpToken, mcpTokensFile } = await import("../src/mcp-tokens.mjs");
const { mcpAuditFile, logMcpCall } = await import("../src/mcp-audit.mjs");

const project = "mcp-audit-e2e";
await mkdir(join(process.env.PI_BOX_WORKSPACE, project), { recursive: true });

const { harness, context, mcpBridge } = await createHarness();
harness.resume();

// 外部 /mcp 端点（token 路径）：与 mcp-internal-server.test.mjs 同一装配方式。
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
installSessionAuth(server, {
  password: "test-password",
  sessionsDir: join(root, "sessions"),
  exempt: (req) => isMcpEndpointRequest(req) || isPublicReportRequest(req),
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const { token, record } = await createMcpToken(mcpTokensFile(), { name: "audit-test" });

// 内部路径的真实调用身份：一个带 meta.agentPath 的 Agent 会话。
await saveAgentFile(project, "worker", "project", { tools: ["read"], instructions: "W" });
const agentConversationId = await createRoleConversation(harness, project, "agent", "worker");

test.after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await harness.close(context);
  await mcpBridge.close();
  await rm(root, { recursive: true, force: true });
});

/** 读审计文件 → 每行 JSON。AC-1 的行都应该是合法 JSON Lines。 */
async function readAuditLines() {
  const raw = await readFile(mcpAuditFile(), "utf8");
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function rpc(body, sessionId) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
  return res.json();
}

// ---------- AC-1 / AC-2 / AC-3 / AC-6：外部 token 路径 ----------

let externalSessionId = null;

test("AC-1/AC-2/AC-6: 外部 tools/call 成功 → 一行审计，caller 只带 tokenId", async () => {
  // session id 在响应头里：initialize 一次拿到它。
  const initRes = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
  });
  externalSessionId = initRes.headers.get("mcp-session-id");

  const body = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_projects", arguments: {} } }, externalSessionId);
  assert.ok(body.result, "调用应成功");
  assert.ok(!body.result.isError);

  const lines = await readAuditLines();
  const entry = lines.at(-1);
  assert.deepEqual(entry.caller, { kind: "token", tokenId: record.id }, "AC-2：外部 caller = token + tokenId");
  assert.equal(entry.tool, "list_projects");
  assert.equal(entry.ok, true);
  assert.equal(typeof entry.durationMs, "number");
  assert.ok(!Number.isNaN(Date.parse(entry.ts)), "ts 应为可解析的 ISO 时间");
  assert.equal(entry.error, undefined, "成功行不带 error");
});

test("AC-3: 外部 tools/call 失败（工具报错 / 未知工具）→ ok=false 且带截断 error", async () => {
  // 工具执行失败：get_conversation 缺必填参数 → isError 结果。
  await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_conversation", arguments: {} } }, externalSessionId);
  // 未知工具：JSON-RPC error。
  await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "no_such_tool", arguments: {} } }, externalSessionId);

  const lines = await readAuditLines();
  const failed = lines.find((item) => item.tool === "get_conversation");
  assert.equal(failed.ok, false);
  assert.match(failed.error, /conversationId/);
  const unknown = lines.find((item) => item.tool === "no_such_tool");
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /未知工具/);

  // AC-3 截断：error 不超过 200 字符。
  await logMcpCall(
    { caller: { kind: "internal", agentPath: null }, tool: "long-error", ok: false, durationMs: 0, error: "x".repeat(5000) },
    { auditFile: join(root, "truncate-check.log") },
  );
  const [truncated] = (await readFile(join(root, "truncate-check.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(truncated.error.length, 200);
});

test("AC-6: 审计文件全文不含 token 明文", async () => {
  const raw = await readFile(mcpAuditFile(), "utf8");
  assert.ok(!raw.includes(token), "审计日志不得出现 token 明文");
  assert.ok(raw.includes(record.id), "应只记 tokenId");
});

// ---------- AC-1 / AC-2：内部直连路径 ----------

test("AC-1/AC-2: 内部直连调用 → caller 为 { kind: internal, agentPath }", async () => {
  const tools = mcpBridge.toolsByServer.get("pibox");
  const listProjects = tools.find((tool) => tool.name === "mcp__pibox__list_projects");
  const result = await listProjects.execute({}, { output() {}, conversationId: agentConversationId });
  assert.ok(!result.isError);

  const lines = await readAuditLines();
  const entry = lines.at(-1);
  assert.deepEqual(entry.caller, { kind: "internal", agentPath: "worker" }, "AC-2：内部 caller = agentPath（来自调用会话 meta）");
  assert.equal(entry.tool, "list_projects");
  assert.equal(entry.ok, true);

  // 内部失败路径同样记一行 ok=false + error。
  const getConversation = tools.find((tool) => tool.name === "mcp__pibox__get_conversation");
  const failed = await getConversation.execute({}, { output() {}, conversationId: agentConversationId });
  assert.ok(failed.isError);
  const failedEntry = (await readAuditLines()).at(-1);
  assert.equal(failedEntry.ok, false);
  assert.equal(failedEntry.tool, "get_conversation");
  assert.match(failedEntry.error, /conversationId/);
});

// ---------- AC-4：只写日志文件 ----------

test("AC-4: 审计只写日志文件——模块无 sqlite/harness/SSE 依赖，审计数据不进会话转录", async () => {
  const source = await readFile(new URL("../src/mcp-audit.mjs", import.meta.url), "utf8");
  assert.ok(!source.includes("session.sqlite"), "审计模块不得触碰会话库");
  // 只查 import 行（注释里提到 harness 不算依赖）：审计模块的依赖面必须只有 fs/path/paths。
  const importLines = source.match(/^import .*$/gm) ?? [];
  assert.ok(importLines.length > 0, "源码应有 import 行可查");
  assert.ok(importLines.every((line) => !/harness|sqlite|sse/i.test(line)),
    `审计模块不得 import harness/sqlite/sse：${importLines.join(" | ")}`);

  // 动态核对：读取该 Agent 会话的转录，审计行不会出现在里面（durableTool 包装后字段是 output）。
  const tools = mcpBridge.toolsByServer.get("pibox");
  const getConversation = tools.find((tool) => tool.name === "mcp__pibox__get_conversation");
  const result = await getConversation.execute(
    { conversationId: agentConversationId },
    { output() {}, conversationId: agentConversationId },
  );
  assert.ok(!result.isError, "get_conversation 应成功");
  const transcript = JSON.stringify(result.output);
  assert.ok(!transcript.includes("mcp-audit"), "转录不得包含审计内容");
  assert.ok(!transcript.includes("durationMs"), "转录不得包含审计字段");
});

// ---------- AC-5：写入失败不打断调用 ----------

test("AC-5: 审计写入失败只 console.error，不抛出、不打断调用", async () => {
  // blocker 是普通文件：dirname 的 mkdir/appendFile 必然失败（ENOTDIR/EEXIST）。
  const blocker = join(root, "not-a-dir");
  await writeFile(blocker, "x");
  const logged = [];
  const originalError = console.error;
  console.error = (...parts) => logged.push(parts.map(String).join(" "));
  try {
    await logMcpCall(
      { caller: { kind: "internal", agentPath: null }, tool: "t", ok: false, durationMs: 0, error: "e" },
      { auditFile: join(blocker, "mcp-audit.log") },
    );
  } finally {
    console.error = originalError;
  }
  assert.equal(logged.length, 1, "写入失败应记一条 console.error");
  assert.match(logged[0], /审计日志失败/);
});

// ---------- 审计文件位置与格式 ----------

test("审计文件落在 DATA_DIR/mcp-audit.log，且每行都是 { ts, caller, tool, ok, durationMs[, error] }", async () => {
  assert.equal(mcpAuditFile(), join(process.env.PI_BOXD_DATA_DIR, "mcp-audit.log"));
  const lines = await readAuditLines();
  assert.ok(lines.length >= 5, "前面的用例应已产生多行审计");
  for (const line of lines) {
    const keys = Object.keys(line).sort();
    assert.deepEqual(keys, ["caller", "durationMs", "error", "ok", "tool", "ts"].filter((key) => key in line),
      `审计行字段集合不符：${JSON.stringify(keys)}`);
    assert.equal(typeof line.ts, "string");
    assert.equal(typeof line.durationMs, "number");
    assert.equal(typeof line.ok, "boolean");
  }
});