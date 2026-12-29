// 票 #675：文件面板手动刷新入口（面板 ↻ 统一语义 + 根行刷新按钮）。
//
// 与 inline-file-tree-collapse.test.mjs 同一装配法：**不切片、不空桩**，
// 直接 import 真实前端模块图（app.js + js/*.js），用最小假 DOM + 假 fetch
// 走真实用户点击链路：
//   AC-1：面板头 ↻ 选中文件时 = 重读预览 + 强制重拉所有展开目录（含根）；
//         没选文件时强制重拉所有展开目录；按钮始终可见（hidden===false）；
//   AC-2：`🗄️ 文件` 根行操作区有常显刷新按钮（.file-op，title + aria-label），
//         点击触发与面板头 ↻ 完全相同的刷新语义；
//   AC-3：刷新进行中按钮 disabled 且带解释原因 title，完成后恢复可点；
//   AC-4：刷新请求集合精确：只发当前展开目录的 list + 选中文件的 read，
//         未展开目录不发请求（断言请求 URL 列表）；
//   AC-5：刷新失败给出可见提示并可重试，不清空已加载内容、
//         不把 fb.selected / fb.expanded / fb.currentDir 改掉；
//   AC-6：刷新后面板滚动位置保留。
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { WEB_DIR } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

// ── 最小假 DOM（与 inline-file-tree-collapse.test.mjs 同形状；
//    额外补 scrollTop：innerHTML 清空即重置滚动，用于 AC-6 断言） ──────────────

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
        if (value === "") {
          node.children.length = 0;
          node.childNodes.length = 0;
          node.scrollTop = 0; // 真实 DOM：清空内容滚动位置归零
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
  const document = {
    body,
    visibilityState: "visible",
    title: "",
    createElement,
    createTextNode: (text) => { const n = createElement("#text"); n.textContent = text; return n; },
    getElementById,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  return { document, getElementById, body };
}

// ── 假网络：list / read 可挂起、可失败，按路径计数 ──────────────────────

const FILE_LIST = {
  "": [
    { name: "README.md", path: "README.md", type: "file", size: 2048, mtime: "2026-12-02T11:30:00.000Z", birthtime: null },
    { name: "src", path: "src", type: "dir", size: null, mtime: "2026-12-01T10:00:00.000Z", birthtime: "2026-11-01T10:00:00.000Z" },
    // docs 故意不展开：AC-4 断言它不出现在刷新请求集合里。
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

/** 手动可控的 list 响应（AC-3 禁用态断言用）：非 null 时 "" 目录的 list 挂到 pending。 */
let pendingRootList = null;
const failDirs = new Set();
let failRead = false;
let calls = [];

function makeFakeFetch() {
  const json = (payload) => ({ ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) });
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

/** `🗄️ 文件` 根行操作区里的刷新按钮（AC-2）。 */
function rootRefreshBtn() {
  return findAll(filesRow(), "file-tree-root-ops").flatMap((ops) => ops.children)
    .find((n) => n.textContent === "↻");
}

// ── 一次性装配：import 真实前端模块图（不切片、不注入 selected） ───────────────

let app;
let snapshot;
let files;
let dom;

test.before(async () => {
  dom = makeFakeDom();
  const realSetInterval = globalThis.setInterval;
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setInterval = (...args) => {
    const handle = realSetInterval(...args);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  };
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
});

test("AC-1/AC-4：面板头 ↻（选中文件）= 重读预览 + 强制重拉所有展开目录；请求集合精确", async () => {
  assert.equal(files.fileBrowser.selected, "README.md", "前置：README.md 已选中");
  assert.ok(files.fileBrowser.expanded.has("src"), "前置：src 已展开");

  const headerBtn = dom.getElementById("file-refresh-btn");
  assert.equal(headerBtn.hidden, false, "AC-1：面板头 ↻ 始终可见（hidden===false，#444 口径）");

  calls = [];
  headerBtn.onclick({});
  await wait();

  assert.deepEqual(
    calls.filter((c) => c.startsWith("list:")).sort(),
    ["list:", "list:src"],
    "只强制重拉展开目录（含根）；未展开的 docs 不发请求",
  );
  assert.deepEqual(calls.filter((c) => c.startsWith("read:")), ["read:README.md"], "选中文件的预览被重读");
});

test("AC-1：没选文件时只强制重拉所有展开目录，不发 read", async () => {
  files.fileBrowser.selected = null;
  files.fileBrowser.preview = null;
  files.fileBrowser.previewDirty = true;
  files.renderFilePanels();
  await wait();

  calls = [];
  dom.getElementById("file-refresh-btn").onclick({});
  await wait();

  assert.deepEqual(calls.sort(), ["list:", "list:src"], "只刷展开目录，取代旧「只刷 currentDir 一层」");
});

test("AC-2：根行操作区有常显刷新按钮（.file-op + title + aria-label），点击语义与面板头 ↻ 相同", async () => {
  // 恢复选中态。
  clickNode(fileRows().find((n) => n.dataset.path === "README.md"));
  await wait();

  const btn = rootRefreshBtn();
  assert.ok(btn, "根行操作区存在刷新按钮");
  assert.ok(btn.className.includes("file-op"), "与 ⬆ / ＋ 同 .file-op 外观");
  assert.equal(btn.attrs["aria-label"], "刷新文件树（展开的目录与预览）", "带 aria-label");
  assert.ok(btn.title.includes("刷新文件树"), "带 title");
  assert.equal(btn.disabled, false, "空闲时可点");

  calls = [];
  clickNode(btn);
  await wait();
  assert.deepEqual(
    calls.filter((c) => c.startsWith("list:")).sort(),
    ["list:", "list:src"],
    "根行按钮 = 强制重拉展开目录",
  );
  assert.deepEqual(calls.filter((c) => c.startsWith("read:")), ["read:README.md"], "根行按钮 = 同时重读预览");
});

test("AC-3：刷新进行中按钮 disabled 且带原因 title，完成后恢复可点", async () => {
  let releaseRootList;
  pendingRootList = { promise: new Promise((resolve) => { releaseRootList = resolve; }) };

  calls = [];
  dom.getElementById("file-refresh-btn").onclick({});
  await wait(); // 让 treeDirty 重绘跑完（queueMicrotask）

  try {
    const headerBtn = dom.getElementById("file-refresh-btn");
    assert.equal(headerBtn.disabled, true, "刷新中：面板头 ↻ 置 disabled");
    assert.ok(headerBtn.title.includes("正在刷新"), "面板头 ↻ 禁用带解释原因");
    const btn = rootRefreshBtn();
    assert.ok(btn, "重绘后根行刷新按钮仍在");
    assert.equal(btn.disabled, true, "刷新中：根行刷新按钮置 disabled");
    assert.ok(btn.title.includes("正在刷新"), "根行按钮禁用带解释原因");

    releaseRootList({ ok: true, status: 200, json: async () => ({ entries: FILE_LIST[""] }), text: async () => "" });
    pendingRootList = null;
    await wait();
  } finally {
    pendingRootList = null;
  }

  assert.equal(dom.getElementById("file-refresh-btn").disabled, false, "完成后面板头 ↻ 恢复可点");
  const btn = rootRefreshBtn();
  assert.equal(btn.disabled, false, "完成后根行按钮恢复可点");
  assert.ok(btn.title.includes("刷新文件树"), "恢复后 title 回到统一语义文案");
});

test("AC-5：刷新失败可见可重试，不清空已加载内容、不改 selected / expanded / currentDir", async () => {
  const fb = files.fileBrowser;
  const selectedBefore = fb.selected;
  const expandedBefore = [...fb.expanded];
  const currentDirBefore = fb.currentDir;
  const srcItemsBefore = fb.dirs.get("src").items;
  const previewBefore = fb.preview;

  failDirs.add("src");
  failRead = true;
  try {
    calls = [];
    dom.getElementById("file-refresh-btn").onclick({});
    await wait();
  } finally {
    failDirs.clear();
    failRead = false;
  }

  assert.equal(fb.selected, selectedBefore, "selected 不被改掉");
  assert.deepEqual([...fb.expanded], expandedBefore, "expanded 不被改掉");
  assert.equal(fb.currentDir, currentDirBefore, "currentDir 不被改掉");
  assert.ok(fb.dirs.get("src").error, "失败目录进入错误态（可见提示）");
  assert.deepEqual(fb.dirs.get("src").items, srcItemsBefore, "已加载条目不被清空");
  assert.equal(fb.preview, previewBefore, "预览读取失败不清空旧预览");
  assert.ok(fb.previewError, "预览失败有可见错误提示");

  // 重试：错误行「点击重试」与预览错误区「重试」都能重新请求成功。
  const retryRow = findAll(treeRoot(), "file-error").length > 0;
  assert.ok(retryRow, "树内出现 .file-error 错误行");
  calls = [];
  await files.loadFileDir("src", { force: true });
  await wait();
  assert.ok(calls.includes("list:src"), "点击重试真的发出新 list 请求");
  assert.equal(fb.dirs.get("src").error, null, "重试成功后错误态清除");
});

test("AC-6：刷新后预览区滚动位置保留", async () => {
  const box = dom.getElementById("task-graph");
  box.scrollTop = 120;

  dom.getElementById("file-refresh-btn").onclick({});
  await wait();

  assert.equal(box.scrollTop, 120, "预览重绘后 scrollTop 恢复");
  assert.equal(files.fileBrowser.selected, "README.md", "选中态保留");
});