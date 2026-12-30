// 票 #272（父 spec #270，老问题 #173）：处理过程框与步骤的展开状态在增量重绘后保持
// + 摘要行 sticky + 「跟随最新步骤」按钮。
//
// 覆盖面（AC-1..AC-7 的行为与结构层）：
// - AC-1/AC-2：轮询触发的 turn 节点重建（含切走再切回的整段重建路径）后，
//   用户开合过的处理过程框与步骤按稳定键（会话 id + entry id + 步骤序号）恢复；
// - AC-3：dataset.stick 的既有迁移行为不回退，与展开状态迁移互不干扰；
// - AC-4：sticky 规则的 CSS 静态断言（定位基准 = 会话正文祖先 .view-body）；
// - AC-5：跟随按钮的出现（上翻离开底部）/点击（回底恢复跟随）/消失（滚回底部）；
// - AC-6：既有行为不回退——运行中默认展开、该轮结束后默认展开的框仍折叠、
//   手动上翻后不再被拽回底部。
//
// 沿用既有 seam（同 conversation-shard-render.test.mjs）：从 web/app.js 源文件
// 按函数名切出真实实现（逐字）+ 最小 DOM 垫片。环境无浏览器，像素级效果需人工复核（AC-9）。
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

// ── 最小 DOM 垫片（与 conversation-shard-render.test.mjs 同一思路，裁剪到本票所需） ──
function createFakeDom() {
  const byId = new Map();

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
      this.hidden = false;
      this._open = false;
    }
    /**
     * 浏览器语义（评审 finding F-1/F-2）：对 details.open 的脚本赋值会
     * 把 toggle 事件排进异步任务队列（即使元素尚未挂进 DOM），
     * 由 flushToggles() 模拟任务派发；同值赋值不触发。
     */
    get open() { return this._open; }
    set open(value) {
      const next = Boolean(value);
      if (this._open === next) return;
      this._open = next;
      document._toggleQueue.push(this);
    }
    get parentElement() { return this.parentNode && this.parentNode.kind === "element" ? this.parentNode : null; }
    get firstChild() { return this.childNodes[0] ?? null; }
    get textContent() {
      if (this.kind === "text") return this._text;
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(value) {
      if (this.kind === "text") { this._text = String(value ?? ""); return; }
      for (const c of this.childNodes) c.parentNode = null;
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
    insertBefore(node, anchor) {
      if (node.kind === "fragment") {
        for (const c of [...node.childNodes]) this.insertBefore(c, anchor);
        return node;
      }
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      const at = anchor ? this.childNodes.indexOf(anchor) : -1;
      if (at < 0) this.childNodes.push(node);
      else this.childNodes.splice(at, 0, node);
      return node;
    }
    removeChild(node) {
      const i = this.childNodes.indexOf(node);
      if (i >= 0) { this.childNodes.splice(i, 1); node.parentNode = null; }
      return node;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    replaceWith(other) {
      const parent = this.parentNode;
      if (!parent) return;
      parent.insertBefore(other, this);
      parent.removeChild(this);
    }
    replaceChildren(...nodes) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    dispatch(type) { for (const fn of [...(this._listeners.get(type) ?? [])]) fn({ type, target: this }); }
    cloneNode(deep = false) {
      const copy = this.kind === "element" ? new FakeNode("element") : new FakeNode(this.kind);
      copy.className = this.className;
      copy.dataset = { ...this.dataset };
      copy._text = this._text;
      const structural = new Set(["kind", "childNodes", "parentNode", "_listeners", "className", "dataset", "_text"]);
      for (const key of Object.keys(this)) {
        if (structural.has(key)) continue;
        copy[key] = this[key];
      }
      if (deep) for (const c of this.childNodes) copy.appendChild(c.cloneNode(true));
      return copy;
    }
    /** 本测试需要 .class 与 :scope > .class 两种选择器。 */
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    querySelectorAll(selector) {
      const want = String(selector).trim();
      const scopeDirect = want.startsWith(":scope");
      const simple = (scopeDirect ? want.slice(":scope".length) : want).trim().replace(/^>\s*/, "");
      const match = (node) => {
        if (node.kind !== "element") return false;
        if (simple.startsWith(".")) return String(node.className).split(/\s+/).includes(simple.slice(1));
        return String(node.tagName ?? "").toLowerCase() === simple.toLowerCase();
      };
      const out = [];
      const walk = (node) => {
        for (const c of node.childNodes) { if (match(c)) out.push(c); walk(c); }
      };
      if (scopeDirect) {
        for (const c of this.childNodes) if (match(c)) out.push(c);
        return out;
      }
      walk(this);
      return out;
    }
  }

  const document = {
    _toggleQueue: [],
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
    getElementById(id) { return byId.get(id) ?? null; },
    registerId(id, node) { byId.set(id, node); node.id = id; return node; },
  };

  /** 排空排队的 toggle 任务（模拟浏览器异步派发；处理器内再入队也会一并执行）。 */
  function flushToggles() {
    let guard = 0;
    while (document._toggleQueue.length > 0) {
      if (++guard > 1000) throw new Error("toggle 任务队列没有收敛");
      document._toggleQueue.shift().dispatch("toggle");
    }
  }

  return { document, FakeNode, flushToggles };
}

// ── 用真实渲染函数搭最小运行时 ──────────────────────────────────────
const SLICED_CONSTS = [
  "MARKDOWN_CACHE_MAX_ENTRIES",
  "MARKDOWN_CACHE_MAX_CHARS",
  "PROCESS_STICK_SLACK", "TOOL_DURATION_MIN_MS",
  "PROCESS_OPEN_MEMORY_MAX",
  "processOpenMemory",
  "CONVERSATION_TOP_SLACK",
  "BACKFILL_ONDEMAND_MIN_TURNS",
];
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
  "firstProcessList",
  "processFrameKey",
  "processStepKey",
  "rememberProcessOpen",
  "readProcessOpen",
  "markRestoringToggle",
  "consumeRestoringToggle",
  "syncProcessFollowButton",
  "timestampMs",
  "turnElapsedMs",
  "formatTurnDuration",
  "formatToolDuration",
  "countProcessToolCalls",
  "renderConversationTurn",
  "conversationTurns",
  "turnIdentity",
  "conversationTurnAnchor",
  "insertConversationTurn",
  "locateRenderedTurns",
  "prepareConversationBody",
  "startConversationBody",
  "renderOlderEntryButton",
  "mountOlderEntryButton",
  "attachOlderScrollLoader",
  "renderConversationBody",
  "syncOptimisticSends",
  "shouldRenderTurnWaiting",
  "optimisticEntryMatches",
  "isSyntheticUserMsg",
  "pruneConversationRenderCache",
  "conversationPerfMark",
  "conversationPerfMeasure",
];

