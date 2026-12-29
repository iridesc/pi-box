// 票 #210（父 spec #208）：设置页按模型配置并发上限 + 展示占用与排队。
//
// 覆盖：
// - AC-1：非法上限（0 / 负数 / 非数字 / 空）不写入配置（merge 层丢弃 = 不限）；
// - AC-2：保存走 /api/settings 现有入口，保存后 GET 立即读回（保存即生效口径：
//         闸门每次取额度都重读 config.json，无需重启）；GET 附带 modelLimits +
//         gateStats（占用 / 排队数）；
// - AC-3：内置来源与自建来源都能配（同一张 modelLimits 表）；
// - AC-5：移除模型 / 删除来源后，失效的上限配置不残留。
//
// 前端收集/校验（collectModelLimits / modelLimitStatsText）用既有 seam：
// 从 web/app.js 逐字切片进 vm 执行（同 mcp-panel-parallel-fetch.test.mjs）。
//
// 隔离：临时 DATA_DIR / 工作区 / MCP 配置（pi-box-runtime-guard），不碰生产。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import vm from "node:vm";
import { loadFrontendSource } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const root = await mkdtemp(join(tmpdir(), "pibox-model-limits-settings-"));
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
const { loadConfig, mergeSourceModelLimits, dropSourceModelLimits } = await import("../src/io.mjs");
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

// ── AC-1（纯函数口径）：merge 层丢弃非法值 = 不限，不写坏值 ──────────────────

test("AC-1：mergeSourceModelLimits 只写正整数；0 / 负数 / 非数字 / 空一律不写", () => {
  const merged = mergeSourceModelLimits(
    { "other/m": { maxConcurrency: 3 } },
    "src", ["m1", "m2", "m3", "m4", "m5"],
    { m1: 2, m2: "4", m3: 0, m4: -1, m5: "abc" },
  );
  assert.deepEqual(merged["src/m1"], { maxConcurrency: 2 }, "正整数写入");
  assert.deepEqual(merged["src/m2"], { maxConcurrency: 4 }, "数字字符串写入");
  assert.equal(merged["src/m3"], undefined, "0 不写（= 不限）");
  assert.equal(merged["src/m4"], undefined, "负数不写");
  assert.equal(merged["src/m5"], undefined, "非数字不写");
  assert.deepEqual(merged["other/m"], { maxConcurrency: 3 }, "其它来源的条目不动");
});

test("AC-5：merge 时移除模型的旧条目自动消失；dropSourceModelLimits 清掉整个来源", () => {
  const old = { "src/m1": { maxConcurrency: 2 }, "src/m2": { maxConcurrency: 5 }, "other/m": { maxConcurrency: 1 } };
  // merge 语义：该来源的条目以本次提交为准 —— 提交的模型里没 m2 → m2 消失。
  const merged = mergeSourceModelLimits(old, "src", ["m1", "m2"], { m1: 2 });
  assert.deepEqual(Object.keys(merged).sort(), ["other/m", "src/m1"], "m2 未提交 → 条目消失");
  const dropped = dropSourceModelLimits(old, "src");
  assert.deepEqual(Object.keys(dropped), ["other/m"], "删除来源后不残留");
});

// ── AC-2 / AC-3（路由口径）：现有保存入口 + 立即读回 + 占用/排队展示数据 ─────

test("AC-2 / AC-3：POST /api/settings 保存上限 → GET 立即读回 modelLimits + gateStats", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);

  // 自建来源：模型 + 上限一起保存（AC-3：自建来源可配）。
  let res = await post(routes, {
    id: "local-qwen", name: "本地 Qwen", api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1",
    models: [{ id: "qwen-a" }, { id: "qwen-b" }],
    modelLimits: { "qwen-a": 2 },
  });
  assert.equal(res.status, 200, res.body);

  let settings = JSON.parse((await get(routes)).body);
  assert.deepEqual(settings.modelLimits["local-qwen/qwen-a"], { maxConcurrency: 2 });
  assert.equal(settings.modelLimits["local-qwen/qwen-b"], undefined, "未配的模型不限");
  // AC-2：占用 / 排队展示数据（无闸门探针时为 0，形状必须存在）。
  assert.deepEqual(settings.gateStats["local-qwen/qwen-a"], { holders: 0, queued: 0 });

  // 内置来源：同一个保存入口、同一张 modelLimits 表（AC-3：内置来源可配）。
  res = await post(routes, {
    id: "anthropic", enabledModels: ["claude-x"],
    modelLimits: { "claude-x": 1 },
  });
  assert.equal(res.status, 200, res.body);
  settings = JSON.parse((await get(routes)).body);
  assert.deepEqual(settings.modelLimits["anthropic/claude-x"], { maxConcurrency: 1 });

  // 保存即生效的持久层证据：磁盘上的 config.json 里就有 modelLimits。
  const disk = JSON.parse(await readFile(join(process.env.PI_BOXD_DATA_DIR, "config.json"), "utf-8"));
  assert.deepEqual(disk.modelLimits["local-qwen/qwen-a"], { maxConcurrency: 2 });
});

