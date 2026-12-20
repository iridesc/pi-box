// 票 #205（父 spec #202）：/api/settings 读写 providers.<id>.retry.maxRetries。
//
// 覆盖：
// - AC-1：POST 合法（0~100 整数，含数字字符串）写进 config.json 的
//         providers.<id>.retry；非法（负数/小数/非数字/超 100）返回 400 并说明原因；
// - AC-2：GET sources 读回 retry 字段，未配置时给默认值 8；
// - AC-3：未传 retry（旧客户端）不抹掉已有配置；改其它字段不影响 retry；
// - AC-4：maxRetries 为 0 时读回 0（不是 8）；缺省时读回 8。
//
// 路由口径与 test/model-limits-settings.test.mjs 一致：buildExtraRoutes + 假 harness，
// 隔离：临时 DATA_DIR / 工作区 / MCP 配置（pi-box-runtime-guard），不碰生产。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-retry-settings-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
const { writeFile } = await import("node:fs/promises");
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir()));
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"), "绝不使用生产数据目录");

const { initProvider } = await import("../src/model.mjs");
const { loadConfig } = await import("../src/io.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
await initProvider();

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
async function call(routes, req) {
  const res = mockRes();
  if (req.body !== undefined) {
    const payload = JSON.stringify(req.body);
    req[Symbol.asyncIterator] = async function* () { yield payload; };
  }
  await routes["/api/settings"].handler(req, res);
  return res;
}
const get = (routes) => call(routes, { method: "GET", headers: { host: "x" } });
const post = (routes, body) => call(routes, { method: "POST", headers: { host: "x" }, body });

/** GET 读回某来源的 retry.maxRetries。 */
async function readBack(routes, id) {
  const settings = JSON.parse((await get(routes)).body);
  const source = settings.sources.find((s) => s.id === id);
  return source?.retry?.maxRetries;
}

test.after(async () => { await rm(root, { recursive: true, force: true }); });

// ── AC-1 / AC-2 / AC-4：合法写入 + 读回 ─────────────────────────────────────

test("AC-1/AC-2/AC-4：POST 合法 maxRetries（数字与数字字符串）写入 config，GET 读回", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);

  let res = await post(routes, {
    id: "local-qwen", name: "本地 Qwen", api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "qwen-a" }],
    retry: { maxRetries: 5 },
  });
  assert.equal(res.status, 200, res.body);

  // 落盘核对：config.json 的 providers.<id>.retry.maxRetries。
  const cfg = await loadConfig();
  assert.equal(cfg.providers["local-qwen"].retry.maxRetries, 5);
  assert.equal(await readBack(routes, "local-qwen"), 5);

  // 数字字符串（界面输入框的值）也按数字解析。
  res = await post(routes, {
    id: "local-qwen", name: "本地 Qwen", api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "qwen-a" }],
    retry: { maxRetries: "0" },
  });
  assert.equal(res.status, 200, res.body);
  // AC-4：0 是合法值，读回 0（不是 8）。
  assert.equal(await readBack(routes, "local-qwen"), 0);

  // 边界值 100 合法。
  res = await post(routes, {
    id: "local-qwen", name: "本地 Qwen", api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "qwen-a" }],
    retry: { maxRetries: 100 },
  });
  assert.equal(res.status, 200, res.body);
  assert.equal(await readBack(routes, "local-qwen"), 100);
});

test("AC-1：内置来源也能配 retry", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  const res = await post(routes, {
    id: "deepseek", apiKey: "sk-test", retry: { maxRetries: 3 },
  });
  assert.equal(res.status, 200, res.body);
  const cfg = await loadConfig();
  assert.equal(cfg.providers.deepseek.retry.maxRetries, 3);
  assert.equal(await readBack(routes, "deepseek"), 3);
});

// ── AC-1：非法值 400 ────────────────────────────────────────────────────────

test("AC-1：非法 maxRetries（负数/小数/非数字/超 100）返回 400 并说明原因，配置不变", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  const base = {
    id: "local-qwen", name: "本地 Qwen", api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "qwen-a" }],
  };

  // 先落一个合法配置，确认 400 时不被破坏。
  let res = await post(routes, { ...base, retry: { maxRetries: 6 } });
  assert.equal(res.status, 200, res.body);

  for (const bad of [-1, 2.5, "abc", 101, "", null]) {
    res = await post(routes, { ...base, retry: { maxRetries: bad } });
    assert.equal(res.status, 400, `maxRetries=${String(bad)} 应 400，实际 ${res.status}：${res.body}`);
    const data = JSON.parse(res.body);
    assert.ok(String(data.error).includes("retry.maxRetries"), `错误要说明原因：${data.error}`);
  }
  // 非法请求不改动已存配置。
  assert.equal(await readBack(routes, "local-qwen"), 6);

  // retry 本身不是对象 → 400。
  res = await post(routes, { ...base, retry: 5 });
  assert.equal(res.status, 400);
  assert.ok(JSON.parse(res.body).error.includes("retry"));
});

// ── AC-3：旧客户端不传 retry 不抹掉已有配置 ────────────────────────────────

test("AC-3：未传 retry（旧客户端）保留已有配置；改其它字段不影响 retry", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  let res = await post(routes, {
    id: "local-qwen", name: "本地 Qwen", api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "qwen-a" }],
    retry: { maxRetries: 7 },
  });
  assert.equal(res.status, 200, res.body);

  // 旧客户端形状：不带 retry 字段，只改名字。
  res = await post(routes, {
    id: "local-qwen", name: "改名后的 Qwen", api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "qwen-a" }],
  });
  assert.equal(res.status, 200, res.body);
  const cfg = await loadConfig();
  assert.equal(cfg.providers["local-qwen"].retry.maxRetries, 7, "未传 retry 不得抹掉已有配置");
  assert.equal(await readBack(routes, "local-qwen"), 7);
});

// ── AC-2 / AC-4：缺省读回 8 ────────────────────────────────────────────────

test("AC-2/AC-4：未配置 retry 的来源 GET 读回默认值 8；0 读回 0", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  const res = await post(routes, {
    id: "local-plain", name: "无重试配置", api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "m" }],
  });
  assert.equal(res.status, 200, res.body);
  const settings = JSON.parse((await get(routes)).body);
  const plain = settings.sources.find((s) => s.id === "local-plain");
  assert.deepEqual(plain.retry, { maxRetries: 8 }, "未配置时给默认值 8");
});