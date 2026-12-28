// 票 #666（父 spec #664）：模型组（modelGroups）配置形状 + 设置 API 读写。
//
// 覆盖：
// - AC-1/AC-2：顶层 modelGroups 是有序数组；保存往返原样保留（v4 归一化显式挑字段）；
//   保存来源（POST /api/settings 带来源字段）不抹掉组列表；
// - AC-3：归一化口径与 modelLimits 一致——非法项（缺 id / 空 models / 非数组 /
//   成员不是已配置模型）丢弃而不报错；成员跨提供商允许；
// - AC-4：/api/settings GET 返回组列表；POST 保存整份组列表，保存后立即生效；
// - AC-7：defaultModel 不接受 group:<组 id>。
//
// 隔离：数据目录 / 工作区 / MCP 配置全部指向 mkdtemp 临时目录（pi-box-runtime-guard）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-model-groups-"));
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

assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"), "绝不使用生产数据目录");

const { initProvider } = await import("../src/model.mjs");
const { loadConfig, saveConfig } = await import("../src/io.mjs");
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
async function call(routes, name, req) {
  const res = mockRes();
  if (req.body !== undefined) {
    const payload = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    req[Symbol.asyncIterator] = async function* () { yield payload; };
  }
  await routes[name].handler(req, res);
  return res;
}
const get = (routes) => call(routes, "/api/settings", { method: "GET", headers: { host: "x" } });
const post = (routes, body) => call(routes, "/api/settings", { method: "POST", headers: { host: "x" }, body });

test.after(async () => { await rm(root, { recursive: true, force: true }); });

// ── AC-1 / AC-2：配置形状 + 保存往返不丢 ────────────────────────────────────

test("AC-1 / AC-2：saveConfig → loadConfig 往返保留 modelGroups（形状与顺序）", async () => {
  await saveConfig({
    version: 4,
    defaultModel: null,
    providers: {
      "local-a": { baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "m1" }] },
      openai: { enabledModels: ["gpt-4o"] },
    },
    modelGroups: [
      { id: "main", name: "主力组", models: ["local-a/m1", "openai/gpt-4o"] },
      { id: "backup", name: "备用", models: ["local-a/m1"] },
    ],
  });
  const cfg = await loadConfig();
  assert.deepEqual(cfg.modelGroups, [
    { id: "main", name: "主力组", models: ["local-a/m1", "openai/gpt-4o"] },
    { id: "backup", name: "备用", models: ["local-a/m1"] },
  ], "往返后原样保留（顺序即优先级）");
});

test("AC-2：保存来源（POST /api/settings 带来源字段）不抹掉 modelGroups", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  let res = await post(routes, { modelGroups: [{ id: "g1", name: "组一", models: ["openai/gpt-4o"] }] });
  assert.equal(res.status, 200, res.body);
  // 再保存一个来源（走另一条保存路径）——组列表必须原样保留。
  res = await post(routes, { id: "local-x", api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "mx" }] });
  assert.equal(res.status, 200, res.body);
  const cfg = await loadConfig();
  assert.deepEqual(cfg.modelGroups, [{ id: "g1", name: "组一", models: ["openai/gpt-4o"] }],
    "保存来源不抹掉组列表");
});

// ── AC-3：非法项丢弃而不报错（与 modelLimits 同口径）─────────────────────────

test("AC-3：非法项丢弃（缺 id / 空 models / 非数组 / 成员未配置），不报错", async () => {
  await saveConfig({
    version: 4,
    defaultModel: null,
    providers: { p: { models: [{ id: "m" }, { id: "n" }] } },
    modelGroups: [
      { id: "", name: "缺 id", models: ["p/m"] },                    // 缺 id → 丢
      { name: "无 id 字段", models: ["p/m"] },                        // 缺 id → 丢
      { id: "empty", name: "空成员", models: [] },                    // 空 models → 丢
      { id: "notarray", name: "非数组", models: "p/m" },              // models 非数组 → 丢
      "just-a-string",                                                // 非对象 → 丢
      { id: "badmember", name: "成员未配置", models: ["p/ghost"] },   // 成员不是已配置模型 → 成员丢 → 组空 → 丢
      { id: "mixed", name: "混合", models: ["p/ghost", "p/n", "p/m", "p/n"] }, // 丢非法/重复成员，保序
    ],
  });
  const cfg = await loadConfig();
  assert.deepEqual(cfg.modelGroups, [
    { id: "mixed", name: "混合", models: ["p/n", "p/m"] },
  ], "只剩合法项，成员保序去重");
});

