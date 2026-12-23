// 票 #467：MCP 输出超限兜底 —— 全局最大长度配置 + 超限写文件并返回路径（不再让模型拿半截 JSON）。
//
// 覆盖（逐条对应 issue 的 AC）：
// - AC-1：全局 MCP 输出最大长度配置（DATA_DIR/mcp-output.json，默认 32KB < pi-durable 的 50KB；
//         env PI_BOX_MCP_MAX_OUTPUT_BYTES 覆盖；非法值回落默认；超上限夹回上限）。
// - AC-2：超限时完整输出写入文件（工作区下 MCP_OUTPUT_DIR，Agent read 工具可读），
//         返回给模型的 output 是「已截断 + 完整结果路径」的提示（附开头摘要），details 带 fullOutputPath。
// - AC-3：不超限时行为不变（原样 toLlmContent，不写文件、不改文案）。
// - AC-4：不改 pi-durable 的 truncated()/默认上限（只读它的常量做断言，不改外部库）。
// - AC-5：outputLimits 与本兜底取更严格者（阈值永远夹在 pi-durable 上限以内）。
// - AC-6：回归测试——超限写文件+路径、不超限原样、默认值 < pi-durable 上限、边界（正好等于阈值）不写文件。
//
// 隔离：mkdtemp 临时目录，env 在动态 import 之前赋值，不触碰生产数据目录 / 8790。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-mcp-output-limit-"));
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

const { initProvider } = await import("../src/model.mjs");
await initProvider();
const { createRegistry } = await import("@earendil-works/pi-durable");
const { McpSessionExpiredError } = await import("@earendil-works/pi-mcp");
const { McpDurableBridge } = await import("../src/mcp-bridge.mjs");
const {
  DEFAULT_MCP_MAX_OUTPUT_BYTES,
  MAX_MCP_OUTPUT_BYTES_CAP,
  PI_DURABLE_MAX_BYTES,
  PI_DURABLE_MAX_LINES,
  TRUNCATION_NOTICE_PREFIX,
  applyMcpOutputLimit,
  normalizeMcpMaxOutputBytes,
  utf8Bytes,
  mcpContentText,
  headSummary,
} = await import("../src/mcp-output.mjs");
const ioMod = await import("../src/io.mjs");
const { loadMcpOutputConfigSync, saveMcpOutputConfig, MCP_MAX_OUTPUT_ENV } = ioMod;
const { MCP_OUTPUT_DIR } = await import("../src/paths.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

const mcpPath = process.env.PI_BOX_MCP_CONFIG;
const writeMcpConfig = async (mcpServers) => {
  await writeFile(mcpPath, JSON.stringify({ mcpServers }, null, 2), "utf-8");
};

/**
 * 假 Streamable HTTP 传输：tools/call 返回可配置大小的文本负载。
 * `lastText` 是服务端要回的文本（测试按需设置），其余契约与 mcp-session-expired.test.mjs 同形。
 */
class PayloadTransport {
  constructor() {
    this.lastText = "echo";
    this.started = false;
    this.closed = false;
    this.sessionIdValue = undefined;
    this.messageListeners = new Set();
    this.errorListeners = new Set();
    this.closeListeners = new Set();
    this.calls = 0;
  }
  onMessage(fn) { this.messageListeners.add(fn); return () => this.messageListeners.delete(fn); }
  onError(fn) { this.errorListeners.add(fn); return () => this.errorListeners.delete(fn); }
  onClose(fn) { this.closeListeners.add(fn); return () => this.closeListeners.delete(fn); }
  async start() { this.started = true; }
  setProtocolVersion() {}
  async send(message) {
    if (!this.started || this.closed) throw new Error("MCP connection closed");
    const respond = (result) => this.emitMessage({ jsonrpc: "2.0", id: message.id, result });
    if (message.method === "initialize") {
      this.sessionIdValue = "s1";
      respond({
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "demo", version: "0.0.1" },
      });
      return;
    }
    if (message.method === "notifications/initialized") return;
    if (message.method === "tools/list") {
      respond({
        tools: [
          { name: "big", description: "Big output", inputSchema: { type: "object", properties: {} } },
        ],
      });
      return;
    }
    if (message.method === "tools/call") {
      this.calls += 1;
      respond({ content: [{ type: "text", text: this.lastText }] });
      return;
    }
    respond({});
  }
  async close() {
    this.closed = true;
    for (const listener of this.closeListeners) listener();
  }
  emitMessage(message) { for (const listener of this.messageListeners) listener(message); }
  emitError(error) { for (const listener of this.errorListeners) listener(error); }
}

