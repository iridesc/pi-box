// 票 #444 返工（verifier F-1/F-2/F-3）：真实用户链路回归。
//
// 上一版测试夹具人工注入 `selected={type:"files"|"reports"}` 并把 setSelected 换成空桩，
// 掩盖了真实链路断裂：本 PR 删掉 openProjectFiles/openProjectReports 后，没有任何生产代码
// 把 selected 写成 files/reports，render()/renderFilePanels/renderReportsPanels 的 files/reports
// 分支永远进不去 → 第二栏元信息面板与第四栏预览在真实用户路径下永不绘制。
//
// 这个测试**不切片、不注入 selected、不空桩 setSelected**：直接 import 真实的整个前端模块图
// （app.js + js/*.js），用最小假 DOM + 假 fetch 走一遍真实用户点击：
//   点 `🗄️ 文件` 行 → 展开内联文件树 → 进文件面板 → 点文件 → 第二栏元信息 + 第四栏预览都画出；
//   点 `📊 报告` 行 → 展开内联报告树 → 点报告组 → 点报告 → 第二栏报告元信息；
//   再点根行收起 → 面板退出（selected 回到项目行）。
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { WEB_DIR } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

// ── 最小假 DOM（覆盖真实模块图启动 + render/renderTree/renderFilePanels 用到的形状） ──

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

// ── 假网络：只覆盖本测试走的接口，其余给空对象 ────────────────────────────────

const FILE_LIST = {
  "": [
    { name: "README.md", path: "README.md", type: "file", size: 2048, mtime: "2026-12-02T11:30:00.000Z", birthtime: null },
    { name: "src", path: "src", type: "dir", size: null, mtime: "2026-12-01T10:00:00.000Z", birthtime: "2026-11-01T10:00:00.000Z" },
  ],
  src: [
    { name: "app.js", path: "src/app.js", type: "file", size: 100, mtime: "2026-12-02T12:00:00.000Z", birthtime: "2026-12-01T12:00:00.000Z" },
  ],
};
const FILE_PREVIEW = {
  path: "README.md", name: "README.md", kind: "text", language: "markdown",
  size: 2048, mtime: "2026-12-02T11:30:00.000Z", birthtime: null, truncated: false, content: "# hello\n",
};
const REPORT_GROUPS = [
  { slug: "g1", name: "每日审计", reportCount: 1, visibility: "public", lastReportAt: "2026-12-20T14:00:00.000Z" },
];
const REPORT_ITEMS = [
  { stamp: "s1", title: "12-20 审计", agent: "audit-agent", format: "md", createdAt: "2026-12-20T14:00:00.000Z" },
];

function makeFakeFetch() {
  const calls = [];
  const json = (payload) => ({ ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) });
  const fetchImpl = async (url) => {
    const href = String(url);
    calls.push(href);
    const parsed = new URL(href, "http://localhost");
    if (parsed.pathname === "/api/files/list") {
      const rel = parsed.searchParams.get("path") ?? "";
      return json({ entries: FILE_LIST[rel] ?? [] });
    }
    if (parsed.pathname === "/api/files/read") return json(FILE_PREVIEW);
    if (parsed.pathname === "/api/reports/groups") return json({ groups: REPORT_GROUPS });
    if (parsed.pathname === "/api/reports/items") return json({ reports: REPORT_ITEMS });
    if (parsed.pathname === "/api/state") {
      return json({
        projects: ["demo"], conversations: [], agents: [], assistants: [],
        assistantByProject: { demo: { name: "助理", icon: null } },
        projectReportsEnabled: { demo: true }, hasKey: true,
      });
    }
    return json({});
  };
  return { fetchImpl, calls };
}

const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

/** 深度优先找出 class 含某片段的所有节点。 */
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

// ── 一次性装配：import 真实前端模块图（不切片、不注入 selected） ───────────────

let app;
let snapshot;
let files;
let reports;
let dom;
let fetchCalls;

