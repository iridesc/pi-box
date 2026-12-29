// 项目/会话栏收起为竖窄条（#144 / spec #142）守卫：
// 上半部分是静态检查（实现点存在、走 #143 变量收口、源序在模式块之后）；
// 下半部分沿用既有 seam：从 web/app.js 按函数名切出真实实现（逐字）+ 最小 DOM 垫片，
// 验证收起/展开/持久化/移动端不渲染的行为。环境无浏览器，像素级效果由 tester 复核。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadFrontendSource } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const WEB_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), "web");
const appJs = await loadFrontendSource();
const styleCss = (await readFile(join(WEB_DIR, "style.css"), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
const indexHtml = await readFile(join(WEB_DIR, "index.html"), "utf8");

// ── 静态检查 ────────────────────────────────────────────────────────────────

test("AC-1：项目/会话两栏 panel-head 各挂一个 ‹ 折叠按钮，title 为「收起项目栏」「收起会话栏」", () => {
  assert.match(appJs, /el\("button",\s*"panel-collapse-btn",\s*"‹"\)/, "折叠按钮须由 JS 动态创建、文字为 ‹");
  assert.match(appJs, /title = t\("layout\.collapseName", \{ name: t\(nameKey\) \}\)/, "按钮 title 须为「收起<栏名>」（票 #733 走 i18n key）");
  assert.match(appJs, /COLLAPSE_PANELS = \[\s*\{ id: "tree", nameKey: "layout\.projectsColumn" \},\s*\{ id: "sessions", nameKey: "layout\.conversationsColumn" \},?\s*\]/,
    "两栏 id 与栏名 key 须齐全（票 #733 走 i18n key）");
  const treeBlock = indexHtml.slice(indexHtml.indexOf('id="panel-tree"'), indexHtml.indexOf('id="panel-sessions"'));
  const sessionsBlock = indexHtml.slice(indexHtml.indexOf('id="panel-sessions"'), indexHtml.indexOf('id="panel-view"'));
  assert.match(treeBlock, /panel-head-actions/, "项目栏 panel-head 须有 actions 容器");
  assert.match(sessionsBlock, /panel-head-actions/, "会话栏 panel-head 须有 actions 容器");
});

test("AC-2：竖窄条可点击展开还原，折叠按钮在收起状态仍为 ‹", () => {
  assert.match(appJs, /panel-collapse-strip/, "应存在竖窄条元素");
  assert.match(appJs, /strip\.addEventListener\("click", \(\) => setPanelCollapsed\(id, false\)\)/,
    "点竖窄条须以 false 展开还原");
  assert.doesNotMatch(appJs, /panel-collapse-btn[^;]*"›"/, "折叠按钮不应被改写为 ›");
});

test("AC-5：收起状态写入带版本号 key 的 localStorage，且读写有容错", () => {
  assert.match(appJs, /COLLAPSED_PANELS_STORAGE_KEY = "pi-box\.collapsed-panels\.v1"/, "key 须带 .v1 版本号");
  assert.match(appJs, /localStorage\.getItem\(COLLAPSED_PANELS_STORAGE_KEY/, "须从 localStorage 读取");
  assert.match(appJs, /localStorage\.setItem\(COLLAPSED_PANELS_STORAGE_KEY/, "须写入 localStorage");
  const block = appJs.slice(appJs.indexOf("function loadCollapsedPanels"), appJs.indexOf("function isCollapseMobile"));
  assert.match(block, /try \{[\s\S]*\} catch/, "读取须有 try/catch 容错");
});

test("AC-6：≤760px 移动端不渲染折叠按钮/竖窄条，且断点变化时重渲染", () => {
  assert.match(appJs, /COLLAPSE_MOBILE_MEDIA = "\(max-width: 760px\)"/, "移动端断点须与 CSS 760px 一致");
  const block = appJs.slice(appJs.indexOf("function renderCollapseControls"), appJs.indexOf("function initPanelCollapse"));
  assert.match(block, /if \(mobile\) \{\s*button\?\.remove\(\);\s*strip\?\.remove\(\);\s*continue;/,
    "移动端分支须移除按钮与竖窄条（不渲染）");
  assert.match(appJs, /mq\.addEventListener\("change", onChange\)/, "须监听断点变化重渲染");
  assert.match(appJs, /document\.body\.classList\.toggle\(`\$\{id\}-collapsed`, !mobile && collapsedPanels\[id\]\)/,
    "移动端须强制清除收起 class");
});

test("AC-3/AC-4：收起只覆盖第 1/2 槽变量，规则位于 mode-files/mode-reports 之后（三模式生效）", () => {
  assert.match(styleCss, /:root \{\s*--col-collapse-width:\s*44px;\s*\}/, "收起宽度须以变量定义");
  assert.match(styleCss, /body\.tree-collapsed main \{\s*--col-tree:\s*var\(--col-collapse-width\);\s*\}/);
  assert.match(styleCss, /body\.sessions-collapsed main \{\s*--col-sessions:\s*var\(--col-collapse-width\);\s*\}/);
  const filesIdx = styleCss.indexOf("body.mode-files main");
  const reportsIdx = styleCss.indexOf("body.mode-reports main");
  const treeIdx = styleCss.indexOf("body.tree-collapsed main");
  const sessionsIdx = styleCss.indexOf("body.sessions-collapsed main");
  assert.ok(filesIdx > 0 && reportsIdx > 0 && treeIdx > 0 && sessionsIdx > 0, "四个规则块都应存在");
  // 同优先级下靠源序取胜：收起规则必须在两个模式块之后，否则模式内栏宽会把收起顶掉
  assert.ok(treeIdx > filesIdx && treeIdx > reportsIdx, "收起规则须位于 mode-files/mode-reports 块之后");
  assert.ok(sessionsIdx > filesIdx && sessionsIdx > reportsIdx);
  const collapseSection = styleCss.slice(styleCss.indexOf("--col-collapse-width: 44px"));
  assert.doesNotMatch(collapseSection, /--col-view:/, "收起不得覆盖 --col-view（对话栏靠 1fr 自动吃宽）");
  assert.doesNotMatch(collapseSection, /--col-tasks:/, "收起不得覆盖 --col-tasks（任务图栏宽不变）");
  assert.doesNotMatch(collapseSection, /grid-template-columns:/, "收起段不得直接声明列模板");
});

// ── 行为检查：按函数名切真实实现 + 最小 DOM 垫片 ───────────────────────────

function sliceFunction(name) {
  const anchor = appJs.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  let i = anchor + "function".length;
  let parens = 0;
  for (; i < appJs.length; i += 1) {
    if (appJs[i] === "(") parens += 1;
    else if (appJs[i] === ")") {
      parens -= 1;
      if (parens === 0) break;
    }
  }
  const bodyStart = appJs.indexOf("{", i);
  let depth = 0;
  for (let j = bodyStart; j < appJs.length; j += 1) {
    if (appJs[j] === "{") depth += 1;
    else if (appJs[j] === "}") {
      depth -= 1;
      if (depth === 0) return appJs.slice(anchor, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完`);
}

function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(appJs);
  assert.ok(match, `web/app.js 里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

/** 切一个跨行的 `const NAME = [ ... ];` 数组声明（方括号配平）。 */
function sliceArrayConst(name) {
  const anchor = appJs.indexOf(`const ${name} = [`);
  assert.ok(anchor >= 0, `web/app.js 里找不到常量 ${name}`);
  let depth = 0;
  for (let i = anchor; i < appJs.length; i += 1) {
    if (appJs[i] === "[") depth += 1;
    else if (appJs[i] === "]") {
      depth -= 1;
      if (depth === 0) return appJs.slice(anchor, appJs.indexOf(";", i) + 1);
    }
  }
  throw new Error(`常量 ${name} 的方括号没配平`);
}

const collapseSource = [
  sliceConst("COLLAPSED_PANELS_STORAGE_KEY"),
  sliceArrayConst("COLLAPSE_PANELS"),
  sliceConst("COLLAPSE_MOBILE_MEDIA"),
  sliceFunction("loadCollapsedPanels"),
  sliceFunction("saveCollapsedPanels"),
  sliceFunction("isCollapseMobile"),
  sliceFunction("collapseButtonFor"),
  sliceFunction("collapseStripFor"),
  sliceFunction("applyCollapsedPanels"),
  sliceFunction("setPanelCollapsed"),
  sliceFunction("syncCollapseStripLabels"),
  sliceFunction("renderCollapseControls"),
  sliceFunction("el"),
].join("\n");

/** 组装被测环境：最小 DOM 垫片 + 可控 matchMedia / localStorage。 */
function setupCollapseEnv({ mobile = false, initialStorage = null } = {}) {
  class FakeNode {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.childNodes = [];
      this.parentNode = null;
      this.className = "";
      this.id = "";
      this.title = "";
      this.type = "";
      this.dataset = {};
      this._attrs = {};
      this._text = "";
      this._listeners = {};
      this._classes = new Set();
    }
    get textContent() {
      if (this.childNodes.length === 0) return this._text;
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(value) {
      this.childNodes = [];
      this._text = String(value ?? "");
    }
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
    remove() { this.parentNode?.removeChild(this); }
    addEventListener(type, fn) { (this._listeners[type] ??= []).push(fn); }
    dispatch(type) { for (const fn of [...(this._listeners[type] ?? [])]) fn({ type, target: this }); }
    /** 支持 "#id .class tag"（逐级后代）与 ".class[attr=\"v\"]" 两种选择器。 */
    querySelector(selector) {
      const parts = selector.trim().split(/\s+/);
      const head = parts[0];
      let start;
      if (head.startsWith("#")) {
        const id = head.slice(1);
        assert.ok(this.id === id || descendants(this).some((n) => n.id === id),
          `垫片里找不到 #${id}`);
        start = this.id === id ? this : descendants(this).find((n) => n.id === id);
      } else {
        start = this;
      }
      let current = [start];
      const rest = head.startsWith("#") ? parts.slice(1) : parts;
      for (const part of rest) {
        const next = [];
        for (const node of current) {
          for (const d of descendants(node)) if (matchesSimple(d, part)) next.push(d);
        }
        current = next;
      }
      return current[0] ?? null;
    }
  }
  function descendants(node) {
    const out = [];
    const walk = (n) => { for (const c of n.childNodes) { out.push(c); walk(c); } };
    walk(node);
    return out;
  }
  function matchesSimple(node, part) {
    const m = part.match(/^([a-z0-9]+)?((?:\.[\w-]+)*)((?:\[[\w-]+="[^"]*"\])*)$/i);
    if (!m) throw new Error(`垫片不支持的选择器：${part}`);
    const [, tag, classes, attrs] = m;
    if (tag && node.tagName !== tag.toUpperCase()) return false;
    for (const c of classes.split(".").filter(Boolean)) {
      if (!node.className.split(/\s+/).includes(c)) return false;
    }
    for (const [, key, value] of attrs.matchAll(/\[([\w-]+)="([^"]*)"\]/g)) {
      const actual = key.startsWith("data-")
        ? Object.entries(node.dataset).find(([k]) => `data-${k.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}` === key)?.[1]
        : node.getAttribute(key);
      if (String(actual) !== value) return false;
    }
    return true;
  }

  const document = new FakeNode("body");
  document.body = document;
  document.createElement = (tag) => new FakeNode(tag);
  document.createTextNode = (text) => {
    const n = new FakeNode("#text");
    n.textContent = text;
    return n;
  };
  // 面板结构：panel-tree / panel-sessions 各带 panel-head（h2 + actions）与 .scroll
  for (const [id, title] of [["panel-tree", "项目"], ["panel-sessions", "会话"]]) {
    const section = document.createElement("section");
    section.id = id;
    const head = document.createElement("div");
    head.className = "panel-head";
    const h2 = document.createElement("h2");
    h2.textContent = title;
    const actions = document.createElement("div");
    actions.className = "panel-head-actions";
    head.appendChild(h2);
    head.appendChild(actions);
    const scroll = document.createElement("div");
    scroll.className = "scroll";
    section.appendChild(head);
    section.appendChild(scroll);
    document.appendChild(section);
  }
  document.getElementById = (id) => descendants(document).find((n) => n.id === id) ?? null;

  const storage = new Map();
  if (initialStorage) storage.set("pi-box.collapsed-panels.v1", initialStorage);
  const localStorage = {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v)),
  };
  const window = { matchMedia: () => ({ matches: mobile }) };

  const factory = new Function(
    "document", "window", "localStorage",
    `${collapseSource}\nlet collapsedPanels = loadCollapsedPanels();\n`
    + "return { renderCollapseControls, applyCollapsedPanels, setPanelCollapsed, get collapsedPanels() { return collapsedPanels; } };",
  );
  const api = factory(document, window, localStorage);
  return { api, document, storage };
}

test("AC-1/AC-2（行为）：桌面端渲染按钮（title/文字），点按钮收起，点竖窄条展开还原", () => {
  const { api, document } = setupCollapseEnv();
  api.renderCollapseControls();
  api.applyCollapsedPanels();

  const treeBtn = document.querySelector('.panel-collapse-btn[data-collapse-target="tree"]');
  const sessionsBtn = document.querySelector('.panel-collapse-btn[data-collapse-target="sessions"]');
  assert.ok(treeBtn && sessionsBtn, "两栏都应渲染折叠按钮");
  assert.equal(treeBtn.title, "收起项目栏");
  assert.equal(sessionsBtn.title, "收起会话栏");
  assert.equal(treeBtn.textContent, "‹");
  assert.ok(!document.body.classList.contains("tree-collapsed"));

  treeBtn.dispatch("click");
  assert.ok(document.body.classList.contains("tree-collapsed"), "点按钮后应带 tree-collapsed class");

  const strip = document.querySelector('.panel-collapse-strip[data-collapse-target="tree"]');
  assert.ok(strip, "应渲染竖窄条");
  strip.dispatch("click");
  assert.ok(!document.body.classList.contains("tree-collapsed"), "点竖窄条后应展开还原");
});

test("AC-5（行为）：收起状态写入 localStorage 并可在加载时恢复", () => {
  const first = setupCollapseEnv();
  first.api.renderCollapseControls();
  first.api.setPanelCollapsed("sessions", true);
  const saved = JSON.parse(first.storage.get("pi-box.collapsed-panels.v1"));
  assert.deepEqual(saved, { tree: false, sessions: true });

  // 模拟刷新：用同一份 storage 重新组装环境
  const restored = setupCollapseEnv({ initialStorage: first.storage.get("pi-box.collapsed-panels.v1") });
  restored.api.applyCollapsedPanels();
  assert.ok(restored.document.body.classList.contains("sessions-collapsed"), "刷新后应恢复收起状态");
  assert.ok(!restored.document.body.classList.contains("tree-collapsed"));
});

test("AC-6（行为）：移动端不渲染折叠控件，且已保存的收起状态不生效", () => {
  const { api, document } = setupCollapseEnv({
    mobile: true,
    initialStorage: JSON.stringify({ tree: true, sessions: true }),
  });
  api.renderCollapseControls();
  api.applyCollapsedPanels();
  assert.equal(document.querySelector(".panel-collapse-btn"), null, "移动端不应渲染折叠按钮");
  assert.equal(document.querySelector(".panel-collapse-strip"), null, "移动端不应渲染竖窄条");
  assert.ok(!document.body.classList.contains("tree-collapsed"), "移动端不应带收起 class");
  assert.ok(!document.body.classList.contains("sessions-collapsed"));
});