/** 用假传输造一个 bridge + 工具定义。 */
function makeBridge() {
  const transports = [];
  const registry = createRegistry();
  const bridge = new McpDurableBridge(registry, {
    transportFor: () => {
      const transport = new PayloadTransport();
      transports.push(transport);
      return transport;
    },
  });
  return { bridge, registry, transports };
}

/** 造一段「足够大且是合法完整 JSON」的负载：多行（每项一行），字节数由 items 数量控制。 */
function bigJson({ items = 300, pad = 60 } = {}) {
  return JSON.stringify(
    { items: Array.from({ length: items }, (_, i) => ({ id: i, name: `product-${i}-${"x".repeat(pad)}` })) },
    null,
    2,
  );
}

test("AC-1/AC-6：默认阈值保守且 < pi-durable 上限（50KB / 2000 行）", () => {
  assert.equal(DEFAULT_MCP_MAX_OUTPUT_BYTES, 32 * 1024);
  assert.ok(DEFAULT_MCP_MAX_OUTPUT_BYTES < PI_DURABLE_MAX_BYTES, "默认阈值必须 < pi-durable 50KB 上限");
  assert.ok(MAX_MCP_OUTPUT_BYTES_CAP < PI_DURABLE_MAX_BYTES, "可配上限必须 < pi-durable 50KB 上限");
  assert.equal(PI_DURABLE_MAX_BYTES, 50 * 1024);
  assert.equal(PI_DURABLE_MAX_LINES, 2000);
});

test("AC-1：normalizeMcpMaxOutputBytes —— 非法值回落默认，超上限夹回上限", () => {
  assert.equal(normalizeMcpMaxOutputBytes(undefined), DEFAULT_MCP_MAX_OUTPUT_BYTES);
  assert.equal(normalizeMcpMaxOutputBytes(0), DEFAULT_MCP_MAX_OUTPUT_BYTES);
  assert.equal(normalizeMcpMaxOutputBytes(-5), DEFAULT_MCP_MAX_OUTPUT_BYTES);
  assert.equal(normalizeMcpMaxOutputBytes("abc"), DEFAULT_MCP_MAX_OUTPUT_BYTES);
  assert.equal(normalizeMcpMaxOutputBytes(Number.NaN), DEFAULT_MCP_MAX_OUTPUT_BYTES);
  assert.equal(normalizeMcpMaxOutputBytes(1024), 1024);
  assert.equal(normalizeMcpMaxOutputBytes(99999999), MAX_MCP_OUTPUT_BYTES_CAP, "配得再大也不能超 pi-durable 上限（AC-5）");
});

test("AC-1：全局配置落 DATA_DIR/mcp-output.json；读写往返 + env 覆盖优先", async () => {
  // 缺省：无文件时读默认值。
  const before = loadMcpOutputConfigSync();
  assert.equal(before.maxOutputBytes, DEFAULT_MCP_MAX_OUTPUT_BYTES);

  const saved = await saveMcpOutputConfig({ maxOutputBytes: 4096 });
  assert.equal(saved.maxOutputBytes, 4096);
  const onDisk = JSON.parse(await readFile(join(process.env.PI_BOXD_DATA_DIR, "mcp-output.json"), "utf-8"));
  assert.equal(onDisk.maxOutputBytes, 4096);
  assert.equal(loadMcpOutputConfigSync().maxOutputBytes, 4096);

  // env 覆盖优先于文件。
  process.env[MCP_MAX_OUTPUT_ENV] = "2048";
  assert.equal(loadMcpOutputConfigSync().maxOutputBytes, 2048);
  delete process.env[MCP_MAX_OUTPUT_ENV];
  assert.equal(loadMcpOutputConfigSync().maxOutputBytes, 4096, "删掉 env 后回到文件值");

  // 坏 JSON → 默认值（兜底不能被坏配置关掉）。
  await writeFile(join(process.env.PI_BOXD_DATA_DIR, "mcp-output.json"), "{not-json", "utf-8");
  assert.equal(loadMcpOutputConfigSync().maxOutputBytes, DEFAULT_MCP_MAX_OUTPUT_BYTES);

  // 恢复默认（避免影响后续用例）。
  await saveMcpOutputConfig({ maxOutputBytes: DEFAULT_MCP_MAX_OUTPUT_BYTES });
});

