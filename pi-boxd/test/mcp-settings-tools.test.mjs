// 票 #591：系统配置与系统信息 MCP 工具（get_settings / save_settings / get_system）。
// 覆盖 AC-1（get_settings 与 GET /api/settings 同口径且脱敏：无 apiKey 明文）、
// AC-2（save_settings 与 POST /api/settings 同一条校验链；*** / 空 apiKey = 保留原值）、
// AC-3（get_system 与 GET /api/system 同口径、无凭据）、
// AC-4（MCP token 不出现在任何一个工具的返回里）、
// AC-5（定义进入共享清单 PI_BOX_MCP_TOOL_DEFINITIONS；失败走 isError 可读消息）。
//
// 「同口径」用工具输出与端点输出 deepEqual 钉住（端点文件本身不许改，AC-6）。
// 隔离纪律：helpers/isolated-env.mjs 在任何动态 import ../src/* 之前隔离 env。
import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

const root = createIsolatedTestEnv("pibox-mcp-settings-tools-");
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir()));
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"));

// 内部 server 配置留空（本票不起 bridge，只建 harness 供 AC-4 的 token 场景）。
await writeFile(process.env.PI_BOX_MCP_CONFIG, JSON.stringify({ mcpServers: {} }));

const { initProvider } = await import("../src/model.mjs");
await initProvider();
const { loadConfig, saveConfig } = await import("../src/io.mjs");
const { PI_BOX_MCP_TOOL_DEFINITIONS, createPiBoxToolCallers, executePiBoxTool } =
  await import("../src/mcp-server.mjs");
const { settingsRoutes } = await import("../src/routes-settings.mjs");
const { systemRoute } = await import("../src/routes-system.mjs");

test.after(async () => { await rm(root, { recursive: true, force: true }); });

// save_settings 的 syncAllConfig 会扫 meta 项目的会话（isolated-env 预建了 meta 目录），
// 需要一个最小假 harness（与 retry-settings.test.mjs 同一口径）；gateStats 仍为空集。
function fakeHarness() {
  return {
    async commit(fn) { return fn({ scanConversations: () => ({ items: [] }) }); },
    async snapshot() { return null; },
  };
}
const callers = createPiBoxToolCallers({ harness: fakeHarness(), context: null });

async function call(name, args) {
  const result = await executePiBoxTool(callers, name, args);
  assert.ok(!result.isError, `${name} 不应 isError：${result.content?.[0]?.text}`);
  return JSON.parse(result.content[0].text);
}

async function expectError(name, args) {
  const result = await executePiBoxTool(callers, name, args);
  assert.equal(result.isError, true, `${name} 应返回 isError 结果`);
  const message = result.content[0].text;
  assert.ok(message.length > 0 && !message.includes("undefined"), `错误文案应可读：${message}`);
  return message;
}

function mockRes() {
  return {
    status: null, headers: null, body: "", ended: false,
    writeHead(code, headers) { this.status = code; this.headers = headers; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; this.ended = true; return this; },
  };
}

async function getSettingsEndpoint() {
  const route = settingsRoutes({ harness: null })["/api/settings"];
  const res = mockRes();
  await route.handler({ method: "GET" }, res);
  assert.equal(res.status, 200);
  return JSON.parse(res.body);
}

async function postSettingsEndpoint(input) {
  const route = settingsRoutes({ harness: fakeHarness() })["/api/settings"];
  const res = mockRes();
  const req = Readable.from([JSON.stringify(input)]);
  req.method = "POST";
  await route.handler(req, res);
  assert.equal(res.status, 200, res.body);
  return JSON.parse(res.body);
}

async function getSystemEndpoint() {
  const route = systemRoute()["/api/system"];
  const res = mockRes();
  await route.handler({ method: "GET" }, res);
  assert.equal(res.status, 200);
  return JSON.parse(res.body);
}

/** 深度扫描 payload：断言不出现任何 apiKey 字段名或密钥值。 */
function assertNoSecret(payload, secrets) {
  const text = JSON.stringify(payload);
  for (const secret of secrets) {
    assert.ok(!text.includes(secret), `输出不得包含敏感值：${secret.slice(0, 6)}…`);
  }
  const walk = (value) => {
    if (value === null || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      assert.notEqual(key, "apiKey", "输出不得包含 apiKey 字段");
      walk(child);
    }
  };
  walk(payload);
}

// ── fixture：两个已保存来源（一个字面量 key、一个环境变量引用）+ 并发上限表 ──
const SECRET = "sk-literal-secret-demo";
const ENV_REF = "$DEMO_ENV_KEY";
await saveConfig({
  version: 4,
  defaultModel: null,
  providers: {
    demo: {
      id: "demo", name: "Demo", baseUrl: "https://demo.example.com/v1",
      api: "openai-completions", apiKey: SECRET,
      models: [{ id: "m1", name: "M1", reasoning: true, thinkingLevel: "low" }],
      enabledModels: ["m1"], retry: { maxRetries: 3 },
    },
    envsrc: {
      id: "envsrc", name: "Envsrc", baseUrl: "https://env.example.com/v1",
      api: "openai-completions", apiKey: ENV_REF,
      models: [{ id: "e1" }], enabledModels: ["e1"],
    },
  },
  modelLimits: { "demo/m1": { maxConcurrency: 2 } },
  modelThinkingLevels: {},
});
await initProvider();

