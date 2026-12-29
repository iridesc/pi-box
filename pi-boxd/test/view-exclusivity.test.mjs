// 票 #495：会话 / 文件 / 报告三视图互斥——非文件/报告视图第二栏不渲染文件/报告元信息与空态。
//
// 覆盖 AC：
// - AC-1：会话视图（selected 为 conversation / actor / project / null）零文件/报告痕迹：
//         #session-list 内 file-meta-panel / report-meta-panel 数量为 0，不出现
//         「在左侧「🗄️ 文件」…」/「在左侧「📊 报告」…」空态文案；
// - AC-3：文件视图内空态保留：未选文件时 #session-list 只有 file-meta-panel + 空态文案；
//         选中文件后显示名称/路径/大小/修改时间/创建时间；
// - AC-4：报告视图互斥：reports 视图第二栏只有 report-meta-panel；点助理 / Agent 行
//         立刻回到会话视图（AC-1 成立）；
// - AC-5：切换无残留：files → conversation、reports → conversation、files → reports
//         序列切换后第二栏只剩目标视图内容。
//
// 与 inline-panel-real-chain.test.mjs 同口径：不切片、不注入 selected、不空桩，
// import 真实前端模块图走真实点击链路。与旧夹具的关键差别：state 里带**真实会话**——
// 旧夹具 conversations=[] 走 replaceChildren 全清路径，掩盖了增量渲染分支
// （renderSessionItemsInto 不清理无 data-conv-id 的残留节点）的残留 bug。
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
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
      // 极简 querySelector：只支持 ".类名"（会话抽屉的 summary / .session-history-list 用得到）。
      querySelector(selector) {
        const match = /^\.(.+)$/.exec(selector);
        if (!match) return null;
        const cls = match[1];
        const walk = (n) => {
          for (const child of n.children ?? []) {
            if (child.classList.contains(cls)) return child;
            const hit = walk(child);
            if (hit) return hit;
          }
          return null;
        };
        return walk(node);
      },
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

// ── 假网络：文件 / 报告 / 状态接口，其余给空对象 ────────────────────────────────

const FILE_LIST = {
  "": [
    { name: "README.md", path: "README.md", type: "file", size: 2048, mtime: "2026-12-02T11:30:00.000Z", birthtime: null },
  ],
};
const REPORT_GROUPS = [
  { slug: "g1", name: "每日审计", reportCount: 1, visibility: "public", lastReportAt: "2026-12-20T14:00:00.000Z" },
];
const REPORT_ITEMS = [
  { stamp: "s1", title: "12-20 审计", agent: "audit-agent", format: "md", createdAt: "2026-12-20T14:00:00.000Z" },
];

// 真实会话：助理 c1 + Agent（dev）c2。lastActivityAt 取当前时间 → 落默认区（不渲染
// 时间抽屉），保证第二栏走「增量渲染会话条目」分支——这正是旧夹具 conversations=[]
// 掩盖的残留路径。
const NOW = new Date().toISOString();
const CONVERSATIONS = [
  { id: "c1", project: "demo", actorType: "assistant", actorName: "助理", source: "main", status: "idle", createdAt: NOW, lastActivityAt: NOW },
  { id: "c2", project: "demo", actorType: "agent", actorName: "dev", agentPath: "dev", source: "subagent", status: "idle", createdAt: NOW, lastActivityAt: NOW },
];
const AGENTS = [
  { project: "demo", name: "dev", path: "dev", scope: "project", icon: null, parentPath: null, children: [] },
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
    if (parsed.pathname === "/api/reports/groups") return json({ groups: REPORT_GROUPS });
    if (parsed.pathname === "/api/reports/items") return json({ reports: REPORT_ITEMS });
    if (parsed.pathname === "/api/state") {
      return json({
        projects: ["demo"],
        conversations: CONVERSATIONS,
        agents: AGENTS,
        agentsByProject: { demo: AGENTS },
        assistants: [],
        assistantByProject: { demo: { name: "助理", icon: null } },
        projectReportsEnabled: { demo: true },
        hasKey: true,
      });
    }
    return json({});
  };
  return { fetchImpl, calls };
}

const wait = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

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

/** #session-list 的可见文本（标题 + 全部后代）。 */
function sessionListText() {
  return findAll(dom.getElementById("session-list"), "").map((n) => n.textContent).join("\n")
    + dom.getElementById("session-list").textContent;
}

// ── 断言助手：会话视图零文件/报告痕迹（AC-1 的可观察判据） ──────────────────────

function assertConversationViewClean(label) {
  const list = dom.getElementById("session-list");
  assert.equal(findAll(list, "file-meta-panel").length, 0, `${label}：无 file-meta-panel`);
  assert.equal(findAll(list, "report-meta-panel").length, 0, `${label}：无 report-meta-panel`);
  assert.equal(findAll(list, "item-meta-empty").length, 0, `${label}：无 item-meta-empty 空态`);
  const text = sessionListText();
  assert.ok(!text.includes("在左侧「🗄️ 文件」"), `${label}：不出现文件空态文案`);
  assert.ok(!text.includes("在左侧「📊 报告」"), `${label}：不出现报告空态文案`);
}