test("AC-1（路由口径）：非法上限值不写入；保存后仍读不到坏值", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  const res = await post(routes, {
    id: "bad-limits", api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1",
    models: [{ id: "m" }],
    modelLimits: { m: 0 },
  });
  assert.equal(res.status, 200, res.body);
  const settings = JSON.parse((await get(routes)).body);
  assert.equal(settings.modelLimits["bad-limits/m"], undefined, "0 按不限处理，不写坏值");
  const cfg = await loadConfig();
  assert.equal(cfg.modelLimits["bad-limits/m"], undefined);
});

test("AC-5（路由口径）：移除模型后条目消失；删除来源后该来源条目不残留", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  await post(routes, {
    id: "cleanup-src", api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1",
    models: [{ id: "m1" }, { id: "m2" }],
    modelLimits: { m1: 2, m2: 3 },
  });
  // 移除 m2 再保存：m2 的上限不残留。
  await post(routes, {
    id: "cleanup-src", api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1",
    models: [{ id: "m1" }],
    modelLimits: { m1: 2 },
  });
  let settings = JSON.parse((await get(routes)).body);
  assert.equal(settings.modelLimits["cleanup-src/m2"], undefined, "移除模型 → 上限条目消失");
  assert.deepEqual(settings.modelLimits["cleanup-src/m1"], { maxConcurrency: 2 });

  // 删除来源：该来源条目全清，其它来源不受影响。
  const del = await call(routes, "/api/settings/delete", {
    method: "POST", headers: { host: "x" }, body: { provider: "cleanup-src" },
  });
  assert.equal(del.status, 200, del.body);
  settings = JSON.parse((await get(routes)).body);
  assert.equal(settings.modelLimits["cleanup-src/m1"], undefined, "删除来源 → 上限不残留");
  assert.deepEqual(settings.modelLimits["local-qwen/qwen-a"], { maxConcurrency: 2 }, "其它来源不受影响");
});

// ── 前端 seam：app.js 的收集/校验与展示文本 ─────────────────────────────────

const APP_JS = join(dirname(fileURLToPath(import.meta.url)), "..", "web", "app.js");
const appSource = await loadFrontendSource();

/** 从 app.js 按 `function <name>(` 切出完整函数源码（同 mcp-panel 测试的做法）。 */
function sliceFunction(name) {
  const anchor = appSource.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  let i = anchor + `function ${name}`.length;
  let parens = 0;
  for (; i < appSource.length; i += 1) {
    if (appSource[i] === "(") parens += 1;
    else if (appSource[i] === ")") { parens -= 1; if (parens === 0) break; }
  }
  const bodyStart = appSource.indexOf("{", i);
  let depth = 0;
  for (let j = bodyStart; j < appSource.length; j += 1) {
    if (appSource[j] === "{") depth += 1;
    else if (appSource[j] === "}") { depth -= 1; if (depth === 0) return appSource.slice(anchor, j + 1); }
  }
  throw new Error(`函数 ${name} 的源码没切完`);
}

/** collectModelLimits：留空 = 不限；正整数通过；其它拒绝（AC-1）。 */
function runCollect(cfgModelLimits, modelIds) {
  const sandbox = { t, cfgModelLimits };
  vm.createContext(sandbox);
  vm.runInContext(sliceFunction("collectModelLimits"), sandbox);
  // vm 跨 realm 对象的原型不同：JSON 往返后再比较。
  return JSON.parse(JSON.stringify(sandbox.collectModelLimits(modelIds)));
}

test("前端 AC-1：collectModelLimits 留空=不限、正整数通过、非法输入被拒绝", () => {
  assert.deepEqual(runCollect({}, ["m1"]), { limits: {} }, "留空 → 不限（不写）");
  assert.deepEqual(runCollect({ m1: "2" }, ["m1"]), { limits: { m1: "2" } }, "正整数通过");
  const bad = runCollect({ m1: "0" }, ["m1"]);
  assert.match(bad.error, /正整数/, "0 被拒绝");
  assert.match(runCollect({ m1: "-1" }, ["m1"]).error, /正整数/);
  assert.match(runCollect({ m1: "abc" }, ["m1"]).error, /正整数/);
  assert.match(runCollect({ m1: "1.5" }, ["m1"]).error, /正整数/);
});

