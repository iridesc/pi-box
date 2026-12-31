// 票 #805：自建提供商在线获取候选模型 id（openai-completions 协议）。
//
// 覆盖：
// - AC-1：向 {baseUrl}/models 发 GET，解析标准 OpenAI 形状（data[].id），候选集合与响应一致；
// - AC-2：未保存来源可携带表单地址与凭据试拉；凭据为空按占位 key「unused」下发 Bearer；
// - AC-3：anthropic-messages 协议不发起任何列模型请求，返回明确的「不支持」结果；
// - AC-4：超时 / 不可达 / 非成功状态 / 响应无法解析 → 明确失败原因（英文），不冒充成功；
// - AC-5：同 id 已保存条目能力位与显示名不变；已保存但不在候选集的条目保留；不写配置；
// - AC-6：在线候选条目不携带能力位臆测值。
//
// 隔离：createIsolatedTestEnv 临时 DATA_DIR（pi-box-runtime-guard），不碰生产；
// 网络一律用 fetchImpl 桩 / 全局 fetch 桩，不发真实请求。
import test from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

const root = createIsolatedTestEnv("pibox-model-catalog-custom-");
assert.ok(!root.includes("/home/agent/.pi-boxd"), "绝不使用生产数据目录");

const { getCustomProviderCatalog, mergeCustomCatalog } = await import("../src/model-catalog-custom.mjs");
const { loadConfig } = await import("../src/io.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { initProvider } = await import("../src/model.mjs");
await initProvider();

test.after(async () => { await rm(root, { recursive: true, force: true }); });

/** 记录调用的 fetch 桩：返回固定响应或按 responder 决定。 */
function fetchStub(responder) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return responder(url, init, calls.length);
  };
  return { calls, impl };
}

/** 200 响应桩：body 为 { data: [{id}, ...] } 形状。 */
const okResponse = (ids) => ({
  ok: true,
  status: 200,
  json: async () => ({ data: ids.map((id) => ({ id })) }),
});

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
const post = (routes, path, body) =>
  call(routes, path, { method: "POST", headers: { host: "x" }, body });

test("AC-1：GET {baseUrl}/models 解析 data[].id，候选集合与响应一致", async () => {
  const stub = fetchStub(() => okResponse(["qwen3-32b", "llama-3.3-70b", "qwen3-32b"]));
  const result = await getCustomProviderCatalog("mylocal", {
    form: { baseUrl: "http://127.0.0.1:1234/v1", apiKey: "sk-test", api: "openai-completions" },
    fetchImpl: stub.impl,
  });
  assert.equal(result.ok, true);
  assert.equal(result.supported, true);
  // 请求形状：URL、方法、鉴权头。
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0].url, "http://127.0.0.1:1234/v1/models");
  assert.equal(stub.calls[0].init.method, "GET");
  assert.equal(stub.calls[0].init.headers.Authorization, "Bearer sk-test");
  // 候选集合与响应一致（保序去重）。
  assert.deepEqual(result.models, ["qwen3-32b", "llama-3.3-70b"]);
  assert.deepEqual(result.entries.map((e) => e.id), ["qwen3-32b", "llama-3.3-70b"]);
  assert.equal(result.source, "custom-online");
});

test("AC-1：baseUrl 末尾斜杠不产生双斜杠", async () => {
  const stub = fetchStub(() => okResponse(["m1"]));
  await getCustomProviderCatalog("mylocal", {
    form: { baseUrl: "http://127.0.0.1:1234/v1/", api: "openai-completions" },
    fetchImpl: stub.impl,
  });
  assert.equal(stub.calls[0].url, "http://127.0.0.1:1234/v1/models");
});

