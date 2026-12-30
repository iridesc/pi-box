// 票 #668（父 spec #664）：系统设置「模型组」页 + Agent/助理模型选择支持模型组
// + 不可用模型三处标红与信息提示（前端侧）。
// 票 #770（父 spec #747）：4 处原生 prompt() 收口到 ui-dialog 的 uiPrompt（文末专节）。
//
// 覆盖（逐条对应 issue AC）：
// - AC-1：设置弹窗有「模型组」Tab（与既有 Tab 同级）；渲染组列表（名称 + 有序成员）；
//   新建 / 改名 / 删除 / 拖动调序 / 增删成员都以整份 modelGroups POST /api/settings。
// - AC-2：Agent / 助理模型下拉含「模型组 › ‹组名›」选项（值 group:<id>），已存组引用能回显。
// - AC-3：三处标红（组内成员 / 下拉成员 / 模型设置模型列表），仅冷却中/已判不可用时标，
//   并发满排队不标（快照里 unavailable=false 不标）。
// - AC-4：点红色标 → 帮助提示气泡（全站唯一载体）显示最后可用时间（无记录「—」）
//   + 最后一次不可用的报错文本。
// - AC-5：三处标红同读运行时快照 state.modelCooldown（同一份数据源）。
// - AC-7：模型 Tab 保存 payload（sourceFormPayload）不带 modelGroups
//   （保存模型设置不触碰组列表；后端保留语义由 model-groups.test.mjs 覆盖）。
//
// 行为检查沿用仓库既有 seam：从拼接前端源码按函数名切出真实实现 + 最小 DOM 垫片，
// 在 vm 沙箱里跑（环境无浏览器，像素级效果由 verifier 复核）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { loadFrontendSource, WEB_DIR } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const frontend = await loadFrontendSource();

/** 切片（含 async 前缀）：frontend-source.mjs 的 sliceFunction 不包 async，
 *  本文件的 saveModelGroups / renderDrawerModelGroups 等是 async 函数。 */
