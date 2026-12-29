// 票 #676：文件浏览按展开路径自动刷新（5s / 不可见停 / 内容比对才重绘）。
//
// 与 file-panel-refresh.test.mjs 同一装配法：**不切片、不空桩**，
// 直接 import 真实前端模块图（app.js + js/*.js），用最小假 DOM + 假 fetch
// + 假 setInterval（捕获 tick 回调，手动驱动，不真等 5s）走真实链路：
//   AC-1：独立定时器，间隔为常量 5s（FILE_AUTO_REFRESH_INTERVAL_MS）；
//   AC-2：每 tick 请求集合精确 = 展开目录 list（含根）+ 选中文件 read；
//         面板未打开时整轮跳过；
//   AC-3：document.hidden 时跳过 tick；visibilitychange 回可见立即补一次；
//   AC-4：内容逐字段比对，无变化不置 dirty、不重绘（innerHTML 写入计数不增）；
//         有变化才重绘对应部分（目录 → 树，预览 → 第四栏）；
//   AC-5：行内编辑 / 上传中跳过目录刷新；不改 selected/expanded/currentDir；
//         同一目录请求在途时不重复发；
//   AC-6：刷新失败转错误态（.file-error 可见 + 条目保留），不静默吞错。
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { WEB_DIR } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

// ── 最小假 DOM（与 file-panel-refresh.test.mjs 同形状；
//    额外补：document 事件监听记录（visibilitychange 用）、document.hidden
//    可变、innerHTML 写入计数（断言「不重绘」用）） ─────────────────────────

function makeFakeDom() {
  const createElement = (tag) => {
    const node = {
      tagName: String(tag).toUpperCase(),
      className: "",
      textContent: "",
      title: "",
      id: "",
      href: "",
      download: "",
      target: "",
      rel: "",
      type: "",
      src: "",
      alt: "",
      value: "",
      disabled: false,
      hidden: false,
      scrollTop: 0,
      style: {},
      dataset: {},
      attrs: {},
      children: [],
      childNodes: [],
      parentNode: null,
      // innerHTML 每次写入 +1：renderTree / renderFilePreview / renderFileMetaPanel
      // 都以 innerHTML 重写开头，计数不增即「没有重绘」。
      innerHTMLWrites: 0,
      appendChild(child) {
        if (child) { child.parentNode = node; node.children.push(child); node.childNodes.push(child); }
        return child;
      },
      append(...kids) { for (const k of kids) node.appendChild(k); },
      insertBefore(child, ref) {
        child.parentNode = node;
        const idx = ref ? node.children.indexOf(ref) : -1;
        if (idx < 0) node.children.push(child);
        else node.children.splice(idx, 0, child);
        return child;
      },
      replaceChildren(...kids) {
        node.children.length = 0;
        node.childNodes.length = 0;
        for (const k of kids) node.appendChild(k);
      },
      remove() {
        if (!node.parentNode) return;
        const i = node.parentNode.children.indexOf(node);
        if (i >= 0) node.parentNode.children.splice(i, 1);
        node.parentNode = null;
      },
      get lastChild() { return node.children.at(-1) ?? null; },
      get firstChild() { return node.children[0] ?? null; },
      setAttribute(name, value) { node.attrs[name] = value; },
      getAttribute(name) { return node.attrs[name] ?? null; },
      removeAttribute(name) { delete node.attrs[name]; },
      addEventListener() {},
      removeEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      focus() {},
      select() {},
      setSelectionRange() {},
      cloneNode(deep) {
        const clone = createElement(node.tagName);
        clone.className = node.className;
        clone.textContent = node.textContent;
        if (deep) for (const kid of node.children) clone.appendChild(kid.cloneNode(true));
        return clone;
      },
      set innerHTML(value) {
        node.innerHTMLWrites += 1;
        if (value === "") {
          node.children.length = 0;
          node.childNodes.length = 0;
        } else node.textContent = value;
      },
      get innerHTML() { return ""; },
    };
    node.classList = {
      _set() { return new Set(node.className.split(/\s+/).filter(Boolean)); },
      add(...names) { const s = node.classList._set(); for (const n of names) if (n) s.add(n); node.className = [...s].join(" "); },
      remove(...names) { const s = node.classList._set(); for (const n of names) s.delete(n); node.className = [...s].join(" "); },
      contains(name) { return node.classList._set().has(name); },
      toggle(name, force) {
        const on = force === undefined ? !node.classList.contains(name) : Boolean(force);
        if (on) node.classList.add(name); else node.classList.remove(name);
        return on;
      },
    };
    return node;
  };

  const nodes = new Map();
  const getElementById = (id) => {
    if (!nodes.has(id)) {
      const node = createElement("div");
      node.id = id;
      nodes.set(id, node);
    }
    return nodes.get(id);
  };
  const body = createElement("body");
  const documentListeners = new Map();
  const document = {
    body,
    // AC-3：可变可见性。
    hidden: false,
    visibilityState: "visible",
    title: "",
    createElement,
    createTextNode: (text) => { const n = createElement("#text"); n.textContent = text; return n; },
    getElementById,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn) {
      if (!documentListeners.has(type)) documentListeners.set(type, []);
      documentListeners.get(type).push(fn);
    },
    removeEventListener() {},
  };
  const fireDocumentEvent = (type) => {
    for (const fn of documentListeners.get(type) ?? []) fn({ type });
  };
  return { document, getElementById, body, fireDocumentEvent };
}