test.before(async () => {
  dom = makeFakeDom();
  const { fetchImpl, calls } = makeFakeFetch();
  fetchCalls = calls;
  // app.js 模块加载时会启动 SSE 看门狗 / 会话票详情轮询等常驻定时器（setInterval）。
  // 本测试只验证渲染链路，不让这些定时器把 node --test 进程拖住：统一 unref。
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

  const base = pathToFileURL(WEB_DIR).href;
  app = await import(join(WEB_DIR, "app.js").replace(/^/, "file://"));
  snapshot = await import(join(WEB_DIR, "js", "snapshot.js").replace(/^/, "file://"));
  files = await import(join(WEB_DIR, "js", "files.js").replace(/^/, "file://"));
  reports = await import(join(WEB_DIR, "js", "reports.js").replace(/^/, "file://"));
  assert.ok(base.startsWith("file://"));

  // 用户在左栏展开了项目 demo（renderTree 才会画 `🗄️ 文件` / `📊 报告` 行）。
  app.expandedProjects.add("demo");
  snapshot.state.projects = ["demo"];
  snapshot.state.conversations = [];
  snapshot.state.agents = [];
  snapshot.state.assistantByProject = { demo: { name: "助理", icon: null } };
  snapshot.state.projectReportsEnabled = { demo: true };
  snapshot.state.hasKey = true;
  app.setSelected({ type: "project", project: "demo" });
  app.render();
});

test("F-1：真实链路 —— 点 `🗄️ 文件` 行展开内联文件树，第二栏元信息面板与第四栏预览真的绘制", async () => {
  // 起点：没有任何夹具注入的 selected（就是用户刚打开页面的状态）。
  assert.equal(app.selected?.type, "project", "起点是项目视图（不是夹具注入的 files）");
  assert.equal(files.fileTreeCollapsed, true, "文件树默认收起");

  // 用户点 `🗄️ 文件` 行（tree.js 里挂的就是 toggleInlineFileTree）。
  const filesRow = findAll(dom.getElementById("tree"), "tree-files")[0];
  assert.ok(filesRow, "左栏渲染了 `🗄️ 文件` 行");
  clickNode(filesRow);
  await wait();

  // 展开 = 进入文件面板：真实链路里 selected 必须被写成 files（否则 render 的 files 分支进不去）。
  assert.equal(app.selected?.type, "files", "展开文件树后 selected.type 变成 files");
  assert.equal(app.selected?.project, "demo");
  assert.equal(files.fileTreeCollapsed, false, "文件树已展开");

  // 左栏内联文件树真的画出来（根目录两条 + 目录在树里）。
  const rows = findAll(dom.getElementById("tree"), "file-row").filter((n) => n.dataset.path);
  assert.ok(rows.some((n) => n.dataset.path === "README.md"), "左栏内联文件树画出 README.md");
  assert.ok(rows.some((n) => n.dataset.path === "src"), "左栏内联文件树画出 src 目录");

  // 第二栏（#session-list）画的是元信息面板（未选中文件 → 空态，不是空白也不是文件树）。
  const metaPanel = dom.getElementById("session-list").children[0];
  assert.ok(metaPanel?.className.includes("item-meta-panel"), "第二栏画的是元信息面板");
  assert.ok(metaPanel.children[0].textContent.length > 0, "未选中文件时空态有提示文案");

  // 第四栏（#task-graph）画的是预览面板（未选中文件 → 提示）。
  const preview = dom.getElementById("task-graph");
  assert.ok(preview.children.length > 0, "第四栏画出了预览（#task-graph 有内容）");
  assert.equal(preview.className, "scroll file-preview", "第四栏 class 是 file-preview");

  // 点文件 → openFilePreview 走真实链路（selected 保持 files，fetch /api/files/read）。
  const readmeRow = findAll(dom.getElementById("tree"), "file-row").find((n) => n.dataset.path === "README.md");
  clickNode(readmeRow);
  await wait();
  assert.equal(files.fileBrowser.selected, "README.md", "fb.selected 记下点击的文件");
  assert.ok(fetchCalls.some((c) => c.startsWith("/api/files/read")), "真的去读了文件（/api/files/read）");

  // 第二栏元信息面板跟着选中变化：名称 / 路径 / 大小 / 修改时间 / 创建时间。
  const selectedPanel = dom.getElementById("session-list").children[0];
  assert.equal(selectedPanel.children[0].textContent, "README.md", "第二栏标题换成选中文件名");
  const dl = selectedPanel.children.find((c) => c.className === "item-meta-list");
  assert.ok(dl, "元信息列表画出来了");
  const byKey = Object.fromEntries(dl.children.map((row) => [row.children[0].textContent, row.children[1].textContent]));
  assert.equal(byKey["名称"], "README.md");
  assert.equal(byKey["路径"], "README.md");
  assert.equal(byKey["创建时间"], "—", "birthtime=null → 「—」");
  for (const key of ["大小", "修改时间"]) assert.ok(key in byKey, `元信息含 ${key}`);

  // 第四栏预览真的画出正文（渲染位置不变）。
  assert.ok(findAll(dom.getElementById("task-graph"), "file-preview-bar").length > 0, "第四栏画出预览条");
  assert.ok(findAll(dom.getElementById("task-graph"), "file-preview-body").length > 0, "第四栏画出预览正文");

  // 再点 `🗄️ 文件` 行 → 收起，退出文件面板（selected 交回项目行）。
  const filesRowAgain = findAll(dom.getElementById("tree"), "tree-files")[0];
  clickNode(filesRowAgain);
  await wait();
  assert.equal(files.fileTreeCollapsed, true, "再点收起");
  assert.equal(app.selected?.type, "project", "收起后回到项目视图");
});

