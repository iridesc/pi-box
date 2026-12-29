// MCP 桥的可见性与自愈：连接状态目录、stderr 诊断、失败重连。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile, chmod } from "node:fs/promises";
import { join } from "node:path";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

// 票 #102：用共享 helper 在 import src/* 前摘除继承的 PI_BOX_*/PORT env 并统一指向
// 临时目录。原写法只换 HOME 隔离 MCP 配置，但继承的 PI_BOX_MCP_CONFIG 优先级更高，
// 会把配置路径拉回沙箱目录，导致连不上任何测试 server（容器内全量测试误判回归）。
const root = createIsolatedTestEnv("pi-boxd-mcp-test-");
process.env.HOME = join(root, "home");
await mkdir(process.env.HOME, { recursive: true });

// MCP 配置写在 helper 隔离出的临时路径上（PI_BOX_MCP_CONFIG）。
const mcpPath = process.env.PI_BOX_MCP_CONFIG;
const writeMcpConfig = async (mcpServers) => {
  await writeFile(mcpPath, JSON.stringify({ mcpServers }, null, 2), "utf-8");
};

const { initProvider } = await import("../src/model.mjs");
await initProvider();
const { createRegistry } = await import("@earendil-works/pi-durable");
const { codemodeSection } = await import("@earendil-works/pi-codemode/discovery");
const { McpDurableBridge, describeMcpError } = await import("../src/mcp-bridge.mjs");
const { mcpCatalog } = await import("../src/agents.mjs");

