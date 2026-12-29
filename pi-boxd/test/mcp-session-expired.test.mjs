// 票 #139：Streamable HTTP 会话过期后的自愈。
//
// 覆盖：
// - AC-1：工具调用遇 McpSessionExpiredError（HTTP 404 + 已带 sessionId）→ bridge 重建该 server
//         （connect + listTools + 刷新 registry / 工具目录），本次调用重试成功，不把 404 抛给模型。
// - AC-2：同一会话内第一次调用因过期失败后，紧接着的下一次调用能成功。
// - AC-3：retryFailed()（/api/mcp/retry / startMcpWatchdog 共用）把「已连接但最后一次调用报过
//         session 过期」的 server 也纳入重连候选，不只看 connected === false。
// - AC-4：重建失败时状态回落 connected: false 并带可读 error，pending namespace 行为不变。
// - AC-5：上面两条路径都有单测（mock transport，不真连远程 MCP）。
// - AC-6：stdio 传输与 stateless 协议版本行为不变（stateless 的 404 不带 session，不应被当成
//         session 过期而重建）。
//
// 隔离：全部用 mkdtemp 临时目录（env 在动态 import 之前赋值），不触碰生产数据目录 / 端口。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-mcp-session-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
// MCP 配置固定在 $HOME/.pi/agent/mcp.json —— 换 HOME + 显式 PI_BOX_MCP_CONFIG 隔离到临时目录。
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
const { McpSessionExpiredError } = await import("@earendil-works/pi-mcp");
const { McpDurableBridge, isMcpSessionExpiredError } = await import("../src/mcp-bridge.mjs");
const { mcpCatalog, setMcpToolsByServer, resolveAgentTools } = await import("../src/agents.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

/**
 * 假 Streamable HTTP 传输（AC-5：mock transport，不真连远程 MCP）。
 * 实现 McpClient 需要的 transport 契约（onMessage/onError/onClose/start/send/setProtocolVersion/close）。
 *
 * `lease` 控制会话租期：每过 `leaseTtl` 次 callTool（或 `expireNow()`）后旧 session 被服务端回收，
 * 下一次带旧 Mcp-Session-Id 的请求返回 404（→ 上游抛 McpSessionExpiredError），
 * 与真实 StreamableHttpTransport 的 checkResponse 行为一致。
 */
class MockStreamableTransport {
  constructor({ name = "demo", failConnect = false, toolNames = ["echo"] } = {}) {
    this.name = name;
    this.failConnect = failConnect;
    this.toolNames = toolNames;
    this.sessionIdValue = undefined;
    this.protocolVersion = undefined;
    this.stateless = false;
    this.closed = false;
    this.started = false;
    this.messageListeners = new Set();
    this.errorListeners = new Set();
    this.closeListeners = new Set();
    this.nextSession = 1;
    this.sessionValid = new Set();
    this.calls = 0;
    this.listToolsCalls = 0;
  }

  onMessage(fn) { this.messageListeners.add(fn); return () => this.messageListeners.delete(fn); }
  onError(fn) { this.errorListeners.add(fn); return () => this.errorListeners.delete(fn); }
  onClose(fn) { this.closeListeners.add(fn); return () => this.closeListeners.delete(fn); }

  async start() {
    if (this.failConnect) throw new Error("MCP connection refused");
    this.started = true;
  }

  setProtocolVersion(version) {
    this.protocolVersion = version;
    this.stateless = version === "2026-07-28";
  }

  /** 模拟服务端回收当前 session（例如租期到期）。 */
  expireSession() {
    if (this.sessionIdValue) this.sessionValid.delete(this.sessionIdValue);
  }

  async send(message, { signal } = {}) {
    if (!this.started || this.closed) throw new Error("MCP connection closed");
    if (this.failConnect) throw new Error("MCP connection refused");
    const respond = (result) => this.emitMessage({ jsonrpc: "2.0", id: message.id, result });
    if (message.method === "initialize") {
      this.sessionIdValue = `session-${this.nextSession++}`;
      this.sessionValid.add(this.sessionIdValue);
      respond({
        protocolVersion: this.options?.protocolVersion ?? "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: this.name, version: "0.0.1" },
      });
      return;
    }
    if (message.method === "notifications/initialized") return;
    // 带旧 Mcp-Session-Id 的请求：session 已被回收 → 404 → McpSessionExpiredError（AC-1 的触发条件）
    if (this.sessionIdValue && !this.sessionValid.has(this.sessionIdValue)) {
      const error = new McpSessionExpiredError();
      this.emitError(error);
      throw error;
    }
    if (message.method === "tools/list") {
      this.listToolsCalls += 1;
      respond({
        tools: this.toolNames.map((toolName) => ({
          name: toolName,
          description: `Echo ${toolName}`,
          inputSchema: { type: "object", properties: {} },
        })),
      });
      return;
    }
    if (message.method === "tools/call") {
      this.calls += 1;
      respond({ content: [{ type: "text", text: `echo:${message.params?.arguments?.text ?? ""}` }] });
      return;
    }
    respond({});
  }

  async close() {
    this.closed = true;
    for (const listener of this.closeListeners) listener();
  }

  emitMessage(message) {
    for (const listener of this.messageListeners) listener(message);
  }

  emitError(error) {
    for (const listener of this.errorListeners) listener(error);
  }
}

/** 造一个用假传输的 bridge：transportFactory 每次返回一个新的 MockStreamableTransport。 */
function makeBridge({ failConnectAfter = Infinity } = {}) {
  const transports = [];
  const registry = createRegistry();
  const bridge = new McpDurableBridge(registry, {
    transportFor: () => {
      const transport = new MockStreamableTransport({
        // 前 N 次连接成功，第 N+1 次（重建时）失败 —— 覆盖 AC-4 状态回落。
        failConnect: transports.length >= failConnectAfter,
      });
      transports.push(transport);
      return transport;
    },
  });
  return { bridge, registry, transports };
}

/** 从 registry 拿某个 server 的工具定义。 */
function toolsOf(registry, server) {
  const ext = registry.snapshot().extension(`mcp:${server}`);
  return ext?.tools ?? [];
}

test("isMcpSessionExpiredError 识别上游错误与同名错误，不误判普通 404", () => {
  const expired = new McpSessionExpiredError("old session");
  assert.equal(isMcpSessionExpiredError(expired), true);
  assert.equal(isMcpSessionExpiredError({ name: "McpSessionExpiredError" }), true);
  assert.equal(isMcpSessionExpiredError({ status: 404, message: "MCP session expired" }), true);
  assert.equal(isMcpSessionExpiredError({ status: 404, message: "Not Found" }), false);
  assert.equal(isMcpSessionExpiredError(new Error("boom")), false);
  assert.equal(isMcpSessionExpiredError(null), false);
});

test("AC-1/AC-2：session 过期 → 重建 → 本次调用重试成功，下一次调用也成功", async () => {
  await writeMcpConfig({ demo: { url: "https://mock.invalid/mcp" } });
  const { bridge, registry, transports } = makeBridge();
  await bridge.reload();

  assert.equal(transports.length, 1, "初始连接只握手一次");
  const tool = toolsOf(registry, "demo").find((t) => t.name === "mcp__demo__echo");
  assert.ok(tool, "工具已注册");

  // 第一次调用正常。
  const first = await tool.execute({ text: "hello" }, { output() {} });
  assert.deepEqual(first.output, [{ type: "text", text: "echo:hello" }]);
  assert.equal(transports[0].calls, 1);

  // 服务端回收 session：下一次调用触发 404 → McpSessionExpiredError。
  transports[0].expireSession();

  // AC-1：本次调用就重建会话并重试成功，404 不抛给模型。
  const second = await tool.execute({ text: "after-expire" }, { output() {} });
  assert.deepEqual(second.output, [{ type: "text", text: "echo:after-expire" }], "过期后本次调用应成功");
  assert.equal(transports.length, 2, "过期后应重建了一次连接");
  assert.equal(transports[1].calls, 1, "重试用的是重建后的新连接");
  assert.equal(registry.snapshot().extension("mcp:demo")?.namespace?.name, "mcp__demo");
  assert.deepEqual(mcpCatalog().map((item) => item.server).includes("demo"), true, "工具目录仍包含 demo");

  // AC-2：紧接着的下一次调用直接用新连接成功（不再失败一次）。
  const third = await tool.execute({ text: "next" }, { output() {} });
  assert.deepEqual(third.output, [{ type: "text", text: "echo:next" }]);
  assert.equal(transports.length, 2, "下一次调用不应再重建");
  assert.equal(transports[1].calls, 2);

  const state = bridge.snapshot().demo;
  assert.equal(state.connected, true);
  assert.equal(state.error, null);
  assert.notEqual(state.sessionExpired, true, "重建成功后过期标记应清除");

  await bridge.close();
});

test("AC-1：历史工具定义在新连接上立即生效（既有会话不需要重装工具）", async () => {
  await writeMcpConfig({ demo: { url: "https://mock.invalid/mcp" } });
  const { bridge, registry, transports } = makeBridge();
  await bridge.reload();

  const oldTool = toolsOf(registry, "demo").find((t) => t.name === "mcp__demo__echo");
  transports[0].expireSession();

  // 调用旧的工具定义（模拟会话里已缓存的快照）也能恢复。
  const result = await oldTool.execute({ text: "via-old-def" }, { output() {} });
  assert.deepEqual(result.output, [{ type: "text", text: "echo:via-old-def" }]);
  assert.equal(transports.length, 2);
  await bridge.close();
});

test("AC-3：已连接但报过 session 过期的 server 也进 retryFailed 候选", async () => {
  await writeMcpConfig({ demo: { url: "https://mock.invalid/mcp" } });
  const { bridge, transports } = makeBridge();
  await bridge.reload();
  assert.equal(bridge.snapshot().demo.connected, true);

  // 模拟「已连接但最后一次调用报过 session 过期」：用 bridge 的标记入口。
  bridge.markSessionExpired("demo", new McpSessionExpiredError());
  const state = bridge.snapshot().demo;
  assert.equal(state.connected, true, "状态仍是已连接");
  assert.equal(bridge.isRetryCandidate(state), true, "session 过期的已连接 server 必须是重连候选");

  // 看门狗 / /api/mcp/retry 走同一入口 retryFailed()。
  const result = await bridge.retryFailed();
  assert.deepEqual(result.attempted, ["demo"], "不能因为 connected === true 就跳过");
  assert.deepEqual(result.recovered, ["demo"]);
  assert.equal(transports.length, 2, "确实重建了一次");
  assert.equal(bridge.snapshot().demo.sessionExpired, undefined, "重建成功后过期标记清除");
  assert.equal(bridge.snapshot().demo.connected, true);
  assert.equal(bridge.snapshot().demo.error, null);

  // 重建后不再需要重试。
  assert.deepEqual(await bridge.retryFailed(), { attempted: [], recovered: [] });
  await bridge.close();
});

test("AC-4：重建失败 → 状态回落 connected:false + 可读 error，pending namespace 行为不变", async () => {
  await writeMcpConfig({ demo: { url: "https://mock.invalid/mcp" } });
  // 第一次连接成功，重建时失败（server 真的不可达）。
  const { bridge, registry, transports } = makeBridge({ failConnectAfter: 1 });
  await bridge.reload();
  assert.equal(bridge.snapshot().demo.connected, true);

  const tool = toolsOf(registry, "demo").find((t) => t.name === "mcp__demo__echo");
  transports[0].expireSession();

  await assert.rejects(
    () => tool.execute({ text: "boom" }, { output() {} }),
    /session rebuild failed/,
    "重建失败应把原因给调用方",
  );

  const state = bridge.snapshot().demo;
  assert.equal(state.connected, false, "重建失败必须回落为 disconnected");
  assert.ok(state.error, "必须带可读 error");
  assert.match(state.error, /MCP connection refused/);
  assert.equal(state.sessionExpired, undefined);

  // AC-4：pending namespace 行为与现状一致 —— 断开的 server 以 pending 声明
  // （同名 namespace 首个声明生效；重连失败时旧的正规 extension 仍挂着属现状行为，未改动）。
  const pending = registry.snapshot().extension("mcp:namespaces")?.namespaces ?? [];
  assert.deepEqual(pending.map((ns) => ns.name), ["mcp__demo"]);
  assert.equal(pending[0].pending, true);
  assert.equal(registry.snapshot().extension("mcp:namespaces")?.name, "mcp:namespaces", "pending 扩展已装回");

  // 状态目录能显示原因（前端状态页依赖 /api/mcp/status 的同一份数据）。
  const catalog = await bridge.statusCatalog();
  const entry = catalog.find((item) => item.server === "demo");
  assert.equal(entry.connected, false);
  assert.match(entry.error, /MCP connection refused/);

  // 重连候选仍包含它（断开的），看门狗下一轮会再试。
  assert.equal(bridge.isRetryCandidate(bridge.snapshot().demo), true);
  await bridge.close();
});

test("AC-4：会话过期且配置已删除/停用时，重建不动连接（不会有隐式连接）", async () => {
  await writeMcpConfig({ demo: { url: "https://mock.invalid/mcp" } });
  const { bridge, registry, transports } = makeBridge();
  await bridge.reload();
  const tool = toolsOf(registry, "demo").find((t) => t.name === "mcp__demo__echo");

  await writeMcpConfig({});   // 配置被删
  transports[0].expireSession();
  await assert.rejects(() => tool.execute({ text: "x" }, { output() {} }), /session rebuild failed/);
  assert.equal(bridge.snapshot().demo.connected, false);
  assert.equal(transports.length, 1, "配置删了就不应再新建连接");
  await bridge.close();
});

test("AC-6：stdio 传输的 server 不走 Streamable HTTP 重建路径", async () => {
  // 用一份 stdio 配置跑一遍 reload + 正常调用，确认行为不变（错命令仍按原逻辑报错并进重试候选）。
  await writeMcpConfig({ stdio_bad: { command: "definitely-not-a-real-binary-xyz" } });
  const bridge = new McpDurableBridge(createRegistry());
  await bridge.reload();
  const state = bridge.snapshot().stdio_bad;
  assert.equal(state.connected, false);
  assert.equal(bridge.isRetryCandidate(state), true, "断开的 stdio server 仍是重试候选");
  const result = await bridge.retryFailed();
  assert.deepEqual(result.attempted, ["stdio_bad"]);
  assert.deepEqual(result.recovered, []);
  await bridge.close();
});

test("AC-6：stateless 协议版本不带 session，404 不应被当成 session 过期", async () => {
  // stateless 版本下 transport 从不捕获 sessionId（上游 setProtocolVersion 清空 sessionIdValue），
  // 于是 404 只会是普通 McpHttpError，不会被 isMcpSessionExpiredError 误判。
  const statelessTransport = new MockStreamableTransport();
  statelessTransport.setProtocolVersion("2026-07-28");
  assert.equal(statelessTransport.stateless, true);
  assert.equal(statelessTransport.sessionIdValue, undefined, "stateless 不持有 sessionId");
  const plain404 = Object.assign(new Error("Not Found"), { status: 404, name: "McpHttpError", message: "Not Found" });
  assert.equal(isMcpSessionExpiredError(plain404), false);
});

// 票 #141：retryFailed() 重建时把「正在重连的 server 自己的旧工具名」也算进 used，
// 导致重建后工具名被加 `_<sha8>` 后缀漂移（tick1 改名、tick2 变回来回跳），
// mcpTools 收窄名单（旧名）不再命中 → resolveAgentTools 回退到该 server 全部工具。
test("#141：retryFailed 重建不改工具名（无 _<sha> 后缀），mcpTools 收窄名单持续命中", async () => {
  await writeMcpConfig({
    demo: { url: "https://mock.invalid/demo" },
    other: { url: "https://mock.invalid/other" },
  });
  const transportsByServer = {};
  const registry = createRegistry();
  const bridge = new McpDurableBridge(registry, {
    transportFor: (name) => {
      const transport = new MockStreamableTransport({ name, toolNames: ["echo", "other"] });
      (transportsByServer[name] ??= []).push(transport);
      return transport;
    },
  });
  await bridge.reload();

  const initialNames = bridge.snapshot().demo.tools;
  assert.deepEqual(initialNames, ["mcp__demo__echo", "mcp__demo__other"], "初始工具名无后缀");

  // 模拟「已连接但报过 session 过期」（#139 AC-3 让这条路真实可达）。
  bridge.markSessionExpired("demo", new McpSessionExpiredError());

  // 第一次重建：工具名必须保持不变（不能因 used 包含自身旧名而加后缀）。
  const first = await bridge.retryFailed();
  assert.deepEqual(first.recovered, ["demo"]);
  assert.deepEqual(bridge.snapshot().demo.tools, initialNames,
    "tick1 重建后工具名不得漂移（issue #141）");
  assert.equal(transportsByServer.other.length, 1, "不重连的 server 不应被重建");

  // 第二次重建（模拟 issue 里的 tick2）：名字仍稳定，不再来回跳。
  transportsByServer.demo.at(-1).expireSession();
  bridge.markSessionExpired("demo", new McpSessionExpiredError());
  const second = await bridge.retryFailed();
  assert.deepEqual(second.recovered, ["demo"]);
  assert.deepEqual(bridge.snapshot().demo.tools, initialNames,
    "tick2 重建后工具名仍不变，不来回跳（issue #141）");
  assert.equal(transportsByServer.demo.length, 3, "两次各重建一次连接");

  // 后果回归：用户保存的 mcpTools 收窄名单（旧名）在重建后仍命中，
  // 不会因 chosen.length === 0 回退到该 server 全部工具（多暴露 mcp__demo__other）。
  const resolved = resolveAgentTools(null, ["demo"], ["mcp__demo__echo"]);
  const resolvedNames = resolved.map((tool) => tool.name);
  assert.deepEqual(resolvedNames, ["mcp__demo__echo"],
    "重建后收窄名单仍只命中勾选的工具（issue #141）");

  await bridge.close();
});

test("#141：多个 server 同时重连时各自复用旧名，且仍避开其它 server 占用的名字", async () => {
  await writeMcpConfig({
    demo: { url: "https://mock.invalid/demo" },
    other: { url: "https://mock.invalid/other" },
  });
  const transportsByServer = {};
  const registry = createRegistry();
  const bridge = new McpDurableBridge(registry, {
    transportFor: (name) => {
      const transport = new MockStreamableTransport({ name });
      (transportsByServer[name] ??= []).push(transport);
      return transport;
    },
  });
  await bridge.reload();

  bridge.markSessionExpired("demo", new McpSessionExpiredError());
  bridge.markSessionExpired("other", new McpSessionExpiredError());
  const result = await bridge.retryFailed();
  assert.deepEqual([...result.recovered].sort(), ["demo", "other"]);
  assert.deepEqual(bridge.snapshot().demo.tools, ["mcp__demo__echo"], "demo 复用旧名");
  assert.deepEqual(bridge.snapshot().other.tools, ["mcp__other__echo"], "other 复用旧名");

  await bridge.close();
});

test.after(() => {
  setMcpToolsByServer(new Map());
});