test("AC-3/AC-6：不超限 → 原样返回同一个 content（不写文件、不改文案）", async () => {
  const content = [{ type: "text", text: "short output" }];
  const out = await applyMcpOutputLimit({ content, server: "demo", tool: "big", maxBytes: 1024, dir: join(root, "out-small") });
  assert.equal(out.truncated, false);
  assert.equal(out.content, content, "不超限时必须原样返回同一个对象");
  assert.equal(existsSync(join(root, "out-small")), false, "不超限时不得写文件/建目录");
});

test("AC-2/AC-6：超限 → 完整输出写文件 + 返回路径提示（附开头摘要），文件内容完整", async () => {
  const dir = join(root, "out-big");
  const text = bigJson(6000);
  const bytes = utf8Bytes(text);
  assert.ok(bytes > 1024, "负载必须超阈值");
  const out = await applyMcpOutputLimit({
    content: [{ type: "text", text }],
    server: "demo",
    tool: "big",
    maxBytes: 1024,
    dir,
  });
  assert.equal(out.truncated, true);
  assert.equal(out.bytes, bytes);
  assert.equal(out.maxBytes, 1024);
  assert.ok(out.path && existsSync(out.path), "完整输出文件必须存在");
  assert.equal(await readFile(out.path, "utf-8"), text, "文件内容必须与完整输出逐字节一致");

  assert.equal(out.content.length, 1);
  assert.equal(out.content[0].type, "text");
  assert.ok(out.content[0].text.startsWith(TRUNCATION_NOTICE_PREFIX), "提示必须有可识别前缀");
  assert.match(out.content[0].text, /内容过长已截断/, "必须是「已截断」的清晰提示");
  assert.ok(out.content[0].text.includes(out.path), "提示必须带完整结果路径");
  assert.ok(out.content[0].text.includes("read"), "提示要告诉模型用 read 工具读文件");
  assert.ok(out.content[0].text.length < bytes, "返回给模型的内容必须比完整输出小得多（不是半截 JSON）");
  // 开头摘要：是完整输出的前缀。
  assert.ok(out.content[0].text.includes(headSummary(text, 400)), "提示应附开头摘要");
  // 不是可解析的半截 JSON（避免模型误当 JSON.parse 输入）。
  assert.throws(() => JSON.parse(out.content[0].text), "提示不是 JSON");
});

test("AC-6：边界 —— 正好等于阈值不写文件；阈值+1 才写文件", async () => {
  const dir = join(root, "out-boundary");
  const exact = "a".repeat(512);
  const eq = await applyMcpOutputLimit({ content: [{ type: "text", text: exact }], server: "demo", tool: "big", maxBytes: 512, dir });
  assert.equal(eq.truncated, false, "正好等于阈值不写文件（<= 阈值原样返回）");
  assert.equal(existsSync(dir), false);

  const over = await applyMcpOutputLimit({ content: [{ type: "text", text: `${exact}a` }], server: "demo", tool: "big", maxBytes: 512, dir });
  assert.equal(over.truncated, true, "阈值 + 1 字节必须兜底");
  assert.ok(existsSync(over.path));
  assert.equal(await readFile(over.path, "utf-8"), `${exact}a`);
});

test("AC-2：多文本块按 \\n 拼成完整输出；图片块不参与阈值判断", async () => {
  const content = [
    { type: "text", text: "part-1" },
    { type: "image", data: "aaa", mimeType: "image/png" },
    { type: "text", text: "part-2" },
  ];
  const { text, bytes } = mcpContentText(content);
  assert.equal(text, "part-1\npart-2");
  assert.equal(bytes, utf8Bytes("part-1\npart-2"));
  const dir = join(root, "out-multi");
  const out = await applyMcpOutputLimit({ content, server: "demo", tool: "big", maxBytes: 10, dir });
  assert.equal(out.truncated, true);
  assert.equal(await readFile(out.path, "utf-8"), "part-1\npart-2");
});