// ── 假网络：list / read 可挂起、可失败，按路径计数 ──────────────────────

const FILE_LIST = {
  "": [
    { name: "README.md", path: "README.md", type: "file", size: 2048, mtime: "2026-12-02T11:30:00.000Z", birthtime: null },
    { name: "src", path: "src", type: "dir", size: null, mtime: "2026-12-01T10:00:00.000Z", birthtime: "2026-11-01T10:00:00.000Z" },
    // docs 故意不展开：AC-2 断言它不出现在自动刷新请求集合里。
    { name: "docs", path: "docs", type: "dir", size: null, mtime: "2026-12-01T10:00:00.000Z", birthtime: null },
  ],
  src: [
    { name: "app.js", path: "src/app.js", type: "file", size: 100, mtime: "2026-12-02T12:00:00.000Z", birthtime: "2026-12-01T12:00:00.000Z" },
  ],
  docs: [
    { name: "d.txt", path: "docs/d.txt", type: "file", size: 20, mtime: "2026-12-02T12:00:00.000Z", birthtime: null },
  ],
};
const FILE_PREVIEW = {
  path: "README.md", name: "README.md", kind: "text", language: "markdown",
  size: 2048, mtime: "2026-12-02T11:30:00.000Z", birthtime: null, truncated: false, content: "# hello\n",
};

/** 非 null 时 "" 目录的 list 挂到 pending（AC-5 在途不重复发用）。 */
let pendingRootList = null;
const failDirs = new Set();
let failRead = false;
let calls = [];

function makeFakeFetch() {
  // 真实 fetch 每次都返回新的序列化对象；夹具也必须深拷贝，
  // 否则 fb.dirs 缓存与 FILE_LIST 共享数组引用，测试数据变更会“隐式同步”。
  const json = (payload) => ({ ok: true, status: 200, json: async () => structuredClone(payload), text: async () => JSON.stringify(payload) });
  const fetchImpl = async (url) => {
    const href = String(url);
    const parsed = new URL(href, "http://localhost");
    if (parsed.pathname === "/api/files/list") {
      const rel = parsed.searchParams.get("path") ?? "";
      calls.push(`list:${rel}`);
      if (pendingRootList && rel === "") return pendingRootList.promise;
      if (failDirs.has(rel)) return { ok: false, status: 500, json: async () => ({ error: "目录读取失败" }), text: async () => "" };
      return json({ entries: FILE_LIST[rel] ?? [] });
    }
    if (parsed.pathname === "/api/files/read") {
      const file = parsed.searchParams.get("path") ?? "";
      calls.push(`read:${file}`);
      if (failRead) return { ok: false, status: 500, json: async () => ({ error: "读取文件失败" }), text: async () => "" };
      return json(FILE_PREVIEW);
    }
    if (parsed.pathname === "/api/state") {
      return json({ projects: ["demo"], conversations: [], agents: [], assistants: [], projectReportsEnabled: { demo: false }, hasKey: true });
    }
    return json({});
  };
  return fetchImpl;
}

