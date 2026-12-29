// 票 #674：文件树收起可靠 + 目录加载态可恢复（不再钉死在加载中）。
//
// 与 inline-panel-real-chain.test.mjs 同一装配法：**不切片、不注入 selected、
// 不空桩 setSelected**，直接 import 真实前端模块图（app.js + js/*.js），
// 用最小假 DOM + 假 fetch 走真实用户点击链路：
//   AC-1：展开根行 → 点文件 → 再点根行 → fileTreeCollapsed===true、树中无 file-row、
//         selected 回到 {type:"project"}；
//   AC-2：目录行展开 / 再点收起（子行立刻消失），往返 2 轮都成立；
//   AC-3：收起根行不清空 fileBrowser 与目录缓存，再展开不重新请求；
//   AC-4：目录 list 请求挂死 → 超时阈值（fileDirLoadConfig.timeoutMs，默认 30s）后
//         该目录进入错误态（「读取超时」+ 点击重试），重试能重新请求成功；
   //  AC-5：手动刷新（force）无视「正在 loading」守卫强制重试；
//   AC-6：失败 / 超时后已加载条目保留（不清空整棵树），错误态沿用 .file-error +
//         「点击重试」，点击重试真的发出新请求。
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { WEB_DIR } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

// ── 最小假 DOM（与 inline-panel-real-chain.test.mjs 同形状） ──────────────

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
        if (value === "") { node.children.length = 0; node.childNodes.length = 0; }
        else node.textContent = value;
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

// ── 假网络：支持「挂死 / 失败 / 正常」三种目录响应，可按路径计数 ──────────

const FILE_LIST = {
  "": [
    { name: "README.md", path: "README.md", type: "file", size: 2048, mtime: "2026-12-02T11:30:00.000Z", birthtime: null },
    { name: "src", path: "src", type: "dir", size: null, mtime: "2026-12-01T10:00:00.000Z", birthtime: "2026-11-01T10:00:00.000Z" },
    { name: "hangdir", path: "hangdir", type: "dir", size: null, mtime: "2026-12-01T10:00:00.000Z", birthtime: null },
    { name: "slowdir", path: "slowdir", type: "dir", size: null, mtime: "2026-12-01T10:00:00.000Z", birthtime: null },
  ],
  src: [
    { name: "app.js", path: "src/app.js", type: "file", size: 100, mtime: "2026-12-02T12:00:00.000Z", birthtime: "2026-12-01T12:00:00.000Z" },
  ],
  hangdir: [
    { name: "h.txt", path: "hangdir/h.txt", type: "file", size: 10, mtime: "2026-12-02T12:00:00.000Z", birthtime: null },
  ],
  slowdir: [
    { name: "s.txt", path: "slowdir/s.txt", type: "file", size: 20, mtime: "2026-12-02T12:00:00.000Z", birthtime: null },
  ],
};
const FILE_PREVIEW = {
  path: "README.md", name: "README.md", kind: "text", language: "markdown",
  size: 2048, mtime: "2026-12-02T11:30:00.000Z", birthtime: null, truncated: false, content: "# hello\n",
};

/** 可变网络行为：hangPaths 里的路径 list 请求永不 resolve；failPaths 返回非 2xx。 */
const hangPaths = new Set();
const failPaths = new Set();
const listCalls = new Map(); // rel → 请求次数

function makeFakeFetch() {
  const calls = [];
  const json = (payload) => ({ ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) });
  const fetchImpl = async (url) => {
    const href = String(url);
    calls.push(href);
    const parsed = new URL(href, "http://localhost");
    if (parsed.pathname === "/api/files/list") {
      const rel = parsed.searchParams.get("path") ?? "";
      listCalls.set(rel, (listCalls.get(rel) ?? 0) + 1);
      if (hangPaths.has(rel)) return new Promise(() => {}); // 永不 resolve：模拟请求挂死
      if (failPaths.has(rel)) {
        return { ok: false, status: 500, json: async () => ({ error: "目录读取失败" }), text: async () => "" };
      }
      return json({ entries: FILE_LIST[rel] ?? [] });
    }
    if (parsed.pathname === "/api/files/read") return json(FILE_PREVIEW);
    if (parsed.pathname === "/api/state") {
      return json({ projects: ["demo"], conversations: [], agents: [], assistants: [], projectReportsEnabled: { demo: false }, hasKey: true });
    }
    return json({});
  };
  return { fetchImpl, calls };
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

const clickNode = (node) => node.onclick({ stopPropagation() {}, target: { closest: () => null } });
const treeRoot = () => dom.getElementById("tree");
const fileRows = () => findAll(treeRoot(), "file-row").filter((n) => n.dataset.path);
const filesRow = () => findAll(treeRoot(), "tree-files")[0];
const dirRow = (rel) => fileRows().find((n) => n.dataset.path === rel);

// ── 一次性装配：import 真实前端模块图（不切片、不注入 selected） ───────────────

let app;
let snapshot;
let files;
let dom;

