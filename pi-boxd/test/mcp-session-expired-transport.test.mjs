// 票 #139 补充：用**真实** StreamableHttpTransport + 假 fetch 验证生产路径（AC-1/AC-2/AC-6）。
//
// 假 fetch 实现一个最小的 MCP Streamable HTTP 服务端：initialize 发 mcp-session-id，
// tools/list / tools/call 正常应答，session 被「回收」后带旧 session id 的请求回 404
// （→ 上游 checkResponse 抛 McpSessionExpiredError）。
// 不真连远程 MCP，不碰生产数据目录/端口。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-mcp-session-http-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.HOME = join(root, "home");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(process.env.PI_BOX_WORKSPACE, { recursive: true });
await mkdir(process.env.PI_BOX_META_DIR, { recursive: true });
await mkdir(process.env.PI_BOXD_DATA_DIR, { recursive: true });
await mkdir(join(process.env.HOME, ".pi", "agent"), { recursive: true });

if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
  || process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  throw new Error("测试数据目录未隔离，拒绝执行");
}

const mcpPath = process.env.PI_BOX_MCP_CONFIG;
const writeMcpConfig = async (mcpServers) => {
  await writeFile(mcpPath, JSON.stringify({ mcpServers }, null, 2), "utf-8");
};

const { initProvider } = await import("../src/model.mjs");

// 票 #528：配置文档存储绑定（本文件不起完整 harness，用独立内存 Session）。
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
bindTestConfigDocs();

await initProvider();
const { createRegistry } = await import("@earendil-works/pi-durable");
const { StreamableHttpTransport } = await import("@earendil-works/pi-mcp");
const { McpDurableBridge } = await import("../src/mcp-bridge.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 最小 Streamable HTTP MCP 服务端（假 fetch）。 */
function makeMockServer() {
  const state = { sessions: new Set(), next: 1, calls: 0, listTools: 0, expiries: 0, requests: [] };
  const json = (body, init = {}) => new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const fetchImpl = async (url, init = {}) => {
    const headers = new Headers(init.headers ?? {});
    const sessionId = headers.get("mcp-session-id");
    const body = init.body ? JSON.parse(String(init.body)) : null;
    state.requests.push({ method: init.method, method_ : body?.method, sessionId });

    // GET 流：服务端不支持 GET（405），上游 openSseStream 拿到 405 直接返回 undefined。
    if (init.method === "GET") return new Response(null, { status: 405 });

    // 带旧 session id 的请求：服务端已回收 → 404（上游抛 McpSessionExpiredError；stateless 不看 session）。
    if (sessionId && !state.sessions.has(sessionId)) {
      state.expiries += 1;
      return new Response("session gone", { status: 404 });
    }

    if (body?.method === "initialize") {
      const sid = `sess-${state.next++}`;
      state.sessions.add(sid);
      return json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "mock", version: "0.0.1" },
        },
      }, { headers: { "mcp-session-id": sid } });
    }
    if (body?.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body?.method === "tools/list") {
      state.listTools += 1;
      return json({
        jsonrpc: "2.0",
        id: body.id,
        result: { tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object", properties: {} } }] },
      });
    }
    if (body?.method === "tools/call") {
      state.calls += 1;
      return json({
        jsonrpc: "2.0",
        id: body.id,
        result: { content: [{ type: "text", text: `http-echo:${body.params?.arguments?.text ?? ""}` }] },
      });
    }
    return json({ jsonrpc: "2.0", id: body?.id, result: {} });
  };
  return { state, fetchImpl };
}

test("真实 StreamableHttpTransport：旧 session 404 → bridge 重建 → 本次调用成功", async () => {
  await writeMcpConfig({ httpdemo: { url: "https://mock.invalid/mcp" } });
  const { state, fetchImpl } = makeMockServer();
  const registry = createRegistry();
  const bridge = new McpDurableBridge(registry, {
    transportFor: (_name, config) => new StreamableHttpTransport({ url: "https://mock.invalid/mcp", fetch: fetchImpl, openGetStream: true }),
  });
  await bridge.reload();
  assert.equal(bridge.snapshot().httpdemo.connected, true);
  assert.equal(state.sessions.size, 1);

  const tool = registry.snapshot().extension("mcp:httpdemo")?.tools.find((t) => t.name === "mcp__httpdemo__echo");
  assert.ok(tool);

  const first = await tool.execute({ text: "a" }, { output() {} });
  assert.deepEqual(first.output, [{ type: "text", text: "http-echo:a" }]);
  assert.equal(state.calls, 1);

  // 服务端回收 session：下一次调用上游会 404 → McpSessionExpiredError。
  state.sessions.clear();

  const second = await tool.execute({ text: "b" }, { output() {} });
  assert.deepEqual(second.output, [{ type: "text", text: "http-echo:b" }], "过期后本次调用应成功");
  assert.equal(state.sessions.size, 1, "服务端看到了新的握手");
  assert.ok(state.expiries >= 1, "确实收到了旧 session 的 404");
  assert.equal(state.listTools, 2, "重建后重新列了工具");
  assert.equal(bridge.snapshot().httpdemo.connected, true);
  assert.equal(bridge.snapshot().httpdemo.error, null);

  // AC-2：紧接着的下一次调用直接成功。
  const third = await tool.execute({ text: "c" }, { output() {} });
  assert.deepEqual(third.output, [{ type: "text", text: "http-echo:c" }]);
  assert.equal(state.calls, 3);
  await bridge.close();
});

test("真实 StreamableHttpTransport：重建失败回落 connected:false + 可读 error", async () => {
  await writeMcpConfig({ httpdemo: { url: "https://mock.invalid/mcp" } });
  const { state, fetchImpl } = makeMockServer();
  let failHandshake = false;
  const flakyFetch = async (url, init) => {
    if (failHandshake && init?.method === "POST") {
      const body = init.body ? JSON.parse(String(init.body)) : null;
      if (body?.method === "initialize") return new Response("upstream down", { status: 503 });
    }
    return fetchImpl(url, init);
  };
  const registry = createRegistry();
  const bridge = new McpDurableBridge(registry, {
    transportFor: () => new StreamableHttpTransport({ url: "https://mock.invalid/mcp", fetch: flakyFetch, openGetStream: true }),
  });
  await bridge.reload();
  const tool = registry.snapshot().extension("mcp:httpdemo")?.tools.find((t) => t.name === "mcp__httpdemo__echo");

  state.sessions.clear();      // 会话过期
  failHandshake = true;        // 同时服务端也不可达（重建握手 503）
  await assert.rejects(() => tool.execute({ text: "x" }, { output() {} }), /session rebuild failed/);

  const s = bridge.snapshot().httpdemo;
  assert.equal(s.connected, false);
  assert.match(s.error, /HTTP 503/);
  assert.deepEqual(
    (registry.snapshot().extension("mcp:namespaces")?.namespaces ?? []).map((ns) => ns.name),
    ["mcp__httpdemo"],
  );
  await bridge.close();
});