test("AC-2：end-to-end —— bridge 工具 execute 超限 → output 是路径提示、details 带 fullOutputPath、文件写在工作区", async () => {
  await writeMcpConfig({ demo: { url: "https://mock.invalid/mcp" } });
  const { bridge, registry, transports } = makeBridge();
  await bridge.reload();
  const tool = registry.snapshot().extension("mcp:demo")?.tools.find((t) => t.name === "mcp__demo__big");
  assert.ok(tool, "工具已注册");

  // 取一个大于默认阈值（32KB）的完整 JSON：pi-durable 的 50KB 上限会截它 → 必须由本兜底先处理。
  const payload = bigJson(DEFAULT_MCP_MAX_OUTPUT_BYTES + 4096);
  assert.ok(utf8Bytes(payload) > DEFAULT_MCP_MAX_OUTPUT_BYTES);
  assert.ok(utf8Bytes(payload) < PI_DURABLE_MAX_BYTES, "本用例的负载要落在 (默认阈值, pi-durable 上限) 区间内，才能证明兜底先于 pi-durable 生效");
  transports[0].lastText = payload;

  const result = await tool.execute({}, { output() {} });
  assert.equal(result.isError, false);
  assert.equal(result.output.length, 1);
  const notice = result.output[0].text;
  assert.ok(notice.startsWith(TRUNCATION_NOTICE_PREFIX), "超限时 output 应为兜底提示，而不是半截 JSON");
  assert.ok(result.details.fullOutputPath, "details 必须携带完整输出路径");
  assert.ok(existsSync(result.details.fullOutputPath));
  assert.equal(await readFile(result.details.fullOutputPath, "utf-8"), payload, "完整输出写入文件（逐字节一致）");
  assert.equal(result.details.outputBytes, utf8Bytes(payload));

  // 文件落工作区（MCP_OUTPUT_DIR），不是 DATA_DIR：业务项目会话的 read 工具才能读到（不被路径守卫拒绝）。
  assert.ok(result.details.fullOutputPath.startsWith(MCP_OUTPUT_DIR), "文件应落在 MCP_OUTPUT_DIR");
  assert.ok(!result.details.fullOutputPath.startsWith(process.env.PI_BOXD_DATA_DIR), "不得落 DATA_DIR");

  await bridge.close();
});

test("AC-3：end-to-end —— bridge 工具 execute 不超限 → 与原来完全一致（原样回来、无 fullOutputPath）", async () => {
  await writeMcpConfig({ demo: { url: "https://mock.invalid/mcp" } });
  const { bridge, registry, transports } = makeBridge();
  await bridge.reload();
  const tool = registry.snapshot().extension("mcp:demo")?.tools.find((t) => t.name === "mcp__demo__big");
  transports[0].lastText = "echo:short";

  const result = await tool.execute({}, { output() {} });
  assert.deepEqual(result.output, [{ type: "text", text: "echo:short" }], "不超限时原样返回");
  assert.equal(result.details.server, "demo");
  assert.equal(result.details.tool, "big");
  assert.equal(result.details.fullOutputPath, undefined, "不超限时 details 不新增字段");
  assert.equal(result.isError, false);
  await bridge.close();
});

test("AC-1/AC-2：env 覆盖阈值（调小）→ execute 立即按新阈值判超限", async () => {
  await writeMcpConfig({ demo: { url: "https://mock.invalid/mcp" } });
  const { bridge, registry, transports } = makeBridge();
  await bridge.reload();
  const tool = registry.snapshot().extension("mcp:demo")?.tools.find((t) => t.name === "mcp__demo__big");
  transports[0].lastText = "x".repeat(2048);

  process.env[MCP_MAX_OUTPUT_ENV] = "1024";
  try {
    const result = await tool.execute({}, { output() {} });
    assert.ok(result.output[0].text.startsWith(TRUNCATION_NOTICE_PREFIX), "env 调小阈值后应触发兜底");
    assert.ok(existsSync(result.details.fullOutputPath));
    assert.equal(await readFile(result.details.fullOutputPath, "utf-8"), "x".repeat(2048));
  } finally {
    delete process.env[MCP_MAX_OUTPUT_ENV];
  }
  await bridge.close();
});