// ── 一次性装配：import 真实前端模块图（不切片、不注入 selected） ───────────────

let app;
let snapshot;
let files;
let reports;
let dom;

test.before(async () => {
  dom = makeFakeDom();
  const { fetchImpl } = makeFakeFetch();
  // app.js 模块加载会启动常驻定时器：统一 unref，避免拖住 node --test 进程。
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
  reports = await import(join(WEB_DIR, "js", "reports.js"));

  // 用户在左栏展开了项目 demo（renderTree 才会画文件 / 报告 / Agent 行）。
  // 快照接管走真实写入口 adoptSnapshot（agentsCache 由它派生，不能直接改 state）。
  app.expandedProjects.add("demo");
  snapshot.adoptSnapshot({
    projects: ["demo"],
    conversations: CONVERSATIONS,
    agents: AGENTS,
    agentsByProject: { demo: AGENTS },
    assistants: [],
    assistantByProject: { demo: { name: "助理", icon: null } },
    projectReportsEnabled: { demo: true },
    hasKey: true,
  });
  // 起点：selected 保持 null（刚打开页面还没点过任何行），首次 render。
  app.render();
});

test("AC-1：selected=null —— 第二栏零文件/报告痕迹（无元信息面板、无空态文案）", () => {
  assert.equal(app.selected, null, "起点 selected 为 null");
  assertConversationViewClean("selected=null");
  // 会话视图自身的内容仍在（未选 actor 时的引导文案）。
  const list = dom.getElementById("session-list");
  assert.ok(findAll(list, "session-empty").length > 0, "显示会话视图自己的引导空提示");
});

test("AC-1：selected=project —— 第二栏零文件/报告痕迹", () => {
  app.setSelected({ type: "project", project: "demo" });
  app.render();
  assertConversationViewClean("selected=project");
});

test("AC-3：文件视图空态保留 —— 未选文件有空态，选中文件后有元信息行", async () => {
  app.setSelected({ type: "project", project: "demo" });
  app.render();
  clickNode(findAll(dom.getElementById("tree"), "tree-files")[0]);
  await wait(60);
  assert.equal(app.selected?.type, "files", "进入文件视图");

  // 未选中文件：第二栏只有 file-meta-panel + 空态文案。
  let list = dom.getElementById("session-list");
  let panels = findAll(list, "file-meta-panel");
  assert.equal(panels.length, 1, "第二栏恰有一个 file-meta-panel");
  assert.equal(list.children.length, 1, "第二栏没有其它残留子节点");
  assert.ok(findAll(panels[0], "item-meta-empty").length > 0, "空态文案存在");
  assert.ok(sessionListText().includes("在左侧「🗄️ 文件」"), "空态文案是文件树引导");

  // 选中文件：元信息行（名称/路径/大小/修改时间/创建时间）。
  clickNode(findAll(dom.getElementById("tree"), "file-row").find((n) => n.dataset.path === "README.md"));
  await wait(60);
  list = dom.getElementById("session-list");
  panels = findAll(list, "file-meta-panel");
  assert.equal(panels.length, 1, "第二栏仍恰有一个 file-meta-panel");
  const dl = panels[0].children.find((c) => c.className === "item-meta-list");
  assert.ok(dl, "元信息列表画出");
  const byKey = Object.fromEntries(dl.children.map((row) => [row.children[0].textContent, row.children[1].textContent]));
  assert.equal(byKey["名称"], "README.md");
  assert.equal(byKey["路径"], "README.md");
  assert.ok("大小" in byKey && "修改时间" in byKey && "创建时间" in byKey, "含大小/修改时间/创建时间");
});

test("AC-5+AC-1：files → conversation（有会话的助理）—— 切换后无文件视图残留", async () => {
  // 前置：仍在文件视图且已选中 README.md（上一用例留下的 file-meta-panel）。
  assert.equal(app.selected?.type, "files", "前置：文件视图中");
  assert.ok(findAll(dom.getElementById("session-list"), "file-meta-panel").length > 0);

  // 点助理行：selected 换成 actor，且该 actor 有会话 c1 —— 第二栏必须走
  // 增量渲染分支，旧实现会在这里残留 file-meta-panel（本用例的残留复现点）。
  clickNode(findAll(dom.getElementById("tree"), "tree-assistant")[0]);
  await wait(60);
  assert.equal(app.selected?.type, "actor", "回到助理 actor 视图");
  assertConversationViewClean("files → assistant");
  const list = dom.getElementById("session-list");
  assert.ok(findAll(list, "session-item").length > 0, "助理的会话条目正常渲染（c1）");
  assert.equal(list.children.length, findAll(list, "session-item").length, "第二栏只剩会话条目，无残留节点");
});

