// 票 #171（父 spec #170）：处理过程框滚动区自持高度上限，步骤展开不越界。
//
// 覆盖面（AC-1..AC-7 的结构与行为层）：
// - CSS 静态断言：高度上限与 overflow-y 落在滚动容器（.agent-process-list）自身，
//   上限集中在一个 CSS 变量里；.agent-process[open] 不再靠 flex 压扁子项限高；
//   .agent-step-content 不再自带 max-height / overflow 内滚（无嵌套滚动条）。
// - 行为层（真实函数 + 最小 DOM 垫片）：展开步骤只滚列表自身（不带动外层页面）、
//   程序滚动不关掉「跟随最新步骤」；用户手动上翻后不再被拽回底部、翻回底部恢复跟随。
//
// 沿用既有 seam：从 web/app.js 源文件按函数名切出真实实现（逐字）+ 最小 DOM 垫片。
// 环境无浏览器，像素级效果需人工复核（AC-10 已写明）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const _srcDir = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(dirname(_srcDir), "web");
const source = await loadFrontendSource();
const css = await readFile(join(WEB_DIR, "style.css"), "utf8");

/** 从 app.js 源文件里按 `function <name>(` 切出顶层函数的完整源码（花括号配平）。 */
function sliceFunction(name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  let i = anchor + "function".length;
  let parens = 0;
  for (; i < source.length; i += 1) {
    if (source[i] === "(") parens += 1;
    else if (source[i] === ")") {
      parens -= 1;
      if (parens === 0) break;
    }
  }
  const bodyStart = source.indexOf("{", i);
  assert.ok(bodyStart > 0, `函数 ${name} 没有函数体`);
  let depth = 0;
  for (let j = bodyStart; j < source.length; j += 1) {
    if (source[j] === "{") depth += 1;
    else if (source[j] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(anchor, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完（花括号不配平）`);
}

/** 从源文件里切一个顶层 `const NAME = ...;` 声明（行尾可能带注释）。 */
function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `web/app.js 里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

// ── 最小 DOM 垫片 ────────────────────────────────────────────────────
// 与 conversation-shard-render.test.mjs 同一思路，另加 getBoundingClientRect
// （测试里按「内容坐标 - scrollTop」手工布置每个元素的可视矩形）。
function createFakeDom() {
  class FakeNode {
    constructor(kind) {
      this.kind = kind; // "element" | "text" | "fragment"
      this.childNodes = [];
      this.parentNode = null;
      this._listeners = new Map();
      this.dataset = {};
      this.className = "";
      this._text = "";
      this.scrollTop = 0;
      this.clientHeight = 100;
      this.scrollHeight = 0;
    }
    get firstChild() { return this.childNodes[0] ?? null; }
    get textContent() {
      if (this.kind === "text") return this._text;
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(value) {
      if (this.kind === "text") { this._text = String(value ?? ""); return; }
      this.childNodes = [];
      const text = String(value ?? "");
      if (text) this.appendChild(document.createTextNode(text));
    }
    appendChild(node) {
      if (node.kind === "fragment") {
        for (const c of [...node.childNodes]) this.appendChild(c);
        return node;
      }
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.push(node);
      return node;
    }
    removeChild(node) {
      const i = this.childNodes.indexOf(node);
      if (i >= 0) { this.childNodes.splice(i, 1); node.parentNode = null; }
      return node;
    }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    dispatch(type) { for (const fn of [...(this._listeners.get(type) ?? [])]) fn({ type, target: this }); }
    cloneNode(deep = false) {
      const copy = new FakeNode(this.kind);
      copy.className = this.className;
      copy.dataset = { ...this.dataset };
      copy._text = this._text;
      if (deep) for (const c of this.childNodes) copy.appendChild(c.cloneNode(true));
      return copy;
    }
    /** 可视矩形：由测试布置（内容坐标由测试给出，这里不做布局计算）。 */
    getBoundingClientRect() { return this._rect ?? { top: 0, bottom: 0, height: 0 }; }
    querySelectorAll(selector) {
      const want = String(selector).trim();
      const match = (node) => {
        if (node.kind !== "element") return false;
        if (want.startsWith(".")) return String(node.className).split(/\s+/).includes(want.slice(1));
        return String(node.tagName ?? "").toLowerCase() === want.toLowerCase();
      };
      const out = [];
      const walk = (node) => {
        for (const c of node.childNodes) { if (match(c)) out.push(c); walk(c); }
      };
      walk(this);
      return out;
    }
  }

  const document = {
    createElement(tag) {
      const node = new FakeNode("element");
      node.tagName = String(tag).toUpperCase();
      return node;
    },
    createTextNode(text) {
      const node = new FakeNode("text");
      node._text = String(text ?? "");
      return node;
    },
    createDocumentFragment() { return new FakeNode("fragment"); },
  };
  return { document, FakeNode };
}

// ── 用真实渲染函数搭最小运行时 ──────────────────────────────────────
const SLICED_CONSTS = ["MARKDOWN_CACHE_MAX_ENTRIES", "MARKDOWN_CACHE_MAX_CHARS", "PROCESS_STICK_SLACK", "TOOL_DURATION_MIN_MS", "PROCESS_OPEN_MEMORY_MAX", "processOpenMemory"];
const SLICED_FUNCTIONS = [
  "el",
  "messageText",
  "messageRoleLabel",
  "isFinalAssistant",
  "assistantText",
  "formatMessageTime",
  "appendInlineMarkdown",
  "buildMarkdownBlock",
  "markdownBlock",
  "processListStuck",
  "stickProcessList",
  "revealStepInList",
  "timestampMs",
  "turnElapsedMs",
  "formatTurnDuration",
  "formatToolDuration",
  "countProcessToolCalls",
  "renderConversationTurn",
  "rememberProcessOpen",
  "readProcessOpen",
  "markRestoringToggle",
  "consumeRestoringToggle",
  "processFrameKey",
  "processStepKey",
  "syncProcessFollowButton",
];

function makeRuntime() {
  const { document } = createFakeDom();
  const runtime = new Function(
    "document",
    `
    const markdownCache = new Map();
    ${SLICED_CONSTS.map(sliceConst).join("\n")}
    ${SLICED_FUNCTIONS.map(sliceFunction).join("\n")}
    return { renderConversationTurn, stickProcessList, revealStepInList, processListStuck };
    `,
  )(document);
  return { ...runtime, document };
}

// ── 数据构造 ────────────────────────────────────────────────────────
/** 运行中的一轮（无最终回复）：N 个工具调用步骤。 */
function makeRunningTurn(stepCount) {
  const items = [];
  for (let i = 0; i < stepCount; i += 1) {
    items.push({
      entry: { id: String(i), conversationId: "7", kind: "pi.assistant", data: null },
      msg: { role: "assistant", content: [{ type: "toolCall", name: `tool${i}`, arguments: {} }], stopReason: "toolUse" },
    });
  }
  return {
    conversationId: "7",
    users: [{ role: "user", content: [{ type: "text", text: "跑一下" }] }],
    items,
  };
}

/** 渲染运行中的一轮并取出处理过程框 / 列表 / 步骤。 */
function renderRunning(rt, stepCount = 5) {
  const wrapper = rt.document.createElement("div");
  wrapper.appendChild(rt.renderConversationTurn(makeRunningTurn(stepCount)));
  const process = wrapper.querySelectorAll(".agent-process")[0];
  const list = wrapper.querySelectorAll(".agent-process-list")[0];
  const steps = wrapper.querySelectorAll(".agent-step");
  assert.ok(process && list && steps.length === stepCount, "应渲染出处理过程框、列表与全部步骤");
  return { wrapper, process, list, steps };
}

/** 按「内容坐标」布置列表与步骤的可视矩形：内容高 1200，每步占 240。 */
function layoutList(list, steps, { scrollTop = 0 } = {}) {
  const LIST_TOP = 100;
  const VIEW = 300;
  const CONTENT = 1200;
  list.scrollTop = scrollTop;
  list.clientHeight = VIEW;
  list.scrollHeight = CONTENT;
  list._rect = { top: LIST_TOP, bottom: LIST_TOP + VIEW };
  steps.forEach((step, i) => {
    const top = LIST_TOP + i * 240 - scrollTop;
    step._rect = { top, bottom: top + 200 };
  });
  return { LIST_TOP, VIEW, CONTENT };
}

// ── AC-1 / AC-4 / AC-7：CSS 静态断言 ────────────────────────────────

test("AC-1：高度上限与 overflow-y 落在滚动容器 .agent-process-list 自身，上限集中在一个 CSS 变量", () => {
  // 上限集中在 :root 变量里，量级沿用 min(60vh, 560px)。
  const rootMatch = css.match(/:root\s*\{[^}]*\}/);
  assert.ok(rootMatch, "应有 :root 变量定义");
  assert.match(rootMatch[0], /--agent-process-list-max-height:\s*min\(60vh,\s*560px\);/);

  // 滚动容器自身声明上限与内滚。
  const listRule = css.match(/(^|\n)\.agent-process-list\s*\{[^}]*\}/);
  assert.ok(listRule, "应有 .agent-process-list 规则");
  assert.match(listRule[0], /max-height:\s*var\(--agent-process-list-max-height\);/);
  assert.match(listRule[0], /overflow-y:\s*auto;/);
  // 滚到列表边界不带着外层页面滚（AC-6 既有行为不回退）。
  assert.match(listRule[0], /overscroll-behavior:\s*contain;/);
});

test("AC-1：处理过程框 <details> 不再靠 flex 布局压扁子项来限制高度", () => {
  // 不再有 .agent-process[open] 的 flex/max-height 限高规则。
  for (const m of css.matchAll(/\.agent-process\[open\][^{}]*\{[^}]*\}/g)) {
    assert.doesNotMatch(m[0], /display:\s*flex/, `[open] 规则不应再有 flex：${m[0]}`);
    assert.doesNotMatch(m[0], /max-height/, `[open] 规则不应再承担限高：${m[0]}`);
  }
  // 也不应残留旧的「flex 子项」声明。
  assert.doesNotMatch(css, /\.agent-process\[open\]\s*>\s*\.agent-process-list\s*\{[^}]*flex/);
});

test("AC-4：步骤内容不再自带内滚（无 max-height / overflow），不会出现嵌套滚动条", () => {
  const rule = css.match(/\.agent-step-content\s*\{[^}]*\}/);
  assert.ok(rule, "应有 .agent-step-content 规则");
  assert.doesNotMatch(rule[0], /max-height/, `步骤内容不应再有 max-height：${rule[0]}`);
  assert.doesNotMatch(rule[0], /overflow/, `步骤内容不应再有 overflow 内滚：${rule[0]}`);
});

test("AC-7：窄屏与宽屏同一套规则——媒体查询不覆盖列表的限高/内滚", () => {
  // 窄屏媒体块里对 .agent-process-list / .agent-process[open] 不应有限高或滚动覆盖。
  for (const m of css.matchAll(/@media[^{]*\{(?:[^{}]|\{[^}]*\})*\}\s*\}/g)) {
    const block = m[0];
    assert.doesNotMatch(block, /\.agent-process-list[^{}]*\{[^}]*(max-height|overflow)/);
    assert.doesNotMatch(block, /\.agent-process\[open\][^{}]*\{[^}]*(max-height|display:\s*flex)/);
  }
});