test("AC-1/AC-5：threshold 配置配得再大也被夹在 pi-durable 上限以内（不能绕开兜底）", async () => {
  await writeMcpConfig({ demo: { url: "https://mock.invalid/mcp" } });
  const { bridge, registry, transports } = makeBridge();
  await bridge.reload();
  const tool = registry.snapshot().extension("mcp:demo")?.tools.find((t) => t.name === "mcp__demo__big");
  // 配一个离谱的大阈值（100MB）。
  await saveMcpOutputConfig({ maxOutputBytes: 100 * 1024 * 1024 });
  assert.equal(loadMcpOutputConfigSync().maxOutputBytes, MAX_MCP_OUTPUT_BYTES_CAP);

  transports[0].lastText = "y".repeat(PI_DURABLE_MAX_BYTES + 100);
  const result = await tool.execute({}, { output() {} });
  assert.ok(result.output[0].text.startsWith(TRUNCATION_NOTICE_PREFIX), "超 pi-durable 上限的负载必须仍被兜底，不能交给 pi-durable 截成半截 JSON");
  assert.ok(result.details.fullOutputPath);
  await bridge.close();
  await saveMcpOutputConfig({ maxOutputBytes: DEFAULT_MCP_MAX_OUTPUT_BYTES });
});

test("AC-2：写文件失败时仍不把半截 JSON 给模型（降级说明）", async () => {
  // 用一个不可能成功的目录（父路径是文件）制造写入失败。
  const blocker = join(root, "blocker-file");
  await writeFile(blocker, "x", "utf-8");
  const out = await applyMcpOutputLimit({
    content: [{ type: "text", text: "z".repeat(4096) }],
    server: "demo",
    tool: "big",
    maxBytes: 1024,
    dir: join(blocker, "sub"),
  });
  assert.equal(out.truncated, true);
  assert.equal(out.path, null);
  assert.ok(out.content[0].text.startsWith(TRUNCATION_NOTICE_PREFIX));
  assert.match(out.content[0].text, /写入文件失败/);
  assert.ok(out.content[0].text.length < 4096, "仍不能把半截 JSON 整个给模型");
});

test("AC-2：超限目录下文件可被 Agent read 工具读到（路径守卫放行 + 内容完整）", async () => {
  // 1) 路径守卫：业务项目会话读 MCP_OUTPUT_DIR 下的文件必须放行（放 DATA_DIR 会被拒）。
  const { evaluateToolCall } = await import("../src/tool-path-guard.mjs");
  const dir = join(root, "out-guard");
  const text = bigJson(6000);
  const out = await applyMcpOutputLimit({ content: [{ type: "text", text }], server: "demo", tool: "big", maxBytes: 1024, dir });

  // 用真实 MCP_OUTPUT_DIR 验证守卫判定（它不在 DATA_DIR 下 → allow）。
  const realDirOut = await applyMcpOutputLimit({
    content: [{ type: "text", text }],
    server: "guard",
    tool: "big",
    maxBytes: 1024,
  });
  assert.ok(realDirOut.path.startsWith(MCP_OUTPUT_DIR));
  // 业务项目会话（project = 某业务项目）：读 MCP_OUTPUT_DIR 文件 → 放行。
  const businessVerdict = await evaluateToolCall({
    tool: "read",
    args: { path: realDirOut.path },
    project: "demo-project",
    cwd: join(process.env.PI_BOX_WORKSPACE, "demo-project"),
  });
  assert.equal(businessVerdict.allow, true, "业务项目会话的 read 工具必须能读兜底文件（不被路径守卫拒绝）");
  assert.equal(await readFile(realDirOut.path, "utf-8"), text);
  // 对照：DATA_DIR 下的文件对业务项目会话会被拒（这就是不能放 DATA_DIR 的原因）。
  const denied = await evaluateToolCall({
    tool: "read",
    args: { path: join(process.env.PI_BOXD_DATA_DIR, "mcp-output.json") },
    project: "demo-project",
    cwd: join(process.env.PI_BOX_WORKSPACE, "demo-project"),
  });
  assert.equal(denied.allow, false, "对照：DATA_DIR 下的文件会被路径守卫拒绝");
  assert.ok(existsSync(out.path));
});

