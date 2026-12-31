// 票 #782：项目设置收敛为弹窗唯一入口 + 元项目 disable 的前端回归测试。
//
// AC-1：左栏元项目行出现 ⚙ 按钮，点击打开项目设置弹窗（openProjectSettings("meta")）。
// AC-2：元项目弹窗改名块整体禁用 —— 名称输入框 / 保存 / 删除均 disabled，
//       附近有说明「元项目不可改名 / 删除」；「启用报告功能」开关与
//       「定时任务」区保持可用（非 disabled）。
// AC-3（静态）：renderView 的 project 态与 actor 态共用空态分支
//       （动态残留断言在 render-view-text-cleanup.test.mjs）。
// AC-4（静态）：第三栏项目设置面板代码路径（renderProjectForm /
//       buildProjectSettings）已删除，前端源码无残留死引用。
// AC-6：普通项目经弹窗改名后弹窗按新名字重开、标题跟随新名。
//
// 沿用既有前端单测 seam（同 project-settings-modal / tree-meta-label 口径）：
// 从前端源码按函数名切出真实实现（逐字），注入最小假 DOM，不引入浏览器。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WEB_DIR, loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { releaseModal } from "../web/js/modal-guard.js";
import { setLocale, t } from "../web/js/i18n.js";

setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();

const sliceFn = (name) => sliceFunction(source, name);

