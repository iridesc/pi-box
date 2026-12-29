// 票 #271（父 spec #270）：处理过程框步骤不再被 flex 压成细条，折叠态保留一行标题。
//
// 根因（对照 docs/adr/0018）：#171 把 max-height 与 overflow-y: auto 下移到
// .agent-process-list 自身，但列表仍是 flex 列容器，而 .agent-step 没有 flex-shrink: 0
// ——flex 列有 max-height 时子项被压缩到恰好填满容器，不产生溢出、也不产生滚动条，
// 步骤被压成细条后又被自身的 overflow: hidden 裁掉正文。
//
// 覆盖面：
// - CSS 静态断言：.agent-step 有 flex-shrink: 0（AC-1）；列表限高/内滚仍自持
//   （AC-2 的容器侧）；两个 summary 有 min-height + 不可收缩（AC-3/AC-4）；
//   .agent-response 不再用 overflow: hidden 裁剪（AC-5）。
// - 渲染结构断言（真实函数 + 最小 DOM 垫片）：步骤是列表的直接 flex 子项、
//   summary 是步骤的首个子节点、每轮只有一个滚动容器——保证上面的 CSS 恰好命中
//   真实渲染出来的结构（AC-7）。
//
// 沿用既有 seam（同 agent-process-scroll.test.mjs）：从 web/app.js 源文件按函数名
// 切出真实实现（逐字）+ 最小 DOM 垫片。环境无浏览器，像素级效果需人工复核（AC-9）。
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

// ── 最小 DOM 垫片（与 agent-process-scroll.test.mjs 同一思路） ────────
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

/** 运行中的一轮（无最终回复）：N 个工具调用步骤。 */
function makeRunningTurn(stepCount) {
  const items = [];
  for (let i = 0; i < stepCount; i += 1) {
    items.push({
      entry: { id: String(i), conversationId: "7", kind: "pi.assistant", data: null },
      msg: { role: "assistant", content: [{ type: "toolCall", name: `tool${i}`, arguments: {} }], stopReason: "toolUse" },
    });
  }
  return { conversationId: "7", users: [{ role: "user", content: [{ type: "text", text: "跑一下" }] }], items };
}

// ── CSS 静态断言（AC-1/AC-2/AC-3/AC-4/AC-5） ────────────────────────

test("AC-1：.agent-step 声明 flex-shrink: 0，不再被 flex 列容器压缩", () => {
  const rule = css.match(/(^|\n)\.agent-step\s*\{[^}]*\}/);
  assert.ok(rule, "应有 .agent-step 规则");
  assert.match(rule[0], /flex-shrink:\s*0\s*;/, ".agent-step 必须有 flex-shrink: 0，否则步骤会被压成细条");
});

test("AC-2：滚动容器侧不回退——列表仍自持限高与内滚（内容不收缩后才会真正溢出滚动）", () => {
  const rule = css.match(/(^|\n)\.agent-process-list\s*\{[^}]*\}/);
  assert.ok(rule, "应有 .agent-process-list 规则");
  assert.match(rule[0], /max-height:\s*var\(--agent-process-list-max-height\);/);
  assert.match(rule[0], /overflow-y:\s*auto;/);
});

test("AC-3：处理过程框标题行有 min-height + 不可收缩，折叠态至少保留一行", () => {
  // 共享规则里不可收缩。
  const shared = css.match(/\.agent-process-summary,\s*\.agent-step-summary\s*\{[^}]*\}/);
  assert.ok(shared, "应有 .agent-process-summary, .agent-step-summary 共享规则");
  assert.match(shared[0], /flex-shrink:\s*0\s*;/, "标题行必须不可收缩");
  // 单独规则里的 min-height（border-box：把上下 padding 算进去才是完整一行）。
  const own = css.match(/(^|\n)\.agent-process-summary\s*\{[^}]*\}/);
  assert.ok(own, "应有 .agent-process-summary 单独规则");
  assert.match(own[0], /min-height:/, ".agent-process-summary 必须有 min-height");
});

test("AC-4：步骤标题行有 min-height，折叠态每个步骤至少保留一行", () => {
  const rule = css.match(/(^|\n)\.agent-step-summary\s*\{[^}]*\}/);
  assert.ok(rule, "应有 .agent-step-summary 单独规则");
  assert.match(rule[0], /min-height:/, ".agent-step-summary 必须有 min-height");
});

test("AC-5：.agent-response 不再用 overflow: hidden 裁剪处理过程内容", () => {
  const rule = css.match(/(^|\n)\.agent-response\s*\{[^}]*\}/);
  assert.ok(rule, "应有 .agent-response 规则");
  assert.doesNotMatch(rule[0], /overflow:\s*hidden/, "回复区不应再用 overflow: hidden 兜底裁剪");
  // 去掉 hidden 后，贴角的标题栏自己收圆角，避免背景越出 10px 外框。
  const title = css.match(/(^|\n)\.agent-response-title\s*\{[^}]*\}/);
  assert.ok(title, "应有 .agent-response-title 规则");
  assert.match(title[0], /border-radius:/, "标题栏应自带圆角补偿回复区去掉的裁剪");
});