/**
 * 造一个隔离运行时：真实渲染函数 + 最小 DOM。会话详情直接给对象
 * （entries / hasOlder），不经过 fetch——本票只关心渲染层的状态记忆。
 */
function makeRuntime() {
  const { document, flushToggles } = createFakeDom();
  const view = document.createElement("div");
  document.registerId("view", view);
  const runtime = new Function(
    "document",
    `
    const conversationRenderCache = new Map();
    const optimisticSends = new Map();
    const markdownCache = new Map();
    ${SLICED_CONSTS.map(sliceConst).join("\n")}
    ${SLICED_FUNCTIONS.map(sliceFunction).join("\n")}
    return { renderConversationBody, conversationRenderCache, processOpenMemory, stickProcessList, readProcessOpen, rememberProcessOpen };
    `,
  )(document);
  return { ...runtime, document, view, flushToggles };
}

// ── 数据构造 ────────────────────────────────────────────────────────
const userEntry = (id, text = "跑一下") => ({
  id: String(id), conversationId: "7", kind: "pi.user", data: null,
  model: [{ role: "user", content: [{ type: "text", text }], timestamp: id }],
});
/** 运行中：一条工具调用 assistant entry（无最终回复）。 */
const toolEntry = (id, name) => ({
  id: String(id), conversationId: "7", kind: "pi.assistant", data: null,
  model: [{ role: "assistant", content: [{ type: "toolCall", name, arguments: {} }], stopReason: "toolUse", timestamp: id }],
});
/** 完成：一条最终回复 entry。 */
const finalEntry = (id, text) => ({
  id: String(id), conversationId: "7", kind: "pi.assistant", data: null,
  model: [{ role: "assistant", content: [{ type: "text", text }], stopReason: "endTurn", timestamp: id }],
});

const detailOf = (entries) => ({ entries, hasOlder: false, olderCursor: null });