test.before(async () => {
  dom = makeFakeDom();
  const { fetchImpl } = makeFakeFetch();
  // app.js 模块加载会启动常驻定时器（SSE 看门狗等）：统一 unref，不拖住 node --test。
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
  globalThis.fetch = fetchImpl;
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

  // 用户在左栏展开了项目 demo；起点是项目行视图。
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
});

test("AC-1：展开根行 → 点文件 → 再点根行 → 收起可靠（collapsed=true / 无 file-row / selected 回项目行）", async () => {
  assert.equal(app.selected?.type, "project", "起点是项目视图");
  assert.equal(files.fileTreeCollapsed, true, "文件树默认收起");

  clickNode(filesRow());
  await wait();
  assert.equal(files.fileTreeCollapsed, false, "点根行展开");
  assert.equal(app.selected?.type, "files", "展开进入文件面板");
  assert.ok(fileRows().some((n) => n.dataset.path === "README.md"), "内联树画出 README.md");

  // 点任意文件（真实链路 openFilePreview）。
  clickNode(fileRows().find((n) => n.dataset.path === "README.md"));
  await wait();
  assert.equal(files.fileBrowser.selected, "README.md", "点文件被选中");

  // 再点根行 → 必须收得起来。
  clickNode(filesRow());
  await wait();
  assert.equal(files.fileTreeCollapsed, true, "再点根行收起");
  assert.equal(fileRows().length, 0, "左栏内联文件树行消失");
  assert.equal(app.selected?.type, "project", "selected 回到项目行");
  assert.equal(app.selected?.project, "demo");
});

test("AC-2：目录行展开 / 再点收起，子行立刻消失；往返 2 轮都成立", async () => {
  if (files.fileTreeCollapsed) { clickNode(filesRow()); await wait(); }

  for (let round = 1; round <= 2; round += 1) {
    // 展开目录行。
    clickNode(dirRow("src"));
    await wait();
    assert.equal(files.fileBrowser.expanded.has("src"), true, `第 ${round} 轮：目录进入 expanded`);
    assert.ok(fileRows().some((n) => n.dataset.path === "src/app.js"), `第 ${round} 轮：子行画出`);

    // 再点同一目录行 → 收起，子行立刻消失。
    clickNode(dirRow("src"));
    await wait();
    assert.equal(files.fileBrowser.expanded.has("src"), false, `第 ${round} 轮：目录移出 expanded`);
    assert.equal(fileRows().some((n) => n.dataset.path === "src/app.js"), false, `第 ${round} 轮：子行立刻消失`);
  }
});

test("AC-3：收起根行不清空 fileBrowser 与目录缓存；再展开不重新请求", async () => {
  const listBefore = listCalls.get("") ?? 0;
  const fbBefore = files.fileBrowser;
  assert.ok(fbBefore.dirs.get("src")?.loaded, "src 目录已在缓存里");

  // 收起根行。
  clickNode(filesRow());
  await wait();
  assert.equal(files.fileTreeCollapsed, true, "根行已收起");
  assert.equal(files.fileBrowser, fbBefore, "收起不清空 fileBrowser");
  assert.ok(files.fileBrowser.dirs.get("")?.loaded, "根目录缓存保留");
  assert.ok(files.fileBrowser.dirs.get("src")?.loaded, "目录缓存保留");

  // 再展开：已加载目录直接可见，不重新发请求。
  clickNode(filesRow());
  await wait();
  assert.equal(files.fileTreeCollapsed, false, "再次展开");
  assert.equal(listCalls.get("") ?? 0, listBefore, "再展开不重新请求根目录（非 force）");
  assert.ok(fileRows().some((n) => n.dataset.path === "src"), "已加载目录直接可见");
});

test("AC-2b：面板门禁关闭（点过助理行）时收起目录行，子行也立刻消失（无残影）", async () => {
  // 展开 src 目录。
  clickNode(dirRow("src"));
  await wait();
  assert.ok(fileRows().some((n) => n.dataset.path === "src/app.js"), "子行已画出");

  // 点助理行 → selected 切成 actor，文件面板门禁关闭（树仍展开）。
  const assistantRow = findAll(treeRoot(), "tree-assistant")[0];
  assert.ok(assistantRow, "左栏渲染了助理行");
  clickNode(assistantRow);
  await wait();
  assert.equal(app.selected?.type, "actor", "selected 换成 actor");
  assert.equal(files.filePanelOpen(), false, "文件面板门禁已关");

  // 再点同一目录行 → 收起：子行必须立刻消失（renderFilePanels 不得被面板门禁吃掉）。
  clickNode(dirRow("src"));
  await wait();
  assert.equal(files.fileBrowser.expanded.has("src"), false, "目录移出 expanded");
  assert.equal(fileRows().some((n) => n.dataset.path === "src/app.js"), false, "子行立刻消失（无残影）");

  // 清尾：回到项目视图。
  app.setSelected({ type: "project", project: "demo" });
  app.render();
  await wait();
});

