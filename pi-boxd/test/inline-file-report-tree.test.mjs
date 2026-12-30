// 票 #444：文件树与报告组内联到左栏展开（引导线对齐 Agent 树）+ 第二栏改显示选中项元信息。
//
// 覆盖 AC：
// - AC-1：`🗄️ 文件` 行成为文件树根，点击展开 / 再点收起（不占第二栏）；原「项目根目录」行去掉，
//         ⬆ / ＋ 入口挂到 `🗄️ 文件` 行上；
// - AC-2：文件树操作完整保留且常显（CSS 不再用 :hover 才显现 / opacity:0 门控）；受保护目录无 ✕；
// - AC-3：`📊 报告` 成为报告树根，组 → 报告两级内联展开；⚙ 设置 / 公开徽标保留；点报告选中（不强制新标签）；
// - AC-4：第二栏 `#session-list` 改为选中项元信息（文件：名称/路径/大小/修改/创建 + 语言/截断；
//         报告：名称/组/时间/格式），未选中给空态；随选中变化更新；
// - AC-5：点文件仍走 openFilePreview（第四栏 renderFilePreview 位置/后端调用不变）；
// - AC-6：引导线复用 #442 的 .active-agent-guide（1px #30363d / absolute / 列位 28 + 16*i），
//          根行自己不画线，子项数量 = 深度-1；
// - AC-7：⚙ 报告组设置 / 公开徽标 / 新建报告组入口仍在（行上或元信息面板里）；
// - AC-8：后端的 birthtime 字段（list + preview；0/无效 → null，不显示 1970）。
//
// 沿用既有前端单测 seam：从源码按函数/常量名切出真实实现 + 最小假 DOM，不引入浏览器。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WEB_DIR, loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();
const css = await readFile(join(WEB_DIR, "style.css"), "utf8");
const filesSrc = await readFile(join(WEB_DIR, "js", "files.js"), "utf8");
const reportsSrc = await readFile(join(WEB_DIR, "js", "reports.js"), "utf8");
const treeSrc = await readFile(join(WEB_DIR, "js", "tree.js"), "utf8");

// ── 最小假 DOM（覆盖 files.js / reports.js 渲染路径用到的形状） ───────────────