test("AC-4：报告视图互斥 —— 第二栏只有 report-meta-panel；点报告后仍互斥", async () => {
  app.setSelected({ type: "project", project: "demo" });
  app.render();
  clickNode(findAll(dom.getElementById("tree"), "tree-reports")[0]);
  await wait(60);
  assert.equal(app.selected?.type, "reports", "进入报告视图");

  let list = dom.getElementById("session-list");
  let panels = findAll(list, "report-meta-panel");
  assert.equal(panels.length, 1, "第二栏恰有一个 report-meta-panel（空态）");
  assert.equal(list.children.length, 1, "第二栏没有其它残留子节点");
  assert.ok(sessionListText().includes("在左侧「📊 报告」"), "报告空态引导文案");
  assert.equal(findAll(list, "file-meta-panel").length, 0, "报告视图无文件元信息面板");

  // 点报告 → 选中报告元信息，仍只有 report-meta-panel。
  clickNode(findAll(dom.getElementById("tree"), "report-group-row")[0]);
  await wait(60);
  clickNode(findAll(dom.getElementById("tree"), "report-item-row")[0]);
  await wait(60);
  list = dom.getElementById("session-list");
  panels = findAll(list, "report-meta-panel");
  assert.equal(panels.length, 1, "选中报告后第二栏恰有一个 report-meta-panel");
  assert.equal(list.children.length, 1, "无其它残留");
  assert.equal(panels[0].children[0].textContent, "12-20 审计", "标题是选中报告名");
});

test("AC-5+AC-1：reports → conversation（助理 / Agent 行）—— 切换后无报告视图残留", async () => {
  // 前置：仍在报告视图且选中了报告（上一用例留下的 report-meta-panel）。
  assert.equal(app.selected?.type, "reports", "前置：报告视图中");
  assert.ok(findAll(dom.getElementById("session-list"), "report-meta-panel").length > 0);

  // 点助理行（该 actor 有会话 c1 → 增量渲染分支）。
  clickNode(findAll(dom.getElementById("tree"), "tree-assistant")[0]);
  await wait(60);
  assert.equal(app.selected?.type, "actor", "回到助理 actor 视图");
  assertConversationViewClean("reports → assistant");
  let list = dom.getElementById("session-list");
  assert.ok(findAll(list, "session-item").length > 0, "助理会话条目正常渲染");
  assert.equal(list.children.length, findAll(list, "session-item").length, "第二栏只剩会话条目，无残留节点");

  // 点 Agent 行（该 actor 有会话 c2 → 同样走增量分支）。假 DOM 的
  // textContent 不聚合子节点，在子孙里找标签文本定位行。
  const agentRow = findAll(dom.getElementById("tree"), "tree-agent-node")
    .find((n) => findAll(n, "tree-label").some((label) => label.textContent === "dev"));
  assert.ok(agentRow, "左栏渲染了 Agent（dev）行");
  clickNode(agentRow);
  await wait(60);
  assert.equal(app.selected?.type, "actor", "回到 Agent actor 视图");
  assert.equal(app.selected?.actorType, "agent", "actorType 是 agent");
  assertConversationViewClean("reports → agent");
  list = dom.getElementById("session-list");
  assert.ok(findAll(list, "session-item").length > 0, "Agent 会话条目正常渲染");
  assert.equal(list.children.length, findAll(list, "session-item").length, "第二栏只剩会话条目，无残留节点");
});

test("AC-5：files → reports —— 切换后第二栏只剩报告视图内容", async () => {
  app.setSelected({ type: "project", project: "demo" });
  app.render();
  // 进文件视图并选中文件（制造 file-meta-panel）。
  clickNode(findAll(dom.getElementById("tree"), "tree-files")[0]);
  await wait(60);
  clickNode(findAll(dom.getElementById("tree"), "file-row").find((n) => n.dataset.path === "README.md"));
  await wait(60);
  assert.ok(findAll(dom.getElementById("session-list"), "file-meta-panel").length > 0, "前置：文件元信息面板在");

  // 点报告行：文件树互斥收起，进入报告视图。
  clickNode(findAll(dom.getElementById("tree"), "tree-reports")[0]);
  await wait(60);
  assert.equal(app.selected?.type, "reports", "进入报告视图");
  assert.equal(files.fileTreeCollapsed, true, "文件树互斥收起");
  const list = dom.getElementById("session-list");
  assert.equal(findAll(list, "file-meta-panel").length, 0, "无文件元信息残留");
  assert.equal(findAll(list, "report-meta-panel").length, 1, "恰有一个 report-meta-panel");
  assert.equal(list.children.length, 1, "第二栏只剩报告视图内容");
});