/** 渲染一轮运行中会话并取出过程框 / 列表 / 步骤 / 跟随按钮。 */
function renderRunning(rt, { stepCount = 3, convKey = "7" } = {}) {
  const entries = [userEntry(1)];
  for (let i = 0; i < stepCount; i += 1) entries.push(toolEntry(2 + i, `tool${i}`));
  const detail = detailOf(entries);
  const { body } = rt.renderConversationBody(convKey, detail);
  rt.view.appendChild(body);
  // 浏览器语义：渲染期的 open 脚本赋值已把 toggle 排进任务队列，
  // 这里 flush 模拟它们的异步触发（restoring 标记由此被真实处理器消费）。
  rt.flushToggles();
  const process = body.querySelectorAll(".agent-process")[0];
  const list = body.querySelectorAll(".agent-process-list")[0];
  const steps = body.querySelectorAll(".agent-step");
  const follow = body.querySelectorAll(".agent-process-follow")[0];
  assert.ok(process && list && follow, "应渲染出处理过程框、列表与跟随按钮");
  assert.equal(steps.length, stepCount);
  return { detail, body, process, list, steps, follow };
}

/** 让列表具备可判定的贴底几何（内容高 1200、可视 300）。 */
function layoutList(list, { scrollTop = 0 } = {}) {
  list.clientHeight = 300;
  list.scrollHeight = 1200;
  list.scrollTop = scrollTop;
}

/**
 * 给列表与步骤最小几何模型，让 revealStepInList 的滚动算术可测（F-2 回归）：
 * 步骤按顺序从上到下排列、等高；rect 随 list.scrollTop 动态折算。
 */
function layoutRevealGeometry(list, steps, { viewport = 300, contentHeight = 1200, stepHeight = 400 } = {}) {
  list.clientHeight = viewport;
  list.scrollHeight = contentHeight;
  list.getBoundingClientRect = () => ({ top: 0, bottom: viewport, left: 0, right: viewport });
  steps.forEach((step, i) => {
    const top = i * stepHeight;
    step.getBoundingClientRect = () => ({
      top: top - list.scrollTop, bottom: top + stepHeight - list.scrollTop, left: 0, right: viewport,
    });
  });
}

/** 模拟一次轮询：同一轮追加一条工具调用 entry，触发最后 turn 节点重建。 */
function pollAppend(rt, view, detail, entryId, name, convKey = "7") {
  const next = detailOf([...detail.entries, toolEntry(entryId, name)]);
  const result = rt.renderConversationBody(convKey, next);
  return { detail: next, ...result };
}

// ── AC-1 / AC-2：展开状态在增量重绘与切走切回后保持 ──────────────────

test("AC-1：用户合上过程框、点开某个步骤后，轮询重建 turn 节点不弄丢这两个状态", () => {
  const rt = makeRuntime();
  const { detail, body, process, steps } = renderRunning(rt);
  assert.equal(process.open, true, "运行中默认展开");

  // 用户手动合上过程框，再点开第 2 步（步骤 toggle 在框合着时也可发生）。
  process.open = false;
  steps[1].open = true;
  rt.flushToggles(); // open 赋值排入 toggle 任务，flush 模拟浏览器异步派发。

  // 轮询：同一轮追加一条工具调用 → 最后 turn 的节点被整段替换。
  const poll = pollAppend(rt, body, detail, 99, "tool-late");
  assert.equal(poll.rebuilt, false, "增量 patch 路径");
  const newProcess = body.querySelectorAll(".agent-process")[0];
  const newSteps = body.querySelectorAll(".agent-step");
  assert.equal(newSteps.length, 4, "重建后步骤数随内容增长");
  assert.notEqual(newProcess, process, "节点确实被重建（不是原引用）");
  assert.equal(newProcess.open, false, "AC-1：用户合上的过程框重建后仍合着");
  assert.equal(newSteps[1].open, true, "AC-1：用户点开的步骤重建后仍展开");
  assert.equal(newSteps[0].open, false, "未点开过的步骤不受影响");
});