// ---------- AC-5：定义进入共享清单（内外同源的唯一事实来源） ----------

test("AC-5: 3 个工具都在 PI_BOX_MCP_TOOL_DEFINITIONS 里且 schema 完整", () => {
  const byName = new Map(PI_BOX_MCP_TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));
  for (const [name, required] of [
    ["get_settings", []],
    ["save_settings", ["id", "fields"]],
    ["get_system", []],
  ]) {
    const tool = byName.get(name);
    assert.ok(tool, `${name} 应在共享定义里`);
    assert.ok(tool.description, `${name} 应有 description`);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual([...(tool.inputSchema.required ?? [])].sort(), [...required].sort());
  }
  assert.equal(byName.size, PI_BOX_MCP_TOOL_DEFINITIONS.length, "工具名不重复");
});

// ---------- AC-1：get_settings 与 GET /api/settings 同口径且脱敏 ----------

test("AC-1: get_settings 输出与 GET /api/settings 端点输出完全一致", async () => {
  assert.deepEqual(await call("get_settings", {}), await getSettingsEndpoint());
});

test("AC-1: get_settings 脱敏——无 apiKey 字段与明文，只有 hasKey / keyFromEnv", async () => {
  const payload = await call("get_settings", {});
  assertNoSecret(payload, [SECRET, ENV_REF]);
  const demo = payload.sources.find((source) => source.id === "demo");
  assert.equal(demo.hasKey, true);
  assert.equal(demo.keyFromEnv, null);
  const envsrc = payload.sources.find((source) => source.id === "envsrc");
  assert.equal(envsrc.hasKey, true);
  assert.equal(envsrc.keyFromEnv, "DEMO_ENV_KEY");
  // 契约点名字段都在：providers 快照（sources）、modelLimits、modelThinkingLevels、
  // defaultModel、gateStats。
  assert.deepEqual(payload.modelLimits, { "demo/m1": { maxConcurrency: 2 } });
  assert.deepEqual(payload.modelThinkingLevels, {});
  assert.equal(payload.defaultModel, null);
  assert.deepEqual(payload.gateStats["demo/m1"], { holders: 0, queued: 0 });
  const m1 = demo.models.find((model) => model.id === "m1");
  assert.equal(m1.thinkingLevel, "low");
  assert.equal(demo.retry.maxRetries, 3);
});

// ---------- AC-2：save_settings 同一条校验链 ----------

