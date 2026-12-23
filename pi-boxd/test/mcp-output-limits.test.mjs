// MCP outputLimits 配置（票 #466）：配置校验透传、per-tool 覆盖 server 级、未配置不吃自定义上限、
// 状态目录可见、配大后大输出不被截。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

// 与其它 MCP 测试同一套隔离：在 import src/* 之前把 PI_BOX_*/PORT 指向临时目录。
const root = createIsolatedTestEnv("pi-boxd-mcp-output-limits-");
process.env.HOME = join(root, "home");
await mkdir(process.env.HOME, { recursive: true });

const mcpPath = process.env.PI_BOX_MCP_CONFIG;
const writeMcpConfig = async (mcpServers) => {
  await writeFile(mcpPath, JSON.stringify({ mcpServers }, null, 2), "utf-8");
};

const { initProvider } = await import("../src/model.mjs");
await initProvider();
const { createRegistry } = await import("@earendil-works/pi-durable");
const {
  McpDurableBridge,
  validatePublicMcpConfig,
  validateOutputLimits,
  outputLimitsFor,
} = await import("../src/mcp-bridge.mjs");

/** 最小 MCP stdio server：echo（小输出）+ big（≈80KB JSON，模拟 BY_list_products 场景）。 */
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
        { name: "big", description: "Big JSON payload", inputSchema: { type: "object", properties: {} } },
      ] } });
    } else if (msg.method === "tools/call") {
      const name = msg.params?.name;
      if (name === "big") {
        // ≈80KB：超过 pi-durable 默认 50KB 上限，配大 maxBytes 后应完整返回。
        const items = Array.from({ length: 200 }, (_, i) => ({
          id: i, name: "product-" + i, description: "x".repeat(300), price: 1234.5,
        }));
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ products: items }) }] } });
      } else if (name === "echo") {
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } });
      } else {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not implemented" } });
      }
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

test("AC-1：validatePublicMcpConfig 校验并透传 outputLimits / toolOutputLimits", () => {
  const config = validatePublicMcpConfig("demo", {
    command: "node",
    outputLimits: { maxBytes: 200000, maxLines: 5000, retain: "tail" },
    toolOutputLimits: {
      big: { maxBytes: 300000 },
      "BY_*": { maxLines: 9000 },
    },
  });
  assert.deepEqual(config.outputLimits, { maxBytes: 200000, maxLines: 5000, retain: "tail" });
  assert.deepEqual(config.toolOutputLimits, { big: { maxBytes: 300000 }, "BY_*": { maxLines: 9000 } });
  // 未配置时不透传这两个字段（AC-4：行为与现在完全一致）。
  const bare = validatePublicMcpConfig("demo", { command: "node" });
  assert.equal(bare.outputLimits, undefined);
  assert.equal(bare.toolOutputLimits, undefined);
  // validateOutputLimits 单独可用，且只保留识别字段。
  assert.deepEqual(validateOutputLimits({ maxBytes: 1, retain: "head" }, `"x"`), { maxBytes: 1, retain: "head" });
});

test("AC-1：outputLimits 非法值报错（口径：报错而非静默忽略）", () => {
  const bad = [
    { maxBytes: -1 },                 // 非正数
    { maxBytes: 1.5 },                // 非整数
    { maxBytes: "200000" },           // 类型错
    { maxLines: 0 },                  // 零
    { retain: "middle" },             // 非法 retain
    { maxBites: 100 },                // 未知字段（防手滑静默失效）
  ];
  for (const limits of bad) {
    assert.throws(() => validateOutputLimits(limits, `"demo"`), /outputLimits/,
      `应报错：${JSON.stringify(limits)}`);
    assert.throws(() => validatePublicMcpConfig("demo", { command: "node", outputLimits: limits }),
      /outputLimits/);
  }
  // 非对象整体报错；toolOutputLimits 的每个值同样校验。
  assert.throws(() => validatePublicMcpConfig("demo", { command: "node", outputLimits: 100 }), /outputLimits/);
  assert.throws(() => validatePublicMcpConfig("demo", { command: "node", toolOutputLimits: { big: { retain: "nope" } } }),
    /outputLimits/);
});

test("AC-2：outputLimitsFor —— per-tool 覆盖 server 级、逐字段合并、模式匹配", () => {
  const config = {
    outputLimits: { maxBytes: 200000, maxLines: 5000 },
    toolOutputLimits: {
      big: { maxBytes: 300000 },          // 精确名：覆盖 server 级的 maxBytes，maxLines 仍继承
      "BY_*": { retain: "tail" },         // * 模式
    },
  };
  assert.deepEqual(outputLimitsFor(config, "big"), { maxBytes: 300000, maxLines: 5000 });
  assert.deepEqual(outputLimitsFor(config, "BY_list_products"), { maxBytes: 200000, maxLines: 5000, retain: "tail" });
  assert.deepEqual(outputLimitsFor(config, "echo"), { maxBytes: 200000, maxLines: 5000 });
  // 都没配 → undefined（不传 defineTool = pi-durable 默认）。
  assert.equal(outputLimitsFor({ command: "node" }, "echo"), undefined);
  // 只有 per-tool 配了也生效。
  assert.deepEqual(outputLimitsFor({ toolOutputLimits: { big: { maxBytes: 1 } } }, "big"), { maxBytes: 1 });
});