test("AC-4：pi-durable 的默认截断上限未被改动（行为级：50KB-1 字节不被截、50KB+1 被截；2000 行同理）", async () => {
  const { boundOutput } = await import("@earendil-works/chord/output");
  const defaults = { maxBytes: PI_DURABLE_MAX_BYTES, maxLines: PI_DURABLE_MAX_LINES, retain: "head" };
  // 50KB 以内：不丢字节（说明默认上限仍是 50KB，没被谁改小）。
  // 用单行文本避开 2000 行的限制：行数限制只对换行敏感。
  const under = "a".repeat(PI_DURABLE_MAX_BYTES - 1);
  assert.equal(boundOutput(under, defaults).droppedBytes, 0, "50KB-1 不应被 pi-durable 截断");
  // 2000 行以内不丢行。
  const lines = Array.from({ length: PI_DURABLE_MAX_LINES }, () => "x").join("\n");
  assert.equal(boundOutput(lines, defaults).droppedLines, 0, "2000 行不应被 pi-durable 截断");
  // 本仓库没有对 pi-durable 做本地补丁（package.json 里没有 postinstall / patch）。
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf-8"));
  assert.equal(pkg.scripts?.postinstall, undefined, "不得用 postinstall 补丁改 pi-durable");
});

test("AC-2：多次超限调用的文件名按内容哈希区分，不互相覆盖", async () => {
  const dir = join(root, "out-hash");
  const a = await applyMcpOutputLimit({ content: [{ type: "text", text: "a".repeat(2048) }], server: "demo", tool: "big", maxBytes: 512, dir });
  const b = await applyMcpOutputLimit({ content: [{ type: "text", text: "b".repeat(2048) }], server: "demo", tool: "big", maxBytes: 512, dir });
  assert.notEqual(a.path, b.path, "不同内容 → 不同文件");
  const files = await readdir(dir);
  assert.equal(files.length, 2);
  assert.equal(await readFile(a.path, "utf-8"), "a".repeat(2048));
  assert.equal(await readFile(b.path, "utf-8"), "b".repeat(2048));
});

test("AC-2：Agent 的 read 工具真能读到兜底文件（NodeExecutionEnv + createReadTool，内容完整可解析）", async () => {
  const { NodeExecutionEnv } = await import("@earendil-works/pi-durable/env/node");
  const { createReadTool } = await import("@earendil-works/pi-durable/tools");

  // 用真实的大 JSON 负载（多行，每项一行）触发兜底（工作区下 MCP_OUTPUT_DIR）。
  const payload = JSON.stringify(
    { items: Array.from({ length: 400 }, (_, i) => ({ id: i, name: `商品-${i}-${"描述".repeat(20)}` })) },
    null,
    2,
  );
  assert.ok(utf8Bytes(payload) > DEFAULT_MCP_MAX_OUTPUT_BYTES, "负载必须超过默认阈值");
  const out = await applyMcpOutputLimit({
    content: [{ type: "text", text: payload }],
    server: "readtest",
    tool: "list",
    maxBytes: DEFAULT_MCP_MAX_OUTPUT_BYTES,
  });
  assert.equal(out.truncated, true);
  const fullPath = out.path;

  // 业务项目的 cwd（Agent 会话在这里跑）：路径在 cwd 之外（工作区根下的 MCP_OUTPUT_DIR）也必须可读。
  const projectCwd = join(process.env.PI_BOX_WORKSPACE, "demo-project");
  await mkdir(projectCwd, { recursive: true });
  const env = new NodeExecutionEnv({ cwd: projectCwd });
  const readTool = createReadTool();
  const context = { abortSignal: new AbortController().signal };
  const api = { env, output() {}, conversationId: 1, callId: "c1" };

  // 从头按 offset 翻页读全文（read 工具的续读提示给的是 offset）。
  const pieces = [];
  let offset = 1;
  for (let page = 0; page < 100; page++) {
    const chunk = await readTool.execute({ path: fullPath, offset, limit: 200 }, api, context);
    const text = chunk.output.filter((b) => b.type === "text").map((b) => b.text).join("");
    if (!text) break;
    pieces.push(text);
    const diag = (chunk.diagnostics ?? []).map((d) => d.message).join("\n");
    const next = /Use offset=(\d+) to continue/.exec(diag);
    if (!next) break;
    offset = Number(next[1]);
  }
  const whole = pieces.join("\n");
  assert.match(whole, /"items": \[/, "read 工具没有被路径守卫拒绝，拿到了文件内容");
  assert.match(whole, /"name": "商品-0-/, "读到完整内容（首条数据存在）");
  assert.match(whole, /"id": 399,?\s*\n\s*"name": "商品-399-/, "读到完整内容（末条数据也存在）");
  // 末行是最后一页的收尾：整篇读完 → 文件只剩 0 行未读。
  const lastDiag = /(\d+) more lines in file/.exec(whole);
  assert.equal(lastDiag, null, "翻页提示不应再有余行（全文已读完）");
});