const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

function findAll(root, cls) {
  const out = [];
  const walk = (node) => {
    if (String(node.className ?? "").includes(cls)) out.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return out;
}

const clickNode = (node) => node.onclick?.({ stopPropagation() {}, target: { closest: () => null } });
const treeRoot = () => dom.getElementById("tree");
const fileRows = () => findAll(treeRoot(), "file-row").filter((n) => n.dataset.path);
const filesRow = () => findAll(treeRoot(), "tree-files")[0];
const dirRow = (rel) => fileRows().find((n) => n.dataset.path === rel);

/** 三块面板 DOM 的 innerHTML 写入计数：AC-4「不重绘」断言用。 */
function paintCounters() {
  return {
    tree: dom.getElementById("tree").innerHTMLWrites,
    preview: dom.getElementById("task-graph").innerHTMLWrites,
    meta: dom.getElementById("session-list").innerHTMLWrites,
  };
}

// ── 一次性装配：import 真实前端模块图（不切片、不注入 selected） ───────────────

let app;
let snapshot;
let files;
let dom;
let intervals;
let fileInterval;

test.before(async () => {
  dom = makeFakeDom();
  // 假 setInterval：捕获回调与间隔（AC-1 断言 5s；tick 由测试手动驱动）。
  intervals = [];
  globalThis.setInterval = (fn, ms) => {
    const rec = { fn, ms, cleared: false };
    intervals.push(rec);
    return rec;
  };
  globalThis.clearInterval = (rec) => {
    if (rec && typeof rec === "object") rec.cleared = true;
  };
  // setTimeout 保持真实行为但 unref：visibilitychange 补刷可能连带 SSE
  // 重连定时器，不能让测试进程被挂住。
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (...args) => {
    const handle = realSetTimeout(...args);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  };
  globalThis.document = dom.document;
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.location = { pathname: "/", search: "" };
  globalThis.fetch = makeFakeFetch();
  globalThis.window = {
    addEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    open() {},
    innerWidth: 1400,
    isSecureContext: false,
    location: globalThis.location,
  };
  globalThis.EventSource = class { addEventListener() {} close() {} };
  globalThis.MutationObserver = class { observe() {} };

  app = await import(join(WEB_DIR, "app.js"));
  snapshot = await import(join(WEB_DIR, "js", "snapshot.js"));
  files = await import(join(WEB_DIR, "js", "files.js"));

  // AC-1：幂等启动 —— 清掉 app.js 启动时挂的那个；本次新增的
  // 最后一条 5s 记录就是当前定时器，后续 tick 用它驱动。
  const recsBefore = intervals.length;
  files.startFileAutoRefresh();
  fileInterval = intervals.slice(recsBefore).find((r) => r.ms === files.FILE_AUTO_REFRESH_INTERVAL_MS);

  app.expandedProjects.add("demo");
  snapshot.state.projects = ["demo"];
  snapshot.state.conversations = [];
  snapshot.state.agents = [];
  snapshot.state.assistantByProject = { demo: { name: "助理", icon: null } };
  snapshot.state.projectReportsEnabled = { demo: false };
  snapshot.state.hasKey = true;
  app.setSelected({ type: "project", project: "demo" });
  app.render();
  await wait();

  // 铺开前置状态：展开文件树 + 展开 src 目录 + 选中 README.md。
  clickNode(filesRow());
  await wait();
  clickNode(dirRow("src"));
  await wait();
  clickNode(fileRows().find((n) => n.dataset.path === "README.md"));
  await wait();
  // 前置状态同步一轮（内容没变，不应产生重绘）。
  calls = [];
  await fileInterval.fn();
  await wait();
});

test("AC-1：独立定时器间隔为常量 5s，重复启动幂等（旧定时器被清掉）", () => {
  assert.equal(files.FILE_AUTO_REFRESH_INTERVAL_MS, 5000, "间隔常量为 5s");
  assert.ok(fileInterval, "startFileAutoRefresh 注册了定时器");
  assert.equal(fileInterval.ms, 5000, "定时器间隔 = 5s");
  // 幂等：再次启动清掉旧 handle，不叠加第二个定时器。
  files.startFileAutoRefresh();
  assert.equal(fileInterval.cleared, true, "重复启动时旧定时器被 clearInterval");
  fileInterval = intervals.filter((r) => r.ms === files.FILE_AUTO_REFRESH_INTERVAL_MS && !r.cleared).at(-1);
  assert.equal(fileInterval.cleared, false, "新定时器可用");
});

test("AC-2：每 tick 请求集合精确 = 展开目录 list（含根）+ 选中文件 read；未展开/未选中不发", async () => {
  assert.equal(files.fileBrowser.selected, "README.md", "前置：README.md 已选中");
  assert.ok(files.fileBrowser.expanded.has("src"), "前置：src 已展开");

  calls = [];
  await files.autoRefreshFilePanel();
  await wait();

  const listCalls = calls.filter((c) => c.startsWith("list:")).sort();
  assert.deepEqual(listCalls, ["list:", "list:src"], "只刷展开目录（含根）；未展开的 docs 不发请求");
  assert.deepEqual(calls.filter((c) => c.startsWith("read:")), ["read:README.md"], "只重读选中文件");
  assert.ok(!calls.some((c) => c.includes("docs/d.txt")), "未选中的文件不 read");
});

test("AC-2：文件面板未打开（selected 切走）时整轮跳过，不发任何请求", async () => {
  app.setSelected({ type: "project", project: "demo" });
  await wait();
  calls = [];
  await files.autoRefreshFilePanel();
  await wait();
  assert.deepEqual(calls, [], "面板未打开：零请求");
  // 恢复文件面板（内联树展开语义：selected 指回 files）。
  app.setSelected({ type: "files", project: "demo" });
  await wait();
});

test("AC-3：document.hidden 时跳过 tick；visibilitychange 回可见立即补一次", async () => {
  dom.document.hidden = true;
  calls = [];
  await files.autoRefreshFilePanel();
  await wait();
  assert.deepEqual(calls, [], "不可见：零请求");

  dom.document.hidden = false;
  calls = [];
  dom.fireDocumentEvent("visibilitychange");
  await wait();
  assert.ok(calls.includes("list:"), "回到可见：visibilitychange 立即补一次目录刷新");
  assert.ok(calls.includes("read:README.md"), "回到可见：预览也补刷");
});

test("AC-4：内容无变化 → 照发请求但不置 dirty、不重绘（innerHTML 写入不增）", async () => {
  await wait();
  const before = paintCounters();
  const fb = files.fileBrowser;
  calls = [];
  await files.autoRefreshFilePanel();
  await wait();

  assert.ok(calls.length > 0, "请求确实发了（刷新是真实发生的）");
  assert.equal(fb.treeDirty, false, "无变化不置 treeDirty");
  assert.equal(fb.previewDirty, false, "无变化不置 previewDirty");
  assert.equal(fb.metaDirty, false, "无变化不置 metaDirty");
  assert.deepEqual(paintCounters(), before, "无变化不重绘任何面板");
});

test("AC-4：目录条目变化 → 更新缓存并重画树；预览变化 → 重画第四栏", async () => {
  const fb = files.fileBrowser;
  // 目录变化：根目录多一个条目（mtime 变化即可触发，这里加条目更直观）。
  FILE_LIST[""].push({ name: "new.txt", path: "new.txt", type: "file", size: 5, mtime: "2026-12-28T00:00:00.000Z", birthtime: null });
  let before = paintCounters();
  await files.autoRefreshFilePanel();
  await wait();
  assert.ok(paintCounters().tree > before.tree, "目录条目变化 → 树重画");
  assert.equal(fb.dirs.get("").items.at(-1).name, "new.txt", "目录缓存已更新");
  assert.ok(fileRows().some((n) => n.dataset.path === "new.txt"), "新条目出现在树上");
  FILE_LIST[""].pop();
  // 先把目录缓存同步回原状，避免下一轮把“目录回退”误计入预览断言。
  await files.autoRefreshFilePanel();
  await wait();

  // 预览变化：content 变了 → 第四栏重画，目录树不因预览变化而重画。
  FILE_PREVIEW.content = "# hello, changed\n";
  before = paintCounters();
  await files.autoRefreshFilePanel();
  await wait();
  assert.ok(paintCounters().preview > before.preview, "预览内容变化 → 第四栏重画");
  assert.equal(paintCounters().tree, before.tree, "预览变化不重画树");
  FILE_PREVIEW.content = "# hello\n";
  // 收尾：恢复一致状态（下一轮清掉 changed 预览并重画回原样）。
  await files.autoRefreshFilePanel();
  await wait();
});

test("AC-5：行内编辑 / 上传中跳过目录刷新；不改 selected/expanded/currentDir；在途不重复发", async () => {
  const fb = files.fileBrowser;
  const selectedBefore = fb.selected;
  const expandedBefore = [...fb.expanded];
  const currentDirBefore = fb.currentDir;

  // 行内编辑中：目录 list 一个都不发。
  fb.edit = { type: "mkdir", dir: "" };
  calls = [];
  await files.autoRefreshFilePanel();
  await wait();
  assert.ok(!calls.some((c) => c.startsWith("list:")), "编辑中：不发目录 list");
  fb.edit = null;

  // 上传中：同样跳过目录刷新。
  fb.uploading = { dir: "", index: 1, total: 2, name: "a.txt", percent: 10 };
  calls = [];
  await files.autoRefreshFilePanel();
  await wait();
  assert.ok(!calls.some((c) => c.startsWith("list:")), "上传中：不发目录 list");
  fb.uploading = null;

  // 刷新本身不改 selected / expanded / currentDir。
  assert.equal(fb.selected, selectedBefore, "selected 不被改掉");
  assert.deepEqual([...fb.expanded], expandedBefore, "expanded 不被改掉");
  assert.equal(fb.currentDir, currentDirBefore, "currentDir 不被改掉");

  // 同一目录已有请求在途：第二轮不重复发该目录。
  let releaseRootList;
  pendingRootList = { promise: new Promise((resolve) => { releaseRootList = resolve; }) };
  calls = [];
  const first = files.autoRefreshFilePanel();
  await wait();
  assert.ok(calls.includes("list:"), "第一轮发出根目录 list");
  await files.autoRefreshFilePanel(); // 第二轮："" 在途 → 跳过
  releaseRootList({ ok: true, status: 200, json: async () => ({ entries: FILE_LIST[""] }), text: async () => "" });
  pendingRootList = null;
  await first;
  await wait();
  assert.equal(calls.filter((c) => c === "list:").length, 1, "在途目录不重复发");
});

test("AC-6：刷新失败 → 错误态可见（.file-error + 点击重试），条目保留不清空，不静默", async () => {
  const fb = files.fileBrowser;
  const srcItemsBefore = fb.dirs.get("src").items;

  failDirs.add("src");
  try {
    await files.autoRefreshFilePanel();
    await wait();
  } finally {
    failDirs.clear();
  }

  assert.ok(fb.dirs.get("src").error, "失败目录进入错误态");
  assert.deepEqual(fb.dirs.get("src").items, srcItemsBefore, "已加载条目保留在内存，不清空");
  assert.ok(fb.dirs.get("src").loaded, "loaded 保持（条目继续可画）");
  const errorRow = findAll(treeRoot(), "file-error");
  assert.ok(errorRow.length > 0, "树上出现可见错误行（.file-error）");
  assert.ok(findAll(treeRoot(), "file-loading").some((n) => n.textContent === "点击重试"), "错误行带「点击重试」");

  // 目录恢复后：下一轮自动刷新清掉错误态并同步内容。
  await files.autoRefreshFilePanel();
  await wait();
  assert.equal(fb.dirs.get("src").error, null, "恢复后错误态清除");

  // 预览失败：第四栏转错误态（带重试按钮），旧预览保留在内存。
  const previewBefore = fb.preview;
  failRead = true;
  try {
    await files.autoRefreshFilePanel();
    await wait();
  } finally {
    failRead = false;
  }
  assert.ok(fb.previewError, "预览失败有可见错误（previewError）");
  assert.equal(fb.preview, previewBefore, "预览失败不清空旧预览");
  await files.autoRefreshFilePanel();
  await wait();
  assert.equal(fb.previewError, null, "预览恢复后错误清除");
});