test("AC-2/AC-4：durableTool 仅在配置了 limits 时附着 outputLimits", async () => {
  await writeMcpConfig({
    plain: { command: "node", args: [serverPath] },
    tuned: { command: "node", args: [serverPath], outputLimits: { maxBytes: 200000 } },
  });
  const bridge = new McpDurableBridge(createRegistry());
  await bridge.reload();

  const plainExt = bridge.registry.snapshot().extension("mcp:plain");
  const tunedExt = bridge.registry.snapshot().extension("mcp:tuned");
  const plainBig = plainExt.tools.find((tool) => tool.name === "mcp__plain__big");
  const tunedBig = tunedExt.tools.find((tool) => tool.name === "mcp__tuned__big");
  assert.equal(plainBig.outputLimits, undefined, "未配置 → 不传（吃 pi-durable 默认，行为不变）");
  assert.deepEqual(tunedBig.outputLimits, { maxBytes: 200000 });
  await bridge.close();
});

test("AC-5：statusCatalog 返回生效的 outputLimits（server 级 + per-tool）", async () => {
  await writeMcpConfig({
    tuned: {
      command: "node",
      args: [serverPath],
      outputLimits: { maxBytes: 200000 },
      toolOutputLimits: { big: { maxLines: 9000 } },
    },
    plain: { command: "node", args: [serverPath] },
  });
  const bridge = new McpDurableBridge(createRegistry());
  await bridge.reload();

  const catalog = await bridge.statusCatalog();
  const tuned = catalog.find((entry) => entry.server === "tuned");
  assert.deepEqual(tuned.outputLimits, { maxBytes: 200000 });
  const tunedBig = tuned.tools.find((tool) => tool.name === "mcp__tuned__big");
  assert.deepEqual(tunedBig.outputLimits, { maxBytes: 200000, maxLines: 9000 }, "per-tool 生效值 = 逐字段合并结果");

  const plain = catalog.find((entry) => entry.server === "plain");
  assert.equal(plain.outputLimits, null);
  assert.equal(plain.tools.find((tool) => tool.name === "mcp__plain__big").outputLimits, null);
  await bridge.close();
});

test("AC-3：配大 maxBytes 后 ≈80KB 输出完整返回、JSON 可 parse", async () => {
  const DEFAULT_MAX_BYTES = 50 * 1024;   // pi-durable 默认上限（对照用）。
  await writeMcpConfig({
    demo: { command: "node", args: [serverPath], outputLimits: { maxBytes: 200000 } },
  });
  const bridge = new McpDurableBridge(createRegistry());
  await bridge.reload();

  const ext = bridge.registry.snapshot().extension("mcp:demo");
  const big = ext.tools.find((tool) => tool.name === "mcp__demo__big");
  assert.deepEqual(big.outputLimits, { maxBytes: 200000 }, "pi-durable harness 按 tool.outputLimits 截断，字段必须附着");

  const result = await big.execute({}, { output() {} });
  const text = result.output.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n");
  const bytes = Buffer.byteLength(text, "utf-8");
  assert.ok(bytes > DEFAULT_MAX_BYTES, `对照前提：输出必须超过默认 ${DEFAULT_MAX_BYTES} 字节，实际 ${bytes}`);
  assert.ok(bytes <= big.outputLimits.maxBytes, "输出不得超过配置的 maxBytes（否则会被截）");
  // 与票 #467 兜底共存：工具显式配了 maxBytes → 兜底阈值抬高到配置值，不触发落盘提示。
  assert.ok(!text.startsWith("[MCP 输出超限]"), "配大后不应触发 #467 全局兜底提示");
  assert.equal(result.details.fullOutputPath, undefined, "配大后不应写兜底文件");
  const parsed = JSON.parse(text);   // 截断的 JSON 必失败；能 parse = 完整。
  assert.equal(parsed.products.length, 200);

  // 未配置的对照：limits 不附着 → harness 吃默认 50KB，上面的输出必被截（AC-4 的反面证据）。
  await writeMcpConfig({ demo: { command: "node", args: [serverPath] } });
  await bridge.reload();
  const plainBig = bridge.registry.snapshot().extension("mcp:demo").tools.find((tool) => tool.name === "mcp__demo__big");
  assert.equal(plainBig.outputLimits, undefined);
  assert.ok(bytes > DEFAULT_MAX_BYTES, "同一输出在默认上限下会被截断 —— 配大后才完整");
  await bridge.close();
});

test("共存：配小 maxBytes 后超限输出落盘而非被 pi-durable 静默截断（#467 兜底仍生效）", async () => {
  await writeMcpConfig({
    demo: { command: "node", args: [serverPath], outputLimits: { maxBytes: 1000 } },
  });
  const bridge = new McpDurableBridge(createRegistry());
  await bridge.reload();

  const big = bridge.registry.snapshot().extension("mcp:demo").tools.find((tool) => tool.name === "mcp__demo__big");
  const result = await big.execute({}, { output() {} });
  const text = result.output[0]?.text ?? "";
  assert.ok(text.startsWith("[MCP 输出超限]"), "超过工具自己的 maxBytes 必须触发兜底提示，而不是交给 pi-durable 截成半截 JSON");
  assert.ok(result.details.fullOutputPath, "完整输出应写入兜底文件");
  // 兜底文件里是完整可 parse 的 JSON（不是半截）。
  const { readFile } = await import("node:fs/promises");
  const full = await readFile(result.details.fullOutputPath, "utf-8");
  assert.equal(JSON.parse(full).products.length, 200);
  await bridge.close();
});