test("AC-3：modelGroups 整体非数组 → 归一化成空列表，不报错", async () => {
  await saveConfig({ version: 4, defaultModel: null, providers: {}, modelGroups: { nope: true } });
  const cfg = await loadConfig();
  assert.deepEqual(cfg.modelGroups, [], "非数组 → 空列表");
  await saveConfig({ version: 4, defaultModel: null, providers: {} });
  const cfg2 = await loadConfig();
  assert.deepEqual(cfg2.modelGroups, [], "缺字段 → 空列表");
});

// ── AC-4：设置 API 读写 + 保存即生效 ────────────────────────────────────────

test("AC-4：GET 返回组列表；POST 保存整份组列表（新增 / 改名 / 调序 / 删组 / 增删成员）", async () => {
  // 成员校验基准：先把两个内置来源配好（enabledModels），再验组的读写。
  await saveConfig({
    version: 4, defaultModel: null,
    providers: { openai: { enabledModels: ["gpt-4o"] }, anthropic: { enabledModels: ["claude-x"] } },
  });
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  // 初始：无组
  assert.deepEqual(JSON.parse((await get(routes)).body).modelGroups, []);
  // 新增两组（跨提供商成员）。
  let res = await post(routes, {
    modelGroups: [
      { id: "g1", name: "组一", models: ["openai/gpt-4o"] },
      { id: "g2", name: "组二", models: ["anthropic/claude-x"] },
    ],
  });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse((await get(routes)).body).modelGroups, [
    { id: "g1", name: "组一", models: ["openai/gpt-4o"] },
    { id: "g2", name: "组二", models: ["anthropic/claude-x"] },
  ]);
  // 改名 + 调序 + 删组 + 增删成员：POST 整份列表即最终状态。
  res = await post(routes, {
    modelGroups: [
      { id: "g2", name: "组二改名", models: ["anthropic/claude-x", "openai/gpt-4o"] },
    ],
  });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse((await get(routes)).body).modelGroups, [
    { id: "g2", name: "组二改名", models: ["anthropic/claude-x", "openai/gpt-4o"] },
  ], "整份列表替换：g1 删除、g2 改名加成员");
  // 保存即生效的持久层证据：磁盘 config.json 里就是新列表。
  const disk = JSON.parse(await readFile(join(process.env.PI_BOXD_DATA_DIR, "config.json"), "utf-8"));
  assert.equal(disk.modelGroups.length, 1);
});

test("AC-4：POST 保存的非法组项按归一化口径丢弃（不写坏值、不报错）", async () => {
  await saveConfig({
    version: 4, defaultModel: null,
    providers: { openai: { enabledModels: ["gpt-4o"] } },
  });
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  const res = await post(routes, {
    modelGroups: [
      { id: "bad", models: [] },
      { id: "ok", name: "合法", models: ["openai/gpt-4o"] },
    ],
  });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body).modelGroups, [{ id: "ok", name: "合法", models: ["openai/gpt-4o"] }]);
});

// ── AC-7：defaultModel 不接受 group:<组 id> ─────────────────────────────────

test("AC-7：defaultModel 不能填 group:<组 id>（/api/settings/default 拒绝）", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  await post(routes, { modelGroups: [{ id: "g1", name: "组一", models: ["openai/gpt-4o"] }] });
  const res = await call(routes, "/api/settings/default", {
    method: "POST", headers: { host: "x" },
    body: { provider: "group:g1", modelId: "" },
  });
  assert.equal(res.status, 400, "group: 引用被当作未知来源拒绝");
  const cfg = await loadConfig();
  assert.equal(cfg.defaultModel, null, "默认模型未被写入组引用");
});