test("AC-2：未保存来源可用表单值试拉；凭据为空下发占位 key", async () => {
  // 来源从未保存（saved:null），只带表单值。
  const stub = fetchStub(() => okResponse(["m1"]));
  const result = await getCustomProviderCatalog("fresh-form", {
    saved: null,
    form: { baseUrl: "http://127.0.0.1:1234/v1", apiKey: "", api: "openai-completions" },
    fetchImpl: stub.impl,
  });
  assert.equal(result.ok, true);
  assert.equal(stub.calls[0].init.headers.Authorization, "Bearer unused");
  // 表单地址优先于已保存地址。
  const stub2 = fetchStub(() => okResponse(["m1"]));
  await getCustomProviderCatalog("has-saved", {
    saved: { baseUrl: "http://old-host/v1", apiKey: "old-key", api: "openai-completions", models: [] },
    form: { baseUrl: "http://new-host/v1", api: "openai-completions" },
    fetchImpl: stub2.impl,
  });
  assert.equal(stub2.calls[0].url, "http://new-host/v1/models");
});

test("AC-3：anthropic-messages 协议不发任何列模型请求，返回明确的不支持结果", async () => {
  const stub = fetchStub(() => { throw new Error("不应发起任何请求"); });
  const result = await getCustomProviderCatalog("myanthropic", {
    form: { baseUrl: "http://127.0.0.1:1234", api: "anthropic-messages" },
    fetchImpl: stub.impl,
  });
  assert.equal(stub.calls.length, 0);
  assert.equal(result.ok, true);
  assert.equal(result.supported, false);
  assert.equal(result.reason, "protocol_not_supported");
  assert.ok(result.message, "必须带明确的说明消息，不是静默空列表");
});