test("AC-2：切走到别的会话再切回，该会话的展开状态仍保留（重新渲染后恢复）", () => {
  const rt = makeRuntime();
  const { detail, body, steps } = renderRunning(rt, { convKey: "7" });
  steps[0].open = true;
  rt.flushToggles();

  // 切到会话 8：先把会话 7 的正文从视图摘走，再渲染会话 8。
  body.remove();
  const entries8 = [
    { id: "1", conversationId: "8", kind: "pi.user", data: null, model: [{ role: "user", content: [{ type: "text", text: "另一边" }], timestamp: 1 }] },
    { id: "2", conversationId: "8", kind: "pi.assistant", data: null, model: [{ role: "assistant", content: [{ type: "text", text: "好的" }], stopReason: "endTurn", timestamp: 2 }] },
  ];
  const r8 = rt.renderConversationBody("8", detailOf(entries8));
  rt.view.appendChild(r8.body);
  assert.equal(rt.view.querySelectorAll(".agent-process").length, 0, "会话 8 没有过程框");

  // 切回会话 7：cache 还在但 view 挂的是会话 8 的 body → 走整段重建路径。
  const again = rt.renderConversationBody("7", detail);
  assert.equal(again.rebuilt, true, "切回应触发重建");
  rt.view.replaceChildren(again.body);
  const restored = again.body.querySelectorAll(".agent-step")[0];
  assert.equal(restored.open, true, "AC-2：切走再切回，用户点开过的步骤仍是展开的");
});

test("AC-1/AC-6：默认展开（未被用户开合过）的框，在该轮结束后仍按原行为折叠", () => {
  const rt = makeRuntime();
  const { detail, body, process } = renderRunning(rt, { stepCount: 2 });
  assert.equal(process.open, true, "运行中默认展开");
  // 用户没有任何 toggle → 轮询带来最终回复：该轮结束，框折叠（既有行为不回退）。
  const next = detailOf([...detail.entries, finalEntry(50, "做完了")]);
  rt.renderConversationBody("7", next);
  const newProcess = body.querySelectorAll(".agent-process")[0];
  assert.ok(newProcess, "结束后仍有处理过程框（历史步骤可回看）");
  assert.equal(newProcess.open, false, "AC-6：该轮结束后默认展开的框折叠");
});

// ── AC-3：stick 迁移不回退，与展开状态迁移互不干扰 ───────────────────

test("AC-3：用户上翻后轮询重建，dataset.stick 仍迁移为 0（既有行为不回退）", () => {
  const rt = makeRuntime();
  const { detail, body, list } = renderRunning(rt);
  layoutList(list);
  // 用户手动上翻离开底部 → 跟随关闭。
  list.scrollTop = 100;
  list.dispatch("scroll");
  assert.equal(list.dataset.stick, "0");

  const poll = pollAppend(rt, body, detail, 60, "tool-late");
  assert.equal(poll.rebuilt, false);
  const newList = body.querySelectorAll(".agent-process-list")[0];
  assert.equal(newList.dataset.stick, "0", "AC-3：stick=0 迁移到重建后的新列表");
  assert.equal(newList.dataset.stickScroll, undefined, "程序滚动标记不迁移");
});

// ── AC-4：sticky 摘要行的 CSS 静态断言 ───────────────────────────────

test("AC-4：展开时摘要行 sticky 固定在顶部（定位基准 = 会话正文祖先），不会被内容盖住", () => {
  const rule = css.match(/\.agent-process\[open\]\s*>\s*\.agent-process-summary\s*\{[^}]*\}/);
  assert.ok(rule, "应有 .agent-process[open] > .agent-process-summary 规则");
  assert.match(rule[0], /position:\s*sticky;/, "摘要行必须 sticky");
  assert.match(rule[0], /top:\s*0;/, "sticky 应钉在滚动范围顶部");
  assert.match(rule[0], /z-index:\s*\d+/, "必须有 z-index 防止被列表内容盖住");
  // 定位基准是会话正文祖先 .view-body（唯一的正文滚动容器）：
  // 摘要行自身不成为滚动容器（无 overflow），背景不透明（sticky 钉住时内容不透出）。
  assert.doesNotMatch(rule[0], /overflow/, "摘要行不应自带 overflow（基准在外层正文）");
  const base = css.match(/(^|\n)\.agent-process-summary\s*\{[^}]*\}/);
  assert.ok(base, "应有 .agent-process-summary 基础规则");
  assert.match(base[0], /background:\s*#[0-9a-fA-F]{3,8}/, "摘要行背景必须不透明（sticky 时遮住下方内容）");
  // 正文滚动容器仍是 .view-body（sticky 的定位基准），列表仍是框内唯一滚动容器。
  const viewBody = css.match(/(^|\n)\.view-body\s*\{[^}]*\}/);
  assert.ok(viewBody, "应有 .view-body 规则");
  assert.match(viewBody[0], /overflow-y:\s*auto;/, "会话正文祖先是滚动容器（sticky 基准）");
});

