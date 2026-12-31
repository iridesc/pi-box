// 票 #804：内置提供商在线目录层（官方目录服务 + 内建目录合并 + 缓存回退）。
//
// 覆盖：
// - AC-1/AC-9：目录条目含在线模型 id 与显示名，逐条带来源标识；
// - AC-2：同键（模型类型 + 模型 id）在线覆盖内建能力位，内建独有保留，无重复；
// - AC-3：超时 / 非成功状态 / 无法解析 → 回退内建目录，带「在线不可达」标识，不抛错；
// - AC-4：无密钥可取目录（请求不带鉴权头）；
// - AC-5：缓存内容 + 检查时间 + 校验器；窗口期内不打外网；未变更走条件请求不下载正文；
//   失败短退避期内不打外网；
// - AC-6：force 跳过窗口期直接请求；
// - AC-7/AC-8：目录获取不写配置——勾选保留、目录中已无此项被标记、默认模型不变。
//
// 隔离：临时 DATA_DIR / 工作区 / MCP 配置（pi-box-runtime-guard），不碰生产；
// 网络一律用 fetchImpl 桩，不发真实请求。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-model-catalog-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir()));
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"), "绝不使用生产数据目录");

const { getProviderModelCatalog, fetchOnlineCatalog, mergeCatalogEntries, CATALOG_WINDOW_MS, CATALOG_SERVICE_BASE } =
  await import("../src/model-catalog-online.mjs");