/** 最小 MCP stdio server：只实现 initialize 与 tools/list。`MCP_INSTRUCTIONS` 非空时一并放进 initialize 结果。 */
const SERVER_SOURCE = `
const instructions = process.env.MCP_INSTRUCTIONS;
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
        ...(instructions ? { instructions } : {}),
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
  assert.equal(off.error, "disabled");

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

// ── 票 #465：codemode namespace 的 description 用 MCP server 的 instructions ────────────
// AC-1（正式 namespace 用 instructions 首行摘要；无 instructions 回退 `MCP server <name>`）、
// AC-2（pending namespace 文案不变）、AC-3（codemode 段里不再出现 `MCP server douyin`）、
// AC-4（无 instructions 回退）、AC-5（/api/mcp/status 的 namespaceDescription）。

/** codemode 段实际印出的 namespace 声明：与本扩展同理，取 extensions 的 namespace / namespaces（同名首个生效）。 */
function declaredNamespaces(registry) {
  const byName = new Map();
  for (const extension of registry.snapshot().installed()) {
    for (const namespace of [extension.namespace, ...(extension.namespaces ?? [])]) {
      if (namespace !== undefined && !byName.has(namespace.name)) byName.set(namespace.name, namespace);
    }
  }
  return [...byName.values()];
}

const DOUYIN_INSTRUCTIONS = [
  "抖音电商自动化接口（百应 BY_ / 千川 QC_ / 创作者中心 DY_）。",
  "底层通过 CDP 附加到已登录的真实 Chrome。",
].join("\n");

/** 票 #468 叠加：走 codemode 的 server 在 description 摘要后追加的调用示例；#465 断言据此只验「摘要来源」。 */
const callHint = (name) => `api("mcp__${name}") shows its tool signatures; call tools.mcp__${name}.<toolName>({...})`;

test("namespace 描述：有 instructions 取首行摘要，无 instructions 回退 MCP server <name>", async () => {
  await writeMcpConfig({
    withInstructions: { command: "node", args: [serverPath], env: { MCP_INSTRUCTIONS: DOUYIN_INSTRUCTIONS } },
    withoutInstructions: { command: "node", args: [serverPath] },
  });
  const registry = createRegistry();
  const bridge = new McpDurableBridge(registry);
  await bridge.reload();

  const withDesc = registry.snapshot().extension("mcp:withInstructions")?.namespace;
  assert.equal(withDesc?.description, `抖音电商自动化接口（百应 BY_ / 千川 QC_ / 创作者中心 DY_）。 · ${callHint("withInstructions")}`);
  assert.equal(registry.snapshot().extension("mcp:withoutInstructions")?.namespace?.description, `MCP server withoutInstructions · ${callHint("withoutInstructions")}`);

  // AC-3：模型在 codemode 段里看到的是 instructions 首行，不再是 `MCP server <name>`。
  const section = codemodeSection({ tools: [], namespaces: declaredNamespaces(registry) }, 0);
  assert.match(section, /^- mcp__withInstructions: 抖音电商自动化接口（百应 BY_ \/ 千川 QC_ \/ 创作者中心 DY_）。 · api\("mcp__withInstructions"\).*$/m);
  assert.doesNotMatch(section, /mcp__withInstructions: MCP server withInstructions/);
  assert.match(section, /^- mcp__withoutInstructions: MCP server withoutInstructions · api\("mcp__withoutInstructions"\).*$/m);

  // AC-5：/api/mcp/status（statusCatalog）能查到「模型实际看到什么」。
  const catalog = await bridge.statusCatalog();
  assert.equal(catalog.find((entry) => entry.server === "withInstructions").namespaceDescription,
    `抖音电商自动化接口（百应 BY_ / 千川 QC_ / 创作者中心 DY_）。 · ${callHint("withInstructions")}`);
  assert.equal(catalog.find((entry) => entry.server === "withoutInstructions").namespaceDescription,
    `MCP server withoutInstructions · ${callHint("withoutInstructions")}`);
  await bridge.close();
});

test("namespace 描述：instructions 以标题行（以冒号结尾）开头时跳过标题行", async () => {
  await writeMcpConfig({
    heading: { command: "node", args: [serverPath], env: { MCP_INSTRUCTIONS: "Usage rules:\nCall echo first.\nMore detail." } },
    blank: { command: "node", args: [serverPath], env: { MCP_INSTRUCTIONS: "   \n  " } },
  });
  const registry = createRegistry();
  const bridge = new McpDurableBridge(registry);
  await bridge.reload();

  const heading = registry.snapshot().extension("mcp:heading")?.namespace?.description;
  assert.equal(heading, `Call echo first. · ${callHint("heading")}`);
  assert.equal(registry.snapshot().extension("mcp:blank")?.namespace?.description, `MCP server blank · ${callHint("blank")}`);
  await bridge.close();
});

test("namespace 描述：pending namespace 文案不变，statusCatalog 回显 pending 文案", async () => {
  await writeMcpConfig({
    bad: { command: "definitely-not-a-real-binary-xyz" },
    off: { command: "node", args: [serverPath], enabled: false },
  });
  const registry = createRegistry();
  const bridge = new McpDurableBridge(registry);
  await bridge.reload();

  const pending = registry.snapshot().extension("mcp:namespaces")?.namespaces ?? [];
  const bad = pending.find((ns) => ns.name === "mcp__bad");
  assert.equal(bad?.description, "MCP server bad（连接中或暂时不可达；工具就绪后自动可用）");

  assert.equal(pending.length, 1, "已停用的 server 不声明 pending namespace");

  const catalog = await bridge.statusCatalog();
  assert.equal(catalog.find((entry) => entry.server === "bad").namespaceDescription,
    "MCP server bad（连接中或暂时不可达；工具就绪后自动可用）");
  // 停用的 server 没有 namespace，status 里仍给出它会显示的那行文案。
  assert.equal(catalog.find((entry) => entry.server === "off").namespaceDescription,
    "MCP server off（连接中或暂时不可达；工具就绪后自动可用）");
  await bridge.close();
});

test("namespace 描述：重连后 instructions 变化时描述跟着刷新", async () => {
  await writeMcpConfig({
    douyin: { command: "node", args: [serverPath], env: { MCP_INSTRUCTIONS: DOUYIN_INSTRUCTIONS } },
  });
  const registry = createRegistry();
  const bridge = new McpDurableBridge(registry);
  await bridge.reload();
  assert.equal(registry.snapshot().extension("mcp:douyin")?.namespace?.description,
    `抖音电商自动化接口（百应 BY_ / 千川 QC_ / 创作者中心 DY_）。 · ${callHint("douyin")}`);

  // 新连接没有 instructions：正式 namespace 描述回退，statusCatalog 同步。
  await writeMcpConfig({ douyin: { command: "node", args: [serverPath] } });
  await bridge.rebuildServer("douyin");
  assert.equal(registry.snapshot().extension("mcp:douyin")?.namespace?.description, `MCP server douyin · ${callHint("douyin")}`);
  assert.equal((await bridge.statusCatalog())[0].namespaceDescription, `MCP server douyin · ${callHint("douyin")}`);
  await bridge.close();
});

// ---- 票 #468：codemode 的 system prompt 在 MCP namespace 行下补一行调用示例 ----

test("codemode namespace 行下带调用示例（AC-1）", async () => {
  await writeMcpConfig({
    good: { command: "node", args: [serverPath] },
    withInstructions: { command: "node", args: [serverPath], env: { MCP_INSTRUCTIONS: "抖音电商自动化接口。" } },
  });
  const registry = createRegistry();
  const bridge = new McpDurableBridge(registry);
  await bridge.reload();

  // 默认 exposure 仍是 codemode（AC-2）：不写 exposure 也带示例。
  const description = registry.snapshot().extension("mcp:good")?.namespace?.description ?? "";
  assert.ok(description.startsWith("MCP server good · "), "摘要行保持 #465 回退 MCP server <name>，示例行是追加");
  assert.match(description, /api\("mcp__good"\)/, "示例第一步：api(\"mcp__<server>\") 查签名");
  assert.match(description, /tools\.mcp__good\.<toolName>\(\{\.\.\.\}\)/, "示例第二步：tools.mcp__<server>.<toolName>({...}) 调用");
  assert.doesNotMatch(description, /douyin|抖音/, "必须是占位符形式，不能把某个 server 写死");

  // 与 #465 叠加语义：有 instructions 时摘要取 instructions 首行，示例行仍追加在后。
  assert.equal(
    registry.snapshot().extension("mcp:withInstructions")?.namespace?.description,
    "抖音电商自动化接口。 · api(\"mcp__withInstructions\") shows its tool signatures; call tools.mcp__withInstructions.<toolName>({...})",
  );

  // 模型实际在 system prompt 里看到的行（codemode 段）同样含示例。
  const section = codemodeSection({ tools: [], namespaces: declaredNamespaces(registry) }, 0);
  assert.match(section, /^- mcp__good: MCP server good · api\("mcp__good"\).*tools\.mcp__good\.<toolName>\(\{\.\.\.\}\).*$/m);
  await bridge.close();
});

test("非 codemode 的 server 不吃示例行（AC-3）", async () => {
  await writeMcpConfig({
    directOne: { command: "node", args: [serverPath], exposure: "direct" },
    deferredOne: { command: "node", args: [serverPath], exposure: "deferred" },
    hiddenOne: { command: "node", args: [serverPath], exposure: "hidden" },
    deferredCodemode: { command: "node", args: [serverPath], exposure: "codemode-deferred" },
  });
  const registry = createRegistry();
  const bridge = new McpDurableBridge(registry);
  await bridge.reload();

  const snapshot = registry.snapshot();
  for (const name of ["directOne", "deferredOne", "hiddenOne"]) {
    const description = snapshot.extension(`mcp:${name}`)?.namespace?.description ?? "";
    assert.equal(description, `MCP server ${name}`, `${name} 的 namespace 行不带示例`);
  }
  // codemode-deferred 的工具按 codemode 暴露，namespace 行带示例。
  assert.match(snapshot.extension("mcp:deferredCodemode")?.namespace?.description ?? "", /api\("mcp__deferredCodemode"\)/);
  await bridge.close();
});

test("默认 exposure 仍 codemode；toolExposure 既有行为不变（AC-2 / AC-4）", async () => {
  const { validatePublicMcpConfig } = await import("../src/mcp-bridge.mjs");
  const { mcpToolEntry } = await import("../src/tool-catalog.mjs");
  assert.equal(validatePublicMcpConfig("demo", { command: "node" }).exposure, "codemode");

  await writeMcpConfig({ demo: { command: "node", args: [serverPath], toolExposure: { echo: "direct" } } });
  const registry = createRegistry();
  const bridge = new McpDurableBridge(registry);
  await bridge.reload();

  const [entry] = await bridge.statusCatalog();
  // #466 叠加：statusCatalog 的工具条目附带生效的 outputLimits（未配 → null）。
  assert.deepEqual(entry.tools, [{ name: "mcp__demo__echo", label: "echo", exposure: "direct", outputLimits: null }]);
  assert.equal(mcpToolEntry("demo", registry.snapshot().extension("mcp:demo").tools[0]).exposure, "direct");
  // toolExposure 覆盖不影响 namespace 行（命名空间级示例只看 server 级 exposure）。
  assert.match(registry.snapshot().extension("mcp:demo").namespace.description, /api\("mcp__demo"\)/);
  await bridge.close();
});

// ── 票 #553：默认 timeout 调大到 120s + 超时错误文案带可操作指引 ────────────
// AC-1（默认值三处一致：工具调用 timeoutMs / 客户端 requestTimeoutMs / test()）、
// AC-2（超时错误说明是 pi-box 客户端超时并给出调大指引）、AC-4（默认生效 / config 覆盖 / 文案）。

// execute 里的 applyMcpOutputLimit 会读配置文档：用票 #528 的测试引导绑一个内存 Session。
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
bindTestConfigDocs();

/** 假 MCP 客户端：记录构造参数与 callTool 参数；listTools 只回一个 echo。 */
function fakeClientFactory(record) {
  return () => ({
    async connect() {},
    async listTools() {
      return [{ name: "echo", description: "Echo back", inputSchema: { type: "object", properties: {} } }];
    },
    async callTool(name, args, callOpts) {
      record.callOpts = callOpts;
      if (record.timeoutError) throw record.timeoutError;
      return { content: [{ type: "text", text: "ok" }] };
    },
    async close() {},
  });
}

test("#553 AC-1/AC-4：默认 timeout 120s 生效，config.timeout 覆盖默认", async () => {
  const { DEFAULT_MCP_TIMEOUT_SECONDS, createDurableMcpTools, validatePublicMcpConfig } = await import("../src/mcp-bridge.mjs");
  assert.equal(DEFAULT_MCP_TIMEOUT_SECONDS, 120);

  // 工具调用路径：defineTool 的 execute 把默认值换算成 timeoutMs 传给 callTool。
  for (const [timeout, expectedMs] of [[undefined, 120_000], [240, 240_000]]) {
    const record = {};
    const client = fakeClientFactory(record)();
    const config = validatePublicMcpConfig("demo", { url: "https://example.test/mcp", ...(timeout === undefined ? {} : { timeout }) });
    const tools = createDurableMcpTools("demo", config, client, [
      { name: "echo", description: "Echo back", inputSchema: { type: "object", properties: {} } },
    ]);
    await tools[0].execute({}, { output() {} });
    assert.equal(record.callOpts.timeoutMs, expectedMs, `timeout=${timeout} 时 timeoutMs 应为 ${expectedMs}`);
  }

  // 客户端连接路径（connectServer）与 test() 路径：requestTimeoutMs 同口径。
  for (const [timeout, expectedMs] of [[undefined, 120_000], [240, 240_000]]) {
    let built = null;
    const record = {};
    const createClient = (opts) => { built = opts; return fakeClientFactory(record)(); };
    await writeMcpConfig({ demo: { url: "https://example.test/mcp", ...(timeout === undefined ? {} : { timeout }) } });
    const bridge = new McpDurableBridge(createRegistry(), {
      createClient,
      transportFor: () => ({ close: async () => {} }),
    });
    await bridge.reload();
    assert.equal(built.requestTimeoutMs, expectedMs, `connectServer timeout=${timeout} 时应为 ${expectedMs}`);
    built = null;
    const catalog = await bridge.statusCatalog();
    assert.equal(catalog[0].connected, true);
    // test() 走同一 createClient 工厂（不真连远程）。
    const tested = await bridge.test("demo");
    assert.equal(built.requestTimeoutMs, expectedMs, `test() timeout=${timeout} 时应为 ${expectedMs}`);
    assert.deepEqual(tested.map((tool) => tool.name), ["echo"]);
    await bridge.close();
  }
});

test("#553 AC-2：超时错误文案说明是 pi-box 客户端超时并给出调大指引", async () => {
  const { McpTimeoutError } = await import("@earendil-works/pi-mcp");
  const { DEFAULT_MCP_TIMEOUT_SECONDS, createDurableMcpTools, describeMcpError, translateMcpTimeoutError, validatePublicMcpConfig } = await import("../src/mcp-bridge.mjs");

  // 工具调用路径：抛给模型的错误带指引（保留上游的毫秒数）。
  const record = { timeoutError: new McpTimeoutError(DEFAULT_MCP_TIMEOUT_SECONDS * 1000) };
  const client = fakeClientFactory(record)();
  const config = validatePublicMcpConfig("demo", { url: "https://example.test/mcp" });
  const tools = createDurableMcpTools("demo", config, client, [
    { name: "echo", description: "Echo back", inputSchema: { type: "object", properties: {} } },
  ]);
  await assert.rejects(
    () => tools[0].execute({}, { output() {} }),
    (error) => {
      assert.match(error.message, /timed out after 120000ms/);
      assert.match(error.message, /client-side timeout/);
      assert.match(error.message, /raise the timeout/);
      assert.match(error.message, /unit: seconds/);
      return true;
    },
  );

  // 连接/测试路径：describeMcpError 同样翻译（状态目录与前端展示的原话）。
  const described = describeMcpError(new McpTimeoutError(60_000), null);
  assert.match(described, /client-side timeout/);
  assert.match(described, /raise the timeout/);

  // 非超时错误原样返回（不误伤其它错误）。
  const other = new Error("connection refused");
  assert.equal(translateMcpTimeoutError(other), other);
});