test("F-2：真实链路 —— 点 `📊 报告` 行展开内联报告树，点报告后第二栏画报告元信息", async () => {
  assert.equal(app.selected?.type, "project", "起点是项目视图");

  const reportsRow = findAll(dom.getElementById("tree"), "tree-reports")[0];
  assert.ok(reportsRow, "左栏渲染了 `📊 报告` 行");
  clickNode(reportsRow);
  await wait(60);

  assert.equal(app.selected?.type, "reports", "展开报告树后 selected.type 变成 reports");
  assert.equal(reports.reportTreeCollapsed, false, "报告树已展开");

  // 内联报告树画出报告组。
  const groupRows = findAll(dom.getElementById("tree"), "report-group-row");
  assert.equal(groupRows.length, 1, "左栏内联报告树画出报告组");

  // 第二栏空态面板（还没选报告）。
  const emptyPanel = dom.getElementById("session-list").children[0];
  assert.ok(emptyPanel?.className.includes("report-meta-panel"), "第二栏画报告元信息面板（空态）");
  assert.ok(emptyPanel.children[0].textContent.length > 0, "空态有提示文案");

  // 点报告组展开 → 点报告选中（不强制新标签）。
  clickNode(findAll(dom.getElementById("tree"), "report-group-row")[0]);
  await wait(60);
  const itemRows = findAll(dom.getElementById("tree"), "report-item-row");
  assert.equal(itemRows.length, 1, "组展开后画出报告行");
  clickNode(itemRows[0]);
  await wait(60);

  const panel = dom.getElementById("session-list").children[0];
  assert.ok(panel?.className.includes("report-meta-panel"), "第二栏是报告元信息面板");
  assert.equal(panel.children[0].textContent, "12-20 审计", "标题是选中报告名");
  const dl = panel.children.find((c) => c.className === "item-meta-list");
  const byKey = Object.fromEntries(dl.children.map((row) => [row.children[0].textContent, row.children[1].textContent]));
  assert.equal(byKey["名称"], "12-20 审计");
  assert.equal(byKey["报告组"], "每日审计");
  assert.equal(byKey["格式"], "MD");
  assert.match(byKey["时间"], /^2026-12-20/, "时间");
  assert.ok(panel.children.some((c) => c.className === "item-meta-actions"), "元信息面板带操作区（打开报告 / 报告组设置）");

  // 收起报告树 → 退出报告面板。
  clickNode(findAll(dom.getElementById("tree"), "tree-reports")[0]);
  await wait(60);
  assert.equal(reports.reportTreeCollapsed, true, "再点收起");
  assert.equal(app.selected?.type, "project", "收起后回到项目视图");
});