const { loadConfig } = await import("../src/io.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { initProvider } = await import("../src/model.mjs");
await initProvider();

test.after(async () => { await rm(root, { recursive: true, force: true }); });

const cachePath = join(root, "data", "model-catalog-cache.json");
// 显式时钟（不依赖真实时间）：now() 每次调用推进 10 分钟；
// 需要贴近退避窗口的断言用 fineNow()（每次推进 1 秒）。
let clock = Date.parse("2026-12-31T00:00:00Z");
const now = () => (clock += 10 * 60 * 1000);
const fineNow = () => (clock += 1000);

const headersOf = (map) => ({
  get(name) { return map[name.toLowerCase()] ?? null; },
});

/** 200 响应桩：body 为 { <id>: {...} } 形状的目录。 */
function okResponse(body, responseHeaders = {}) {
  return {
    ok: true,
    status: 200,
    headers: headersOf(responseHeaders),
    async json() { return body; },
  };
}

/** 在线目录条目（pi.dev 形状：完整能力元数据）。 */
function onlineModel(id, extra = {}) {
  return {
    id, name: id, api: "anthropic-messages", provider: "minimax-cn",
    baseUrl: "https://api.minimaxi.com/anthropic", reasoning: true, input: ["text"],
    contextWindow: 200000, maxTokens: 130000, type: "chat", ...extra,
  };
}

test("AC-1 + AC-9：MiniMax (中国) 目录含 7 个模型 id 与显示名，逐条带来源标识", async () => {
  const ids = ["DeepSeek-Flash", "MiniMax-M2.7", "MiniMax-M2.7-highspeed", "MiniMax-M3", "MiniMax-M3.1-Flash", "MiniMax-M4", "MiniMax-M4-Highspeed"];
  const fetchImpl = async (url) => {
    assert.equal(url, `${CATALOG_SERVICE_BASE}minimax-cn`);
    return okResponse(
      Object.fromEntries(ids.map((id) => [id, onlineModel(id, { name: `在线名 ${id}` })])),
      { etag: "W/\"ac-1\"" },
    );
  };
  const catalog = await getProviderModelCatalog("minimax-cn", { force: true, fetchImpl, now });
  assert.equal(catalog.online.status, "ok");
  for (const id of ids) {
    const entry = catalog.entries.find((m) => m.id === id);
    assert.ok(entry, `目录缺少 ${id}`);
    assert.ok(["online", "builtin"].includes(entry.source), `${id} 来源标识非法`);
    assert.equal(typeof entry.name, "string");
    assert.ok(entry.name.length > 0, `${id} 缺少显示名`);
  }
  // 在线返回的显示名透出到条目（同 id 在线优先）。
  assert.equal(catalog.entries.find((m) => m.id === "MiniMax-M4-Highspeed").name, "在线名 MiniMax-M4-Highspeed");
  assert.equal(catalog.entries.find((m) => m.id === "MiniMax-M4-Highspeed").source, "online");
});

test("AC-2：同键在线覆盖内建能力位；内建独有保留；按「类型+id」去重无重复", async () => {
  const fetchImpl = async () => okResponse({
    // 与内建同 id，但能力位不同 → 取在线的。
    "MiniMax-M2.7": onlineModel("MiniMax-M2.7", {
      name: "M2.7 在线版", contextWindow: 999999, maxTokens: 77777,
      reasoning: false, thinkingLevelMap: { off: null, low: "low", high: "high" },
    }),
    // 内建没有的 id → 追加为在线条目。
    "MiniMax-M5-Future": onlineModel("MiniMax-M5-Future"),
  });
  const catalog = await getProviderModelCatalog("minimax-cn", { force: true, fetchImpl, now });
  const overridden = catalog.entries.find((m) => m.id === "MiniMax-M2.7");
  assert.equal(overridden.source, "online");
  assert.equal(overridden.contextWindow, 999999);
  assert.equal(overridden.maxTokens, 77777);
  assert.equal(overridden.reasoning, false);
  assert.deepEqual(overridden.thinkingLevelMap, { off: null, low: "low", high: "high" });
  // 内建独有条目保留（source: builtin）。
  const builtinOnly = catalog.entries.find((m) => m.id === "MiniMax-M3");
  assert.equal(builtinOnly.source, "builtin");
  // 去重：每个「类型+id」键只出现一次。
  const keys = catalog.entries.map((m) => `${m.type}:${m.id}`);
  assert.equal(new Set(keys).size, keys.length, "存在重复条目");
  // 合并函数独立口径：在线整体为空 → 结果即内建目录。
  const emptyOnline = mergeCatalogEntries([onlineModel("A")], { ok: true, models: [] });
  assert.equal(emptyOnline.length, 1);
  assert.equal(emptyOnline[0].source, "builtin");
});

test("AC-3：超时 / 非成功状态 / 无法解析 → 回退内建目录并标记在线不可达，不抛错", async () => {
  // 基线：在线为空 → 条目即内建目录（id 集合）。
  const baseline = await getProviderModelCatalog("groq", {
    force: true, fetchImpl: async () => okResponse({}), now,
  });
  assert.equal(baseline.online.status, "empty");
  const builtinIds = baseline.entries.map((m) => m.id);
  assert.ok(builtinIds.length > 0, "前置条件：groq 内建目录非空");

  const cases = [
    ["网络错误", async () => { throw new Error("ECONNREFUSED"); }, "network"],
    ["超时", async () => { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; }, "timeout"],
    ["非成功状态", async () => ({ ok: false, status: 503, headers: headersOf({}), async json() { throw new Error("no body"); } }), "http-503"],
    ["无法解析", async () => ({ ok: true, status: 200, headers: headersOf({}), async json() { throw new SyntaxError("bad json"); } }), "invalid-response"],
    ["形状非法", async () => okResponse([1, 2, 3]), "invalid-response"],
  ];
  for (const [label, fetchImpl, reason] of cases) {
    const catalog = await getProviderModelCatalog("groq", { force: true, fetchImpl, now });
    assert.equal(catalog.online.status, "unreachable", label);
    assert.equal(catalog.online.reason, reason, label);
    assert.deepEqual(catalog.entries.map((m) => m.id), builtinIds, label);
    assert.ok(catalog.entries.every((m) => m.source === "builtin"), label);
  }
});

test("AC-4：无密钥也能取目录（请求不携带鉴权头）", async () => {
  const cfg = await loadConfig();
  assert.ok(!cfg.providers?.["mistral"]?.apiKey, "前置条件：未配置 mistral 密钥");
  let seenUrl = null;
  let seenInit = null;
  const fetchImpl = async (url, init) => {
    seenUrl = url; seenInit = init;
    return okResponse({ "codestral-latest": onlineModel("codestral-latest", { provider: "mistral" }) });
  };
  const catalog = await getProviderModelCatalog("mistral", { force: true, fetchImpl, now });
  assert.equal(seenUrl, `${CATALOG_SERVICE_BASE}mistral`);
  assert.deepEqual(Object.keys(seenInit.headers ?? {}), [], "目录请求不应携带任何头（含鉴权）");
  assert.ok(catalog.entries.some((m) => m.id === "codestral-latest"));
});

test("AC-5：缓存内容/检查时间/校验器落盘；窗口期内不打外网；未变更走条件请求不下载正文；失败短退避", async () => {
  const providerId = "xai";
  let calls = 0;
  let lastHeaders = null;
  const fetchImpl = async (_url, init) => {
    calls += 1;
    lastHeaders = init.headers;
    if (calls === 1) {
      return okResponse(
        { "grok-4.3": onlineModel("grok-4.3", { provider: providerId }) },
        { etag: "W/\"v1\"", "last-modified": "Wed, 30 Dec 2026 00:00:00 GMT" },
      );
    }
    // 第二次：目录未变更 → 304（无正文可下载）。
    return { ok: false, status: 304, headers: headersOf({}), async json() { throw new Error("304 无正文"); } };
  };
  const first = await fetchOnlineCatalog(providerId, { force: true, fetchImpl, now });
  assert.equal(first.ok, true);

  // 缓存落盘：内容 + 检查时间 + 校验器。
  const cache = JSON.parse(await readFile(cachePath, "utf8"));
  const entry = cache[providerId];
  assert.equal(entry.checkedAt, first.checkedAt);
  assert.equal(entry.etag, "W/\"v1\"");
  assert.equal(entry.lastModified, "Wed, 30 Dec 2026 00:00:00 GMT");
  assert.equal(entry.models[0].id, "grok-4.3");

  // 窗口期内重复获取：不打外网。
  const within = await fetchOnlineCatalog(providerId, { fetchImpl, now });
  assert.equal(within.cached, true);
  assert.equal(calls, 1, "窗口期内不应发起网络请求");

  // 窗口过期：条件请求（If-None-Match / If-Modified-Since），304 不重复下载正文。
  clock += CATALOG_WINDOW_MS + 1000;
  const conditional = await fetchOnlineCatalog(providerId, { fetchImpl, now });
  assert.equal(calls, 2);
  assert.equal(lastHeaders["If-None-Match"], "W/\"v1\"");
  assert.equal(lastHeaders["If-Modified-Since"], "Wed, 30 Dec 2026 00:00:00 GMT");
  assert.equal(conditional.ok, true);
  assert.equal(conditional.notModified, true);
  assert.deepEqual(conditional.models, entry.models, "304 应复用缓存内容");

  // 失败短退避：失败后 60s 内不再打外网（内存态；force 不受限）。
  clock += CATALOG_WINDOW_MS + 10 * 60 * 1000;
  const failImpl = async () => { calls += 1; throw new Error("ECONNREFUSED"); };
  const failed = await fetchOnlineCatalog(providerId, { fetchImpl: failImpl, now: fineNow });
  assert.equal(failed.ok, false);
  const duringBackoff = await fetchOnlineCatalog(providerId, { fetchImpl: failImpl, now: fineNow });
  assert.equal(duringBackoff.ok, false);
  assert.equal(calls, 3, "退避期内不应再次发起网络请求");
});

test("AC-6：force 跳过窗口期直接请求最新目录", async () => {
  const providerId = "deepseek";
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return okResponse({ "deepseek-chat": onlineModel("deepseek-chat", { provider: providerId }) });
  };
  await fetchOnlineCatalog(providerId, { force: true, fetchImpl, now });
  const again = await fetchOnlineCatalog(providerId, { fetchImpl, now });
  assert.equal(again.cached, true, "窗口期内默认走缓存");
  const beforeForce = calls;
  const forced = await fetchOnlineCatalog(providerId, { force: true, fetchImpl, now });
  assert.equal(calls, beforeForce + 1, "force 应跳过窗口期直接请求");
  assert.equal(forced.cached, false);
  const cache = JSON.parse(await readFile(cachePath, "utf8"));
  assert.equal(cache[providerId].checkedAt, forced.checkedAt, "force 后缓存检查时间应刷新");
});

