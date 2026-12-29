// 票 #454：定时任务卡片上直接切换启用/停用（不进编辑弹窗）+ 只改 enabled 的端点。
//
// 覆盖（逐条对应 issue 的 AC）：
// - AC-1：卡片上是可点的启用/停用控件，点它不打开编辑弹窗，直接调用后端；
//         成功后卡片立即反映新状态（票 #565：控件由文字徽标换成滑动开关，
//         状态断言从徽标文字/enabled 类等改写为 aria-checked，口径不放宽）。
// - AC-2：新增「只改 enabled」端点 /api/schedules/enabled；只动该任务的 enabled，
//         其它字段（name/rule/cron/command/llm/log）与其它任务一概不动；
//         不存在的 id → 404 + 中文错误。
// - AC-3：停用后 nextScheduleRun 为 null（不再被调度），启用后恢复算出下次执行时间。
// - AC-5：切换不触发运行、不改其它配置。
// - AC-6：两个方向各一条回归测试 + 其它字段未被改动的断言。
//
// 运行时隔离：临时工作区 / 项目目录 / 数据目录，绝不触碰生产数据目录。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const root = await mkdtemp(join(tmpdir(), "pibox-schedule-toggle-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
await mkdir(join(root, "workspace"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await mkdir(join(root, "data"), { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

// 隔离断言——绝不触碰生产数据目录。
assert.ok(root.startsWith(tmpdir()), "临时根目录应在系统 tmpdir 下");
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"), "绝不能指向生产数据目录");

const PROJECT = "sched-toggle";
await mkdir(join(root, "workspace", PROJECT), { recursive: true });

const { setScheduleEnabled, listSchedules, nextScheduleRun } = await import("../src/schedules.mjs");
const { buildExtraRoutes } = await import("../src/routes.mjs");
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
const { ScheduleStores, writeFamilyDoc, snapshotConfigDoc } = await import("../src/config-docs.mjs");

bindTestConfigDocs();

/** 写一份包含两条任务的定时任务 store（一条启用、一条停用）。 */
async function seedStore() {
  const schedules = [
    {
      id: "s-on",
      name: "启用的任务",
      prompt: "干活",
      rule: { type: "daily", time: "09:00" },
      cron: "0 9 * * *",
      timezone: "Asia/Shanghai",
      enabled: true,
      sessionMode: "assistant",
      command: null,
      llm: { prompt: "干活", agent: "assistant", session: "ephemeral", onCommandFailure: "run" },
      log: { retentionDays: 7 },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      cursorAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "s-off",
      name: "停用的任务",
      prompt: "别跑",
      rule: { type: "interval", every: 15, unit: "minute" },
      timezone: "Asia/Shanghai",
      enabled: false,
      sessionMode: "assistant",
      command: { run: "echo hi", timeoutSec: 60 },
      llm: null,
      log: { retentionDays: 3 },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      cursorAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  await writeFamilyDoc(ScheduleStores, PROJECT, { version: 1, schedules, runs: [] });
  return schedules;
}

async function readStore() {
  return snapshotConfigDoc(ScheduleStores, PROJECT);
}

// ── AC-2 / AC-3 / AC-5：后端「只改 enabled」 ─────────────────────────

test("AC-2/AC-6：true→false 只改 enabled，其它字段与其它任务原封不动", async () => {
  const seeded = await seedStore();
  const before = seeded[0];
  const result = await setScheduleEnabled(PROJECT, "s-on", false);
  assert.equal(result.enabled, false);
  assert.equal(result.nextRunAt, null, "停用后不再被调度（AC-3）");

  const after = (await readStore()).schedules;
  const changed = after.find((item) => item.id === "s-on");
  assert.equal(changed.enabled, false);
  for (const key of ["name", "rule", "timezone", "sessionMode", "command", "llm", "log", "createdAt", "cursorAt"]) {
    assert.deepEqual(changed[key], before[key], `字段 ${key} 不应被改动`);
  }
  // 其它任务完全不受影响。
  assert.deepEqual(after.find((item) => item.id === "s-off"), seeded[1]);
});

test("AC-2/AC-3/AC-6：false→true 只改 enabled，并恢复算出下次执行时间", async () => {
  const seeded = await seedStore();
  const before = seeded[1];
  const result = await setScheduleEnabled(PROJECT, "s-off", true);
  assert.equal(result.enabled, true);
  assert.ok(result.nextRunAt, "启用后应重新算出下次执行时间（AC-3）");

  const after = (await readStore()).schedules;
  const changed = after.find((item) => item.id === "s-off");
  assert.equal(changed.enabled, true);
  for (const key of ["name", "rule", "timezone", "sessionMode", "command", "llm", "log", "createdAt", "cursorAt"]) {
    assert.deepEqual(changed[key], before[key], `字段 ${key} 不应被改动`);
  }
  const listed = (await listSchedules(PROJECT)).schedules;
  assert.equal(listed.find((item) => item.id === "s-off").enabled, true);
  assert.equal(listed.find((item) => item.id === "s-on").enabled, true);
});

test("AC-2：不存在的 id 抛明确中文错误（路由层转 404）", async () => {
  await seedStore();
  await assert.rejects(() => setScheduleEnabled(PROJECT, "nope", false), /Schedule not found/);
  const store = await readStore();
  assert.equal(store.schedules.length, 2, "失败的调用不应改动任何任务");
});

test("AC-2：enabled 不是布尔值 → 入口直接报错，不隐式兜底", async () => {
  await seedStore();
  await assert.rejects(() => setScheduleEnabled(PROJECT, "s-on", "yes"), /enabled must be a boolean/);
});

// ── AC-2：HTTP 端点 ────────────────────────────────────────────────

function mockRes() {
  return {
    status: null, headers: null, body: "", ended: false,
    writeHead(code, headers) { this.status = code; this.headers = headers; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; this.ended = true; return this; },
  };
}

async function call(path, body) {
  const routes = buildExtraRoutes({}, {}, null);
  const route = routes[path];
  assert.ok(route, `路由不存在：${path}`);
  const payload = JSON.stringify(body);
  const req = {
    method: "POST",
    url: path,
    headers: { host: "x" },
    [Symbol.asyncIterator]: async function* () { yield payload; },
  };
  const res = mockRes();
  await route.handler(req, res);
  return res;
}

test("AC-2：POST /api/schedules/enabled 切换成功并回传新状态", async () => {
  await seedStore();
  const res = await call("/api/schedules/enabled", { project: PROJECT, id: "s-on", enabled: false });
  assert.equal(res.status, 200);
  const data = JSON.parse(res.body);
  assert.equal(data.ok, true);
  assert.equal(data.schedule.enabled, false);
  assert.equal((await readStore()).schedules.find((item) => item.id === "s-on").enabled, false);
});

test("AC-2：不存在的 id → 404 + 中文错误", async () => {
  await seedStore();
  const res = await call("/api/schedules/enabled", { project: PROJECT, id: "nope", enabled: true });
  assert.equal(res.status, 404);
  assert.match(JSON.parse(res.body).error, /Schedule not found/);
});

test("AC-2：enabled 不是布尔值 → 400；项目不存在 → 404", async () => {
  await seedStore();
  const bad = await call("/api/schedules/enabled", { project: PROJECT, id: "s-on", enabled: "yes" });
  assert.equal(bad.status, 400);
  const missing = await call("/api/schedules/enabled", { project: "no-such-project", id: "s-on", enabled: true });
  assert.equal(missing.status, 404);
});

// ── AC-1 / AC-6：卡片渲染与切换 ────────────────────────────────────
// 沿用既有 seam：从前端源码切出真实实现（逐字）+ 最小 DOM 垫片。

const source = await loadFrontendSource();

function createFakeDom() {
  class FakeNode {
    constructor(kind) {
      this.kind = kind;
      this.childNodes = [];
      this.parentNode = null;
      this.className = "";
      this._text = "";
      this.onclick = null;
      this.disabled = false;
      this._attrs = {};
      this._listeners = new Map();
    }
    setAttribute(name, value) { this._attrs[name] = String(value); }
    getAttribute(name) { return this._attrs[name] ?? null; }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    // 票 #565：开关状态/交互走 aria-checked + click 监听（不再是 onclick 文字徽标），
    // click 返回全部监听 promise，便于 await 异步 onChange。
    click() {
      return Promise.all([...(this._listeners.get("click") ?? [])].map((fn) => fn({ type: "click", target: this })));
    }
    get textContent() {
      if (this.kind === "text") return this._text;
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(value) {
      this._text = String(value ?? "");
      if (this.kind === "text") return;
      this.childNodes = [];
      if (this._text) this.appendChild(document.createTextNode(this._text));
    }
    appendChild(node) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.push(node);
      return node;
    }
    removeChild(node) {
      const i = this.childNodes.indexOf(node);
      if (i >= 0) { this.childNodes.splice(i, 1); node.parentNode = null; }
      return node;
    }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    replaceChildren(...nodes) {
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    }
    querySelectorAll(selector) {
      const [tag, ...classes] = String(selector).trim().split(".");
      const out = [];
      const match = (node) => {
        if (node.kind !== "element") return false;
        if (tag && String(node.tagName ?? "").toLowerCase() !== tag.toLowerCase()) return false;
        const own = String(node.className).split(/\s+/);
        return classes.every((cls) => own.includes(cls));
      };
      const walk = (node) => {
        for (const c of node.childNodes) { if (match(c)) out.push(c); walk(c); }
      };
      walk(this);
      return out;
    }
  }
  const document = {
    createElement(tag) {
      const node = new FakeNode("element");
      node.tagName = String(tag).toUpperCase();
      return node;
    },
    createTextNode(text) {
      const node = new FakeNode("text");
      node._text = String(text ?? "");
      return node;
    },
  };
  return { document };
}

/** 造一个只含本票所需依赖的前端运行时（真实实现逐字切片）。 */
function makeRuntime({ schedules, fetchCalls, failEnabledToggle = false }) {
  const { document } = createFakeDom();
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const schedulesCache = { demo: schedules };
  const scheduleRunsCache = {};
  // 「服务端」状态：假的 fetch 端点会真的改它，reloadSchedules 再读回来。
  const server = { demo: schedules.map((item) => ({ ...item })) };
  const src = [
    // sliceFunction 从 "function name(" 切，会丢掉 async 前缀，这里补回。
    `async ${sliceFunction(source, "setScheduleEnabled")}`,
    // 票 #565：卡片启用/停用改用滑动开关组件，求值环境里用真实实现。
    sliceFunction(source, "toggleSwitchChecked"),
    sliceFunction(source, "setToggleSwitchChecked"),
    sliceFunction(source, "setToggleSwitchLabel"),
    sliceFunction(source, "toggleSwitch"),
    sliceFunction(source, "scheduleToggleLabel"),
    sliceFunction(source, "fillScheduleList"),
    "return { setScheduleEnabled, fillScheduleList };",
  ].join("\n");
  const runtime = new Function(
    "document", "el", "fetch", "schedulesCache", "scheduleRunsCache", "selected",
    "scheduleKindLabel", "timezoneLabel", "formatDateTime", "runStatusLabel",
    "openScheduleEditor", "openScheduleLog", "reloadSchedules", "refresh", "render",
    src,
  )(
    document, el,
    async (url, options) => {
      fetchCalls.push({ url, options });
      if (url === "/api/schedules/enabled") {
        if (failEnabledToggle) return { ok: false, json: async () => ({ error: "服务器错误" }) };
        const payload = JSON.parse(options.body);
        server[payload.project] = (server[payload.project] ?? []).map((item) =>
          item.id === payload.id ? { ...item, enabled: payload.enabled } : item);
      }
      return { ok: true, json: async () => ({ ok: true, schedule: {} }) };
    },
    schedulesCache, scheduleRunsCache, null,
    (s) => s.kind ?? "llm",
    (v) => v,
    () => "",
    () => null,
    () => {},
    () => {},
    async () => { schedulesCache.demo = server.demo.map((item) => ({ ...item })); },
    async () => {},
    () => {},
  );
  return { ...runtime, document, el, schedulesCache };
}

test("AC-1/AC-6：卡片开关按 enabled 渲染出启用/停用两种态（滑动开关，无控件文字）", () => {
  const schedules = [
    { id: "a", name: "启用中", enabled: true, kind: "llm" },
    { id: "b", name: "已停用", enabled: false, kind: "llm" },
  ];
  const fetchCalls = [];
  const rt = makeRuntime({ schedules, fetchCalls });
  const body = rt.document.createElement("div");
  rt.fillScheduleList(body, "demo", schedules);
  const switches = body.querySelectorAll("button.toggle-switch");
  assert.equal(switches.length, 2, "每张卡片应有一个滑动开关");
  for (const node of switches) {
    assert.equal(node.getAttribute("role"), "switch", "应是 role=switch");
    assert.ok(node.getAttribute("aria-label") && node.title, "开关必须带 aria-label 与 title");
    assert.equal(node.textContent, "", "开关不得带控件文字（票 #565 AC-3）");
  }
  assert.equal(switches[0].getAttribute("aria-checked"), "true", "启用态 aria-checked=true");
  assert.equal(switches[1].getAttribute("aria-checked"), "false", "停用态 aria-checked=false");
});

test("AC-1：点开关直接调用只改 enabled 的端点（不打开编辑弹窗），成功后卡片立即反映新状态", async () => {
  const schedules = [
    { id: "b", name: "已停用", enabled: false, kind: "llm" },
  ];
  const fetchCalls = [];
  const rt = makeRuntime({ schedules, fetchCalls });
  const body = rt.document.createElement("div");
  rt.fillScheduleList(body, "demo", schedules);
  const toggle = body.querySelectorAll("button.toggle-switch")[0];
  await toggle.click();

  assert.equal(fetchCalls.length, 1, "应只发一次请求");
  const call = fetchCalls[0];
  assert.equal(call.url, "/api/schedules/enabled");
  assert.equal(call.options.method, "POST");
  const payload = JSON.parse(call.options.body);
  assert.deepEqual(payload, { project: "demo", id: "b", enabled: true }, "应传目标 enabled 值");

  // 卡片立即反映新状态：reloadSchedules 后重绘，开关变启用态。
  const after = body.querySelectorAll("button.toggle-switch")[0];
  assert.equal(after.getAttribute("aria-checked"), "true");
});

test("AC-4：切换失败回滚开关状态，且 aria-label/title 同步为回滚后动作文案（票 #565 F-2）", async () => {
  const schedules = [{ id: "b", name: "已停用", enabled: false, kind: "llm" }];
  const fetchCalls = [];
  const rt = makeRuntime({ schedules, fetchCalls, failEnabledToggle: true });
  const body = rt.document.createElement("div");
  rt.fillScheduleList(body, "demo", schedules);
  const toggle = body.querySelectorAll("button.toggle-switch")[0];
  await toggle.click();
  // 组件 click 监听不等待 onChange（异步），这里让失败回滚的微任务链跑完。
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(toggle.getAttribute("aria-checked"), "false", "失败后 aria-checked 回滚到原状态");
  assert.equal(toggle.getAttribute("aria-label"), "点击启用", "aria-label 跟随回滚后状态");
  assert.equal(toggle.title, "点击启用", "title 与 aria-label 同步");
  assert.equal(toggle.disabled, false, "失败后可重新点击");
  const errLine = body.querySelectorAll("div.form-status")[0];
  assert.ok(errLine && String(errLine.textContent).includes("服务器错误"), "错误提示可见");
});