test("AC-4：超时 / 不可达 / 非成功状态 / 无法解析 → 明确失败原因（英文）", async () => {
  // 超时（AbortSignal.timeout 触发的是 TimeoutError）。
  const timeoutErr = new Error("The operation was aborted");
  timeoutErr.name = "TimeoutError";
  let result = await getCustomProviderCatalog("p", {
    form: { baseUrl: "http://127.0.0.1:1234/v1" },
    fetchImpl: async () => { throw timeoutErr; },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "timeout");
  assert.match(result.error, /^[A-Za-z]/, "错误消息必须是英文");

  // 网络不可达。
  result = await getCustomProviderCatalog("p", {
    form: { baseUrl: "http://127.0.0.1:1234/v1" },
    fetchImpl: async () => { throw new TypeError("fetch failed"); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "network");

  // 非成功状态。
  result = await getCustomProviderCatalog("p", {
    form: { baseUrl: "http://127.0.0.1:1234/v1" },
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "http-404");
  assert.match(result.error, /404/);

  // 响应不是合法 JSON。
  result = await getCustomProviderCatalog("p", {
    form: { baseUrl: "http://127.0.0.1:1234/v1" },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token"); } }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "invalid-response");

  // 响应形状缺 data[]。
  result = await getCustomProviderCatalog("p", {
    form: { baseUrl: "http://127.0.0.1:1234/v1" },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ models: [] }) }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "invalid-response");

  // data[] 条目缺 id。
  result = await getCustomProviderCatalog("p", {
    form: { baseUrl: "http://127.0.0.1:1234/v1" },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ data: [{ name: "no id" }] }) }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "invalid-response");

  // 缺 baseUrl（未保存且表单未填）。
  result = await getCustomProviderCatalog("p", { saved: null, form: {}, fetchImpl: fetchStub(() => okResponse([])).impl });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "missing-base-url");
});

test("AC-5：同 id 已保存条目能力位与显示名不变；已保存独有条目保留；不写配置", async () => {
  const savedModels = [
    { id: "saved-1", name: "我的保存名", reasoning: true, input: ["text", "image"], contextWindow: 32000, maxTokens: 4096 },
    { id: "saved-only", name: "仅已保存", contextWindow: 8192, maxTokens: 512 },
  ];
  const stub = fetchStub(() => okResponse(["saved-1", "brand-new"]));
  const result = await getCustomProviderCatalog("mylocal", {
    saved: { baseUrl: "http://127.0.0.1:1234/v1", apiKey: "", api: "openai-completions", models: savedModels },
    form: {},
    fetchImpl: stub.impl,
  });
  assert.equal(result.ok, true);
  const byId = Object.fromEntries(result.entries.map((e) => [e.id, e]));
  // 同 id：已保存的能力位与显示名不变。
  assert.equal(byId["saved-1"].name, "我的保存名");
  assert.equal(byId["saved-1"].reasoning, true);
  assert.equal(byId["saved-1"].contextWindow, 32000);
  assert.equal(byId["saved-1"].maxTokens, 4096);
  assert.deepEqual(byId["saved-1"].input, ["text", "image"]);
  assert.equal(byId["saved-1"].source, "saved");
  // 已保存但不在候选集的条目保留。
  assert.equal(byId["saved-only"].name, "仅已保存");
  // 无重复条目。
  assert.deepEqual(result.models, ["saved-1", "saved-only", "brand-new"]);
});

test("AC-5/AC-6：路由级——在线获取只补候选不写配置，在线条目能力位留白", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  // 先保存一个带能力位的自建来源。
  const saved = await post(routes, "/api/settings", {
    id: "mylocal", name: "本地", api: "openai-completions",
    baseUrl: "http://127.0.0.1:1234/v1",
    models: [{ id: "saved-1", name: "保留名", reasoning: true, contextWindow: 32000, maxTokens: 4096 }],
    enabledModels: ["saved-1"],
  });
  assert.equal(saved.status, 200, saved.body);
  const configBefore = JSON.stringify(await loadConfig());

  // 路由级在线获取：桩掉全局 fetch（模块默认 fetchImpl 在调用时读取全局）。
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchStub(() => okResponse(["saved-1", "brand-new"])).impl;
  try {
    const res = await post(routes, "/api/models", { provider: "mylocal", online: true });
    assert.equal(res.status, 200, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.supported, true);
    const byId = Object.fromEntries(body.entries.map((e) => [e.id, e]));
    assert.equal(byId["saved-1"].name, "保留名");
    assert.equal(byId["saved-1"].contextWindow, 32000);
    // AC-6：在线候选条目不携带能力位臆测值。
    const onlineEntry = byId["brand-new"];
    assert.equal(onlineEntry.source, "online");
    assert.ok(!("contextWindow" in onlineEntry), "在线条目不得臆测 contextWindow");
    assert.ok(!("maxTokens" in onlineEntry), "在线条目不得臆测 maxTokens");
    assert.ok(!("reasoning" in onlineEntry), "在线条目不得臆测 reasoning");
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 获取后配置原样：在线结果不写入配置。
  assert.equal(JSON.stringify(await loadConfig()), configBefore);
});

test("AC-3/AC-4：路由级——协议分档与失败原因经 HTTP 出口一致", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);

  // anthropic-messages：200 + 明确的不支持结果（不报错、不静默空列表）。
  const unsupported = await post(routes, "/api/models", {
    provider: "anylocal", online: true,
    baseUrl: "http://127.0.0.1:1234", api: "anthropic-messages",
  });
  assert.equal(unsupported.status, 200, unsupported.body);
  const parsedUnsupported = JSON.parse(unsupported.body);
  assert.equal(parsedUnsupported.supported, false);
  assert.equal(parsedUnsupported.reason, "protocol_not_supported");

  // 在线获取失败：400 + 英文 error + 机器可读 reason，不冒充成功。
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchStub(() => ({ ok: false, status: 502, json: async () => ({}) })).impl;
  try {
    const res = await post(routes, "/api/models", {
      provider: "broken", online: true, baseUrl: "http://127.0.0.1:1234/v1",
    });
    assert.equal(res.status, 400, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.reason, "http-502");
    assert.match(body.error, /^[A-Za-z]/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("mergeCustomCatalog：已保存条目原样保留、在线独有条目只带 id 与显示名", () => {
  const entries = mergeCustomCatalog(
    [{ id: "a", name: "A", reasoning: true }],
    ["a", "b"],
  );
  assert.deepEqual(entries, [
    { id: "a", name: "A", reasoning: true, source: "saved" },
    { id: "b", name: "b", source: "online" },
  ]);
  assert.deepEqual(mergeCustomCatalog([], []), []);
  assert.deepEqual(mergeCustomCatalog(null, ["x"]), [{ id: "x", name: "x", source: "online" }]);
});