/** modelLimitStatsText：未配上限 → 「不限」（AC-4）；已配 → 占用/上限/排队。 */
function runStatsText(cfgSettings, sourceId, modelId) {
  const sandbox = { t, cfgSettings };
  vm.createContext(sandbox);
  vm.runInContext(sliceFunction("modelLimitStatsText"), sandbox);
  return sandbox.modelLimitStatsText(sourceId, modelId);
}

test("前端 AC-2 / AC-4：未配上限显示「不限」；已配显示占用/上限/排队", () => {
  const settings = {
    modelLimits: { "src/m1": { maxConcurrency: 2 } },
    gateStats: { "src/m1": { holders: 1, queued: 3 } },
  };
  assert.equal(runStatsText(settings, "src", "m2"), "不限", "未配置 → 不限（AC-4）");
  assert.equal(runStatsText({}, "src", "m1"), "不限", "无配置表 → 不限");
  assert.equal(
    runStatsText(settings, "src", "m1"),
    "占用 1 / 上限 2 / 排队 3",
    "已配置 → 占用/上限/排队（AC-2）",
  );
});
// ── F-1 回归（真实加载路径）：已存上限回填 → 未动表单保存不丢配置 ─────────

/** 在同一个 vm 沙箱里跑多个 app.js 顶层函数（共享状态），返回调用结果。 */
function runAppFunctions(names, callName, args) {
  const sandbox = { t,};
  vm.createContext(sandbox);
  for (const name of names) vm.runInContext(sliceFunction(name), sandbox);
  sandbox.cfgSettings = runAppFunctions._settings;
  const out = sandbox[callName](...args);
  return JSON.parse(JSON.stringify(out ?? null));
}

test("F-1：已存上限从 GET 响应回填；未动表单再保存不丢配置（真实加载路径）", async () => {
  const routes = buildExtraRoutes(fakeHarness(), {}, null);
  // 1) 保存带上限的来源。
  await post(routes, {
    id: "roundtrip-src", api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1",
    models: [{ id: "m1" }, { id: "m2" }],
    modelLimits: { m1: 2, m2: 3 },
  });

  // 2) 真实加载：GET /api/settings 的响应就是前端的 cfgSettings。
  const settings = JSON.parse((await get(routes)).body);
  const source = settings.sources.find((s) => s.id === "roundtrip-src");

  // 3) 回填（F-1 修复点）：selectSource 走的就是 initModelLimits(source)。
  runAppFunctions._settings = settings;
  const backfilled = runAppFunctions(["sourceModelIds", "initModelLimits"], "initModelLimits", [source]);
  assert.deepEqual(backfilled, { m1: "2", m2: "3" }, "已存上限回填到输入状态（不再恒为空）");

  // 4) 用户没动上限输入、只改了别的字段 → 收集到的仍是已存值 → 再保存不丢。
  runAppFunctions._settings = settings;
  const sandbox = { t,};
  vm.createContext(sandbox);
  for (const name of ["sourceModelIds", "initModelLimits", "collectModelLimits"]) {
    vm.runInContext(sliceFunction(name), sandbox);
  }
  sandbox.cfgSettings = settings;
  sandbox.cfgModelLimits = sandbox.initModelLimits(source);
  const collected = JSON.parse(JSON.stringify(sandbox.collectModelLimits(source.models.map((m) => m.id))));
  assert.deepEqual(collected.limits, { m1: "2", m2: "3" }, "未动表单收集到已存值（不是空 → 不会抹掉）");

  // 5) 带着收集结果再保存一次（模拟改无关字段后保存）→ 上限原样保留。
  await post(routes, {
    id: "roundtrip-src", api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1",
    name: "改了个名字",
    models: [{ id: "m1" }, { id: "m2" }],
    modelLimits: collected.limits,
  });
  const after = JSON.parse((await get(routes)).body);
  assert.deepEqual(after.modelLimits["roundtrip-src/m1"], { maxConcurrency: 2 }, "保存无关字段后上限不丢");
  assert.deepEqual(after.modelLimits["roundtrip-src/m2"], { maxConcurrency: 3 });
});