test("F-4：树展开时点助理 / Agent 行 → 退出文件（报告）面板，会话列表与正文可见", async () => {
  // 展开文件树（进入文件面板）。
  clickNode(findAll(dom.getElementById("tree"), "tree-files")[0]);
  await wait(60);
  assert.equal(app.selected?.type, "files", "起点在文件面板");
  assert.equal(files.filePanelOpen(), true, "filePanelOpen() 为真");

  // 点「助理」行（tree.js: aNode.onclick 只 setSelected({type:actor})，不收起树）。
  const assistantRow = findAll(dom.getElementById("tree"), "tree-assistant")[0];
  assert.ok(assistantRow, "左栏渲染了助理行");
  clickNode(assistantRow);
  await wait(60);

  assert.equal(app.selected?.type, "actor", "selected 换成 actor（助理）");
  // 面板门禁以 selected.type 为准（base 语义）：文件面板必须退出。
  assert.equal(files.filePanelOpen(), false, "点助理行后文件面板退出（门禁看 selected.type）");
  assert.equal(dom.body.classList.contains("mode-files"), false, "body 不再带 mode-files（#panel-view 不被藏）");
  // 文件树展开态仍保留在左栏（树展开只控制子行，不决定渲染哪个面板）。
  assert.equal(files.fileTreeCollapsed, false, "左栏内联树保持展开");
  // 第二栏回到会话列表（而不是文件元信息面板）；第三栏是 actor 视图。
  const sessionsPanel = dom.getElementById("session-list");
  assert.equal(findAll(sessionsPanel, "file-meta-panel").length, 0, "第二栏不再是文件元信息面板");
  const view = dom.getElementById("view");
  assert.notEqual(view.className, "view-report", "第三栏不是报告引导页");
  assert.equal(view.textContent, "选择一个会话", "第三栏回到 actor 视图（可见会话列表等待选）");

  // 报告树展开后点助理行同理：退出报告面板。
  clickNode(findAll(dom.getElementById("tree"), "tree-reports")[0]);
  await wait(60);
  assert.equal(app.selected?.type, "reports", "点 📊 报告 进入报告面板");
  assert.equal(reports.reportPanelOpen(), true);
  clickNode(findAll(dom.getElementById("tree"), "tree-assistant")[0]);
  await wait(60);
  assert.equal(reports.reportPanelOpen(), false, "点助理行后报告面板退出");
  assert.equal(dom.body.classList.contains("mode-reports"), false, "body 不再带 mode-reports");
  assert.notEqual(dom.getElementById("view").className, "view-report", "第三栏不再是报告引导页");

  // 清尾：把两棵树收起，回到项目视图。
  if (!reports.reportTreeCollapsed) {
    clickNode(findAll(dom.getElementById("tree"), "tree-reports")[0]);
    await wait(60);
  }
  if (!files.fileTreeCollapsed) {
    clickNode(findAll(dom.getElementById("tree"), "tree-files")[0]);
    await wait(60);
  }
  app.setSelected({ type: "project", project: "demo" });
  app.render();
});

test("F-5：两棵内联树互斥 —— 展开报告树收起文件树；点报告第二栏是报告元信息", async () => {
  app.setSelected({ type: "project", project: "demo" });
  app.render();
  // 先展开文件树，再展开报告树。
  clickNode(findAll(dom.getElementById("tree"), "tree-files")[0]);
  await wait(60);
  assert.equal(files.fileTreeCollapsed, false, "文件树已展开");
  clickNode(findAll(dom.getElementById("tree"), "tree-reports")[0]);
  await wait(60);
  assert.equal(files.fileTreeCollapsed, true, "展开报告树 → 文件树互斥收起");
  assert.equal(reports.reportTreeCollapsed, false, "报告树已展开");

  // 展开报告组 → 点报告 → 第二栏必须是报告元信息（不是文件元信息空态）。
  // 前面用例可能已把该组留在展开态（expandedReportGroups 是模块级状态）：未展开才点。
  if (findAll(dom.getElementById("tree"), "report-item-row").length === 0) {
    clickNode(findAll(dom.getElementById("tree"), "report-group-row")[0]);
    await wait(60);
  }
  clickNode(findAll(dom.getElementById("tree"), "report-item-row")[0]);
  await wait(60);
  assert.equal(files.filePanelOpen(), false, "报告选中时文件面板不开");
  assert.equal(reports.reportPanelOpen(), true, "报告面板开着");
  const panel = dom.getElementById("session-list").children[0];
  assert.ok(panel?.className.includes("report-meta-panel"), "第二栏是报告元信息面板（不是 file-meta-panel）");
  assert.equal(findAll(dom.getElementById("session-list"), "file-meta-panel").length, 0, "无文件元信息面板");
  assert.equal(panel.children[0].textContent, "12-20 审计", "标题是选中报告名");

  // 反向：展开文件树 → 报告树互斥收起。
  clickNode(findAll(dom.getElementById("tree"), "tree-files")[0]);
  await wait(60);
  assert.equal(reports.reportTreeCollapsed, true, "展开文件树 → 报告树互斥收起");
  assert.equal(files.fileTreeCollapsed, false, "文件树已展开");
  assert.equal(app.selected?.type, "files", "选中项换成 files");
  assert.ok(dom.getElementById("session-list").children[0]?.className.includes("file-meta-panel"), "第二栏是文件元信息面板");

  // 清尾。
  clickNode(findAll(dom.getElementById("tree"), "tree-files")[0]);
  await wait(60);
  app.setSelected({ type: "project", project: "demo" });
  app.render();
});
