// 票 #450：「系统维护」tab 的「💾 备份」section（列表 / 手动备份 / 校验 / 配置）。
//
// 沿用既有 seam（同 help-tip.test.mjs / agent-heredity-ui.test.mjs）：从 web/js/settings.js
// 源文件切出真实函数 appendBackupSection，用 new Function + 最小 DOM 垫片直接驱动它。
// 覆盖：
// - AC-1：备份目录 / 列表（name + formatBytes 大小 + 时间）/ 空态 / 校验 / 手动备份后刷新 + 状态反馈
// - AC-2：enabled 开关 + retentionDays 数字输入 → POST /api/backups/config
// - AC-3：只读展示维护时间，不读写 autoBackupAt
// - AC-4：复用既有类（drawer-section / kv-table / checkbox-item / form-status / form-row）
// - AC-5：手动备份只 POST /api/backups，不触发 /api/maintenance/* （不重启）
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(dirname(TEST_DIR), "web");
const settingsSrc = await readFile(join(WEB_DIR, "js", "settings.js"), "utf8");
const styleSrc = await readFile(join(WEB_DIR, "style.css"), "utf8");
const source = await loadFrontendSource();

// ── 最小 DOM 垫片 ────────────────────────────────────────────────────────────
class FakeNode {
  constructor(tag) {
    this.tagName = tag;
    this.childNodes = [];
    this.parentNode = null;
    this.className = "";
    this.id = "";
    this.type = "";
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this._text = "";
    this._attrs = {};
    this._listeners = new Map();
  }
  get textContent() { return this._text + this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(value) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this._text = String(value ?? "");
  }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get isConnected() { return this.parentNode !== null || this._root === true; }
  append(...nodes) {
    for (const n of nodes) {
      if (n.parentNode) n.parentNode.removeChild(n);
      n.parentNode = this;
      this.childNodes.push(n);
    }
  }
  appendChild(node) { this.append(node); return node; }
  removeChild(node) {
    const i = this.childNodes.indexOf(node);
    if (i >= 0) { this.childNodes.splice(i, 1); node.parentNode = null; }
    return node;
  }
  replaceChildren(...nodes) {
    this.textContent = "";
    this.append(...nodes);
  }
  setAttribute(name, value) { this._attrs[name] = String(value); }
  getAttribute(name) { return this._attrs[name] ?? null; }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  dispatch(type, event = { type, target: this }) {
    for (const fn of [...(this._listeners.get(type) ?? [])]) fn(event);
  }
  click() {
    if (typeof this.onclick === "function") return this.onclick({ type: "click", target: this });
    this.dispatch("click");
  }
  change() {
    if (typeof this.onchange === "function") return this.onchange({ type: "change", target: this });
    this.dispatch("change");
  }
}

/** 在假 DOM 上跑真实 appendBackupSection（注入 el / helpTip / formRow / formatBytes / formatDateTime / fetch）。 */
function makeRuntime({ fetchImpl, maintenanceConfig = { database: { autoMaintenanceAt: "03:30" } } } = {}) {
  const calls = [];
  const fetchStub = async (url, options) => {
    calls.push({ url: String(url), method: options?.method ?? "GET", body: options?.body ?? null });
    return fetchImpl(String(url), options);
  };
  const fnSource = sliceFunction(source, "appendBackupSection");
  const formatBytesSource = sliceFunction(source, "formatBytes");
  const runtime = new Function(
    "el", "helpTip", "formRow", "formatBytes", "formatDateTime", "document", "fetch",
    `
    ${formatBytesSource}
    ${fnSource}
    return appendBackupSection;
    `,
  )(
    (tag, className, text) => {
      const node = new FakeNode(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    },
    (text) => {
      const wrap = new FakeNode("span");
      wrap.className = "help-tip";
      wrap.textContent = text;
      return wrap;
    },
    (label, control) => {
      const row = new FakeNode("div");
      row.className = "form-row";
      const l = new FakeNode("label");
      l.textContent = label;
      row.append(l, control);
      return row;
    },
    (bytes) => {
      const value = Number(bytes);
      if (!Number.isFinite(value) || value <= 0) return "0 B";
      const units = ["B", "KB", "MB", "GB", "TB"];
      let size = value;
      let index = 0;
      while (size >= 1024 && index < units.length - 1) { size /= 1024; index += 1; }
      return `${size >= 100 || index === 0 ? Math.round(size) : size.toFixed(1)} ${units[index]}`;
    },
    (value) => (value ? `T(${value})` : "—"),
    { createElement: (tag) => new FakeNode(String(tag).toLowerCase()) },
    fetchStub,
  );
  const panel = new FakeNode("div");
  panel._root = true;
  const section = runtime(panel, maintenanceConfig);
  return { panel, section, calls };
}

/** 遍历所有节点（含文本字段），用于断言渲染结果。 */
function walk(node, out = []) {
  out.push(node);
  for (const child of node.childNodes) walk(child, out);
  return out;
}
function findByClass(root, className) {
  return walk(root).filter((n) => n.className.split(/\s+/).includes(className));
}
function findButton(root, text) {
  return walk(root).find((n) => n.tagName === "button" && n.textContent === text);
}
function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => body };
}

