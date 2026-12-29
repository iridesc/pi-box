// 票 #506：pi-box 自身 MCP server 的进程内直连 + 复用既有工具授权。
// 覆盖 AC-1（保留标记被 validatePublicMcpConfig 放行且与 command 互斥）、
// AC-2（不建 HTTP/stdio 连接、不建客户端，直接注入工具）、
// AC-3（内部工具进入 /api/tool-catalog 的 MCP 目录）、
// AC-4（mcps / mcpTools 收窄生效：没勾的调不到、勾了的能调）、
// AC-5（内部直连不产生任何 /mcp HTTP 请求、不需要 token）、
// AC-6（内部与外部 /mcp server 工具集合一致——同一份定义来源）。
// 隔离纪律：helpers/isolated-env.mjs 在任何动态 import ../src/* 之前隔离 env。
//
// 注意测试顺序：reload()/close() 会整体替换 tool-catalog 的进程级 MCP 目录，
// 所以「自建 bridge 做注入验证」的用例（AC-2/AC-5）放在最后，避免覆盖
// createHarness 装好的目录状态。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

const root = createIsolatedTestEnv("pibox-mcp-internal-");
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir()));
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"));

// 内部 server 配置（AC-1 的保留标记）：在任何 src/* import 之前写入隔离的 mcp.json，
// 后面的 createHarness 会像生产一样从配置里装配它。
const mcpPath = process.env.PI_BOX_MCP_CONFIG;
await writeFile(mcpPath, JSON.stringify({ mcpServers: { "pibox-manage": { url: "internal://pi-box" } } }, null, 2));

const { initProvider } = await import("../src/model.mjs");
await initProvider();
const { createRegistry } = await import("@earendil-works/pi-durable");
const { McpDurableBridge, validatePublicMcpConfig, isInternalPiBoxServer, INTERNAL_PI_BOX_URL } = await import("../src/mcp-bridge.mjs");
const { mcpCatalog, resolveAgentTools } = await import("../src/tool-catalog.mjs");
const { createHarness } = await import("../src/harness.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { installSessionAuth } = await import("../src/auth.mjs");
const { createMcpToken } = await import("../src/mcp-tokens.mjs");
const { isMcpEndpointRequest } = await import("../src/mcp-server.mjs");
const { isPublicReportRequest } = await import("../src/report-pages.mjs");

const EXPECTED_TOOL_NAMES = [
  "list_projects", "list_conversations", "get_conversation", "send_message",
  "list_schedules", "list_reports", "read_report",
  // 票 #557：会话树 3 工具（内外同源，内部清单随共享定义增长）。
  "list_alive_conversation_trees", "show_conversation_tree", "abort_conversation",
  // 票 #589：文件领域 4 工具（内外同源）。
  "list_files", "read_file", "mkdir", "rename_file",
  // 票 #590：Agent / 助理 / heredity 领域 7 工具（内外同源）。
  "list_agents", "get_agent", "save_agent", "rename_agent",
  "get_heredity", "save_heredity", "save_assistant",
  // 票 #591：系统配置/信息 3 工具（内外同源）。
  "get_settings", "save_settings", "get_system",
  // 票 #593：项目 / 会话领域 3 工具（内外同源）。
  "create_project", "rename_project", "rename_conversation",
  // 票 #592：定时任务 2 工具（内外同源）。
  "save_schedule", "set_schedule_enabled",
];
const EXPECTED_TOOL_IDS = EXPECTED_TOOL_NAMES.map((name) => `mcp__pibox_manage__${name}`);

const { harness, context, mcpBridge } = await createHarness();
harness.resume();

// 外部 /mcp 端点（仅用于 AC-6 对照：内部工具集合必须与它一致）。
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
  exempt: (req) => isMcpEndpointRequest(req) || isPublicReportRequest(req),
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const { token } = await createMcpToken({ name: "test" });

test.after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await harness.close(context);
  await mcpBridge.close();
  await rm(root, { recursive: true, force: true });
});

// ---------- AC-1：保留标记放行 ----------

test("AC-1: url=internal://pi-box 被 validatePublicMcpConfig 放行，其它 url 不误判", () => {
  const config = validatePublicMcpConfig("pibox-manage", { url: INTERNAL_PI_BOX_URL });
  assert.equal(config.url, INTERNAL_PI_BOX_URL);
  assert.equal(isInternalPiBoxServer(config), true);
  assert.equal(isInternalPiBoxServer({ command: "node" }), false);
  assert.equal(isInternalPiBoxServer({ url: "http://127.0.0.1:9/mcp" }), false);
  // 互斥校验照常生效：url 与 command 同时给 → 拒绝。
  assert.throws(() => validatePublicMcpConfig("pibox-manage", { url: INTERNAL_PI_BOX_URL, command: "node" }));
});

// ---------- AC-3：进入工具目录（/api/tool-catalog 的 mcp 段来源） ----------

