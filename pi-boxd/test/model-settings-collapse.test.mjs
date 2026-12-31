// 模型设置页改造（票 #441）：
//  AC-1 左栏改纯提供商列表（不再有模型子行）；
//  AC-2 已启用模型可折叠配置（内置与自建来源统一，默认收起，点条目展开/再点收起）；
//  AC-3 模型目录逐项 ➕ 加入已启用模型（票 #806 后：内置改勾选、自建保留 ➕，见下方 #806 用例）；
//  AC-4 保存 payload 语义不变；AC-5 无死控件/死代码。
// 行为检查沿用仓库既有 seam：从前端源码按函数名切出真实实现 + 最小 DOM 垫片，
// 在 vm 沙箱里跑（环境无浏览器，像素级效果由 verifier 复核）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { loadFrontendSource, sliceFunction, WEB_DIR } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const frontend = await loadFrontendSource();
const settingsJs = await readFile(join(WEB_DIR, "js", "settings.js"), "utf8");
const indexHtml = await readFile(join(WEB_DIR, "index.html"), "utf8");
const css = await readFile(join(WEB_DIR, "style.css"), "utf8");

// ── DOM 垫片 ────────────────────────────────────────────────────────────────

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
    this.dataset = {};
    this.style = {};
    this._attrs = {};
    this._text = "";
    this._classes = new Set();
  }
  get textContent() {
    return this.childNodes.length === 0 ? this._text : this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(value) { this.childNodes = []; this._text = String(value ?? ""); }
  set innerHTML(value) { this.childNodes = []; this._text = String(value ?? ""); }
  get innerHTML() { return this._text; }
  get classList() {
    const self = this;
    return {
      add: (c) => self._classes.add(c),
      remove: (c) => self._classes.delete(c),
      contains: (c) => self._classes.has(c),
      toggle: (c, on) => {
        if (on === undefined) on = !self._classes.has(c);
        if (on) self._classes.add(c); else self._classes.delete(c);
        return on;
      },
    };
  }
  setAttribute(name, value) { this._attrs[name] = String(value); }
  getAttribute(name) { return this._attrs[name] ?? null; }
  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  removeChild(node) {
    const i = this.childNodes.indexOf(node);
    if (i >= 0) this.childNodes.splice(i, 1);
    node.parentNode = null;
    return node;
  }
  // 票 #566：selectField 的 setSelectOptions 用 replaceChildren 整体换选项。
  replaceChildren(...nodes) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = nodes;
    for (const node of nodes) node.parentNode = this;
  }
  /** 支持 "button" / ".cls" / "input, select" 三种写法；不匹配返回 null。 */
  closest(selector) {
    const parts = String(selector).split(",").map((s) => s.trim()).filter(Boolean);
    for (let node = this; node; node = node.parentNode) {
      for (const part of parts) {
        const cls = part.match(/^\.([\w-]+)$/);
        if (cls) {
          if (node.className.split(/\s+/).includes(cls[1])) return node;
          continue;
        }
        if (part.toUpperCase() === node.tagName) return node;
      }
    }
    return null;
  }
  querySelectorAll(className) {
    const out = [];
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (c.className.split(/\s+/).includes(className)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}

function makeDocument() {
  const byId = new Map();
  const document = {
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (text) => {
      const node = new FakeNode("#text");
      node._text = String(text ?? "");
      return node;
    },
    getElementById(id) {
      if (!byId.has(id)) {
        const node = new FakeNode("div");
        node.id = id;
        byId.set(id, node);
      }
      return byId.get(id);
    },
  };
  return document;
}

/** 把被测函数装进 vm 沙箱（真实实现逐字切片 + 少量状态桩）。 */
function setup(state) {
  const source = [
    'const THINKING_LEVEL_BASE = ["off", "minimal", "low", "medium", "high"];',
    'const THINKING_LEVEL_ALL = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];',
    sliceFunction(frontend, "el"),
    sliceFunction(frontend, "sourceById"),
    // 票 #806：当前来源是否内置（fillModelCatalog 的新依赖）。
    sliceFunction(frontend, "currentSourceBuiltin"),
    sliceFunction(frontend, "sourceDisplayName"),
    sliceFunction(frontend, "sourceModelIds"),
    sliceFunction(frontend, "sourceModelDefs"),
    sliceFunction(frontend, "isDefaultSource"),
    sliceFunction(frontend, "isDefaultModel"),
    sliceFunction(frontend, "defaultModelCheck"),
    sliceFunction(frontend, "modelLimitStatsText"),
    sliceFunction(frontend, "modelLimitRow"),
    sliceFunction(frontend, "modelThinkingLevelRow"),
    sliceFunction(frontend, "thinkingLevelOptionText"),
    // 票 #566：思考等级选项构造收敛到 thinkingLevelOptions，下拉改走 selectField。
    sliceFunction(frontend, "thinkingLevelOptions"),
    sliceFunction(frontend, "optionNode"),
    sliceFunction(frontend, "setSelectOptions"),
    sliceFunction(frontend, "selectField"),
    sliceFunction(frontend, "thinkingLevelEditorOptions"),
    sliceFunction(frontend, "modelCapabilityEditor"),
    sliceFunction(frontend, "modelItemHead"),
    sliceFunction(frontend, "toggleModelExpanded"),
    sliceFunction(frontend, "renderSourceModels"),
    sliceFunction(frontend, "renderSourceTree"),
    sliceFunction(frontend, "fillModelCatalog"),
    // 票 #806：目录条目的来源徽标与勾选行（fillModelCatalog 的新依赖）。
    sliceFunction(frontend, "catalogSourceBadge"),
    sliceFunction(frontend, "catalogCheckRow"),
    sliceFunction(frontend, "addModel"),
    // 票 #668：模型条目的不可用红标（本用例无冷却条目，只验空路径）。
    sliceFunction(frontend, "cooldownEntries"),
    sliceFunction(frontend, "isModelUnavailable"),
    sliceFunction(frontend, "cooldownMark"),
  ].join("\n");
  const sandbox = { t,
    document: makeDocument(),
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    uiAlert: async () => {},
    confirm: () => true,
    cfgSettings: {},
    cfgSources: [],
    cfgCatalog: [],
    cfgEnabledModels: [],
    cfgSourceModels: [],
    cfgModelsCatalog: [],
    // 票 #806 AC-8：已勾选但目录中已无此项的模型 id。
    cfgCatalogMissing: [],
    cfgEditingModel: "",
    cfgCurrentSource: "",
    cfgNewSource: null,
    cfgModelLimits: {},
    cfgModelThinkingLevels: {},
    // 票 #668：红标只读运行时快照；默认空账本。
    state: { modelCooldown: [] },
    ...state,
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return sandbox;
}

/** 递归找出带指定 class 的第一个节点。 */
function findByClass(node, className) {
  for (const child of node.childNodes) {
    if (child.className.split(/\s+/).includes(className)) return child;
    const hit = findByClass(child, className);
    if (hit) return hit;
  }
  return null;
}

function allByClass(node, className, out = []) {
  for (const child of node.childNodes) {
    if (child.className.split(/\s+/).includes(className)) out.push(child);
    allByClass(child, className, out);
  }
  return out;
}

const BUILTIN_SOURCE = {
  id: "openai",
  name: "OpenAI",
  builtin: true,
  hasKey: true,
  models: [],
  enabledModels: ["gpt-4o"],
};
const CUSTOM_SOURCE = {
  id: "my-gateway",
  name: "自建网关",
  builtin: false,
  hasKey: false,
  models: [{ id: "m1", name: "", reasoning: true, input: ["text"], contextWindow: 128000, maxTokens: 16384 }],
};

// ── AC-1 ────────────────────────────────────────────────────────────────────

test("AC-1：左栏只渲染提供商行，不渲染模型子行", () => {
  const box = setup({
    cfgSources: [BUILTIN_SOURCE, CUSTOM_SOURCE],
    cfgCurrentSource: "openai",
  });
  box.renderSourceTree();
  const nav = box.document.getElementById("provider-tabs");
  const rows = nav.querySelectorAll("source-row");
  assert.equal(rows.length, 2, "左栏应只有两个提供商行");
  assert.equal(allByClass(nav, "provider-tab").length, 2, "只有提供商按钮");
  assert.equal(nav.textContent.includes("m1"), false, "左栏不应出现模型 id");
  assert.doesNotMatch(settingsJs, /cfgExpanded/, "展开来源的机制应整体废除");
  assert.doesNotMatch(settingsJs, /el\("div", "source-row model"\)/, "不应再渲染模型子行");
});

// ── AC-2 ────────────────────────────────────────────────────────────────────

test("AC-2：内置来源的已启用模型默认收起，点条目展开并发上限/思考等级，再点收起", () => {
  const box = setup({
    cfgSources: [BUILTIN_SOURCE],
    cfgCurrentSource: "openai",
    cfgEnabledModels: ["gpt-4o"],
  });
  box.renderSourceModels();
  const list = box.document.getElementById("source-models-list");
  assert.equal(allByClass(list, "cfg-model-limit-row").length, 0, "收起时不应有并发上限行");
  assert.equal(allByClass(list, "cfg-model-thinking-row").length, 0, "收起时不应有思考等级行");

  const head = findByClass(list, "cfg-model-head");
  assert.ok(head, "应有模型条目头部");
  head.onclick({ target: head });
  assert.equal(allByClass(list, "cfg-model-limit-row").length, 1, "展开后应有并发上限行");
  assert.equal(allByClass(list, "cfg-model-thinking-row").length, 1, "展开后应有思考等级行");

  const head2 = findByClass(list, "cfg-model-head");
  head2.onclick({ target: head2 });
  assert.equal(allByClass(list, "cfg-model-limit-row").length, 0, "再点一次应收起");
  assert.equal(allByClass(list, "cfg-model-thinking-row").length, 0, "再点一次应收起");
});

test("AC-2：自建来源的已启用模型默认收起，点条目展开能力编辑，再点收起", () => {
  const box = setup({
    cfgSources: [CUSTOM_SOURCE],
    cfgCurrentSource: "my-gateway",
    cfgSourceModels: [{ ...CUSTOM_SOURCE.models[0] }],
    cfgEnabledModels: [],
  });
  box.renderSourceModels();
  const list = box.document.getElementById("source-models-list");
  assert.equal(allByClass(list, "cfg-model-detail").length, 0, "收起时不应有能力编辑区");

  const head = findByClass(list, "cfg-model-head");
  head.onclick({ target: head });
  assert.equal(allByClass(list, "cfg-model-detail").length, 1, "展开后应有能力编辑区");

  const head2 = findByClass(list, "cfg-model-head");
  head2.onclick({ target: head2 });
  assert.equal(allByClass(list, "cfg-model-detail").length, 0, "再点一次应收起");
});

test("AC-2：同一时刻只展开一个模型（点另一个条目即切换）", () => {
  const box = setup({
    cfgSources: [BUILTIN_SOURCE],
    cfgCurrentSource: "openai",
    cfgEnabledModels: ["gpt-4o", "gpt-4o-mini"],
  });
  box.renderSourceModels();
  const list = box.document.getElementById("source-models-list");
  const heads = allByClass(list, "cfg-model-head");
  heads[0].onclick({ target: heads[0] });
  assert.equal(allByClass(list, "cfg-model-limit-row").length, 1);
  const heads2 = allByClass(list, "cfg-model-head");
  heads2[1].onclick({ target: heads2[1] });
  assert.equal(allByClass(list, "cfg-model-limit-row").length, 1, "只应有一个模型处于展开态");
});

test("AC-2：条目里的勾选/移除按钮不触发展开", () => {
  const box = setup({
    cfgSources: [BUILTIN_SOURCE],
    cfgCurrentSource: "openai",
    cfgEnabledModels: ["gpt-4o"],
  });
  box.renderSourceModels();
  const list = box.document.getElementById("source-models-list");
  const head = findByClass(list, "cfg-model-head");
  const rm = findByClass(head, "cfg-chip-remove");
  assert.ok(rm, "条目应有移除按钮");
  rm.onclick({ target: rm });
  assert.equal(allByClass(list, "cfg-model-limit-row").length, 0, "点移除不应展开配置区");
});

// ── AC-3 ────────────────────────────────────────────────────────────────────

test("票 #806 AC-2：内置目录条目全部可勾选，勾选加入已启用模型、取消勾选移除", () => {
  const box = setup({
    cfgSources: [BUILTIN_SOURCE],
    cfgCurrentSource: "openai",
    cfgEnabledModels: ["gpt-4o"],
    cfgModelsCatalog: [
      { id: "gpt-4o", source: "online" },
      { id: "gpt-4o-mini", source: "builtin" },
    ],
  });
  box.fillModelCatalog();
  const catalog = box.document.getElementById("cfg-model-catalog-list");
  const items = allByClass(catalog, "cfg-model-catalog-item");
  assert.equal(items.length, 2, "目录条目全部列出（勾选态由 checkbox 表达，不再过滤已启用项）");
  const checks = allByClass(catalog, "cfg-model-catalog-check");
  assert.equal(checks.length, 2, "每个条目一个勾选框");
  assert.equal(checks[0].checked, true, "已启用模型呈现勾选态");
  assert.equal(checks[1].checked, false, "未启用模型呈现未勾选态");
  checks[1].checked = true;
  checks[1].onchange();
  assert.deepEqual([...box.cfgEnabledModels], ["gpt-4o", "gpt-4o-mini"], "勾选加入已启用模型");
  checks[0].checked = false;
  checks[0].onchange();
  assert.deepEqual([...box.cfgEnabledModels], ["gpt-4o-mini"], "取消勾选移除已启用模型");
});

test("票 #806 AC-4：内置目录条目标注来源（在线目录 / SDK 内建目录）", () => {
  const box = setup({
    cfgSources: [BUILTIN_SOURCE],
    cfgCurrentSource: "openai",
    cfgModelsCatalog: [
      { id: "gpt-4o", source: "online" },
      { id: "gpt-4o-mini", source: "builtin" },
    ],
  });
  box.fillModelCatalog();
  const catalog = box.document.getElementById("cfg-model-catalog-list");
  const badges = allByClass(catalog, "cfg-catalog-source").map((b) => b.textContent);
  assert.deepEqual(badges, [t("models.catalogSourceOnline"), t("models.catalogSourceBuiltin")]);
});

test("票 #806 AC-8：已勾选但目录中已无此项的模型保留勾选并被标记，取消勾选一并清除标记", () => {
  const box = setup({
    cfgSources: [BUILTIN_SOURCE],
    cfgCurrentSource: "openai",
    cfgEnabledModels: ["gpt-4o", "old-model"],
    cfgModelsCatalog: [{ id: "gpt-4o", source: "online" }],
    cfgCatalogMissing: ["old-model"],
  });
  box.fillModelCatalog();
  const catalog = box.document.getElementById("cfg-model-catalog-list");
  const marks = allByClass(catalog, "cfg-catalog-missing");
  assert.equal(marks.length, 1, "应有一个「目录中已无此项」标记");
  assert.equal(marks[0].textContent, t("models.noLongerInCatalog"));
  assert.ok(marks[0].title, "标记应带字典文案的悬停说明");
  const checks = allByClass(catalog, "cfg-model-catalog-check");
  assert.equal(checks[1].checked, true, "已勾选但目录缺失的模型保留勾选态");
  checks[1].checked = false;
  checks[1].onchange();
  assert.deepEqual([...box.cfgEnabledModels], ["gpt-4o"], "用户主动取消才移除勾选");
  assert.deepEqual([...box.cfgCatalogMissing], [], "取消勾选后标记一并清除");
});

test("票 #806 AC-3：自建目录候选带 ➕，添加即进入手填式编辑且不自动成为已定义模型", () => {
  const box = setup({
    cfgSources: [CUSTOM_SOURCE],
    cfgCurrentSource: "my-gateway",
    cfgSourceModels: [{ ...CUSTOM_SOURCE.models[0] }],
    cfgModelsCatalog: [
      { id: "m1", source: "saved" },
      { id: "m2", source: "online" },
    ],
  });
  box.fillModelCatalog();
  const catalog = box.document.getElementById("cfg-model-catalog-list");
  const items = allByClass(catalog, "cfg-model-catalog-item");
  assert.equal(items.length, 2, "候选与已定义条目都列出（各自带来源徽标）");
  assert.equal(allByClass(items[0], "cfg-model-catalog-add").length, 0, "已定义条目不再提供 ➕");
  assert.equal(allByClass(catalog, "cfg-catalog-source")[0].textContent, t("models.catalogSourceManual"), "已定义条目标注模型定义来源");
  assert.equal(allByClass(catalog, "cfg-catalog-source")[1].textContent, t("models.catalogSourceOnline"), "在线条目标注在线目录来源");
  const add = allByClass(items[1], "cfg-model-catalog-add")[0];
  assert.ok(add, "在线候选应有 ➕ 按钮");
  add.onclick();
  assert.equal(box.cfgSourceModels.length, 2, "点 ➕ 后加入表单草稿");
  assert.equal(box.cfgEditingModel, "m2", "添加候选后直接进入手填式编辑（展开能力编辑）");
});

test("AC-3：旧的 select / 添加选中项控件已删除（不留死控件）", () => {
  assert.doesNotMatch(indexHtml, /cfg-model-select/, "index.html 不应再有模型下拉");
  assert.doesNotMatch(indexHtml, /cfg-model-pick/, "index.html 不应再有「添加选中项」按钮");
  assert.doesNotMatch(settingsJs, /getElementById\("cfg-model-select"\)/, "settings.js 不应再取模型下拉");
  assert.doesNotMatch(settingsJs, /getElementById\("cfg-model-pick"\)/, "settings.js 不应再取「添加选中项」按钮");
  assert.doesNotMatch(css, /\.cfg-models-catalog select/, "CSS 不应再有模型下拉样式");
  assert.doesNotMatch(css, /cfg-chips-wrap/, "旧 chips 容器样式应清理");
});

// ── AC-4 ────────────────────────────────────────────────────────────────────

test("AC-4：保存 payload 仍收集 models / enabledModels / modelLimits / modelThinkingLevels", () => {
  const payload = sliceFunction(settingsJs, "sourceFormPayload");
  assert.match(payload, /payload\.models = cfgSourceModels\.map/, "自建来源仍提交模型定义");
  assert.match(payload, /payload\.enabledModels = cfgEnabledModels/, "仍提交已启用模型");
  assert.match(payload, /payload\.modelLimits = collected\.limits/, "仍提交并发上限");
  assert.match(payload, /payload\.modelThinkingLevels = thinkingLevels/, "仍提交思考等级");
  assert.match(payload, /payload\.setDefault = false/, "默认模型仍由条目勾选设置");
});