function makeNode(tag) {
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
    style: {},
    dataset: {},
    attrs: {},
    children: [],
    parentNode: null,
    appendChild(child) {
      if (child) { child.parentNode = node; node.children.push(child); }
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
    replaceChildren(...kids) { node.children.length = 0; for (const k of kids) node.appendChild(k); },
    remove() {
      if (node.parentNode) {
        const i = node.parentNode.children.indexOf(node);
        if (i >= 0) node.parentNode.children.splice(i, 1);
        node.parentNode = null;
      }
    },
    get lastChild() { return node.children[node.children.length - 1] ?? null; },
    get firstChild() { return node.children[0] ?? null; },
    setAttribute(name, value) { node.attrs[name] = value; },
    getAttribute(name) { return node.attrs[name] ?? null; },
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    focus() {},
    select() {},
    setSelectionRange() {},
    set innerHTML(v) { if (v === "") node.children.length = 0; else node.textContent = v; },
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
}

function makeDom() {
  const nodes = new Map();
  const get = (id) => {
    if (!nodes.has(id)) nodes.set(id, makeNode("div"));
    return nodes.get(id);
  };
  const body = makeNode("body");
  const document = {
    body,
    createElement: makeNode,
    getElementById: get,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  return { document, get, body };
}

/** 从源码切出顶层函数（允许前面有 `export`）。 */
function fn(name) {
  return sliceFunction(source, name).replace(/^export\s*/, "");
}

/** 切 `const NAME = ...;`（支持多行对象/数组，按括号配平）。 */
function constDecl(name) {
  const m = new RegExp(`^(?:export )?const ${name} = `, "m").exec(source);
  assert.ok(m, `找不到常量 ${name}`);
  const start = m.index + m[0].length;
  let depth = 0;
  let i = start;
  for (; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{" || ch === "[" || ch === "(") depth += 1;
    else if (ch === "}" || ch === "]" || ch === ")") depth -= 1;
    else if ((ch === ";" || ch === "\n") && depth === 0) break;
  }
  return `const ${name} = ${source.slice(start, i)};`;
}

const filesRuntime = `
  ${constDecl("FILE_ICONS")}
  ${constDecl("MARKDOWN_RE")}
  ${constDecl("HIGHLIGHT_MAX_CHARS")}
  ${constDecl("PROTECTED_FILE_HEADS")}
  ${constDecl("FILE_TREE_INDENT")}
  ${constDecl("FILE_TREE_ROOT_PAD")}
  ${constDecl("FILE_REFRESH_TITLE_KEY")}
  ${constDecl("FILE_REFRESH_BUSY_TITLE_KEY")}
  ${fn("fileIcon")}
  ${fn("rawFileUrl")}
  ${fn("parentDirOf")}
  ${fn("fileBirthtimeOf")}
  ${fn("fileEntryInfo")}
  ${fn("fileMetaRows")}
  ${fn("treeRowPadding")}
  ${fn("appendTreeGuides")}
  ${fn("isProtectedPath")}
  ${fn("makeFileOp")}
  ${fn("fileTreeRootOps")}
  ${fn("toggleInlineFileTree")}
  ${fn("filePanelOpen")}
  ${fn("fileRowOps")}
  ${fn("attachDirDropTarget")}
  ${fn("inlineFileInput")}
  ${fn("appendFileRows")}
  ${fn("mkdirInputRow")}
  ${fn("renderFileTreeInline")}
  ${fn("renderFileMetaPanel")}
  ${fn("renderFilePreview")}
  return { fileMetaRows, fileEntryInfo, appendTreeGuides, fileRowOps, fileTreeRootOps, renderFileTreeInline, renderFileMetaPanel, toggleInlineFileTree, filePanelOpen, renderFilePreview };
`;

const reportsRuntime = `
  ${constDecl("FILE_TREE_INDENT")}
  ${constDecl("FILE_TREE_ROOT_PAD")}
  ${fn("treeRowPadding")}
  ${fn("appendTreeGuides")}
  ${fn("reportTime")}
  ${fn("renderReportTreeInline")}
  ${fn("renderReportMetaPanel")}
  ${fn("reportViewUrl")}
  return { reportTime, renderReportTreeInline, renderReportMetaPanel };
`;

// ── 夹具：一个项目、两层文件树、一个报告组 + 两份报告 ─────────────────────────

const FILE_TREE = {
  "": {
    loaded: true, loading: false, error: null, truncated: false,
    items: [
      { name: "src", path: "src", type: "dir", size: null, mtime: "2026-12-01T10:00:00.000Z", birthtime: "2026-11-01T10:00:00.000Z" },
      {
        name: "README.md", path: "README.md", type: "file", size: 2048,
        mtime: "2026-12-02T11:30:00.000Z", birthtime: null,
      },
      { name: ".git", path: ".git", type: "dir", size: null, mtime: "2026-12-03T09:00:00.000Z", birthtime: null },
    ],
  },
  src: {
    loaded: true, loading: false, error: null, truncated: false,
    items: [
      { name: "app.js", path: "src/app.js", type: "file", size: 100, mtime: "2026-12-02T12:00:00.000Z", birthtime: "2026-12-01T12:00:00.000Z" },
    ],
  },
};

// 票 #444 返工（F-3）：夹具**不注入** selected（默认 null，就是真实用户刚打开页面时的状态），
// `setSelected` 也不再用空桩，而是把写入记到 calls.setSelected 里。
// 这样任何「靠夹具注入 selected 才能通过」的假绿都会被暴露（真实链路端到端用例另见
// inline-panel-real-chain.test.mjs，那个测试直接 import 整个前端模块图）。
function makeFileRuntime({ fbOverrides = {}, collapsedInit = true } = {}) {
  const dom = makeDom();
  const fb = {
    project: "demo",
    dirs: new Map(Object.entries(FILE_TREE)),
    expanded: new Set(["", "src"]),
    currentDir: "",
    selected: null,
    preview: null,
    previewError: null,
    previewLoading: false,
    markdownSource: false,
    notice: null,
    noticeError: false,
    treeDirty: false,
    previewDirty: false,
    metaDirty: false,
    entryInfo: null,
    edit: null,
    uploading: null,
    ...fbOverrides,
  };
  const calls = { render: 0, openFilePreview: [], refreshFilePanel: 0, setSelected: [], setMobilePanel: [] };
  // fileTreeCollapsed / selected 在真实模块里都是可变 module-level 状态：夹具里同样让它们可变
  // （不是常量、也不是注入的假 selected），toggle 的展开↔收起往返才是真的。
  const state = { collapsed: collapsedInit, selected: null };
  globalThis.document = dom.document;
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  // selected 在真实模块里是 live binding（export let selected）；夹具用模块作用域变量 +
  // setSelected 写入来复刻，而不是把一份快照当参数注入（注入快照正是上一版掩盖 F-1 的做法）。
  const runtime = new Function(
    "document", "fileBrowser", "formatDateTime", "formatBytes",
    "render", "setMobilePanel", "openFilePreview", "refreshFilePanel",
    "pickFilesFor", "startMkdir", "startRename", "submitRename", "submitMkdir",
    "deleteFileEntry", "loadFileDir", "ensureFileBrowser", "uiConfirm", "toggleFileBrowserDir",
    "markdownBlock", "el", "state", "recordSetSelected",
    `
    let fileTreeCollapsed = state.collapsed;
    function setFileTreeCollapsed(next) { fileTreeCollapsed = next; state.collapsed = next; }
    let onTreeExpand = state.onExpand ?? null;
    let selected = state.selected;
    function setSelected(next) { selected = next; state.selected = next; recordSetSelected(next); }
    state.setSelected = setSelected;
    ${filesRuntime}
    `,
  )(
    dom.document, fb, (v) => (v ? new Date(v).toISOString().slice(0, 10) : "—"), (b) => `${b} B`,
    () => { calls.render += 1; },
    (panel) => calls.setMobilePanel.push(panel),
    (browser, path) => calls.openFilePreview.push([browser, path]),
    () => { calls.refreshFilePanel += 1; },
    () => {}, () => {}, () => {}, () => {}, () => {},
    () => {}, () => {}, () => {}, () => true,
    (browser, path) => {
      if (browser.expanded.has(path)) browser.expanded.delete(path); else browser.expanded.add(path);
    },
    (text) => makeNode("div"), (tag, cls, text) => { const n = makeNode(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; },
    state, (next) => calls.setSelected.push(next),
  );
  return { runtime, fb, dom, calls, state };
}

const REPORT_GROUPS = {
  groups: [
    {
      slug: "daily-audit", name: "每日审计", reportCount: 3, visibility: "public",
      lastReportAt: "2026-12-20T14:00:00.000Z", retentionDays: 30, publicSlug: "abc123",
    },
    { slug: "weekly", name: "周报", reportCount: 1, visibility: "private", lastReportAt: null, retentionDays: 30 },
  ],
};
const REPORT_ITEMS = {
  "demo/daily-audit": {
    at: Date.now(),
    reports: [
      { stamp: "20261220-140000", title: "12-20 审计", agent: "audit-agent", format: "md", createdAt: "2026-12-20T14:00:00.000Z" },
      { stamp: "20261219-140000", title: "12-19 审计", agent: "audit-agent", format: "html", createdAt: "2026-12-19T14:00:00.000Z" },
    ],
  },
};

// 票 #444 返工（F-3）：同 makeFileRuntime —— 夹具不注入 selected（默认 null），
// 只切片渲染函数；真实 selected 写入链路由 inline-panel-real-chain.test.mjs 端到端覆盖。
function makeReportRuntime({ selectedReport = null } = {}) {
  const dom = makeDom();
  const reportGroupsCache = { demo: { at: Date.now(), groups: REPORT_GROUPS.groups } };
  const reportItemsCache = { "demo/daily-audit": REPORT_ITEMS["demo/daily-audit"] };
  const expanded = new Set(["demo/daily-audit"]);
  const calls = { render: 0, openReportGroupEditor: [] };
  globalThis.document = dom.document;
  globalThis.window = { open: () => {} };
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  // selectedReport 在源码里是 module-level `let`：每次渲染前用它当前的值重建 runtime，
  // 模拟真实模块的 live binding（选中变化后下一次 render 读到新值）。
  const api = {
    dom, calls, expanded,
    state: { selectedReport },
    renderMetaPanel() {
      new Function(
        "document", "selected", "reportGroupsCache", "reportItemsCache", "expandedReportGroups",
        "reportPanelsDirty", "reportTreeCollapsed", "reportBrowser", "selectedReport",
        "loadReportItems", "loadReportGroups", "openReportGroupEditor", "render", "window",
        "el",
        reportsRuntime,
      )(
        dom.document, null, reportGroupsCache, reportItemsCache, expanded,
        true, false, { project: "demo" }, api.state.selectedReport,
        () => {}, () => {}, (opts) => calls.openReportGroupEditor.push(opts), () => { calls.render += 1; }, globalThis.window,
        (tag, cls, text) => { const n = makeNode(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; },
      ).renderReportMetaPanel(dom.get("session-list"), "demo");
    },
    renderTree() {
      return new Function(
        "document", "selected", "reportGroupsCache", "reportItemsCache", "expandedReportGroups",
        "reportPanelsDirty", "reportTreeCollapsed", "reportBrowser", "selectedReport",
        "loadReportItems", "loadReportGroups", "openReportGroupEditor", "render", "window",
        "el",
        reportsRuntime,
      )(
        dom.document, null, reportGroupsCache, reportItemsCache, expanded,
        true, false, { project: "demo" }, api.state.selectedReport,
        () => {}, () => {}, (opts) => calls.openReportGroupEditor.push(opts), () => { calls.render += 1; }, globalThis.window,
        (tag, cls, text) => { const n = makeNode(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; },
      );
    },
  };
  return api;
}

const click = (node) => node.onclick({ stopPropagation: () => {}, target: { closest: () => null } });
const guidesOf = (node) => node.children.filter((c) => c.className === "active-agent-guide");
const texts = (node) => node.children.map((c) => c.textContent).filter(Boolean);

// ── AC-1 ──────────────────────────────────────────────────────────────────────

test("AC-1：`🗄️ 文件` 行是树根 —— 箭头随展开态切换，点击 toggle 内联展开/收起，不再占第二栏", () => {
  const { runtime, fb, calls } = makeFileRuntime();
  const root = makeNode("div");
  root.className = "file-tree file-tree-inline";
  runtime.renderFileTreeInline(root, fb, "demo");
  assert.match(treeSrc, /el\("div", "file-tree file-tree-inline"\)/, "tree.js 创建内联容器 file-tree-inline");
  const paths = root.children.filter((n) => n.className.includes("file-row")).map((n) => n.dataset.path);
  assert.deepEqual(paths, ["src", "src/app.js", "README.md", ".git"], "根目录三个条目 + src 展开的子项（深度优先）");

  // 根行由 tree.js 渲染：确认是同一个 toggle 函数、且不带 openProjectFiles。
  assert.match(treeSrc, /toggleInlineFileTree\(proj\)/, "tree.js 里 `🗄️ 文件` 行的点击走内联展开");
  assert.doesNotMatch(treeSrc, /openProjectFiles/, "tree.js 不再调用 openProjectFiles（不再占第二栏）");
  // 原「项目根目录」行（fileOpsRow / isRoot）已删除。
  assert.doesNotMatch(filesSrc, /fileOpsRow\(/, "原「项目根目录」行（fileOpsRow）已删除");
  assert.doesNotMatch(filesSrc, /\(项目根目录\)/, "不再渲染「（项目根目录）」行");

  // 点根行：从收起 → 展开。
  const collapsedRuntime = makeFileRuntime();
  const root2 = makeNode("div");
  collapsedRuntime.runtime.toggleInlineFileTree("demo");
  assert.equal(collapsedRuntime.calls.render, 1, "toggle 触发一次重绘（左栏 + 元信息）");

  // ⬆ / ＋ 入口挂在根行上（AC-1）；票 #675 AC-2 起追加常显刷新按钮 ↻。
  const ops = runtime.fileTreeRootOps(fb, "demo");
  const labels = ops.children.map((c) => c.textContent);
  assert.deepEqual(labels, ["⬆", "＋", "↻"], "根行操作区 ⬆ 上传 / ＋ 新建文件夹 / ↻ 刷新（#675）");
  assert.equal(ops.children[0].title, "上传文件到项目根目录");
  assert.equal(ops.children[1].title, "在项目根目录里新建文件夹");
  assert.equal(ops.children[2].attrs["aria-label"], "刷新文件树（展开的目录与预览）", "↻ 带 aria-label（#675 AC-2）");
  // 点 ↻ 走统一刷新入口（#675）。
  ops.children[2].onclick({ stopPropagation() {} });
  assert.equal(calls.refreshFilePanel, 1, "点 ↻ 触发 refreshFilePanel");
});

test("AC-1：展开 / 收起由 fileTreeCollapsed 控制，根行箭头据此渲染", () => {
  const { runtime, fb } = makeFileRuntime();
  const root = makeNode("div");
  runtime.renderFileTreeInline(root, fb, "demo");
  assert.ok(root.children.length > 0, "展开态渲染文件树");
  // 收起时 tree.js 不创建内联 host（由 tree.js 的 fileIsOpen 判断控制）。
  assert.match(treeSrc, /const fileIsOpen = filesFb !== null && !fileTreeCollapsed;/, "展开态 = 有 fb 且未收起");
  assert.match(treeSrc, /fileIsOpen \? "⌄" : "›"/, "根行箭头随展开态切换（票 #738：⌄/›）");
});

// ── AC-2 ──────────────────────────────────────────────────────────────────────

// 票 #444 返工（F-1）：真实链路里 toggle 必须把 selected 写成 {type:"files", project}（= 票前的
// openProjectFiles 的语义），否则 render()/renderFilePanels 的 files 分支进不去。
// 夹具不注入 selected（默认 null），只看 toggle 自己写不写。
test("F-1：toggleInlineFileTree 展开写 selected={type:'files'}、收起还回项目行（夹具不注入 selected）", () => {
  // 默认 collapsedInit=true（收起，真实默认态）。第一次 toggle = 展开。
  const { runtime, calls, state } = makeFileRuntime();
  assert.equal(state.selected, null, "起点未选中任何东西（夹具不注入 selected）");
  runtime.toggleInlineFileTree("demo");
  assert.deepEqual(calls.setSelected, [{ type: "files", project: "demo" }], "展开就写 selected=files（进门禁）");
  assert.equal(state.collapsed, false, "展开：fileTreeCollapsed 翻成 false");
  assert.deepEqual(calls.setMobilePanel, ["sessions"], "展开：切到第二栏");

  // 第二次 toggle = 收起：把 selected 交回项目行，不把 files 留在原地。
  runtime.toggleInlineFileTree("demo");
  assert.equal(state.collapsed, true, "收起：fileTreeCollapsed 翻回 true");
  assert.deepEqual(calls.setSelected.at(-1), { type: "project", project: "demo" }, "收起：回到项目行");
});

test("F-1/F-2：面板门禁 = selected.type（回到 base 语义）+ 项目匹配；render/renderFilePanels 共用这两个函数", () => {
  assert.match(filesSrc, /export function filePanelOpen\(\)/, "有文件面板打开态函数");
  assert.match(reportsSrc, /export function reportPanelOpen\(\)/, "有报告面板打开态函数");
  // 票 #444 返工（F-4/F-5）：门禁以 selected.type 为准（人已澄清）。
  assert.match(filesSrc, /export function filePanelOpen\(\)\s*\{\s*const fb = fileBrowser;\s*if \(!fb \|\| selected\?\.type !== "files"\) return false;\s*return selected\.project === fb\.project;/, "filePanelOpen 以 selected.type===files 为准");
  assert.match(reportsSrc, /export function reportPanelOpen\(\)\s*\{\s*if \(selected\?\.type !== "reports" \|\| !reportBrowser\.project\) return false;\s*return selected\.project === reportBrowser\.project;/, "reportPanelOpen 以 selected.type===reports 为准");
  // render() 的分支改成看这两个函数（而不是内联写 selected.type === "files"/"reports"）。
  assert.match(source, /const filesMode = filePanelOpen\(\);/, "render() 用 filePanelOpen 判定文件模式");
  assert.match(source, /const reportsMode = !filesMode && reportPanelOpen\(\);/, "render() 用 reportPanelOpen 判定报告模式");
  // snapshot 的 SSE 早退分支同步改。
  assert.match(source, /const filesPanel = filePanelOpen\(\);/, "applySnapshotDiff 用 filePanelOpen");
  assert.doesNotMatch(source, /if \(selected\?\.type === "files" \|\| selected\?\.type === "reports"\)/, "不再用 selected.type 分流面板");
  // 报告树的 selectReport 也必须写 selected=reports（点报告即进报告面板）。
  assert.match(reportsSrc, /function selectReport\(project, group, item\)[\s\S]*?setSelected\(\{ type: "reports", project \}\)/, "selectReport 写 selected=reports");
  assert.match(reportsSrc, /if \(selected\?\.type !== "reports" \|\| selected\.project !== project\) setSelected\(\{ type: "reports", project \}\)/, "toggleInlineReportTree 展开写 selected=reports");
});

test("AC-2：目录行 ⬆ ＋ ✕ / 文件行 ⬇ ✕ 全部保留；受保护目录没有 ✕", () => {
  const { runtime, fb } = makeFileRuntime();
  const dir = FILE_TREE[""].items[0]; // src
  const file = FILE_TREE[""].items[1]; // README.md
  const git = FILE_TREE[""].items[2]; // .git

  const dirOps = runtime.fileRowOps(fb, dir).children.map((c) => c.textContent);
  assert.deepEqual(dirOps, ["⬆", "＋", "✕"], "目录行：上传 / 新建文件夹 / 删除");
  const fileOps = runtime.fileRowOps(fb, file).children.map((c) => c.textContent);
  assert.deepEqual(fileOps, ["⬇", "✕"], "文件行：下载 / 删除");
  const gitOps = runtime.fileRowOps(fb, git).children.map((c) => c.textContent);
  assert.deepEqual(gitOps, ["⬆", "＋"], "受保护目录（.git）不给删除按钮");
});

test("AC-2：操作按钮常显，不做 :hover 才显现的门控（CSS）", () => {
  // 旧实现：.file-row:hover .file-op { color: ... } 且默认 color 极暗；现在默认就是可读色且无 opacity 门控。
  const block = css.slice(css.indexOf(".file-op {"), css.indexOf(".file-op-upload"));
  assert.match(block, /\.file-op\s*\{[^}]*color:\s*#8b949e/, ".file-op 默认就是可读色（常显）");
  assert.doesNotMatch(block, /opacity:\s*0(?![.\d])/, ".file-op 不再有 opacity:0 的 hover 门控");
  assert.match(css, /\.file-row-ops\s*\{[^}]*display:\s*flex/, "操作区是常显的 flex 布局");
});

// ── AC-6 ──────────────────────────────────────────────────────────────────────

test("AC-6：文件树引导线 —— 数量 = 深度-1、列位 28 + 16*i（复用 .active-agent-guide；#491 AC-4：根行子项从层级 2 起）", () => {
  const { runtime, fb } = makeFileRuntime();
  const root = makeNode("div");
  runtime.renderFileTreeInline(root, fb, "demo");
  const rows = root.children.filter((n) => n.className.includes("file-row"));
  const srcRow = rows.find((n) => n.dataset.path === "src");
  const appRow = rows.find((n) => n.dataset.path === "src/app.js");
  const readmeRow = rows.find((n) => n.dataset.path === "README.md");
  // 票 #491 AC-4 等同改写（不变式不变：竖线数量 = 深度-1、列位 28 + 16*i，
  // 仅深度基准改为相对 `🗄️ 文件` 根行）：根行自身占层级 1（28px，tree.js 渲染），
  // 根目录直接子项从层级 2（44px）起，不再与根行同列。
  assert.equal(guidesOf(srcRow).length, 1, "层级 2（根行直接子项）画 1 段根列引导线");
  assert.deepEqual(guidesOf(srcRow).map((g) => g.style.left), ["28px"], "层级 2：根列 28px，与 `🗄️ 文件` 根行缩进对齐");
  assert.deepEqual(guidesOf(readmeRow).map((g) => g.style.left), ["28px"], "层级 2 文件同样一段根列线");
  assert.deepEqual(guidesOf(appRow).map((g) => g.style.left), ["28px", "44px"], "层级 3：根列 + src 列两段");
  assert.equal(srcRow.style.paddingLeft, "44px", "层级 2 缩进 44px（相对根行起算）");
  assert.equal(appRow.style.paddingLeft, "60px", "层级 3 缩进 60px");

  // 再加一层：层级 4 时应为 28/44/60px 三段、缩进 76px。
  fb.dirs.set("src/app", { loaded: true, loading: false, error: null, truncated: false, items: [
    { name: "deep.js", path: "src/app/deep.js", type: "file", size: 10, mtime: null, birthtime: null },
  ] });
  fb.expanded.add("src/app");
  fb.dirs.set("src", { ...fb.dirs.get("src"), items: [
    ...fb.dirs.get("src").items,
    { name: "app", path: "src/app", type: "dir", size: null, mtime: null, birthtime: null },
  ] });
  const root2 = makeNode("div");
  runtime.renderFileTreeInline(root2, fb, "demo");
  const deepRow = root2.children.find((n) => n.dataset.path === "src/app/deep.js");
  assert.deepEqual(guidesOf(deepRow).map((g) => g.style.left), ["28px", "44px", "60px"], "层级 4：三段线");
  assert.equal(deepRow.style.paddingLeft, "76px", "层级 4 缩进 76px");
  // 线样式复用 #371/#442 的 .active-agent-guide；行锚点 position:relative。
  assert.match(css, /\.active-agent-guide\s*\{[^}]*position:\s*absolute[^}]*width:\s*1px[^}]*background:\s*#30363d/s);
  assert.match(css, /\.file-row\s*\{[^}]*position:\s*relative/s, ".file-row 是引导线的定位锚点");
});

test("票 #500 AC-1/AC-2：文件树末行竖段 └ 收口、非末行通高（真实渲染链路）", () => {
  const { runtime, fb } = makeFileRuntime();
  const root = makeNode("div");
  runtime.renderFileTreeInline(root, fb, "demo");
  const rows = root.children.filter((n) => n.className.includes("file-row"));
  const byPath = new Map(rows.map((n) => [n.dataset.path, n]));
  // 根目录条目序：src（展开）、README.md、.git（末位、收起）。
  assert.equal(guidesOf(byPath.get(".git"))[0].style.bottom, "50%",
    ".git 是根目录末位条目：28px 竖段在横线处收口（└）");
  assert.equal(guidesOf(byPath.get("src"))[0].style.bottom, undefined,
    "src 后面还有兄弟行：竖段通高（├）");
  // app.js 是 src 的末位子项：内层列（44px）收口，外层列（28px）延续（README 还在）。
  assert.deepEqual(guidesOf(byPath.get("src/app.js")).map((g) => g.style.bottom), [undefined, "50%"],
    "src 末位子项：外层列延续、内层列收口");
});

test("AC-6：报告树引导线 —— 组行 depth=2 一段、报告行 depth=3 两段（列位 28 / 44）", () => {
  const api = makeReportRuntime();
  const runtime = api.renderTree();
  const host = makeNode("div");
  runtime.renderReportTreeInline(host, "demo");
  const groupRows = host.children.filter((n) => n.className.includes("report-group-row"));
  const itemRows = host.children.filter((n) => n.className.includes("report-item-row"));
  assert.equal(groupRows.length, 2, "两组");
  assert.equal(itemRows.length, 2, "展开组里两份报告");
  assert.deepEqual(guidesOf(groupRows[0]).map((g) => g.style.left), ["28px"], "组行（depth=2）一段根列线");
  assert.deepEqual(guidesOf(itemRows[0]).map((g) => g.style.left), ["28px", "44px"], "报告行（depth=3）两段线");
  assert.equal(groupRows[0].style.paddingLeft, "44px", "组行缩进 44px");
  assert.equal(itemRows[0].style.paddingLeft, "60px", "报告行缩进 60px");
  assert.match(css, /\.report-group-row\s*\{[^}]*position:\s*relative/s, ".report-group-row 是引导线锚点");
  assert.match(css, /\.report-item-row\s*\{[^}]*position:\s*relative/s, ".report-item-row 是引导线锚点");
});

// ── AC-3 / AC-7 ───────────────────────────────────────────────────────────────

test("AC-3：报告树内联展开 —— 组 → 报告列表；⚙ 设置 / 公开徽标 / 新建报告组入口保留", () => {
  const api = makeReportRuntime();
  const runtime = api.renderTree();
  const calls = api.calls;
  const host = makeNode("div");
  runtime.renderReportTreeInline(host, "demo");

  const groupRows = host.children.filter((n) => n.className.includes("report-group-row"));
  const first = groupRows[0];
  assert.ok(first.className.includes("open"), "展开的组带 open");
  const mainBox = first.children.find((c) => c.className === "report-main");
  assert.ok(mainBox.children.some((c) => c.textContent === "每日审计"), "组名");
  assert.ok(mainBox.children.some((c) => /3 份/.test(c.textContent)), "副标题份数");
  const badge = first.children.find((c) => c.className === "report-badge public");
  assert.ok(badge, "公开徽标保留");
  assert.equal(badge.textContent, "公开");
  const gear = first.children.find((c) => c.className === "report-settings-btn");
  assert.ok(gear, "⚙ 报告组设置保留");
  click(gear);
  assert.equal(calls.openReportGroupEditor.length, 1, "点 ⚙ 打开报告组设置编辑器");
  assert.equal(calls.openReportGroupEditor[0].group.slug, "daily-audit");

  const itemRows = host.children.filter((n) => n.className.includes("report-item-row"));
  assert.equal(itemRows.length, 2, "组内两份报告");
  const formatOf = (row) => row.children.find((c) => c.className === "report-item-format")?.textContent;
  assert.equal(formatOf(itemRows[0]), "MD", "报告格式标记");
  assert.equal(formatOf(itemRows[1]), "HTML");
  // 点组行：展开/收起（这里是展开态 → 收起）。
  click(groupRows[1]);
  assert.match(reportsSrc, /expandedReportGroups\.delete\(key\)/, "再点组行收起");

  // 新建报告组入口。
  const add = host.children.find((n) => n.className === "report-add-row");
  assert.ok(add, "＋ 新建报告组入口保留在树尾");
  click(add);
  assert.equal(calls.openReportGroupEditor.at(-1).group, undefined, "新建走无 group 的编辑器");
});

test("AC-3：`📊 报告` 行是树根（tree.js），点开 toggle 内联展开，不再 openProjectReports", () => {
  assert.match(treeSrc, /toggleInlineReportTree\(proj\)/, "报告根行点击 → 内联展开/收起");
  assert.doesNotMatch(treeSrc, /openProjectReports/, "tree.js 不再调用 openProjectReports");
  assert.match(treeSrc, /reportIsOpen \? "⌄" : "›"/, "报告根行箭头随展开态切换（票 #738：⌄/›）");
});

// ── AC-4 ──────────────────────────────────────────────────────────────────────

test("AC-4：文件元信息 —— 名称/路径/大小/修改时间/创建时间；birthtime 缺失回退「—」；文本附语言/截断", () => {
  const { runtime, fb } = makeFileRuntime();
  fb.selected = "README.md";
  fb.preview = { path: "README.md", kind: "text", language: "markdown", truncated: true, previewBytes: 1024, size: 2048 };
  const rows = runtime.fileMetaRows(fb, "README.md");
  assert.ok(rows, "有元信息");
  const byKey = Object.fromEntries(rows);
  assert.equal(byKey["名称"], "README.md");
  assert.equal(byKey["路径"], "README.md");
  assert.equal(byKey["大小"], "2048 B");
  assert.equal(byKey["修改时间"], "2026-12-02", "mtime 渲染成时间");
  assert.equal(byKey["创建时间"], "—", "birthtime=null → 回退「—」，不显示 1970");
  assert.equal(byKey["语言"], "markdown", "文本文件附语言");
  assert.match(byKey["是否截断"], /^是/, "文本文件附是否截断");

  // 有 birthtime 的目录：显示真实创建时间。
  const dirRows = Object.fromEntries(runtime.fileMetaRows(fb, "src"));
  assert.equal(dirRows["创建时间"], "2026-11-01", "birthtime 有值时显示创建时间");
  assert.equal(dirRows["大小"], "—", "目录没有大小 → 「—」");
});

test("AC-4：第二栏元信息面板 —— 未选中空态不空白；选中文件后随选中变化更新", () => {
  const { runtime, fb, dom } = makeFileRuntime();
  fb.selected = null;
  runtime.renderFileMetaPanel(fb);
  const list = dom.get("session-list");
  assert.equal(list.children.length, 1, "空态仍有面板（不空白）");
  const empty = list.children[0];
  assert.ok(empty.className.includes("item-meta-panel"), "空态面板 class");
  assert.ok(empty.children[0].textContent.length > 0, "空态给提示文案");

  fb.selected = "src/app.js";
  runtime.renderFileMetaPanel(fb);
  assert.ok(dom.get("session-list").children[0].children.some((c) => c.className === "item-meta-title" && c.textContent === "app.js"), "选中文件后标题换成文件名");
  const keys = dom.get("session-list").children[0].children
    .filter((c) => c.className === "item-meta-list")[0]
    .children.map((row) => row.children[0].textContent);
  assert.deepEqual(keys.slice(0, 5), ["名称", "路径", "大小", "修改时间", "创建时间"], "元信息五项必填");

  // 换选中：面板内容跟着变（不残留上个文件）。
  fb.selected = "src";
  runtime.renderFileMetaPanel(fb);
  assert.ok(dom.get("session-list").children[0].children.some((c) => c.className === "item-meta-title" && c.textContent === "src"), "选中变化 → 面板更新");
});

test("AC-4：报告元信息 —— 名称/组/时间/格式；选中报告后第二栏更新，空态不空白", () => {
  const api = makeReportRuntime();
  const dom = api.dom;
  api.renderMetaPanel();
  const emptyPanel = dom.get("session-list").children[0];
  assert.ok(emptyPanel.className.includes("report-meta-panel"), "未选中报告 → 空态面板");
  assert.ok(emptyPanel.children[0].textContent.length > 0, "空态给提示文案");

  api.state.selectedReport = {
    project: "demo",
    group: REPORT_GROUPS.groups[0],
    item: REPORT_ITEMS["demo/daily-audit"].reports[0],
  };
  api.renderMetaPanel();
  const panel = dom.get("session-list").children[0];
  assert.ok(panel.children.some((c) => c.className === "item-meta-title" && c.textContent === "12-20 审计"), "标题是报告名");
  const dl = panel.children.find((c) => c.className === "item-meta-list");
  const byKey = Object.fromEntries(dl.children.map((row) => [row.children[0].textContent, row.children[1].textContent]));
  assert.equal(byKey["名称"], "12-20 审计");
  assert.equal(byKey["报告组"], "每日审计");
  assert.match(byKey["时间"], /^2026-12-20/, "时间");
  assert.equal(byKey["格式"], "MD");
  assert.equal(byKey["发布者"], "audit-agent");
  // 元信息面板里保留「报告组设置」入口（AC-7）。
  const actions = panel.children.find((c) => c.className === "item-meta-actions");
  assert.ok(actions.children.some((c) => c.textContent === "报告组设置"), "元信息面板保留报告组设置入口");
  assert.ok(actions.children.some((c) => c.textContent === "↗ 打开报告"), "元信息面板给打开报告入口");
});

// ── AC-5 ──────────────────────────────────────────────────────────────────────

test("AC-5：点文件仍走 openFilePreview（第四栏 renderFilePreview 原位置/后端调用不变）", () => {
  const { runtime, fb, calls, dom } = makeFileRuntime();
  const root = makeNode("div");
  runtime.renderFileTreeInline(root, fb, "demo");
  const readmeRow = root.children.find((n) => n.dataset.path === "README.md");
  click(readmeRow);
  assert.equal(calls.openFilePreview.length, 1, "点文件 → openFilePreview");
  assert.equal(calls.openFilePreview[0][1], "README.md");
  // 第四栏依然是 #task-graph（renderFilePreview 渲染位置不变）。
  assert.match(filesSrc, /const box = document\.getElementById\("task-graph"\);/, "预览仍渲染在第四栏 #task-graph");
  assert.match(filesSrc, /fetch\(filesApi\("read", \{ project: fb\.project, path \}\)\)/, "读文件仍走 /api/files/read");
  assert.match(filesSrc, /\/api\/files\/raw\?/, "下载/媒体仍走 /api/files/raw");
  // 目录行仍展开目录（不是预览）。
  const srcRow = root.children.find((n) => n.dataset.path === "src");
  // 目录行点击切 toggleFileBrowserDir → expanded 变化。
  runtime.renderFileTreeInline(root, fb, "demo");
  const freshSrc = root.children.find((n) => n.dataset.path === "src");
  click(freshSrc);
  assert.equal(fb.expanded.has("src"), false, "点目录行 → 收起该目录（行为不变）");
});

// ── AC-1（第二栏不再渲染文件树/报告列表） ─────────────────────────────────────

test("AC-1/AC-4：renderFilePanels 不再把文件树画进 #session-list，只画元信息 + 预览", () => {
  assert.match(filesSrc, /export function renderFileMetaPanel/, "有元信息面板渲染器");
  assert.match(filesSrc, /getElementById\("session-list"\)[\s\S]*item-meta-panel/, "元信息画在 #session-list");
  assert.doesNotMatch(filesSrc, /function renderFileTree\(/, "原 renderFileTree（画进第二栏）已删除");
  // 报告面板：renderReportsPanels 走元信息 + 引导，不再把报告组列表画进第二栏。
  assert.match(reportsSrc, /renderReportMetaPanel\(listBody, project\);/, "第二栏渲染选中报告元信息");
  // 票 #444 返工（F-2）：门禁改用面板打开态函数（内部以 selected.type 为准，见上一条断言）。
  assert.match(reportsSrc, /if \(!reportPanelOpen\(\)\) \{\s*reportPanelsDirty = false;\s*return;\s*\}/, "非报告面板时不动其他模式的栏");
  assert.doesNotMatch(reportsSrc, /if \(selected\?\.type !== "reports"\)/, "renderReportsPanels 内联 selected.type 门禁已抽成 reportPanelOpen()");
  assert.doesNotMatch(filesSrc, /if \(!fb \|\| selected\?\.type !== "files" \|\| selected\.project !== fb\.project\) return;/, "renderFilePanels 内联 selected.type 门禁已抽成 filePanelOpen()");
  assert.match(filesSrc, /export function filePanelOpen\(\)/, "文件面板打开态函数存在（render/renderFilePanels 共用）");
  assert.match(reportsSrc, /export function reportPanelOpen\(\)/, "报告面板打开态函数存在");
  assert.doesNotMatch(reportsSrc, /function renderReportsPanels\(\)[\s\S]{0,1200}for \(const group of entry\.groups\)/, "第二栏不再渲染报告组列表");
  // chrome 不再改第二栏标题。
  assert.doesNotMatch(filesSrc, /sessionsTitle\.textContent !== "文件"/, "文件模式不再改第二栏标题");
  assert.doesNotMatch(reportsSrc, /sessionsTitle\.textContent !== "报告"/, "报告模式不再改第二栏标题");
});

// ── AC-8：后端 birthtime ──────────────────────────────────────────────────────

const root = await mkdtemp(join(tmpdir(), "pibox-birthtime-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
await mkdir(join(root, "workspace", "demo"), { recursive: true });
await mkdir(join(root, "meta"), { recursive: true });
await writeFile(join(root, "workspace", "demo", "a.txt"), "hello\n");
if (!process.env.PI_BOX_WORKSPACE.startsWith(tmpdir())) throw new Error("env 未隔离");
const { listDirectory, readFilePreview, birthtimeIsoOf } = await import("../src/files.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("AC-4/AC-8：listDirectory 与 readFilePreview 返回 birthtime 字段", async () => {
  const list = await listDirectory("demo", "");
  const entry = list.entries.find((e) => e.name === "a.txt");
  assert.ok("birthtime" in entry, "目录条目带 birthtime 字段");
  assert.ok(entry.birthtime === null || /^\d{4}-\d{2}-\d{2}T/.test(entry.birthtime), "birthtime 是 ISO 或 null");
  const preview = await readFilePreview("demo", "a.txt");
  assert.ok("birthtime" in preview, "预览响应带 birthtime 字段");
  assert.ok(preview.birthtime === null || /^\d{4}-\d{2}-\d{2}T/.test(preview.birthtime), "预览 birthtime 是 ISO 或 null");
});

test("AC-4/AC-8：birthtime=0 / 无效值回退 null（不显示 1970）", () => {
  assert.equal(birthtimeIsoOf({ birthtimeMs: 0 }), null, "0 → null");
  assert.equal(birthtimeIsoOf({ birthtimeMs: NaN }), null, "NaN → null");
  assert.equal(birthtimeIsoOf(null), null, "缺 info → null");
  const iso = birthtimeIsoOf({ birthtimeMs: Date.parse("2026-12-01T00:00:00.000Z") });
  assert.equal(iso, "2026-12-01T00:00:00.000Z", "有效值原样输出 ISO");
  // 前端也回退「—」。
  const { runtime } = makeFileRuntime();
  assert.equal(runtime.fileMetaRows({ dirs: new Map([["", { items: [{ name: "x", path: "x", type: "file", size: 1, mtime: null, birthtime: null }] }]]), preview: null }, "x")
    .find(([k]) => k === "创建时间")[1], "—", "null birthtime → 「—」");
});

// ── 返工 r3（verifier F-4/F-5） ───────────────────────────────────────────────

// F-4：面板门禁以 selected.type 为准（人已澄清）—— 树展开但 selected 换成 actor/conversation
// 时面板立刻退出（会话列表与对话正文可见），树展开态只控制左栏子行。
test("F-4：文件/报告面板门禁看 selected.type —— 树展开但点助理/会话行时面板退出", () => {
  const { runtime, state } = makeFileRuntime();
  // 展开文件树（selected 写成 files）→ 面板开着。
  runtime.toggleInlineFileTree("demo");
  assert.equal(runtime.filePanelOpen(), true, "选中 files 时文件面板开着");
  // 点助理行：selected 换成 actor（树不收起）。selected 是模块级 live binding，
  // 用夹具自己的 setSelected 写（与真实 setSelected 同形）。
  const setSel = state.setSelected;
  setSel({ type: "actor", project: "demo", actorType: "assistant", actorName: "助理" });
  assert.equal(state.collapsed, false, "树仍展开");
  assert.equal(runtime.filePanelOpen(), false, "selected 换成 actor → 文件面板退出（不再卡在 mode-files）");
  // 点会话条目同理。
  setSel({ type: "conversation", project: "demo", id: "1" });
  assert.equal(runtime.filePanelOpen(), false, "selected 换成 conversation → 文件面板退出");
  // 换项目：selected 属于别的项目 → 不开。
  setSel({ type: "files", project: "other" });
  assert.equal(runtime.filePanelOpen(), false, "别的项目的 files 不开本项目面板");

  assert.match(reportsSrc, /export function reportPanelOpen\(\)\s*\{\s*if \(selected\?\.type !== "reports" \|\| !reportBrowser\.project\) return false;/, "reportPanelOpen 同样以 selected.type 为准");
});

// F-5：两棵内联树互斥 —— 展开其中一棵即收起另一棵（互斥钩子在 tree.js 注册，
// 注册代码 + 两棵树各自调用 onTreeExpand 都从真实源码切片/正则验证）。
test("F-5：两棵内联树互斥 —— tree.js 注册互斥钩子，toggle 展开时调用 onTreeExpand", () => {
  const treeSrc = readFileSync(join(WEB_DIR, "js", "tree.js"), "utf8");
  assert.ok(treeSrc.length > 0);
  assert.match(treeSrc, /setFileTreeExpandHook\(\(\) => \{\s*if \(!reportTreeCollapsed\) setReportTreeCollapsed\(true\);\s*\}\);/, "展开文件树 → 收起报告树");
  assert.match(treeSrc, /setReportTreeExpandHook\(\(\) => \{\s*if \(!fileTreeCollapsed\) setFileTreeCollapsed\(true\);\s*\}\);/, "展开报告树 → 收起文件树");
  assert.match(filesSrc, /onTreeExpand\?\.\(\);/, "toggleInlineFileTree 展开时调用互斥钩子");
  assert.match(reportsSrc, /onTreeExpand\?\.\(\);/, "toggleInlineReportTree 展开时调用互斥钩子");
  // files.js 不 import reports.js（避免循环依赖）。
  assert.doesNotMatch(filesSrc, /from "\.\/reports\.js"/, "files.js 不反向 import reports.js");
});