// ── AC-5 / AC-6：行为层（真实函数 + 垫片） ──────────────────────────

test("渲染基线：运行中的一轮默认展开且列表贴底（stick=1）", () => {
  const rt = makeRuntime();
  const { process, list, steps } = renderRunning(rt, 5);
  assert.equal(process.open, true, "运行中默认展开处理过程框");
  assert.equal(list.dataset.stick, "1", "默认跟随最新步骤");
  assert.equal(steps.length, 5);
});

test("AC-3/AC-5：展开底部外的步骤 → 只滚列表自身把它送进可视区，外层不滚", () => {
  const rt = makeRuntime();
  const { wrapper, list, steps } = renderRunning(rt, 5);
  layoutList(list, steps, { scrollTop: 0 });
  wrapper.scrollTop = 0; // 外层「页面」的滚动位置基线

  // 用户点开第 5 步（内容坐标 960..1160，远在可视区 100..400 之下）。
  layoutList(list, steps, { scrollTop: 0 });
  const last = steps[4];
  last.open = true;
  last.dispatch("toggle");

  // 列表滚到该步骤贴底可见：scrollTop 增加 (step.bottom - list.bottom)。
  assert.equal(list.scrollTop, 860, "应把展开的步骤滚进列表可视区");
  // 只滚列表自身：外层页面不被带动。
  assert.equal(wrapper.scrollTop, 0, "展开步骤不应带动外层会话正文滚动");
  // 程序滚动不关掉跟随模式：标记先立着，等 scroll 事件来消费。
  assert.equal(list.dataset.stickScroll, "1", "程序滚动应带上标记等 scroll 事件消费");
  list.dispatch("scroll"); // 浏览器在程序滚动后派发 scroll 事件
  assert.equal(list.dataset.stickScroll, undefined, "程序滚动后标记应被 scroll 事件消费");
  assert.equal(list.dataset.stick, "1", "展开步骤的程序滚动不应关掉「跟随最新步骤」");
});