/** 切一个顶层 `const NAME = ...;` 单行常量（同 tree-meta-label 口径）。 */
function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `前端源码里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

// ── 最小假 DOM（与 project-settings-modal.test.mjs 同形状） ──────────────────
function createFakeDom() {
  const tokens = (node) => String(node.className).split(/\s+/).filter(Boolean);
  class FakeNode {
    constructor(kind) {
      this.kind = kind;
      this.childNodes = [];
      this.parentNode = null;
      this.className = "";
      this.dataset = {};
      this.style = {};
      this.disabled = false;
      this._text = "";
      this._attrs = {};
      this._listeners = new Map();
    }
    get textContent() {
      if (this.kind === "text") return this._text;
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(value) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      const text = String(value ?? "");
      if (text) this.appendChild(document.createTextNode(text));
    }
    get classList() {
      const node = this;
      return {
        contains(name) { return tokens(node).includes(name); },
        add(name) { const ts = tokens(node); if (!ts.includes(name)) ts.push(name); node.className = ts.join(" "); },
        remove(name) { node.className = tokens(node).filter((x) => x !== name).join(" "); },
        toggle(name, force) {
          const has = tokens(node).includes(name);
          const want = force === undefined ? !has : Boolean(force);
          if (want && !has) node.className = [...tokens(node), name].join(" ");
          if (!want && has) node.className = tokens(node).filter((x) => x !== name).join(" ");
          return want;
        },
      };
    }
    appendChild(node) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.push(node);
      return node;
    }
    get firstChild() { return this.childNodes[0] ?? null; }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    removeChild(node) {
      const i = this.childNodes.indexOf(node);
      if (i >= 0) { this.childNodes.splice(i, 1); node.parentNode = null; }
      return node;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    setAttribute(name, value) { this._attrs[name] = String(value); }
    getAttribute(name) { return this._attrs[name] ?? null; }
    click() {
      return Promise.all([...(this._listeners.get("click") ?? [])].map((fn) => fn({ type: "click", target: this })));
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    querySelectorAll(selector) {
      const want = String(selector).trim();
      const match = (node) => {
        if (node.kind !== "element") return false;
        if (want.startsWith(".")) return tokens(node).includes(want.slice(1));
        return String(node.tagName ?? "").toLowerCase() === want.toLowerCase();
      };
      const out = [];
      const walk = (node) => { for (const c of node.childNodes) { if (match(c)) out.push(c); walk(c); } };
      walk(this);
      return out;
    }
    focus() {}
  }
  const document = {
    createElement(tag) {
      const node = new FakeNode("element");
      node.tagName = String(tag).toUpperCase();
      return node;
    },
    createTextNode(text) { const n = new FakeNode("text"); n._text = String(text ?? ""); return n; },
    body: new FakeNode("element"),
  };
  return { document, FakeNode };
}

function findAll(root, className) {
  const out = [];
  const walk = (node) => {
    for (const c of node.childNodes) {
      if (c.kind === "element" && String(c.className).split(/\s+/).includes(className)) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}

function findByTag(root, tag) {
  const out = [];
  const walk = (node) => {
    for (const c of node.childNodes) {
      if (c.kind === "element" && c.tagName === tag) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}

// ── 弹窗运行时：真实 openProjectSettings + 三个 section 子块 ────────────────
function makeModalRuntime() {
  const { document } = createFakeDom();
  const state = { projects: ["meta", "demo"], metaProject: "meta" };
  const fetchStub = async () => ({ ok: true, json: async () => ({}) });
  const runtime = new Function(
    "document", "fetch",
    "claimModal", "releaseModal",
    "state", "iconOf", "refresh",
    "expandedProjects", "saveExpandedProjects",
    "openProjectDeleteDialog",
    "schedulesCache", "fillScheduleList", "openScheduleEditor", "reloadSchedules",
    "buildExportSection", "helpTip",
    `
    ${sliceFn("el")}
    ${sliceFn("formRow")}
    ${sliceFn("openSectionedModal")}
    ${sliceFn("openProjectSettings")}
    ${sliceFn("buildProjectNameForm")}
    ${sliceFn("buildReportsToggle")}
    ${sliceFn("buildScheduleSection")}
    ${sliceFn("toggleSwitchChecked")}
    ${sliceFn("setToggleSwitchChecked")}
    ${sliceFn("toggleSwitch")}
    return { openProjectSettings };
    `,
  )(
    document, fetchStub,
    () => true, (key) => releaseModal(key),
    state, (kind, key) => (key === "meta" ? "🔧" : "📁"), async () => {},
    new Set(), () => {},
    () => {},
    {}, () => {}, () => {},
    async () => ({ schedules: [] }),
    async (container) => { container.appendChild(document.createElement("div")); },
    (text) => {
      const node = document.createElement("span");
      node.className = "help-tip";
      node.textContent = text;
      return node;
    },
  );
  for (const key of ["project-settings:meta", "project-settings:demo", "project-settings:renamed"]) releaseModal(key);
  return { ...runtime, document, state };
}

function openModal(rt) {
  const overlays = findAll(rt.document.body, "drawer-submodal-backdrop");
  assert.equal(overlays.length, 1, `应恰好有一个 overlay，实际 ${overlays.length}`);
  return overlays[0].childNodes[0];
}

// ── AC-1：左栏元项目行 ⚙ 入口（renderTree 切片） ───────────────────────────

test("AC-1：元项目行渲染 ⚙ 按钮，点击调用 openProjectSettings(\"meta\")", () => {
  const { document } = createFakeDom();
  const treeRoot = document.createElement("div");
  const treeDoc = { ...document, getElementById: (id) => (id === "tree" ? treeRoot : null) };
  const opened = [];
  const state = {
    projects: ["meta", "proj-b"],
    metaProject: "meta",
    projectIcons: {},
    assistantByProject: {},
    projectReportsEnabled: {},
    conversations: [],
  };
  const runtimeSource = `
    ${sliceConst("DEFAULT_ICONS")}
    ${sliceConst("COLLAPSED_AGENTS_STORAGE_KEY")}
    ${sliceConst("ASSISTANT_COLLAPSED_PATH")}
    ${sliceConst("FILE_TREE_INDENT")}
    ${sliceConst("FILE_TREE_ROOT_PAD")}
    ${sliceFn("treeRowPadding")}
    ${sliceFn("appendTreeGuides")}
    ${sliceFn("actorStatusDotNode")}
    const actorStatusFromTree = () => null;
    ${sliceFn("agentTreeVisibleFlat")}
    ${sliceFn("iconOf")}
    ${sliceFn("loadCollapsedAgents")}
    ${sliceFn("saveCollapsedAgents")}
    ${sliceFn("collapsedAgentKey")}
    ${sliceFn("el")}
    const collapsedAgents = loadCollapsedAgents();
    ${sliceFn("renderTree")}
    const ensureConversationTree = async () => false;
    const conversationTreeIndex = () => null;
    return { renderTree };
  `;
  new Function(
    "document", "state", "selected", "expandedProjects", "agentsCache",
    "unreadConversations", "render", "saveExpandedProjects", "setMobilePanel",
    "setSelected", "openProjectSettings",
    "openAssistantEditor", "openAgentEditor", "openIconPicker", "saveEntityIcon",
    "actorStatusDotPresentation", "assistantDisplayNameFor",
    "fileBrowser", "fileTreeCollapsed", "fileTreeRootOps", "renderFileTreeInline", "toggleInlineFileTree",
    "reportBrowser", "reportTreeCollapsed", "renderReportTreeInline", "toggleInlineReportTree",
    "localStorage",
    runtimeSource,
  )(
    treeDoc, state, null, new Set(["meta", "proj-b"]), {},
    null, () => {}, () => {}, () => {},
    () => {}, (project) => opened.push(project),
    () => {}, () => {}, () => {}, () => {},
    () => [], () => "项目助理",
    null, true, () => document.createElement("span"), () => {}, () => {},
    { project: null }, true, () => {}, () => {},
    { getItem: () => null, setItem: () => {} },
  ).renderTree();
  const metaRow = treeRoot.childNodes.find(
    (n) => n.kind === "element" && String(n.className).includes("tree-project") && String(n.className).includes("tree-project-meta"),
  );
  assert.ok(metaRow, "应存在元项目行");
  const settingsBtn = metaRow.childNodes.find((c) => c.kind === "element" && String(c.className).includes("tree-settings"));
  assert.ok(settingsBtn, "元项目行应有 ⚙（tree-settings）按钮");
  assert.equal(settingsBtn.textContent, "⚙");
  assert.equal(settingsBtn.disabled, false, "元项目 ⚙ 按钮可点击（打开弹窗后改名块才禁用）");
  settingsBtn.onclick({ stopPropagation() {} });
  assert.deepEqual(opened, ["meta"], "点击 ⚙ 应打开 openProjectSettings(\"meta\")");
});

// ── AC-1/AC-2：元项目弹窗（真实 openProjectSettings + 子块） ────────────────

test("AC-1：元项目弹窗走 openSectionedModal 骨架，标题为「🔧 项目设置 · meta」", () => {
  const rt = makeModalRuntime();
  rt.openProjectSettings("meta");
  const modal = openModal(rt);
  assert.ok(
    ["modal-content", "modal-settings", "sectioned-modal"].every((c) => String(modal.className).split(" ").includes(c)),
    "骨架仍是 openSectionedModal（sectioned-modal）",
  );
  const h2 = findByTag(findAll(modal, "modal-head")[0], "H2")[0];
  assert.equal(h2.textContent, "🔧 项目设置 · meta", "标题为「图标 项目设置 · meta」");
  releaseModal("project-settings:meta");
});

test("AC-2：元项目改名块禁用 —— 输入框 / 保存 / 删除 disabled，且有不可改名/删除说明", () => {
  const rt = makeModalRuntime();
  rt.openProjectSettings("meta");
  const projectTab = findAll(openModal(rt), "drawer-tab")[0];
  const nameInput = findByTag(projectTab, "INPUT").find((n) => n.type === "text");
  assert.equal(nameInput.disabled, true, "项目名称输入框应 disabled");
  const save = findByTag(projectTab, "BUTTON").find((b) => b.textContent === "保存项目名称");
  const remove = findByTag(projectTab, "BUTTON").find((b) => b.textContent === "删除项目");
  assert.equal(save.disabled, true, "「保存项目名称」按钮应 disabled");
  assert.equal(remove.disabled, true, "「删除项目」按钮应 disabled");
  // 说明文案在改名块附近（同一 section 容器内），且明确「元项目不可改名」。
  assert.match(projectTab.textContent, /元项目不可改名/, "应有「元项目不可改名/删除」说明");
  const hint = findAll(projectTab, "meta-immutable-hint")[0];
  assert.ok(hint, "说明应挂 meta-immutable-hint 节点");
  assert.equal(hint.textContent, t("projform.metaProjectImmutable"), "说明文案与 i18n 字典一致");
  releaseModal("project-settings:meta");
});

test("AC-2：元项目弹窗「启用报告功能」开关与「定时任务」区保持可用", () => {
  const rt = makeModalRuntime();
  rt.openProjectSettings("meta");
  const modal = openModal(rt);
  const tabs = findAll(modal, "drawer-tab");
  // 报告功能 tab：滑动开关非 disabled。
  const toggle = findByTag(tabs[1], "BUTTON").find((b) => b.getAttribute("role") === "switch");
  assert.ok(toggle, "元项目弹窗仍有报告功能开关");
  assert.equal(toggle.disabled, false, "报告功能开关在元项目弹窗中可用");
  // 定时任务 tab：区块与「＋ 新建定时任务」按钮非 disabled。
  const schedulesTab = tabs[3];
  assert.equal(findAll(schedulesTab, "project-schedules").length, 1, "元项目弹窗仍有定时任务区");
  const addBtn = findByTag(schedulesTab, "BUTTON").find((b) => b.textContent.includes("新建定时任务"));
  assert.ok(addBtn, "定时任务区有新建按钮");
  assert.equal(addBtn.disabled, false, "新建定时任务按钮在元项目弹窗中可用");
  releaseModal("project-settings:meta");
});

test("AC-2：普通项目弹窗改名块不受影响（无 disabled、无禁用说明）", () => {
  const rt = makeModalRuntime();
  rt.openProjectSettings("demo");
  const projectTab = findAll(openModal(rt), "drawer-tab")[0];
  const nameInput = findByTag(projectTab, "INPUT").find((n) => n.type === "text");
  assert.equal(nameInput.disabled, false, "普通项目名称输入框可用");
  const save = findByTag(projectTab, "BUTTON").find((b) => b.textContent === "保存项目名称");
  const remove = findByTag(projectTab, "BUTTON").find((b) => b.textContent === "删除项目");
  assert.equal(save.disabled, false, "普通项目保存按钮可用");
  assert.equal(remove.disabled, false, "普通项目删除按钮可用");
  assert.equal(findAll(projectTab, "meta-immutable-hint").length, 0, "普通项目无禁用说明");
  releaseModal("project-settings:demo");
});

// ── AC-4（静态）：第三栏面板代码路径无残留；AC-3 空态分支 ───────────────────

test("AC-4：renderProjectForm / buildProjectSettings 已从前端源码删除，无残留引用", async () => {
  // 断言口径是「定义 / 引用」不存在；注释里提及票名不算残留。
  assert.ok(!source.includes("function renderProjectForm"), "前端源码不应再定义 renderProjectForm");
  assert.ok(!source.includes("function buildProjectSettings"), "前端源码不应再定义 buildProjectSettings");
  assert.ok(!source.includes("import { renderProjectForm"), "前端源码不应再引用 renderProjectForm");
  assert.ok(!source.includes("buildProjectSettings("), "前端源码不应再调用 buildProjectSettings");
  assert.ok(!source.includes("project-settings-form"), "第三栏专属 class project-settings-form 应删除");
  const viewsSrc = await readFile(join(WEB_DIR, "js", "views.js"), "utf8");
  assert.ok(!viewsSrc.includes('from "./project-form.js"'), "views.js 不应再 import project-form.js（注释提及不算）");
  assert.match(viewsSrc, /selected\.type === "project" \|\| selected\.type === "actor"/, "project 态与 actor 态共用空态分支（AC-3）");
  const styleSrc = await readFile(join(WEB_DIR, "style.css"), "utf8");
  assert.ok(!styleSrc.includes("project-settings-form"), "style.css 不应残留 project-settings-form 规则");
  assert.ok(!styleSrc.includes(".view-form"), "style.css 不应残留第三栏 .view-form 规则");
});

// ── AC-6：普通项目改名后弹窗按新名重开、标题跟随 ────────────────────────────

test("AC-6：普通项目弹窗改名 → 旧弹窗关闭、按新名重开、标题跟随新名", async () => {
  const rt = makeModalRuntime();
  rt.openProjectSettings("demo");
  const projectTab = findAll(openModal(rt), "drawer-tab")[0];
  const nameInput = findByTag(projectTab, "INPUT").find((n) => n.type === "text");
  nameInput.value = "renamed";
  const save = findByTag(projectTab, "BUTTON").find((b) => b.textContent === "保存项目名称");
  await save.onclick();
  const modal = openModal(rt);
  const h2 = findByTag(findAll(modal, "modal-head")[0], "H2")[0];
  assert.equal(h2.textContent, "📁 项目设置 · renamed", "重开的弹窗标题跟随新名");
  releaseModal("project-settings:renamed");
});