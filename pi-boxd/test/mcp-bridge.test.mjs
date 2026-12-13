// MCP 桥的可见性与自愈：连接状态目录、stderr 诊断、失败重连。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, chmod } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pi-boxd-mcp-test-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
// MCP 配置固定在 $HOME/.pi/agent/mcp.json —— 换 HOME 把它隔离到临时目录。
process.env.HOME = join(root, "home");
await mkdir(process.env.PI_BOX_WORKSPACE, { recursive: true });
await mkdir(join(process.env.HOME, ".pi", "agent"), { recursive: true });

const mcpPath = join(process.env.HOME, ".pi", "agent", "mcp.json");
const writeMcpConfig = async (mcpServers) => {
  await writeFile(mcpPath, JSON.stringify({ mcpServers }, null, 2), "utf-8");
};

const { initProvider } = await import("../src/model.mjs");
await initProvider();
const { createRegistry } = await import("@earendil-works/pi-durable");
const { McpDurableBridge, describeMcpError } = await import("../src/mcp-bridge.mjs");
const { mcpCatalog } = await import("../src/agents.mjs");

/** 最小 MCP stdio server：只实现 initialize 与 tools/list。 */
const SERVER_SOURCE = `
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "demo", version: "0.0.1" },
      } });
    } else if (msg.method === "tools/list") {
      send({ jsonrpc: "2.0", id: msg.id, result: { tools: [
        { name: "echo", description: "Echo back", inputSchema: { type: "object", properties: {} } },
      ] } });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not implemented" } });
    }
  }
});
`;
const serverPath = join(root, "demo-server.mjs");
await writeFile(serverPath, SERVER_SOURCE, "utf-8");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("MCP 目录只含已连接的 server；未连接的带失败原因", async () => {
  await writeMcpConfig({
    good: { command: "node", args: [serverPath] },
    bad: { command: "definitely-not-a-real-binary-xyz" },
    off: { command: "node", args: [serverPath], enabled: false },
  });
  const bridge = new McpDurableBridge(createRegistry());
  await bridge.reload();

  const catalog = await bridge.statusCatalog();
  assert.deepEqual(catalog.map((entry) => entry.server).sort(), ["bad", "good", "off"]);
  const good = catalog.find((entry) => entry.server === "good");
  assert.equal(good.connected, true);
  assert.equal(good.error, null);
  assert.deepEqual(good.tools.map((tool) => tool.name), ["mcp__good__echo"]);

  const bad = catalog.find((entry) => entry.server === "bad");
  assert.equal(bad.connected, false);
  assert.ok(bad.error, "失败的 server 必须带原因");

  const off = catalog.find((entry) => entry.server === "off");
  assert.equal(off.enabled, false);
  assert.equal(off.connected, false);
  assert.equal(off.error, "已停用");

  // 工具目录只给连上的 server（未连接的没有工具可给）。
  assert.deepEqual(mcpCatalog().map((entry) => entry.server), ["good"]);
  await bridge.close();
});

test("stdio 子进程秒退时，错误里带 stderr 原因", async () => {
  const boomPath = join(root, "boom.mjs");
  await writeFile(boomPath, 'console.error("配置文件缺失: /opt/demo/config.json");\nprocess.exit(1);\n', "utf-8");
  await writeMcpConfig({ boom: { command: "node", args: [boomPath] } });
  const bridge = new McpDurableBridge(createRegistry());
  await bridge.reload();

  const [entry] = await bridge.statusCatalog();
  assert.equal(entry.connected, false);
  assert.match(entry.error, /配置文件缺失/, "stderr 内容必须出现在错误原因里");
  await bridge.close();
});

test("失败的 server 可以被重连恢复", async () => {
  await writeMcpConfig({ demo: { command: "definitely-not-a-real-binary-xyz" } });
  const bridge = new McpDurableBridge(createRegistry());
  await bridge.reload();
  assert.equal((await bridge.statusCatalog())[0].connected, false);

  // 外部服务修好了：只重连失败的 server，不重启进程。
  await writeMcpConfig({ demo: { command: "node", args: [serverPath] } });
  const result = await bridge.retryFailed();
  assert.deepEqual(result.attempted, ["demo"]);
  assert.deepEqual(result.recovered, ["demo"]);

  const [entry] = await bridge.statusCatalog();
  assert.equal(entry.connected, true);
  assert.deepEqual(mcpCatalog().map((item) => item.server), ["demo"]);

  // 全部成功时不必再试。
  assert.deepEqual(await bridge.retryFailed(), { attempted: [], recovered: [] });
  await bridge.close();
});

test("namespace：连上的 server 声明自己的，断开的以 pending 声明", async () => {
  await writeMcpConfig({
    good: { command: "node", args: [serverPath] },
    bad: { command: "definitely-not-a-real-binary-xyz" },
  });
  const registry = createRegistry();
  const bridge = new McpDurableBridge(registry);
  await bridge.reload();

  // 连上的 server：自己的扩展声明正式 namespace（上游 1.6+ 由扩展声明，不再是 codemode 全局选项）。
  const goodExt = registry.snapshot().extension("mcp:good");
  assert.equal(goodExt?.namespace?.name, "mcp__good");
  assert.notEqual(goodExt?.namespace?.pending, true);

  // 断开的 server：pending 扩展声明「连接中」，脚本可提前调用并自动等待工具注册（上游 1.10）。
  const pending = registry.snapshot().extension("mcp:namespaces")?.namespaces ?? [];
  assert.deepEqual(pending.map((ns) => ns.name), ["mcp__bad"]);
  assert.equal(pending[0].pending, true);

  // 恢复后 pending 声明必须移除：同名 namespace 首个声明生效，留着会让模型永远白等。
  await writeMcpConfig({ bad: { command: "node", args: [serverPath] } });
  const result = await bridge.retryFailed();
  assert.deepEqual(result.recovered, ["bad"]);
  assert.equal(registry.snapshot().extension("mcp:namespaces"), undefined, "全部连上后应卸载 pending 扩展");
  assert.equal(registry.snapshot().extension("mcp:bad")?.namespace?.name, "mcp__bad");
  await bridge.close();
});

test("已停用或已删除的配置不参与重连", async () => {
  await writeMcpConfig({ demo: { command: "definitely-not-a-real-binary-xyz" } });
  const bridge = new McpDurableBridge(createRegistry());
  await bridge.reload();

  await writeMcpConfig({});   // 配置被删了
  const result = await bridge.retryFailed();
  assert.deepEqual(result.recovered, []);
  assert.equal((await bridge.statusCatalog()).length, 0);
  await bridge.close();
});

test("错误描述把 HTTP 状态与响应体一起说清楚", () => {
  const error = Object.assign(new Error("Bad Request"), { status: 400, body: "invalid or expired token" });
  const described = describeMcpError(error, null);
  assert.match(described, /HTTP 400/);
  assert.match(described, /invalid or expired token/);
});
