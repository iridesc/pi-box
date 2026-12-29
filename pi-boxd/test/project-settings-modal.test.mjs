// 票 #475：项目设置弹窗改用 openSectionedModal 骨架的回归测试。
//
// AC-1：openProjectSettings 走 openSectionedModal（modal-content modal-settings
//   sectioned-modal + modal-head h2/× + sectioned-modal-foot + Esc/遮罩关闭）。
// AC-2：左侧 drawer-nav 四个 section（项目 / 报告功能 / 分享导出（票 #604）/ 定时任务）可切换。
// AC-3：第三栏 renderProjectForm（buildProjectSettings 单列组合）输出不回归。
// AC-4：改名（重开弹窗）/ 删除入口 / 报告开关 / 定时任务入口 / 关闭后 refresh 都在。
//
// 沿用既有 seam（同 modal-guard-reentry / conversation-select-entry 口径）：
// 从前端源码按函数名切出真实实现（逐字），用 new Function 搭最小求值环境，
// 配最小 DOM 垫片；modal-guard.js 是纯模块，直接 import。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { claimModal, isModalActive, releaseModal } from "../web/js/modal-guard.js";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();

/** 切一个顶层函数源码（export 前缀自动跳过：anchor 是 "function <name>("）。 */
function sliceFn(name) {
  return sliceFunction(source, name);
}