// ── AC-5：「跟随最新步骤」按钮 ───────────────────────────────────────

test("AC-5：默认隐藏；用户上翻离开底部后出现", () => {
  const rt = makeRuntime();
  const { list, follow } = renderRunning(rt);
  assert.equal(follow.hidden, true, "贴底跟随时按钮隐藏");

  layoutList(list);
  list.scrollTop = 100; // 上翻离开底部
  list.dispatch("scroll");
  assert.equal(list.dataset.stick, "0");
  assert.equal(follow.hidden, false, "AC-5：上翻离开底部后按钮出现");
});

test("AC-5：点击按钮回到最新步骤并恢复自动跟随，按钮消失", () => {
  const rt = makeRuntime();
  const { list, follow } = renderRunning(rt);
  layoutList(list);
  list.scrollTop = 100;
  list.dispatch("scroll");
  assert.equal(follow.hidden, false);

  follow.dispatch("click");
  assert.equal(list.dataset.stick, "1", "点击后恢复自动跟随");
  assert.equal(list.scrollTop, 1200, "点击后滚到最新步骤（贴底）");
  assert.equal(follow.hidden, true, "AC-5：恢复跟随后按钮消失");
});

test("AC-5：用户手动滚回底部时按钮消失（不必点按钮）", () => {
  const rt = makeRuntime();
  const { list, follow } = renderRunning(rt);
  layoutList(list);
  list.scrollTop = 100;
  list.dispatch("scroll");
  assert.equal(follow.hidden, false);

  list.scrollTop = 1200 - 300; // 滚回底部（贴底判定含 PROCESS_STICK_SLACK 余量）
  list.dispatch("scroll");
  assert.equal(list.dataset.stick, "1", "滚回底部恢复跟随");
  assert.equal(follow.hidden, true, "AC-5：手动滚回底部按钮消失");
});

test("AC-5/AC-3：轮询重建后按钮显隐与迁移后的 stick 状态对齐", () => {
  const rt = makeRuntime();
  const { detail, body, list } = renderRunning(rt);
  layoutList(list);
  list.scrollTop = 100;
  list.dispatch("scroll");

  pollAppend(rt, body, detail, 70, "tool-late");
  const newList = body.querySelectorAll(".agent-process-list")[0];
  const newFollow = body.querySelectorAll(".agent-process-follow")[0];
  assert.equal(newList.dataset.stick, "0");
  assert.equal(newFollow.hidden, false, "重建后 stick=0 迁移过来，按钮应显示");

  // 在新列表上滚回底部 → 按钮消失（新节点上的监听仍工作）。
  newList.scrollTop = 900;
  newList.dispatch("scroll");
  assert.equal(newFollow.hidden, true);
});

// ── AC-6：既有滚动行为不回退（最小回归） ─────────────────────────────

test("AC-6 不回退：运行中列表默认贴底跟随；手动上翻后不再被拽回底部", () => {
  const rt = makeRuntime();
  const { list } = renderRunning(rt);
  layoutList(list);
  assert.equal(list.dataset.stick, "1", "默认跟随最新步骤");

  // 跟随模式下程序贴底把列表拉到底。
  list.scrollTop = 0;
  rt.stickProcessList(list);
  assert.equal(list.scrollTop, 1200, "跟随模式下列表贴底");

  // 手动上翻 → 关掉跟随，之后的贴底不再拽他回去。
  list.scrollTop = 50;
  list.dispatch("scroll");
  assert.equal(list.dataset.stick, "0", "手动上翻关掉跟随");
  rt.stickProcessList(list);
  assert.equal(list.scrollTop, 50, "跟随关闭后不再被拽回底部");
});
// ── 评审返工（round 2）：浏览器「脚本赋值 open 触发 toggle」语义回归 ─────────