const BACKUPS = [
  { name: "session-20260102-033000.sqlite", path: "/d/backups/session-20260102-033000.sqlite", size: 2048, at: "2026-01-02T03:30:00.000Z" },
  { name: "session-20260101-033000.sqlite", path: "/d/backups/session-20260101-033000.sqlite", size: 1024, at: "2026-01-01T03:30:00.000Z" },
];

function defaultFetch(overrides = {}) {
  return async (url, options) => {
    const method = options?.method ?? "GET";
    if (url === "/api/backups" && method === "GET") {
      return overrides.list ?? jsonResponse({
        config: { version: 1, enabled: true, retentionDays: 7, lastRun: null },
        backups: BACKUPS,
        backupDir: "/d/backups",
      });
    }
    if (url === "/api/backups" && method === "POST") {
      return overrides.manual ?? jsonResponse({
        ok: true,
        backup: { name: "session-20260103-033000.sqlite", bytes: 4096 },
        backups: [{ name: "session-20260103-033000.sqlite", size: 4096, at: "2026-01-03T03:30:00.000Z" }, ...BACKUPS],
      });
    }
    if (url.startsWith("/api/backups/open")) {
      return overrides.open ?? jsonResponse({ ok: true, name: "session-20260102-033000.sqlite", size: 2048, conversations: 3, entries: 9 });
    }
    if (url === "/api/backups/config" && method === "POST") {
      return overrides.config ?? jsonResponse({ ok: true, config: { version: 1, enabled: true, retentionDays: 7 } });
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  };
}

const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

// ── AC-1 / AC-4：section 结构、列表、空态 ───────────────────────────────────

test("AC-1/AC-4：备份 section 挂在「系统维护」tab 的 renderDrawerMaintenance 里，复用既有类", () => {
  const anchor = settingsSrc.indexOf("async function renderDrawerMaintenance(");
  assert.ok(anchor >= 0, "找不到 renderDrawerMaintenance");
  const segment = settingsSrc.slice(anchor, anchor + 18000);
  assert.match(segment, /appendBackupSection\(panel, config\)/, "备份 section 在 renderDrawerMaintenance 内调用");
  // 复用既有类，不另起体系。
  const backupFn = sliceFunction(source, "appendBackupSection");
  for (const cls of ["drawer-section", "kv-table", "checkbox-item", "form-status"]) {
    assert.match(backupFn, new RegExp(`"${cls}`), `备份 section 应复用既有类 ${cls}`);
  }
  assert.ok(backupFn.includes("formRow("), "配置控件用既有 formRow");
  assert.ok(backupFn.includes("formatBytes("), "大小用现有 formatBytes");
  assert.match(styleSrc, /#tab-maintenance \.backup-item/, "style.css 有 backup 列表样式（不另起一套体系）");
});

test("AC-1：列表渲染 name / formatBytes 大小 / 时间，且带每项「校验」按钮", async () => {
  const { panel, section } = makeRuntime({ fetchImpl: defaultFetch() });
  await flush();
  const text = section.textContent;
  assert.ok(text.includes("/d/backups"), "显示备份目录 backupDir");
  assert.ok(text.includes("session-20260102-033000.sqlite"), "列表有备份名");
  assert.ok(text.includes("2.0 KB"), "大小经 formatBytes 渲染");
  assert.ok(text.includes("T(2026-01-02T03:30:00.000Z)"), "时间经 formatDateTime 渲染");
  const items = findByClass(panel, "backup-item");
  assert.equal(items.length, 2, "两份备份各一行");
  assert.ok(findButton(items[0], "校验"), "每项有校验按钮");
  assert.ok(findButton(section, "立即备份"), "有手动备份按钮");
});

test("AC-1：空态明确（没有备份时给出提示文本）", async () => {
  const { section } = makeRuntime({
    fetchImpl: defaultFetch({
      list: jsonResponse({ config: { enabled: true, retentionDays: 7 }, backups: [], backupDir: "/d/backups" }),
    }),
  });
  await flush();
  assert.match(section.textContent, /还没有备份/);
});

// ── AC-1：校验调用路径与结果/失败回显 ──────────────────────────────────────

test("AC-1：点「校验」走 GET /api/backups/open?name=… 并显示结果", async () => {
  const { panel, section, calls } = makeRuntime({ fetchImpl: defaultFetch() });
  await flush();
  const btn = findButton(findByClass(panel, "backup-item")[0], "校验");
  btn.click();
  await flush();
  const call = calls.find((c) => c.url.startsWith("/api/backups/open"));
  assert.ok(call, "应调用 /api/backups/open");
  assert.equal(call.url, "/api/backups/open?name=session-20260102-033000.sqlite");
  assert.equal(call.method, "GET");
  assert.match(section.textContent, /可打开/);
  assert.match(section.textContent, /会话 3/);
  assert.match(section.textContent, /条目 9/);
});

test("AC-1：校验失败（404）把失败原因显示出来，不静默", async () => {
  const { panel, section } = makeRuntime({
    fetchImpl: defaultFetch({ open: jsonResponse({ error: "非法备份文件名：x" }, { ok: false, status: 404 }) }),
  });
  await flush();
  findButton(findByClass(panel, "backup-item")[0], "校验").click();
  await flush();
  const status = findByClass(section, "form-status").filter((n) => n.className.includes("err"));
  assert.ok(status.length >= 1, "应以 form-status err 显示失败");
  assert.match(section.textContent, /校验失败/);
  assert.match(section.textContent, /非法备份文件名/);
});

// ── AC-1 / AC-5：手动备份 → POST /api/backups，刷新列表，状态反馈，不触发维护窗口 ──

test("AC-1/AC-5：手动备份 POST /api/backups 后刷新列表并给成功反馈；不调用维护接口", async () => {
  const { panel, section, calls } = makeRuntime({ fetchImpl: defaultFetch() });
  await flush();
  findButton(section, "立即备份").click();
  await flush();
  const post = calls.find((c) => c.url === "/api/backups" && c.method === "POST");
  assert.ok(post, "应 POST /api/backups");
  assert.equal(calls.filter((c) => c.url.startsWith("/api/maintenance")).length, 0, "手动备份不得触发维护/重启接口");
  assert.match(section.textContent, /备份完成/);
  assert.match(section.textContent, /session-20260103-033000.sqlite/);
  assert.equal(findByClass(panel, "backup-item").length, 3, "成功后列表刷新为 3 份");
});

test("AC-1：手动备份失败（500）给出失败状态反馈", async () => {
  const { section } = makeRuntime({
    fetchImpl: defaultFetch({ manual: jsonResponse({ error: "disk full" }, { ok: false, status: 500 }) }),
  });
  await flush();
  findButton(section, "立即备份").click();
  await flush();
  assert.match(section.textContent, /备份失败/);
  assert.match(section.textContent, /disk full/);
});

// ── AC-2 / AC-3：配置控件与「不读写 autoBackupAt」 ──────────────────────────

test("AC-2：enabled 开关与 retentionDays 从 GET /api/backups 的 config 初始化", async () => {
  const { section } = makeRuntime({
    fetchImpl: defaultFetch({
      list: jsonResponse({ config: { enabled: false, retentionDays: 30 }, backups: [], backupDir: "/d/backups" }),
    }),
  });
  await flush();
  const checkboxes = walk(section).filter((n) => n.tagName === "input" && n.type === "checkbox");
  const numbers = walk(section).filter((n) => n.tagName === "input" && n.type === "number");
  assert.equal(checkboxes.length, 1, "只有 enabled 一个勾选（不新增配置维度）");
  assert.equal(checkboxes[0].checked, false);
  assert.equal(numbers.length, 1, "只有 retentionDays 一个数字输入（时间点只读）");
  assert.equal(numbers[0].value, "30");
});

test("AC-2：勾选/改天数 → POST /api/backups/config（即时保存）", async () => {
  const { section, calls } = makeRuntime({ fetchImpl: defaultFetch() });
  await flush();
  const checkbox = walk(section).find((n) => n.tagName === "input" && n.type === "checkbox");
  const days = walk(section).find((n) => n.tagName === "input" && n.type === "number");
  checkbox.checked = false;
  checkbox.change();
  await flush();
  days.value = "0";
  days.change();
  await flush();
  const posts = calls.filter((c) => c.url === "/api/backups/config" && c.method === "POST");
  assert.equal(posts.length, 2);
  assert.deepEqual(JSON.parse(posts[0].body), { enabled: false });
  assert.deepEqual(JSON.parse(posts[1].body), { retentionDays: 0 });
  assert.match(section.textContent, /已保存/);
});

test("AC-3：只读展示维护时间；备份 section 不读写 autoBackupAt，也不提供备份时间输入框", async () => {
  const backupFn = sliceFunction(source, "appendBackupSection");
  assert.equal(backupFn.includes("autoBackupAt"), false, "备份 section 不得读写 autoBackupAt");
  assert.equal(backupFn.includes('type = "time"'), false, "备份 section 不得再有备份时间输入框");
  assert.match(backupFn, /database\.autoMaintenanceAt/, "只读展示维护配置的时间点");

  const { section } = makeRuntime({
    fetchImpl: defaultFetch(),
    maintenanceConfig: { database: { autoMaintenanceAt: "04:30" } },
  });
  await flush();
  assert.match(section.textContent, /04:30/, "只读展示维护时间");
  assert.match(section.textContent, /只读/);
  assert.equal(walk(section).filter((n) => n.tagName === "input" && n.type === "time").length, 0);
  assert.equal(walk(section).filter((n) => /autoBackupAt/.test(JSON.stringify(n._attrs ?? {}))).length, 0);
  // 整个 settings.js 里除了维护自身的时间输入，不再出现 autoBackupAt。
  assert.equal(settingsSrc.includes("autoBackupAt"), false, "前端不得再出现 autoBackupAt");
});