// ── 最小 DOM 垫片（覆盖切片函数用到的部分：className/classList、事件、查询） ──
function createFakeDom() {
  class FakeNode {
    constructor(kind) {
      this.kind = kind; // "element" | "text"
      this.childNodes = [];
      this.parentNode = null;
      this.className = "";
      this.dataset = {};
      this.style = {};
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
        add(name) { const t = tokens(node); if (!t.includes(name)) t.push(name); node.className = t.join(" "); },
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
    // 票 #568：app.js 改用 formRow(...).firstChild.appendChild(helpTip(...)) 挂帮助提示。
    get firstChild() { return this.childNodes[0] ?? null; }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    removeChild(node) {
      const i = this.childNodes.indexOf(node);
      if (i >= 0) { this.childNodes.splice(i, 1); node.parentNode = null; }
      return node;
    }
    insertBefore(node, ref) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      const i = ref ? this.childNodes.indexOf(ref) : -1;
      if (i >= 0) this.childNodes.splice(i, 0, node);
      else this.childNodes.push(node);
      return node;
    }
    replaceChildren(...nodes) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    setAttribute(name, value) { this._attrs[name] = String(value); }
    getAttribute(name) { return this._attrs[name] ?? null; }
    // 票 #565：滑动开关走 click 监听；click 返回全部监听 promise 便于 await。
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
  const tokens = (node) => String(node.className).split(/\s+/).filter(Boolean);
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

/** 深度找带某 class 的全部元素。 */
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

/** 深度找 tagName 恰为某标签的元素。 */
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

/** 在节点上触发已注册的事件监听（如 modal 上的 keydown）。 */
function fire(node, type, event) {
  for (const fn of node._listeners.get(type) ?? []) fn(event);
}

// ── 求值环境：openProjectSettings + 三个 section 子块 + openSectionedModal ──
function makeRuntime({ respond } = {}) {
  const { document } = createFakeDom();
  const calls = {
    refresh: 0,
    deleteDialogs: [],
    scheduleEditors: [],
    renameBodies: [],
  };
  const state = { projects: ["demo", "other"] };
  const fetchStub = async (url, options) => {
    if (String(url).includes("/rename")) calls.renameBodies.push(options?.body);
    const data = await (respond ? respond(url, options) : Promise.resolve({}));
    return { ok: true, json: async () => data };
  };
  const runtime = new Function(
    "document", "fetch",
    "claimModal", "releaseModal", "isModalActive",
    "state", "iconOf", "refresh",
    "expandedProjects", "saveExpandedProjects", "selected",
    "openProjectDeleteDialog",
    "expandedProjectSchedules", "schedulesCache", "fillScheduleList",
    "openScheduleEditor", "reloadSchedules",
    // 票 #604：导出面板有自己的 UI 测试，这里注入同名桩占住 section。
    "buildExportSection",
    // 票 #568：buildProjectNameForm / buildReportsToggle / buildScheduleSection
    // 改挂 helpTip，这里注入同名桩。
    "helpTip",
    `
    ${sliceFn("el")}
    ${sliceFn("formRow")}
    ${sliceFn("openSectionedModal")}
    ${sliceFn("openProjectSettings")}
    ${sliceFn("buildProjectSettings")}
    ${sliceFn("buildProjectNameForm")}
    ${sliceFn("buildReportsToggle")}
    ${sliceFn("buildScheduleSection")}
    ${sliceFn("toggleSwitchChecked")}
    ${sliceFn("setToggleSwitchChecked")}
    ${sliceFn("toggleSwitch")}
    return {
      openProjectSettings, buildProjectSettings,
      buildProjectNameForm, buildReportsToggle, buildScheduleSection,
      openSectionedModal,
    };
    `,
  )(
    document, fetchStub,
    claimModal, releaseModal, (key) => isModalActive(key),
    state, () => "📁", async () => { calls.refresh += 1; },
    new Set(), () => {}, { type: "conversation", id: "keep-me" },
    (project) => calls.deleteDialogs.push(project),
    new Set(), {}, () => {},
    (project) => calls.scheduleEditors.push(project),
    async () => ({ schedules: [] }),
    // 票 #604 桩：导出面板只验入口存在，内容见 project-export-ui.test.mjs。
    async (container) => {
      const node = document.createElement("div");
      node.className = "project-export-stub";
      container.appendChild(node);
    },
    // #568 桩：helpTip(说明文本) → 带文案的 help-tip 节点。
    (text) => {
      const node = document.createElement("span");
      node.className = "help-tip";
      node.textContent = text;
      return node;
    },
  );
  // 清理防重入登记，避免跨用例串扰。
  for (const key of ["project-settings:demo", "project-settings:other", "project-settings:newname"]) releaseModal(key);
  return { ...runtime, document, calls, state };
}

/** 当前挂着的第一个弹窗 modal（drawer-submodal-backdrop 下的子节点）。 */
function openModal(rt) {
  const overlays = findAll(rt.document.body, "drawer-submodal-backdrop");
  assert.equal(overlays.length, 1, `应恰好有一个 overlay，实际 ${overlays.length}`);
  return overlays[0].childNodes[0];
}

// ── AC-1：骨架走 openSectionedModal ─────────────────────────────────────

test("AC-1：弹窗骨架为 modal-content modal-settings sectioned-modal，head 为 h2 + ×", () => {
  const rt = makeRuntime();
  rt.openProjectSettings("demo");
  const modal = openModal(rt);
  assert.ok(
    ["modal-content", "modal-settings", "sectioned-modal"].every((c) => String(modal.className).split(" ").includes(c)),
    `骨架 class 应含 modal-content/modal-settings/sectioned-modal，实际 "${modal.className}"`,
  );
  const heads = findAll(modal, "modal-head");
  assert.equal(heads.length, 1, "应有 modal-head");
  const h2s = findByTag(heads[0], "H2");
  assert.equal(h2s.length, 1, "modal-head 里应是 h2（不再是 h3）");
  assert.equal(h2s[0].textContent, "📁 项目设置 · demo", "标题保持「图标 项目设置 · 项目名」");
  const closeBtns = findAll(heads[0], "close-btn");
  assert.equal(closeBtns.length, 1, "modal-head 应有 × 关闭按钮");
  assert.equal(closeBtns[0].textContent, "×");
  assert.equal(findAll(modal, "sectioned-modal-foot").length, 1, "应有 sectioned-modal-foot");
});

test("AC-1：旧骨架 class 已从弹窗路径移除（app.js 不再拼 project-settings-modal/body）", () => {
  assert.ok(!source.includes("drawer-submodal project-settings-modal"), "不应再创建旧弹窗骨架");
  assert.ok(!source.includes('"project-settings-body"'), "不应再挂旧 body class");
});

// ── AC-1：三种关闭路径都关窗、释放入口并 refresh ───────────────────────

for (const [name, closeIt] of [
  ["× 按钮", (rt, modal) => findAll(modal, "close-btn")[0].onclick()],
  ["点遮罩", (rt, modal) => modal.parentNode.onclick({ target: modal.parentNode })],
  ["Esc", (rt, modal) => fire(modal, "keydown", { key: "Escape", stopPropagation() {} })],
  ["foot「关闭」按钮", (rt, modal) => findAll(findAll(modal, "sectioned-modal-foot")[0], "btn-secondary")[0].onclick()],
]) {
  test(`AC-1/AC-4：${name}关闭 → overlay 移除、入口释放、refresh 被调`, async () => {
    const rt = makeRuntime();
    rt.openProjectSettings("demo");
    const modal = openModal(rt);
    closeIt(rt, modal);
    assert.equal(rt.document.body.childNodes.length, 0, "关闭后 overlay 移除");
    assert.equal(claimModal("project-settings:demo"), true, "关闭后入口释放，可再次打开");
    releaseModal("project-settings:demo");
    // onClose 里 refresh() 是异步副作用，等一个微任务队列。
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(rt.calls.refresh >= 1, "关闭后应触发 refresh()");
  });
}

// ── AC-2：左侧导航 3 个 section 可切换 ─────────────────────────────────

test("AC-2：左侧 drawer-nav 有四个 section，点击切换 active/隐藏", () => {
  const rt = makeRuntime();
  rt.openProjectSettings("demo");
  const modal = openModal(rt);
  const navItems = findAll(modal, "drawer-nav-item");
  assert.deepEqual(
    navItems.map((n) => n.textContent),
    ["⚙ 项目", "📄 报告功能", "📦 分享 / 导出项目", "⏰ 定时任务"],
    "导航应为 项目 / 报告功能 / 分享导出（票 #604）/ 定时任务 四个 section",
  );
  const tabs = findAll(modal, "drawer-tab");
  assert.equal(tabs.length, 4, "右侧应有四个对应 tab");
  // 初始展示第一个 section。
  assert.ok(navItems[0].classList.contains("active"), "首个 nav 项默认 active");
  assert.ok(!tabs[0].classList.contains("hidden"), "首个 tab 默认展示");
  // 切到「分享 / 导出项目」（票 #604 AC-1）。
  navItems[2].onclick();
  assert.ok(navItems[2].classList.contains("active"), "点击后该项 active");
  assert.ok(!navItems[0].classList.contains("active"), "旧 active 被移除");
  assert.ok(!tabs[2].classList.contains("hidden"), "对应 tab 展示");
  assert.ok(
    tabs[0].classList.contains("hidden") && tabs[1].classList.contains("hidden") && tabs[3].classList.contains("hidden"),
    "其余 tab 隐藏",
  );
  // 切回「定时任务」。
  navItems[3].onclick();
  assert.ok(!tabs[3].classList.contains("hidden"), "定时任务 tab 可切回");
});

// ── AC-4：三个 section 的入口与行为不丢 ─────────────────────────────────

test("AC-4：项目 section 有改名保存 / 删除入口，删除走 openProjectDeleteDialog", () => {
  const rt = makeRuntime();
  rt.openProjectSettings("demo");
  const projectTab = findAll(openModal(rt), "drawer-tab")[0];
  const nameInput = findByTag(projectTab, "INPUT")[0];
  assert.equal(nameInput.type, "text", "应有项目名称输入框");
  const buttons = findByTag(projectTab, "BUTTON").map((b) => b.textContent);
  assert.ok(buttons.includes("保存项目名称"), "应有「保存项目名称」");
  assert.ok(buttons.includes("删除项目"), "应有「删除项目」");
  findByTag(projectTab, "BUTTON").find((b) => b.textContent === "删除项目").onclick();
  assert.deepEqual(rt.calls.deleteDialogs, ["demo"], "删除按钮应打开项目删除弹窗");
});

test("AC-4：报告功能 section 有默认关的滑动开关；打开后可再开（不锁死）", async () => {
  const rt = makeRuntime({ respond: () => ({}) });
  rt.openProjectSettings("demo");
  const reportsTab = findAll(openModal(rt), "drawer-tab")[1];
  // 票 #565：勾选框换成了滑动开关（role=switch），无控件文字。
  const toggle = findByTag(reportsTab, "BUTTON").find((b) => b.getAttribute("role") === "switch");
  assert.ok(toggle, "报告功能应是滑动开关");
  assert.equal(toggle.getAttribute("aria-checked"), "false", "state 未开启时默认 false");
  assert.equal(toggle.textContent, "", "开关不得带控件文字");
  await toggle.click();
  assert.equal(toggle.getAttribute("aria-checked"), "true", "点一下翻到开");
  assert.equal(findAll(rt.document.body, "drawer-submodal-backdrop").length, 1, "改开关不关弹窗");
  // 关掉后可再开（防重入口不锁死）。
  findAll(openModal(rt), "close-btn")[0].onclick();
  rt.openProjectSettings("demo");
  assert.equal(findAll(rt.document.body, "drawer-submodal-backdrop").length, 1, "关掉后可再次打开");
});

test("AC-4：定时任务 section 常驻展开（无折叠）且有「＋ 新建定时任务」入口", () => {
  const rt = makeRuntime();
  rt.openProjectSettings("demo");
  // 票 #604：新增「分享 / 导出项目」section 后定时任务 tab 下标后移一位。
  const schedulesTab = findAll(openModal(rt), "drawer-tab")[3];
  // 票 #490（人决策 seq=3 豁免 DETAILS 断言）：去掉 details/summary 折叠语义，改断言常驻区块。
  assert.equal(findByTag(schedulesTab, "DETAILS").length, 0, "定时任务区块不应再有 details 折叠");
  assert.equal(findByTag(schedulesTab, "SUMMARY").length, 0, "定时任务区块不应再有 summary");
  const section = findAll(schedulesTab, "project-schedules");
  assert.equal(section.length, 1, "应有定时任务区块");
  assert.ok(findAll(section[0], "project-schedule-list").length === 1, "应有任务列表容器");
  const addBtn = findByTag(section[0], "BUTTON").find((b) => b.textContent.includes("新建定时任务"));
  assert.ok(addBtn, "应有「＋ 新建定时任务」按钮");
  addBtn.onclick({ preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(rt.calls.scheduleEditors, ["demo"], "新建按钮应打开定时任务编辑器");
});

test("AC-4：防重入仍在 —— 已打开时重复点击被忽略", () => {
  const rt = makeRuntime();
  rt.openProjectSettings("demo");
  assert.equal(isModalActive("project-settings:demo"), true, "打开期间入口被占用");
  rt.openProjectSettings("demo");
  assert.equal(rt.document.body.childNodes.length, 1, "重复点击不叠第二个弹窗");
});

test("AC-4：改名 → 关旧弹窗、按新名字重开、refresh 一次", async () => {
  const rt = makeRuntime({ respond: () => ({}) });
  rt.openProjectSettings("demo");
  const projectTab = findAll(openModal(rt), "drawer-tab")[0];
  const nameInput = findByTag(projectTab, "INPUT")[0];
  nameInput.value = "newname";
  const save = findByTag(projectTab, "BUTTON").find((b) => b.textContent === "保存项目名称");
  await save.onclick();
  assert.equal(rt.calls.renameBodies.length, 1, "改名应 POST /api/projects/rename");
  assert.match(rt.calls.renameBodies[0], /"oldName":"demo"/);
  assert.match(rt.calls.renameBodies[0], /"newName":"newname"/);
  const h2 = findByTag(openModal(rt), "H2")[0];
  assert.equal(h2.textContent, "📁 项目设置 · newname", "重开的弹窗标题应跟新名字");
  assert.equal(rt.document.body.childNodes.length, 1, "旧弹窗已关、新弹窗只有一个");
  assert.equal(rt.calls.refresh, 1, "改名路径 refresh 恰好一次（onClose 不重复刷）");
  releaseModal("project-settings:newname");
});

test("AC-4：项目已不存在时只展示提示（与改造前行为一致）", () => {
  const rt = makeRuntime();
  rt.openProjectSettings("ghost");
  const modal = openModal(rt);
  assert.match(modal.textContent, /（项目已不存在）/, "应展示「项目已不存在」提示");
  assert.equal(findAll(modal, "drawer-nav-item").length, 1, "不再铺三个 section");
});

// ── AC-3：第三栏 buildProjectSettings（renderProjectForm）输出不回归 ────

test("AC-3：第三栏仍是单列 view-form project-settings-form，内容与顺序不变", () => {
  const rt = makeRuntime();
  const view = rt.document.createElement("div");
  rt.buildProjectSettings(view, "demo", {});
  assert.equal(view.childNodes.length, 1, "第三栏容器里只有一个 form");
  const form = view.childNodes[0];
  assert.ok(String(form.className).split(" ").includes("project-settings-form"), "form class 不变");
  // 单列堆叠顺序：项目名称行 → hint → 图标行（票 #737）→ 操作条（保存/删除）→ 报告开关行 → hint → 定时任务区块。
  const rows = findAll(form, "form-row");
  assert.equal(rows.length, 3, "三个 form-row（项目名称 / 图标（票 #737）/ 报告功能）");
  // 票 #568：helpTip 挂在 label 内（label 尾部追加图标节点），
  // label 自身的文本节点不变，逐字断言改取其首个文本子节点。
  assert.equal(rows[0].querySelectorAll("label")[0].childNodes[0].textContent, "项目名称");
  assert.equal(rows[1].querySelectorAll("label")[0].childNodes[0].textContent, "图标");
  assert.equal(rows[2].querySelectorAll("label")[0].childNodes[0].textContent, "启用报告功能");
  const buttons = findByTag(form, "BUTTON").map((b) => b.textContent);
  assert.ok(buttons.includes("保存项目名称") && buttons.includes("删除项目"), "保存 / 删除按钮仍在 form 内");
  assert.ok(buttons.includes("修改图标…"), "图标行有「修改图标…」入口（票 #737）");
  // 票 #490（人决策 seq=3 豁免 DETAILS 断言）：定时任务区块不再是 details，常驻第三栏。
  assert.equal(findByTag(form, "DETAILS").length, 0, "定时任务区块不再使用 details");
  assert.equal(findAll(form, "project-schedules").length, 1, "定时任务区块仍在第三栏里");
  // renderProjectForm 源码未被改动（仍走 view-head + buildProjectSettings）。
  const renderFn = sliceFn("renderProjectForm");
  assert.match(renderFn, /el\("span", "view-title"/, "第三栏仍是 view-head + view-title");
  assert.match(renderFn, /buildProjectSettings\(view, oldName/, "第三栏仍调用 buildProjectSettings");
});

test("AC-3：第三栏改名走 selected 更新，不开新弹窗", async () => {
  const rt = makeRuntime({ respond: () => ({}) });
  const view = rt.document.createElement("div");
  rt.buildProjectSettings(view, "demo", {});
  const form = view.childNodes[0];
  const nameInput = findByTag(form, "INPUT")[0];
  nameInput.value = "renamed";
  const save = findByTag(form, "BUTTON").find((b) => b.textContent === "保存项目名称");
  await save.onclick();
  assert.equal(rt.document.body.childNodes.length, 0, "第三栏保存不弹窗");
  assert.equal(rt.calls.refresh, 1, "保存后 refresh 一次");
});