function sliceFunction(source, name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `前端源码里找不到函数 ${name}`);
  const start = source.slice(Math.max(0, anchor - 6), anchor) === "async " ? anchor - 6 : anchor;
  let i = anchor + `function ${name}`.length;
  let parens = 0;
  for (; i < source.length; i += 1) {
    if (source[i] === "(") parens += 1;
    else if (source[i] === ")") {
      parens -= 1;
      if (parens === 0) break;
    }
  }
  const bodyStart = source.indexOf("{", i);
  let depth = 0;
  for (let j = bodyStart; j < source.length; j += 1) {
    if (source[j] === "{") depth += 1;
    else if (source[j] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完`);
}
const indexHtml = await readFile(join(WEB_DIR, "index.html"), "utf8");
const settingsTabsSrc = await readFile(join(WEB_DIR, "js", "settings-tabs.js"), "utf8");
const css = await readFile(join(WEB_DIR, "style.css"), "utf8");

// ── 最小 DOM 垫片（支持 addEventListener/dispatch，够拖拽与气泡点击用） ────────

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.childNodes = [];
    this.parentNode = null;
    this.className = "";
    this.id = "";
    this.title = "";
    this.type = "";
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.draggable = false;
    this.hidden = false;
    this.dataset = {};
    this.style = {};
    this._attrs = {};
    this._text = "";
    this._listeners = new Map();
  }
  get textContent() { return this._text + this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(value) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this._text = String(value ?? "");
  }
  set innerHTML(value) {
    this.textContent = "";
    this._text = String(value ?? "");
  }
  get innerHTML() { return this._text; }
  /** 真实 <select> 的 options 集合（populateAgentModelSelect 用 [...select.options]）。 */
  get options() { return this.childNodes.filter((c) => c.tagName === "OPTION"); }
  setAttribute(name, value) { this._attrs[name] = String(value); }
  getAttribute(name) { return this._attrs[name] ?? null; }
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
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this._text = "";
    this.append(...nodes);
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type) ?? [];
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  dispatch(type, event = {}) {
    for (const fn of [...(this._listeners.get(type) ?? [])]) fn({ type, preventDefault() {}, ...event });
  }
  click() {
    if (this.onclick) this.onclick({ type: "click", target: this, preventDefault() {} });
    this.dispatch("click", { target: this });
  }
}

function makeDocument() {
  const byId = new Map();
  return {
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (text) => {
      const node = new FakeNode("#text");
      node._text = String(text ?? "");
      return node;
    },
    // help-tip 打开气泡时挂文档级监听（捕获阶段）；垫片只需能挂/能摘。
    addEventListener() {},
    removeEventListener() {},
    getElementById(id) {
      if (!byId.has(id)) {
        const node = new FakeNode("div");
        node.id = id;
        byId.set(id, node);
      }
      return byId.get(id);
    },
  };
}

function allByClass(node, className, out = []) {
  for (const child of node.childNodes) {
    if (String(child.className ?? "").split(/\s+/).includes(className)) out.push(child);
    allByClass(child, className, out);
  }
  return out;
}

function findByClass(node, className) {
  return allByClass(node, className)[0] ?? null;
}

// ── 共享数据 ────────────────────────────────────────────────────────────────

const SETTINGS = {
  sources: [
    { id: "openai", name: "OpenAI", builtin: true, enabledModels: ["gpt-4o"], models: [] },
    { id: "my-gateway", name: "自建网关", builtin: false, models: [{ id: "m1" }, { id: "m2" }], enabledModels: [] },
  ],
  catalog: [],
  currentModel: { provider: "openai", modelId: "gpt-4o" },
  modelGroups: [
    { id: "main", name: "主力组", models: ["openai/gpt-4o", "my-gateway/m1"] },
    { id: "backup", name: "备用组", models: ["my-gateway/m2"] },
  ],
};

/** 冷却中的模型键（快照条目与 #667 账本同形）。 */
function cooldownState(keys) {
  return {
    modelCooldown: keys.map((key) => ({
      key,
      failures: 1,
      unavailable: true,
      cooldownUntil: Date.now() + 60_000,
      lastError: "insufficient_quota: exceeded your current quota",
      lastAvailableAt: null,
    })),
  };
}

/** vm 里放行一轮微任务/宏任务（uiPrompt / uiConfirm 都是异步弹窗）。 */
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** 把模型组抽屉相关真实实现装进 vm 沙箱。
 *  serverGroups：模拟服务端保存态（GET 返回它；POST 覆盖它）。
 *  prompts：按顺序作为 uiPrompt 的提交值（按 ui-dialog 契约 trim 后返回）；
 *  队列耗尽即模拟「取消」（resolve null）。 */
function setupDrawer({ settings = SETTINGS, state = { modelCooldown: [] }, prompts = [], confirmOk = true } = {}) {
  const dom = makeDocument();
  const posts = [];
  let server = JSON.parse(JSON.stringify(settings));
  const promptQueue = [...prompts];
  const promptCalls = [];
  const alerts = [];
  const context = {
    t,
    document: dom,
    console,
    // 票 #751 AC-3/AC-6：新建组校验反馈改走 uiAlert，vm 注入异步 stub（断言口径不变）。
    uiAlert: async (opts) => { alerts.push(String(opts?.message ?? "")); },
    // 票 #750 AC-7：自建确认弹窗替换原生 confirm，注入 uiConfirm 异步 stub。
    uiConfirm: async () => confirmOk,
    // 票 #770 AC-5：4 处原生 prompt 已收口到 uiPrompt，vm 里注入异步 stub。
    uiPrompt: async (options) => {
      promptCalls.push(options);
      return promptQueue.length ? String(promptQueue.shift()).trim() : null;
    },
    active: null,
    popSeq: 0,
    state,
    fetch: async (url, options) => {
      if (options?.method === "POST") {
        const body = JSON.parse(options.body);
        posts.push(body);
        if (body.modelGroups !== undefined) server = { ...server, modelGroups: body.modelGroups };
        return { ok: true, status: 200, json: async () => ({ ok: true, modelGroups: server.modelGroups ?? [] }) };
      }
      return { ok: true, status: 200, json: async () => server };
    },
  };
  const names = [
    "el", "formatDateTime",
    "cooldownEntries", "isModelUnavailable", "cooldownInfoText", "cooldownMark",
    "helpTip", "closeActiveTip",
    "optionNode", "setSelectOptions", "selectField",
    "configuredModelKeys", "moveMember",
    "groupsWithoutMember", "groupsReplacingMembers", "groupsAddingMember", "groupsRenaming",
    "saveModelGroups", "saveAndRerender", "memberRow", "groupCard", "renderDrawerModelGroups",
  ];
  const runtime = names.map((name) => sliceFunction(frontend, name)).join("\n");
  vm.createContext(context);
  vm.runInContext(runtime, context);
  return { context, posts, alerts, promptCalls };
}

// ── AC-1：Tab 入口与渲染 ────────────────────────────────────────────────────

test("AC-1：设置弹窗有「模型组」Tab（与既有 Tab 同级），切换时渲染", () => {
  assert.match(indexHtml, /data-tab="model-groups"[^>]*class="drawer-nav-item"|class="drawer-nav-item"[^>]*data-tab="model-groups"/,
    "导航里有 model-groups 项（drawer-nav-item 同级）");
  assert.match(indexHtml, /<div id="tab-model-groups" class="drawer-tab hidden"><\/div>/, "有 tab-model-groups 容器");
  assert.match(settingsTabsSrc, /"tab-model-groups"/, "切换逻辑覆盖新 Tab 容器");
  assert.match(settingsTabsSrc, /renderDrawerModelGroups\(panel\)/, "切入时渲染模型组抽屉");
});

/** vm 跨 realm 比较：vm 里造的数组与宿主数组原型不同，比 JSON 文本。 */
function assertJsonEqual(actual, expected, message) {
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), message);
}

test("AC-1：组列表渲染名称 + 有序成员；纯函数（跨提供商键 / 调序 / 增删改名）", () => {
  const { context } = setupDrawer();
  assertJsonEqual(context.configuredModelKeys(SETTINGS), [
    "openai/gpt-4o", "my-gateway/m1", "my-gateway/m2",
  ], "已配置模型键跨提供商收集");
  assertJsonEqual(context.moveMember(["a", "b", "c"], 0, 2), ["b", "c", "a"]);
  assertJsonEqual(context.groupsWithoutMember(SETTINGS.modelGroups, "backup", 0),
    [{ id: "main", name: "主力组", models: ["openai/gpt-4o", "my-gateway/m1"] }],
    "成员清空 → 该组从列表消失（与后端口径一致）");
  assertJsonEqual(context.groupsAddingMember(SETTINGS.modelGroups, "backup", "openai/gpt-4o")[1].models,
    ["my-gateway/m2", "openai/gpt-4o"]);
  assert.equal(context.groupsRenaming(SETTINGS.modelGroups, "main", "新名")[0].name, "新名");
  assertJsonEqual(context.groupsReplacingMembers(SETTINGS.modelGroups, "main", ["b", "a"])[0].models, ["b", "a"]);
});

test("AC-1：渲染出两个组的名称与有序成员行", async () => {
  const { context } = setupDrawer();
  const panel = context.document.getElementById("tab-model-groups");
  await context.renderDrawerModelGroups(panel);
  const cards = allByClass(panel, "model-group-card");
  assert.equal(cards.length, 2, "两个组各一张卡片");
  assert.ok(cards[0].textContent.includes("主力组"), "第一张卡片有组名");
  assert.ok(cards[0].textContent.includes("openai/gpt-4o"), "成员 1");
  assert.ok(cards[0].textContent.includes("my-gateway/m1"), "成员 2");
  const keys = allByClass(cards[0], "model-group-member-key").map((n) => n._text);
  assert.deepEqual(keys, ["openai/gpt-4o", "my-gateway/m1"], "成员按组内顺序渲染");
  assert.ok(allByClass(panel, "model-group-create").length === 1, "有新建按钮");
});

test("AC-1：移除成员 → POST 整份列表（成员清空的组消失）", async () => {
  const { context, posts } = setupDrawer();
  const panel = context.document.getElementById("tab-model-groups");
  await context.renderDrawerModelGroups(panel);
  const backupCard = allByClass(panel, "model-group-card")[1];
  findByClass(backupCard, "model-group-member-remove").click();
  assert.equal(posts.length, 1, "移除即保存");
  assert.deepEqual(posts[0].modelGroups, [{ id: "main", name: "主力组", models: ["openai/gpt-4o", "my-gateway/m1"] }],
    "备用组成员清空 → 整份列表里只剩主力组");
});

test("AC-1：拖动调序（dragstart → drop）→ POST 新顺序", async () => {
  const { context, posts } = setupDrawer();
  const panel = context.document.getElementById("tab-model-groups");
  await context.renderDrawerModelGroups(panel);
  const rows = allByClass(panel, "model-group-member");
  const dataTransfer = { _d: "", setData(_k, v) { this._d = v; }, getData() { return this._d; } };
  rows[0].dispatch("dragstart", { dataTransfer });
  rows[1].dispatch("drop", { dataTransfer });
  assert.equal(posts.length, 1, "落位即保存");
  assert.deepEqual(posts[0].modelGroups[0].models, ["my-gateway/m1", "openai/gpt-4o"], "组内顺序交换");
});

test("AC-1：改名 / 删除组 / 添加成员都走整份 modelGroups 保存", async () => {
  {
    const { context, posts } = setupDrawer({ prompts: ["新主力"] });
    const panel = context.document.getElementById("tab-model-groups");
    await context.renderDrawerModelGroups(panel);
    findByClass(allByClass(panel, "model-group-card")[0], "model-group-rename").click();
    await tick();
    assert.equal(posts[0].modelGroups[0].name, "新主力", "改名提交");
  }
  {
    const { context, posts } = setupDrawer();
    const panel = context.document.getElementById("tab-model-groups");
    await context.renderDrawerModelGroups(panel);
    findByClass(allByClass(panel, "model-group-card")[1], "model-group-delete").click();
    // 票 #750：删除前先过 uiConfirm 异步弹窗，放行一轮再断言。
    await tick();
    assert.deepEqual(posts[0].modelGroups.map((g) => g.id), ["main"], "删除组提交");
  }
  {
    const { context, posts } = setupDrawer();
    const panel = context.document.getElementById("tab-model-groups");
    await context.renderDrawerModelGroups(panel);
    const addRow = findByClass(allByClass(panel, "model-group-card")[1], "model-group-add-row");
    const select = addRow.childNodes.find((c) => c.tagName === "SELECT");
    select.value = "openai/gpt-4o";
    findByClass(addRow, "model-group-member-add").click();
    assert.deepEqual(posts[0].modelGroups[1].models, ["my-gateway/m2", "openai/gpt-4o"], "添加成员提交");
  }
});

test("AC-1：新建组要求首个成员是已配置模型（后端会丢空成员组）；重复 id 拒绝", async () => {
  {
    const { context, posts, alerts } = setupDrawer({ prompts: ["main"] });
    const panel = context.document.getElementById("tab-model-groups");
    await context.renderDrawerModelGroups(panel);
    findByClass(panel, "model-group-create").click();
    await tick();
    assert.equal(posts.length, 0, "重复 id 不发起保存");
    assert.ok(alerts.some((a) => a.includes("已存在")), "重复 id 有提示");
  }
  {
    const { context, posts } = setupDrawer({ prompts: ["extra", "not-configured"] });
    const panel = context.document.getElementById("tab-model-groups");
    await context.renderDrawerModelGroups(panel);
    findByClass(panel, "model-group-create").click();
    await tick();
    assert.equal(posts.length, 0, "非已配置模型不作成员");
  }
  {
    const { context, posts } = setupDrawer({ prompts: ["extra", "my-gateway/m1", "补充组"] });
    const panel = context.document.getElementById("tab-model-groups");
    await context.renderDrawerModelGroups(panel);
    findByClass(panel, "model-group-create").click();
    await tick();
    assert.deepEqual(posts[0].modelGroups.at(-1), { id: "extra", name: "补充组", models: ["my-gateway/m1"] },
      "新组带首个成员一次提交");
  }
});

// ── AC-2：Agent / 助理模型下拉的二选一 ──────────────────────────────────────

function setupPopulate({ settings = SETTINGS, state = { modelCooldown: [] } } = {}) {
  const dom = makeDocument();
  const context = {
    t,
    document: dom,
    console,
    state,
    isModelUnavailable: null, // 下面注入真实实现
    fetch: async () => ({ ok: true, status: 200, json: async () => settings }),
  };
  vm.createContext(context);
  vm.runInContext([
    sliceFunction(frontend, "cooldownEntries"),
    sliceFunction(frontend, "isModelUnavailable"),
    sliceFunction(frontend, "populateAgentModelSelect"),
  ].join("\n"), context);
  return context;
}

test("AC-2：下拉含「模型组 › ‹组名›」选项（值 group:<id>），组引用能回显", async () => {
  const context = setupPopulate();
  const select = context.document.createElement("select");
  const returned = await context.populateAgentModelSelect(select, "group:main");
  const values = select.childNodes.map((o) => o.value);
  assert.ok(values.includes("group:main") && values.includes("group:backup"), "两个组都是选项");
  const main = select.childNodes.find((o) => o.value === "group:main");
  assert.equal(main.textContent, "模型组 › 主力组", "选项文本 = 模型组 › 组名");
  assert.equal(select.value, "group:main", "已存组引用回显为选中项");
  assert.ok(values.includes("openai/gpt-4o"), "既有具体模型选项保留");
  assert.equal(returned.modelGroups.length, 2, "settings 快照原样返回（供思考等级下拉复用）");
});

test("AC-2：失效组引用按既有「保留当前值」逻辑回显", async () => {
  const context = setupPopulate();
  const select = context.document.createElement("select");
  await context.populateAgentModelSelect(select, "group:gone");
  assert.equal(select.value, "group:gone", "已保存但不在列表的值保留为选项并选中");
});

// ── AC-3：三处标红（仅不可用时；并发满排队不标） ────────────────────────────

test("AC-3①/AC-5：组内成员条目按快照标红；同一模型三处同源（unavailable=false 不标）", async () => {
  const state = cooldownState(["openai/gpt-4o"]);
  const { context } = setupDrawer({ state });
  const panel = context.document.getElementById("tab-model-groups");
  await context.renderDrawerModelGroups(panel);
  const marks = allByClass(panel, "help-tip-unavailable");
  assert.equal(marks.length, 1, "只有不可用成员 openai/gpt-4o 标红");
  // 同一份快照数据：isModelUnavailable 对未标红的模型返回 false。
  assert.equal(context.isModelUnavailable("my-gateway/m1"), false);
  assert.equal(context.isModelUnavailable("openai/gpt-4o"), true);
  const notCooling = { modelCooldown: [{ ...cooldownState(["x"]).modelCooldown[0], key: "openai/gpt-4o", unavailable: false }] };
  const box2 = setupDrawer({ state: notCooling });
  assert.equal(box2.context.isModelUnavailable("openai/gpt-4o"), false,
    "unavailable=false（并发满排队不算不可用，AC-6）不标红");
});

test("AC-3②：下拉里不可用模型选项标红（class），可用模型不标", async () => {
  const context = setupPopulate({ state: cooldownState(["openai/gpt-4o"]) });
  const select = context.document.createElement("select");
  await context.populateAgentModelSelect(select, "");
  const byValue = Object.fromEntries(select.childNodes.map((o) => [o.value, o]));
  assert.equal(byValue["openai/gpt-4o"].className, "model-option-unavailable", "不可用模型选项标红");
  assert.equal(byValue["my-gateway/m1"].className, "", "可用模型不标");
});

test("AC-3③：模型设置模型列表按快照标红（不论在不在组里）", () => {
  const dom = makeDocument();
  const context = {
    t,
    document: dom,
    console,
    uiAlert: async () => {},
    confirm: () => true,
    active: null,
    popSeq: 0,
    state: cooldownState(["openai/gpt-4o"]),
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    cfgSettings: {},
    cfgSources: [],
    cfgCatalog: [],
    cfgEnabledModels: ["gpt-4o"],
    cfgSourceModels: [],
    cfgModelsCatalog: [],
    cfgEditingModel: "",
    cfgCurrentSource: "openai",
    cfgNewSource: null,
    cfgModelLimits: {},
    cfgModelThinkingLevels: {},
  };
  vm.createContext(context);
  vm.runInContext([
    sliceFunction(frontend, "el"),
    sliceFunction(frontend, "formatDateTime"),
    sliceFunction(frontend, "cooldownEntries"),
    sliceFunction(frontend, "isModelUnavailable"),
    sliceFunction(frontend, "cooldownInfoText"),
    sliceFunction(frontend, "cooldownMark"),
    sliceFunction(frontend, "helpTip"),
    sliceFunction(frontend, "closeActiveTip"),
    sliceFunction(frontend, "sourceById"),
    sliceFunction(frontend, "sourceModelIds"),
    sliceFunction(frontend, "sourceModelDefs"),
    sliceFunction(frontend, "isDefaultSource"),
    sliceFunction(frontend, "isDefaultModel"),
    sliceFunction(frontend, "defaultModelCheck"),
    sliceFunction(frontend, "modelLimitStatsText"),
    sliceFunction(frontend, "modelLimitRow"),
    sliceFunction(frontend, "modelThinkingLevelRow"),
    sliceFunction(frontend, "thinkingLevelOptionText"),
    sliceFunction(frontend, "thinkingLevelOptions"),
    sliceFunction(frontend, "optionNode"),
    sliceFunction(frontend, "setSelectOptions"),
    sliceFunction(frontend, "selectField"),
    sliceFunction(frontend, "thinkingLevelEditorOptions"),
    sliceFunction(frontend, "modelCapabilityEditor"),
    sliceFunction(frontend, "modelItemHead"),
    sliceFunction(frontend, "toggleModelExpanded"),
    sliceFunction(frontend, "renderSourceModels"),
  ].join("\n"), context);
  context.cfgSources = SETTINGS.sources;
  context.renderSourceModels();
  const list = dom.getElementById("source-models-list");
  const marks = allByClass(list, "help-tip-unavailable");
  assert.equal(marks.length, 1, "模型列表里不可用模型标红");
});

// ── AC-4：点红色标 → 帮助提示显示最后可用时间 + 最后报错 ────────────────────

test("AC-4：红色标点开后显示最后可用时间（无记录「—」）+ 最后报错文本", async () => {
  const { context } = setupDrawer({ state: cooldownState(["openai/gpt-4o"]) });
  const panel = context.document.getElementById("tab-model-groups");
  await context.renderDrawerModelGroups(panel);
  const mark = findByClass(panel, "help-tip-unavailable");
  const btn = mark.childNodes.find((c) => c.className === "help-tip-btn");
  const pop = mark.childNodes.find((c) => c.className === "help-tip-pop");
  assert.equal(pop.hidden, true, "初始收起");
  btn.click();
  assert.equal(pop.hidden, false, "点红标弹出气泡（同一帮助提示载体）");
  assert.ok(pop.textContent.includes("最后可用：—"), "无可用记录显示「—」");
  assert.ok(pop.textContent.includes("insufficient_quota"), "显示最后一次不可用的报错文本");
});

test("AC-4：有可用记录时显示格式化时间而非「—」", async () => {
  const at = Date.now() - 3_600_000;
  const state = {
    modelCooldown: [{
      key: "openai/gpt-4o", failures: 1, unavailable: true,
      cooldownUntil: at + 60_000, lastError: "401 unauthorized", lastAvailableAt: at,
    }],
  };
  const { context } = setupDrawer({ state });
  const text = context.cooldownInfoText("openai/gpt-4o");
  assert.ok(!text.includes("最后可用：—"), "有记录不显示「—」");
  assert.ok(text.includes(new Date(at).toLocaleString("zh-CN", { hour12: false })), "时间与 formatDateTime 同口径");
  assert.ok(text.includes("401 unauthorized"), "带最后报错");
});

// ── AC-7：既有设置表单回归 ──────────────────────────────────────────────────

test("AC-7：模型 Tab 保存 payload（sourceFormPayload）不触碰 modelGroups", () => {
  const payloadSrc = sliceFunction(frontend, "sourceFormPayload");
  assert.ok(!payloadSrc.includes("modelGroups"),
    "保存来源的 payload 不带 modelGroups（后端保留旧组列表，#666 已覆盖服务端行为）");
});

test("AC-7：红色标样式与下拉标红样式已定义（唯一载体复用 help-tip）", () => {
  assert.match(css, /\.help-tip-unavailable \.help-tip-btn \{ color: #f85149; \}/, "红标复用 help-tip 载体、只换颜色");
  assert.match(css, /select option\.model-option-unavailable \{ color: #f85149; \}/, "下拉内不可用选项红字");
});

// ── 票 #770（父 spec #747）：4 处原生 prompt() 收口到 uiPrompt ────────────────

test("#770 AC-1：web 前端脚本（app.js + js/*.js）无裸 prompt( 调用（注释与字符串文案除外）", async () => {
  const files = ["app.js", ...(await readdir(join(WEB_DIR, "js")))
    .filter((f) => f.endsWith(".js")).map((f) => `js/${f}`)];
  const hits = [];
  for (const rel of files) {
    // 只剔注释与字符串字面量（字典里的“prompt (instructions)”这类文案不是调用）。
    const src = (await readFile(join(WEB_DIR, rel), "utf8"))
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/"(?:[^"\\]|\\.)*"/g, '""')
      .split("\n").filter((line) => !/^\s*\/\//.test(line)).join("\n");
    for (const m of src.matchAll(/(^|[^.\w$])prompt\s*\(/g)) hits.push(`${rel}(${m.index})`);
  }
  assert.deepEqual(hits, [], `发现裸 prompt() 调用：${hits.join(", ")}`);
});

test("#770 AC-2：改名走 uiPrompt（初值=现有组名、文案=组名文案），提交走既有保存路径", async () => {
  const { context, posts, promptCalls } = setupDrawer({ prompts: [" 新主力 "] });
  const panel = context.document.getElementById("tab-model-groups");
  await context.renderDrawerModelGroups(panel);
  findByClass(allByClass(panel, "model-group-card")[0], "model-group-rename").click();
  await tick();
  assert.equal(promptCalls.length, 1, "只弹一次输入框");
  assert.equal(promptCalls[0].title, t("groups.modelGroupName"), "弹窗文案沿用原 prompt 文案");
  assert.equal(promptCalls[0].initialValue, "主力组", "初值是现有组名");
  assert.deepEqual(posts[0].modelGroups[0].name, "新主力", "提交值 trim 后走 saveAndRerender");
  assert.deepEqual(posts[0].modelGroups.map((g) => g.id), ["main", "backup"], "请求路径与 payload 结构不变");
});

test("#770 AC-2：改名取消（uiPrompt resolve null）不发任何请求", async () => {
  const { context, posts, promptCalls } = setupDrawer();
  const panel = context.document.getElementById("tab-model-groups");
  await context.renderDrawerModelGroups(panel);
  findByClass(allByClass(panel, "model-group-card")[0], "model-group-rename").click();
  await tick();
  assert.equal(promptCalls.length, 1, "弹了输入框");
  assert.equal(posts.length, 0, "取消不发请求");
});

test("#770 AC-3：新建组 3 处 uiPrompt 串联（组 id → 首个成员 → 组名）", async () => {
  const { context, posts, promptCalls } = setupDrawer({ prompts: ["extra", "my-gateway/m1", "补充组"] });
  const panel = context.document.getElementById("tab-model-groups");
  await context.renderDrawerModelGroups(panel);
  findByClass(panel, "model-group-create").click();
  await tick();
  assert.equal(promptCalls.length, 3, "三步串联");
  assert.equal(promptCalls[0].title, t("groups.modelGroupIdReferencedAsGroup"), "第一步问组 id");
  assert.match(promptCalls[1].title, /openai\/gpt-4o/, "第二步列出已配置模型");
  assert.equal(promptCalls[1].initialValue, "openai/gpt-4o", "第二步初值是首个候选");
  assert.equal(promptCalls[2].title, t("groups.modelGroupName"), "第三步问组名");
  assert.equal(promptCalls[2].initialValue, "extra", "第三步初值是刚填的组 id");
  assert.deepEqual(posts[0].modelGroups.at(-1), { id: "extra", name: "补充组", models: ["my-gateway/m1"] },
    "payload 与改造前一致");
});

test("#770 AC-3：取消任一环节即中止且不发请求", async () => {
  for (const prompts of [[], ["extra"], ["extra", "my-gateway/m1"]]) {
    const { context, posts, promptCalls } = setupDrawer({ prompts });
    const panel = context.document.getElementById("tab-model-groups");
    await context.renderDrawerModelGroups(panel);
    findByClass(panel, "model-group-create").click();
    await tick();
    assert.equal(promptCalls.length, prompts.length + 1, `取消点在第 ${prompts.length + 1} 步`);
    assert.equal(posts.length, 0, `第 ${prompts.length + 1} 步取消后不发请求`);
  }
});

test("#770 AC-3：组 id 为空由 validate 在弹窗内提示（不关弹窗、不发请求）", async () => {
  const { context, posts, promptCalls } = setupDrawer();
  const panel = context.document.getElementById("tab-model-groups");
  await context.renderDrawerModelGroups(panel);
  findByClass(panel, "model-group-create").click();
  await tick();
  const validate = promptCalls[0].validate;
  assert.equal(typeof validate, "function", "组 id 这一步带 validate（空值留在弹窗内提示）");
  assert.ok(validate("").includes("不能为空"), "空值有提示文案");
  assert.equal(validate("extra"), "", "非空值放行");
  assert.equal(posts.length, 0, "未提交前不发请求");
});

test("#770 AC-3：既有校验路径文案保留（重复 id / 无已配置模型 / 首个成员非法）", async () => {
  {
    const { context, alerts } = setupDrawer({ prompts: ["main"] });
    const panel = context.document.getElementById("tab-model-groups");
    await context.renderDrawerModelGroups(panel);
    findByClass(panel, "model-group-create").click();
    await tick();
    assert.deepEqual(alerts, [t("groups.modelGroupIdAlreadyExistsId", { id: "main" })], "重复 id 文案原文");
  }
  {
    const empty = { ...SETTINGS, sources: [] };
    const { context, alerts, promptCalls } = setupDrawer({ settings: empty, prompts: ["extra"] });
    const panel = context.document.getElementById("tab-model-groups");
    await context.renderDrawerModelGroups(panel);
    findByClass(panel, "model-group-create").click();
    await tick();
    assert.deepEqual(alerts, [t("groups.noConfiguredModelYetSetOne")], "无已配置模型文案原文");
    assert.equal(promptCalls.length, 1, "无候选时不再问首个成员");
  }
  {
    const { context, alerts } = setupDrawer({ prompts: ["extra", "not-configured"] });
    const panel = context.document.getElementById("tab-model-groups");
    await context.renderDrawerModelGroups(panel);
    findByClass(panel, "model-group-create").click();
    await tick();
    assert.deepEqual(alerts, [t("groups.theMemberMustBeAConfigured", { first: "not-configured" })],
      "首个成员非法文案原文");
  }
});

test("#770 AC-4：模型组抽屉不再 import 第三方、也不改后端接口", async () => {
  const src = await readFile(join(WEB_DIR, "js", "model-groups-drawer.js"), "utf8");
  const imports = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(imports.every((p) => p.startsWith("./")), `只允许相对模块导入：${imports.join(", ")}`);
  assert.ok(src.includes("uiPrompt"), "4 处 prompt 收口到 ui-dialog 的 uiPrompt");
});