test("AC-3: 内部 server 出现在 MCP 工具目录里，可被勾选", () => {
  const entry = mcpCatalog().find((item) => item.server === "pibox-manage");
  assert.ok(entry, "内部 server 必须出现在 mcpCatalog（/api/tool-catalog 的 mcp 段）里");
  assert.deepEqual(entry.tools.map((tool) => tool.name), EXPECTED_TOOL_IDS);
});

// ---------- AC-4：mcps / mcpTools 收窄复用既有模型 ----------

test("AC-4: 勾整组给全部；mcpTools 收窄只给勾选的；没勾的一律没有", () => {
  // 勾整组（mcps 列出、mcpTools 空）→ 该 server 全部 29 个工具（含 #557 会话树 3 个、#589 文件 4 个、#590 Agent 7 个、#593 项目/会话 3 个、#592 定时任务 2 个）；
  // 附带 codemode 是既有机制（codemode 暴露的 MCP 工具需要 codemode 支撑工具，resolveAgentTools 追加）。
  assert.deepEqual(resolveAgentTools([], ["pibox-manage"], null).map((tool) => tool.name),
    [...EXPECTED_TOOL_IDS, "codemode"]);
  // 只勾一个（mcpTools 收窄）→ 只有那一个（+ codemode 支撑工具，同上）。
  const narrowed = resolveAgentTools([], ["pibox-manage"], ["mcp__pibox_manage__list_projects"]);
  assert.deepEqual(narrowed.map((tool) => tool.name), ["mcp__pibox_manage__list_projects", "codemode"]);
  // mcps 没列 pibox-manage → 一个内部工具都拿不到（没勾的调不到）。
  assert.ok(!resolveAgentTools([], [], null).some((tool) => tool.name.startsWith("mcp__pibox_manage__")));
});

test("AC-4: 内部工具真实可执行（进程内直连调用，不经 HTTP）", async () => {
  const tools = mcpBridge.toolsByServer.get("pibox-manage");
  const listProjects = tools.find((tool) => tool.name === "mcp__pibox_manage__list_projects");
  assert.ok(listProjects);
  const result = await listProjects.execute({}, { output() {} });
  assert.equal(result.isError, false);
  const payload = JSON.parse(result.output.find((part) => part.type === "text").text);
  assert.ok(Array.isArray(payload.projects), "list_projects 应返回项目数组");
});

// ---------- AC-6：内外工具集合一致（同一份定义来源） ----------

test("AC-6: 内部注入的工具与外部 /mcp tools/list 的定义一致", async () => {
  const initRes = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
  });
  const sessionId = initRes.headers.get("mcp-session-id");
  const listRes = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "Mcp-Session-Id": sessionId,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  });
  const listBody = await listRes.json();
  const external = listBody.result.tools;
  assert.deepEqual(external.map((tool) => tool.name), EXPECTED_TOOL_NAMES);

  const internal = mcpBridge.toolsByServer.get("pibox-manage");
  assert.equal(internal.length, external.length, "内外工具数量一致");
  for (const def of external) {
    const tool = internal.find((item) => item.name === `mcp__pibox_manage__${def.name}`);
    assert.ok(tool, `内部应暴露 ${def.name}`);
    assert.equal(tool.description, def.description, `${def.name} 描述一致`);
    assert.deepEqual(tool.parameters, def.inputSchema, `${def.name} 入参 schema 一致`);
  }
});

// ---------- AC-2 / AC-5：不建连接、不需要 token（放最后：reload/close 会替换全局工具目录） ----------

test("AC-2/AC-5: 内部 server 直连注入，不建客户端与传输层，也不需要 token", async () => {
  let transportsBuilt = 0;
  let clientsBuilt = 0;
  const bridge = new McpDurableBridge(createRegistry(), {
    transportFor: () => { transportsBuilt++; throw new Error("内部 server 不应创建传输"); },
    createClient: () => { clientsBuilt++; throw new Error("内部 server 不应创建客户端"); },
  });
  await bridge.reload();

  assert.equal(transportsBuilt, 0, "不得创建任何传输（AC-5：不发 HTTP/stdio 连接）");
  assert.equal(clientsBuilt, 0);
  const [entry] = await bridge.statusCatalog();
  assert.equal(entry.server, "pibox-manage");
  assert.equal(entry.connected, true);
  assert.equal(entry.error, null);
  // 全部工具，名字沿用既有 mcp__<server>__<tool> 约定。
  assert.deepEqual(entry.tools.map((tool) => tool.name), EXPECTED_TOOL_IDS);
  // 内部路径全程不经过 token 校验（不读 token 文件、不走 HTTP 认证）：
  // transportFor/createClient 一旦被调用会直接报错，而连接照样成功（AC-5）。
  await bridge.close();
});

test("AC-2: test() 对内部 server 直接回工具清单，不拨号", async () => {
  const tools = await mcpBridge.test("pibox-manage");
  assert.deepEqual(tools.map((tool) => tool.name), EXPECTED_TOOL_NAMES);
});