// ── 路由层（AC-7/AC-8：目录获取不写配置）──

function fakeHarness() {
  return {
    async commit(fn) { return fn({ scanConversations: () => ({ items: [] }) }); },
    async snapshot() { return null; },
  };
}
function mockRes() {
  return {
    status: null, headers: null, body: "", ended: false,
    writeHead(code, headers) { this.status = code; this.headers = headers; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; this.ended = true; return this; },
  };
}
async function call(routes, path, req) {
  const res = mockRes();
  if (req.body !== undefined) {
    const payload = JSON.stringify(req.body);
    req[Symbol.asyncIterator] = async function* () { yield payload; };
  }
  await routes[path].handler(req, res);
  return res;
}
const post = (routes, path, body) => call(routes, path, { method: "POST", headers: { host: "x" }, body });

test("AC-7 + AC-8：目录获取不写配置——勾选保留、「目录中已无此项」被标记、默认模型不变", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);

  // 前置：保存内置来源配置，勾选含一个目录外的 id（Ghost-Model-X），并设默认模型。
  let res = await post(routes, "/api/settings", {
    id: "minimax-cn", name: "MiniMax (中国)",
    enabledModels: ["MiniMax-M2.7", "Ghost-Model-X"],
    setDefault: true, defaultModelId: "MiniMax-M2.7",
  });
  assert.equal(res.status, 200, res.body);
  const cfgBefore = await loadConfig();
  assert.deepEqual(cfgBefore.providers["minimax-cn"].enabledModels, ["MiniMax-M2.7", "Ghost-Model-X"]);
  assert.deepEqual(cfgBefore.defaultModel, { provider: "minimax-cn", modelId: "MiniMax-M2.7" });

  // 预置窗口期内的缓存（路由测试不打真实外网）。
  await mkdir(join(root, "data"), { recursive: true });
  await writeFile(cachePath, JSON.stringify({
    "minimax-cn": {
      checkedAt: Date.now(),
      etag: null,
      lastModified: null,
      models: [
        { id: "MiniMax-M2.7", name: "MiniMax-M2.7", type: "chat", reasoning: true, input: ["text"], source: "online" },
        { id: "MiniMax-M4-Highspeed", name: "MiniMax-M4-Highspeed", type: "chat", reasoning: true, input: ["text"], source: "online" },
      ],
    },
  }));

  res = await post(routes, "/api/models", { provider: "minimax-cn" });
  assert.equal(res.status, 200, res.body);
  const data = JSON.parse(res.body);
  // AC-7：已勾选但目录中已无此项 → 标记给界面；配置里的勾选状态保留。
  assert.deepEqual(data.missingEnabled, ["Ghost-Model-X"]);
  // 合并结果：缓存里的在线条目覆盖同 id 内建，内建独有条目保留。
  assert.equal(data.entries.find((m) => m.id === "MiniMax-M2.7").source, "online");
  assert.equal(data.entries.find((m) => m.id === "MiniMax-M4-Highspeed").source, "online");
  assert.equal(data.entries.find((m) => m.id === "MiniMax-M3").source, "builtin");
  assert.ok(data.models.includes("MiniMax-M2.7"));
  assert.equal(data.online.status, "ok");
  assert.equal(data.online.cached, true, "预置窗口期缓存应直接命中，不打外网");

  const cfgAfter = await loadConfig();
  // 勾选状态未被目录改写。
  assert.deepEqual(cfgAfter.providers["minimax-cn"].enabledModels, ["MiniMax-M2.7", "Ghost-Model-X"]);
  // AC-8：默认模型不受目录变化影响。
  assert.deepEqual(cfgAfter.defaultModel, { provider: "minimax-cn", modelId: "MiniMax-M2.7" });
});