test("AC-2: save_settings 新建自建来源并落盘（validateSourceEntry + retry 校验链）", async () => {
  const saved = await call("save_settings", {
    id: "newsrc",
    fields: {
      name: "New", baseUrl: "https://new.example.com/v1", api: "openai-completions",
      apiKey: "sk-new-source", models: [{ id: "n1" }], enabledModels: ["n1"],
      retry: { maxRetries: 5 },
    },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.id, "newsrc");
  assert.deepEqual(saved.models, ["n1"]);
  const cfg = await loadConfig();
  assert.equal(cfg.providers.newsrc.apiKey, "sk-new-source");
  assert.equal(cfg.providers.newsrc.retry.maxRetries, 5);
  // 其他来源不受影响。
  assert.equal(cfg.providers.demo.apiKey, SECRET);
});

test("AC-2: apiKey 传 *** 或空 = 保留原值（与页面同口径，不抹掉已存凭据）", async () => {
  for (const masked of ["***", "****", ""]) {
    await call("save_settings", { id: "newsrc", fields: { name: "New", apiKey: masked } });
    const cfg = await loadConfig();
    assert.equal(cfg.providers.newsrc.apiKey, "sk-new-source", `apiKey=${JSON.stringify(masked)} 时应保留原值`);
  }
  // 未传 apiKey 同样保留。
  await call("save_settings", { id: "newsrc", fields: { name: "New2" } });
  assert.equal((await loadConfig()).providers.newsrc.apiKey, "sk-new-source");
  assert.equal((await loadConfig()).providers.newsrc.name, "New2");
});

test("AC-2: 非法输入走同一条校验链 → isError 可读消息", async () => {
  // 未知协议（validateSourceEntry）。
  await expectError("save_settings", { id: "bad", fields: { api: "nope", baseUrl: "https://a.example.com" } });
  // 自建来源缺 baseUrl（validateSourceEntry）。
  await expectError("save_settings", { id: "bad", fields: { api: "openai-completions" } });
  // 非法思考等级（normalizeThinkingLevel）。
  await expectError("save_settings", { id: "demo", fields: { models: [{ id: "m1", thinkingLevel: "bogus" }] } });
  // 非法 retry（parseMaxRetries：负数）。
  await expectError("save_settings", { id: "demo", fields: { retry: { maxRetries: -1 } } });
  // retry 非对象。
  await expectError("save_settings", { id: "demo", fields: { retry: 5 } });
  // 缺 id / 缺 fields / id 非法。
  await expectError("save_settings", { fields: {} });
  await expectError("save_settings", { id: "newsrc" });
  await expectError("save_settings", { id: "Bad ID", fields: {} });
});

test("AC-2: 同一输入下 save_settings 响应与 POST /api/settings 端点响应完全一致", async () => {
  const input = {
    id: "cmp", name: "Cmp", baseUrl: "https://cmp.example.com/v1",
    api: "openai-completions", apiKey: "sk-cmp",
    models: [{ id: "c1" }], enabledModels: ["c1"],
  };
  const viaEndpoint = await postSettingsEndpoint(input);
  const { id, ...fields } = input;
  const viaTool = await call("save_settings", { id, fields });
  assert.deepEqual(viaTool, viaEndpoint);
});

test("AC-2: setDefault 走端点同口径（写入全局默认模型）", async () => {
  const saved = await call("save_settings", {
    id: "cmp",
    fields: { setDefault: true, defaultModelId: "c1" },
  });
  assert.deepEqual(saved.defaultModel, { provider: "cmp", modelId: "c1" });
  assert.deepEqual((await loadConfig()).defaultModel, { provider: "cmp", modelId: "c1" });
});

// ---------- AC-3：get_system 与 GET /api/system 同口径、不含凭据 ----------

test("AC-3: get_system 输出与 GET /api/system 端点输出完全一致", async () => {
  const viaTool = await call("get_system", {});
  const viaEndpoint = await getSystemEndpoint();
  // uptimeSec 是两次独立采样的进程运行秒数，可能跨秒；单独断言类型后剔除对比。
  assert.ok(Number.isInteger(viaTool.container.uptimeSec) && viaTool.container.uptimeSec >= 0);
  assert.ok(Number.isInteger(viaEndpoint.container.uptimeSec));
  delete viaTool.container.uptimeSec;
  delete viaEndpoint.container.uptimeSec;
  assert.deepEqual(viaTool, viaEndpoint);
});

test("AC-3: get_system 的 providers 是 configured 布尔，且输出不含任何凭据", async () => {
  const payload = await call("get_system", {});
  assertNoSecret(payload, [SECRET, ENV_REF, "sk-new-source", "sk-cmp"]);
  const demo = payload.providers.find((provider) => provider.id === "openai");
  assert.equal(typeof demo.configured, "boolean");
  assert.deepEqual(payload.paths, {
    workspace: process.env.PI_BOX_PROJECTS_DIR,
    dataDir: process.env.PI_BOXD_DATA_DIR,
    userSkills: process.env.PI_BOX_USER_SKILLS_DIR,
    mcp: "/home/agent/.pi/agent/mcp.json",
  });
});

// ---------- AC-4：MCP token 不出现在任何一个工具里 ----------

test("AC-4: get_settings / save_settings / get_system 的返回都不含 MCP token 明文或 hash", async () => {
  const { createHarness } = await import("../src/harness.mjs");
  const { createMcpToken, loadMcpTokens } = await import("../src/mcp-tokens.mjs");
  const { harness, context } = await createHarness();
  harness.resume();
  const tokenCallers = createPiBoxToolCallers({ harness, context });
  const { token, record } = await createMcpToken({ name: "settings-test" });
  assert.ok((await loadMcpTokens()).length >= 1, "token 已落库（durable 文档）");

  const results = [
    await executePiBoxTool(tokenCallers, "get_settings", {}),
    await executePiBoxTool(tokenCallers, "save_settings", {
      id: "toksrc",
      fields: { baseUrl: "https://tok.example.com/v1", api: "openai-completions", models: [{ id: "t1" }] },
    }),
    await executePiBoxTool(tokenCallers, "get_system", {}),
  ];
  for (const [index, result] of results.entries()) {
    assert.ok(!result.isError, `第 ${index + 1} 个调用不应 isError：${result.content?.[0]?.text}`);
    const text = result.content[0].text;
    assert.ok(!text.includes(token), "输出不得含 token 明文");
    assert.ok(!text.includes(record.hash), "输出不得含 token hash");
    assert.ok(!text.includes("pibx_"), "输出不得含 token 前缀");
  }
});

// ---------- AC-5：失败一律 isError 可读消息（不是抛异常 / JSON-RPC 错误） ----------

test("AC-5: 失败经 executePiBoxTool 返回 isError:true 而非抛出", async () => {
  const result = await executePiBoxTool(callers, "save_settings", { id: "", fields: {} });
  assert.equal(result.isError, true);
  assert.ok(Array.isArray(result.content));
  assert.equal(result.content[0].type, "text");
});