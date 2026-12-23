// 票 #440：允许保存没有模型的提供商（放开「至少一个模型」校验）。
//
// 覆盖：
// - AC-2/AC-5：POST /api/settings 接受 models:[] 的自建来源；
//   与本次放开无关的校验（baseUrl 必填、协议非法、id 非法）仍 400；
// - AC-3：保存后 GET /api/settings 原样返回该来源（models:[]）；
//   POST /api/models 对该来源返回 models:[]（不 400）；
//   refreshProvider/initProvider 面对 0 模型来源不抛错。
//
// 路由口径与 test/retry-settings.test.mjs 一致：buildExtraRoutes + 假 harness；
// 隔离：临时 DATA_DIR / 工作区 / MCP 配置（pi-box-runtime-guard），不碰生产。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-empty-provider-"));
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

const { initProvider, refreshProvider } = await import("../src/model.mjs");
const { loadConfig } = await import("../src/io.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
await initProvider();

test.after(async () => { await rm(root, { recursive: true, force: true }); });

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

test("AC-2：POST /api/settings 保存 models:[] 的自建来源（含空壳新建）", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);

  // 空壳新建：只有 id + baseUrl + 协议，没有 models。
  let res = await post(routes, "/api/settings", {
    id: "empty-shell", name: "空壳", api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1",
  });
  assert.equal(res.status, 200, res.body);

  // 显式 models:[]（把模型全删光后保存的路径）。
  res = await post(routes, "/api/settings", {
    id: "emptied", name: "清空", api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v2", models: [], enabledModels: [],
  });
  assert.equal(res.status, 200, res.body);
  const parsed = JSON.parse(res.body);
  assert.deepEqual(parsed.models, []);
});

test("AC-5：与放开无关的校验仍照旧 400", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);

  // baseUrl 必填。
  let res = await post(routes, "/api/settings", {
    id: "nobody", api: "openai-completions", models: [],
  });
  assert.equal(res.status, 400, res.body);

  // 协议非法。
  res = await post(routes, "/api/settings", {
    id: "badapi", baseUrl: "http://x/v1", api: "grpc", models: [],
  });
  assert.equal(res.status, 400, res.body);

  // id 非法（大写字母开头）。
  res = await post(routes, "/api/settings", {
    id: "Bad Id", baseUrl: "http://x/v1", api: "openai-completions", models: [],
  });
  assert.equal(res.status, 400, res.body);
});

test("AC-3：0 模型来源保存后 GET /api/settings 与 POST /api/models 正常", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);

  const res = await post(routes, "/api/settings", {
    id: "roundtrip", name: "往返", api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1", models: [],
  });
  assert.equal(res.status, 200, res.body);

  // GET 原样返回该来源，models:[]。
  const settings = JSON.parse((await call(routes, "/api/settings", { method: "GET", headers: { host: "x" } })).body);
  const source = settings.sources.find((s) => s.id === "roundtrip");
  assert.ok(source, "GET /api/settings 应返回 0 模型来源");
  assert.deepEqual(source.models, []);

  // POST /api/models 对该来源返回 models:[]，不 400。
  const catalog = JSON.parse((await post(routes, "/api/models", { provider: "roundtrip" })).body);
  assert.deepEqual(catalog.models, []);
  assert.equal(catalog.source, "source");
});

test("AC-3：initProvider/refreshProvider 面对 0 模型来源不抛错", async () => {
  // 前一个测试已把 roundtrip（models:[]）写进 config；再放一个有模型的来源，
  // 确保有模型来源正常加载、0 模型来源被跳过且不污染默认模型。
  const { saveConfig } = await import("../src/io.mjs");
  const cfg = await loadConfig();
  await saveConfig({
    ...cfg,
    providers: {
      ...cfg.providers,
      "real-one": {
        name: "有模型", baseUrl: "http://127.0.0.1:9/v3", api: "openai-completions",
        apiKey: "", models: [{ id: "m1" }], enabledModels: ["m1"],
      },
    },
  });

  const hasReal = await refreshProvider(); // 内部即 initProvider，不抛错即通过
  assert.equal(hasReal, true);
});