test("AC-4：目录请求挂死 → 超时进入错误态（读取超时 + 点击重试）；重试能重新请求成功", async () => {
  assert.ok(files.fileDirLoadConfig && typeof files.fileDirLoadConfig.timeoutMs === "number",
    "files.js 暴露可调超时常量 fileDirLoadConfig.timeoutMs（AC-4）");
  const shortTimeout = files.fileDirLoadConfig.timeoutMs;
  files.fileDirLoadConfig.timeoutMs = 120;

  hangPaths.add("hangdir");
  const before = listCalls.get("hangdir") ?? 0;
  clickNode(dirRow("hangdir"));
  await wait(400); // > 超时阈值

  const node = files.fileBrowser.dirs.get("hangdir");
  assert.equal(node?.loading, false, "超时后不再钉在 loading");
  assert.match(node?.error ?? "", /超时/, "超时后进入错误态（「读取超时」）");
  assert.ok(findAll(treeRoot(), "file-error").some((n) => /超时/.test(n.textContent)), "树里可见「读取超时」错误行");
  const retry = findAll(treeRoot(), "file-loading").find((n) => n.textContent === "点击重试");
  assert.ok(retry, "错误态带「点击重试」入口");

  // 网络恢复 → 点重试真的发出新请求并成功。
  hangPaths.delete("hangdir");
  const beforeRetry = listCalls.get("hangdir") ?? 0;
  assert.equal(beforeRetry, before + 1, "挂死的首次请求已计一次");
  clickNode(retry);
  await wait();
  assert.equal((listCalls.get("hangdir") ?? 0), beforeRetry + 1, "点击重试发出新请求");
  const after = files.fileBrowser.dirs.get("hangdir");
  assert.equal(after?.error, null, "重试成功后错误态清除");
  assert.equal(after?.loaded, true, "重试成功后 loaded");
  assert.ok(fileRows().some((n) => n.dataset.path === "hangdir/h.txt"), "重试成功后子行画出");

  files.fileDirLoadConfig.timeoutMs = shortTimeout;
});

test("AC-5：手动刷新（force）无视「正在 loading」守卫强制重试", async () => {
  hangPaths.add("slowdir");
  files.fileDirLoadConfig.timeoutMs = 500; // 首个请求在 force 时仍在途（未超时）
  const before = listCalls.get("slowdir") ?? 0;

  clickNode(dirRow("slowdir"));
  await wait(60);
  assert.equal(files.fileBrowser.dirs.get("slowdir")?.loading, true, "第一个请求挂死中（loading）");
  assert.equal(listCalls.get("slowdir") ?? 0, before + 1, "第一次请求已发出");

  // 手动刷新（force）：loading 中也不能被守卫吞掉（force 请求同样挂死，
  // 500ms 后经超时落地但不写回 —— 已被后续请求顶掉）。
  await files.loadFileDir("slowdir", { force: true });
  assert.equal(listCalls.get("slowdir") ?? 0, before + 2, "force 重试无视 loading 守卫，发出第二个请求");

  // 清尾：网络恢复 + force 重拉，把目录从挂死态救回来。
  hangPaths.delete("slowdir");
  await files.loadFileDir("slowdir", { force: true });
  assert.equal(files.fileBrowser.dirs.get("slowdir")?.loaded, true, "清尾后目录恢复 loaded");
  files.fileDirLoadConfig.timeoutMs = 30_000;
});

test("AC-6：请求失败后已加载条目保留（不清空整棵树）；错误态 .file-error + 点击重试真的发新请求", async () => {
  // slowdir 当前已 loaded（AC-5 清尾时 force 重拉成功）。
  const fb = files.fileBrowser;
  assert.ok(fb.dirs.get("slowdir")?.loaded, "前置：slowdir 已加载");
  const itemsBefore = fb.dirs.get("slowdir").items.length;

  failPaths.add("slowdir");
  const before = listCalls.get("slowdir") ?? 0;
  await files.loadFileDir("slowdir", { force: true });

  const node = fb.dirs.get("slowdir");
  assert.match(node?.error ?? "", /失败/, "失败进入错误态");
  assert.equal(node?.items?.length, itemsBefore, "已加载条目保留（不清空）");
  assert.equal(node?.loaded, true, "loaded 状态保留");
  assert.ok(findAll(treeRoot(), "file-error").length > 0, "树里可见 .file-error");
  assert.ok(fileRows().some((n) => n.dataset.path === "slowdir/s.txt"), "错误态下已加载条目仍显示（不清空整棵树）");

  // 网络恢复 → 点「点击重试」真的发新请求并恢复。
  failPaths.delete("slowdir");
  const retry = findAll(treeRoot(), "file-loading").find((n) => n.textContent === "点击重试");
  assert.ok(retry, "错误态带「点击重试」");
  const beforeRetry = listCalls.get("slowdir") ?? 0;
  clickNode(retry);
  await wait();
  assert.equal(listCalls.get("slowdir") ?? 0, beforeRetry + 1, "点击重试发出新请求");
  assert.equal(fb.dirs.get("slowdir")?.error, null, "重试成功后错误清除");
});