test("AC-1/AC-3 不回退：媒体查询不覆盖步骤的 flex-shrink 与标题 min-height", () => {
  for (const m of css.matchAll(/@media[^{]*\{(?:[^{}]|\{[^}]*\})*\}\s*\}/g)) {
    const block = m[0];
    assert.doesNotMatch(block, /\.agent-step[^{}]*\{[^}]*flex-shrink/);
    assert.doesNotMatch(block, /\.agent-process-summary[^{}]*\{[^}]*min-height/);
    assert.doesNotMatch(block, /\.agent-step-summary[^{}]*\{[^}]*min-height/);
  }
});

// ── 渲染结构断言（AC-7）：CSS 目标恰好命中真实渲染结构 ──────────────

test("结构：步骤是 .agent-process-list 的直接 flex 子项，summary 是步骤首节点", () => {
  const rt = makeRuntime();
  const wrapper = rt.document.createElement("div");
  wrapper.appendChild(rt.renderConversationTurn(makeRunningTurn(8)));
  const lists = wrapper.querySelectorAll(".agent-process-list");
  const steps = wrapper.querySelectorAll(".agent-step");
  assert.equal(lists.length, 1, "一轮只应有一个步骤列表（唯一滚动容器）");
  assert.equal(steps.length, 8);
  const list = lists[0];
  for (const [i, step] of steps.entries()) {
    assert.equal(step.parentNode, list, `第 ${i} 步应是列表的直接子项（flex-shrink: 0 才命得中）`);
    const summary = step.firstChild;
    assert.ok(summary && String(summary.className).split(/\s+/).includes("agent-step-summary"),
      `第 ${i} 步的首个子节点应是 summary.agent-step-summary（min-height 落在标题行上）`);
    assert.equal(summary.tagName, "SUMMARY", "标题必须是 <summary>，整行可点可展开");
    const content = step.querySelectorAll(".agent-step-content");
    assert.equal(content.length, 1, "每个步骤应有一个内容区");
    assert.equal(content[0].parentNode, step);
  }
});

test("结构：处理过程框在回复区内、标题行在框内，内容不会越出回复区（AC-5 的结构前提）", () => {
  const rt = makeRuntime();
  const wrapper = rt.document.createElement("div");
  wrapper.appendChild(rt.renderConversationTurn(makeRunningTurn(3)));
  const process = wrapper.querySelectorAll(".agent-process")[0];
  assert.ok(process, "应有处理过程框");
  // 从处理过程框往上走，应能找到 section.agent-response。
  let response = null;
  for (let cur = process.parentNode; cur; cur = cur.parentNode) {
    if (String(cur.className ?? "").split(/\s+/).includes("agent-response")) { response = cur; break; }
  }
  assert.ok(response, "处理过程框应是回复区（section.agent-response）的后代");
  assert.equal(response.tagName, "SECTION", "回复区应为 <section>");
  const summary = wrapper.querySelectorAll(".agent-process-summary")[0];
  assert.equal(summary.parentNode, process, "折叠态保留的标题行必须直接挂在处理过程框内、始终可见");
});

test("结构 + 行为：步骤总高超过上限（scrollHeight > clientHeight）时列表可滚到最后一步", () => {
  const rt = makeRuntime();
  const wrapper = rt.document.createElement("div");
  wrapper.appendChild(rt.renderConversationTurn(makeRunningTurn(6)));
  const list = wrapper.querySelectorAll(".agent-process-list")[0];
  const steps = wrapper.querySelectorAll(".agent-step");
  // 内容总高 1440 > 可视 300：步骤不被压缩 → 列表真溢出 → 贴底滚动可达最后一步。
  list.clientHeight = 300;
  list.scrollHeight = 1440;
  rt.stickProcessList(list);
  // 贴底赋值 scrollHeight，浏览器会把它截断到 scrollHeight - clientHeight（垫片不截断，手工对齐）。
  assert.equal(list.scrollTop, 1440, "贴底应直接赋 scrollHeight");
  list.scrollTop = Math.min(list.scrollTop, list.scrollHeight - list.clientHeight);
  assert.equal(list.scrollTop, 1140, "截断后停在 scrollHeight - clientHeight（最后一步可见）");
  assert.equal(rt.processListStuck(list), true, "滚到底即恢复「跟随最新步骤」");
  // 最后一步在可视区内（内容坐标 1200..1400，滚动 1140 后落在 60..260 < 300）。
  const last = steps[5];
  last._rect = { top: 1200 - 1140, bottom: 1400 - 1140 };
  list._rect = { top: 0, bottom: 300 };
  rt.revealStepInList(list, last);
  assert.equal(list.scrollTop, 1140, "最后一步已在可视区内，无需再滚");
});