test("AC-5 边界：滚程不够、实际没动 → 不留下吞事件的标记", () => {
  const rt = makeRuntime();
  const { list, steps } = renderRunning(rt, 5);
  layoutList(list, steps, { scrollTop: 900 }); // 已在底部（1200-300）
  const last = steps[4];
  last._rect = { top: 960 - 900 + 100, bottom: 960 - 900 + 100 + 200 }; // 内容坐标折算后仍在下方
  last.open = true;
  last.dispatch("toggle");
  assert.equal(list.scrollTop, 900, "到底了就不再动");
  assert.equal(list.dataset.stickScroll, undefined, "没产生滚动就不应留下标记");
  // 后续用户上翻仍能正常关掉跟随。
  list.scrollTop = 50;
  list.dispatch("scroll");
  assert.equal(list.dataset.stick, "0");
});

test("AC-6 不回退：用户手动上翻后不被拽回底部；翻回底部恢复跟随", () => {
  const rt = makeRuntime();
  const { list } = renderRunning(rt, 5);
  layoutList(list, new Array(0), {});
  list.clientHeight = 300;
  list.scrollHeight = 1200;

  // 运行中的自动贴底仍生效。
  list.scrollTop = 0;
  rt.stickProcessList(list);
  assert.equal(list.scrollTop, 1200, "跟随模式下列表贴底");

  // 用户手动上翻 → 关掉跟随，之后的贴底不再拽他回去。
  list.scrollTop = 50;
  list.dispatch("scroll");
  assert.equal(list.dataset.stick, "0", "手动上翻应关掉跟随");
  rt.stickProcessList(list);
  assert.equal(list.scrollTop, 50, "关掉跟随后不再被拽回底部");

  // 翻回底部 → 恢复跟随。
  list.scrollTop = 900;
  list.dispatch("scroll");
  assert.equal(list.dataset.stick, "1", "翻回底部应恢复跟随");
  rt.stickProcessList(list);
  assert.equal(list.scrollTop, 1200);
});