test("F-1 回归：脚本赋值 open 异步触发 toggle——默认展开的框不被误记为用户意图（轮次结束后仍折叠）", () => {
  const rt = makeRuntime();
  const { detail, body, process } = renderRunning(rt, { stepCount: 2 });
  // renderRunning 已 flush 排队的 toggle：默认展开赋值触发过 toggle，
  // 但 restoring 标记使处理器跳过这一次，不得写入记忆。
  assert.equal(rt.processOpenMemory.size, 0, "程序性赋值触发的 toggle 不应进入记忆");

  // 用户全程没碰过框 → 轮询带来最终回复：该轮结束后框仍按原行为折叠。
  const next = detailOf([...detail.entries, finalEntry(50, "做完了")]);
  rt.renderConversationBody("7", next);
  rt.flushToggles();
  const newProcess = body.querySelectorAll(".agent-process")[0];
  assert.notEqual(newProcess, process, "框节点确实被重建");
  assert.equal(newProcess.open, false, "AC-6：用户没点过的框在该轮结束后仍折叠（F-1）");
});

test("F-1 回归：用户真实合上/展开的 toggle 仍被记录（restoring 只跳过程序恢复那一次）", () => {
  const rt = makeRuntime();
  const { detail, body, process } = renderRunning(rt, { stepCount: 2 });
  process.open = false; // 用户合上 → 排队 toggle
  rt.flushToggles();
  assert.ok([...rt.processOpenMemory.values()].includes(false), "用户合上的动作被记进记忆");

  const next = detailOf([...detail.entries, toolEntry(66, "tool-late")]);
  const poll = rt.renderConversationBody("7", next);
  assert.equal(poll.rebuilt, false);
  const newProcess = body.querySelectorAll(".agent-process")[0];
  assert.equal(newProcess.open, false, "用户合上的框重建后仍合着（AC-1 不回退）");
});

test("F-2 回归：被记忆步骤的程序性恢复 open 不触发滚定位（自动跟随不被拽回旧步骤）", () => {
  const rt = makeRuntime();
  const { detail, body, list, steps } = renderRunning(rt, { stepCount: 3 });
  layoutRevealGeometry(list, [...steps]);
  // 用户点开步骤 0（进记忆），随后列表保持在底部跟随最新。
  steps[0].open = true;
  rt.flushToggles();
  list.scrollTop = 900;

  // 轮询重建：步骤 0 以 open=true 恢复 → 浏览器会异步触发 toggle。
  const next = detailOf([...detail.entries, toolEntry(88, "tool-late")]);
  const poll = rt.renderConversationBody("7", next);
  assert.equal(poll.rebuilt, false);
  const newList = body.querySelectorAll(".agent-process-list")[0];
  const newSteps = body.querySelectorAll(".agent-step");
  assert.notEqual(newList, list, "列表节点确实被重建");
  assert.equal(newSteps[0].open, true, "被记忆的步骤重建后仍展开（AC-2 不回退）");
  layoutRevealGeometry(newList, [...newSteps]);
  // 真实轮询路径下一帧会程序贴底（rAF → stickProcessList）。
  rt.stickProcessList(newList);
  assert.equal(newList.scrollTop, 1200, "跟随模式下新列表贴底");

  // flush 模拟浏览器异步派发恢复触发的 toggle。
  rt.flushToggles();
  assert.equal(newList.scrollTop, 1200, "F-2：程序性恢复步骤不得把列表滚定位回旧步骤");
  assert.equal(newList.dataset.stickScroll, undefined, "程序性恢复不产生程序滚动标记");
});

test("F-3 回归：记忆淘汰为 LRU——最近读/写过的键不被先淘汰", () => {
  const rt = makeRuntime();
  const mem = rt.processOpenMemory;
  // 填满到上限（PROCESS_OPEN_MEMORY_MAX = 400），按 e0..e399 插入。
  for (let i = 0; i < 400; i += 1) mem.set(`frame|7|e${i}`, true);
  // 渲染恢复读取最旧的 e0 + 用户再写一次 e0 → 两者都应把它挪到最近使用位。
  rt.readProcessOpen("frame|7|e0");
  rt.rememberProcessOpen("frame|7|e0", false);
  rt.rememberProcessOpen("frame|7|new", true); // 第 401 条触发淘汰
  assert.equal(mem.size, 400, "封顶仍生效");
  assert.ok(mem.has("frame|7|e0"), "F-3：最近读/写过的键不被先淘汰");
  assert.ok(!mem.has("frame|7|e1"), "最旧插入的键被淘汰");
  assert.ok(mem.has("frame|7|new"), "新键保留");
});
