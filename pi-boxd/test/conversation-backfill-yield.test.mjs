// 票 #165（父 spec #162）：长会话历史回填让路于用户操作 + 每片一次布局读取 + 按需回填。
//
// 覆盖面（AC-1/AC-2/AC-3/AC-4/AC-5）：
// - AC-1：用户滚动 / 输入 / 点击后，回填分片在静默期内暂停；交互结束后自动恢复；
//         分片进行到一半时用户操作 → 本片立即停，不再连插（不产生回填引起的连续长任务）；
// - AC-2：一片回填只做一次布局测量对（插入前一次、插入后一次），
//         由回填引起的强制回流（DOM 变更后的布局读取）每片恰好一次，与片内插入的轮次数无关；
// - AC-3：用户不向上滚动时回填到停止线即按需暂停（不回填全部历史）；
//         向上滚动后恢复继续回填；分页（滚到顶加载更早一批）语义由既有 shard 测试覆盖；
// - AC-4 / AC-5：让路 / 恢复 / 按需暂停之后内容不重复不丢失、顺序正确、滚动位置补回。
//
// 沿用既有 seam：从 web/app.js 源文件按函数名切出真实实现（逐字），
// 配最小 DOM 垫片 + 可注入的 fetch / requestIdleCallback / setTimeout / 时钟。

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
const APP_JS = join(dirname(_srcDir), "web", "app.js");
const source = await loadFrontendSource();

/** 从 app.js 源文件里按 `function <name>(` 切出顶层函数的完整源码（花括号配平；带 async 前缀）。 */
function sliceFunction(name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  const start = source.lastIndexOf("async ", anchor) === anchor - 6 ? anchor - 6 : anchor;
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
  assert.ok(bodyStart > 0, `函数 ${name} 没有函数体`);
  let depth = 0;
  for (let j = bodyStart; j < source.length; j += 1) {
    if (source[j] === "{") depth += 1;
    else if (source[j] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, j + 1);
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

// ── 最小 DOM 垫片（带布局读取计数）────────────────────────────
// 在 conversation-shard-render 的垫片基础上增加：
// - document.addEventListener / dispatchEvent（捕获阶段派发给文档级监听，模拟真实浏览器）；
// - 布局读取计数：scrollHeight 的每次读取都记一次；DOM 变更之后的那次读取
//   额外记为「强制回流」（模拟浏览器：变更后读布局属性才触发同步 layout）。
function createFakeDom(layoutStats) {
  const byId = new Map();
  let dirty = false; // 有未消费的 DOM 变更 → 下一次布局读取是强制回流
  const markDirty = () => { dirty = true; };

  class FakeNode {
    constructor(kind) {
      this.kind = kind;
      this.childNodes = [];
      this.parentNode = null;
      this._listeners = new Map();
      this.dataset = {};
      this.className = "";
      this._text = "";
      this.scrollTop = 0;
      this.clientHeight = 100;
    }
    get parentElement() { return this.parentNode && this.parentNode.kind === "element" ? this.parentNode : null; }
    get firstChild() { return this.childNodes[0] ?? null; }
    get nextSibling() {
      const parent = this.parentNode;
      if (!parent) return null;
      const i = parent.childNodes.indexOf(this);
      return i >= 0 ? parent.childNodes[i + 1] ?? null : null;
    }
    get children() { return this.childNodes.filter((c) => c.kind === "element"); }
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
    /** 垫片里的“高度”：子节点越多越高；每次读取记一次布局读取（变更后算强制回流）。 */
    get scrollHeight() {
      layoutStats.reads += 1;
      if (dirty) { layoutStats.forcedReflows += 1; dirty = false; }
      let count = 0;
      const walk = (n) => { for (const c of n.childNodes) { count += 1; if (c.kind === "element") walk(c); } };
      walk(this);
      return 200 + count * 12;
    }
    set scrollHeight(_value) { /* 只读：忽略赋值 */ }

    appendChild(node) {
      if (node.kind === "fragment") {
        for (const c of [...node.childNodes]) this.appendChild(c);
        return node;
      }
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.push(node);
      markDirty();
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
      markDirty();
      return node;
    }
    removeChild(node) {
      const i = this.childNodes.indexOf(node);
      if (i >= 0) { this.childNodes.splice(i, 1); node.parentNode = null; markDirty(); }
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    replaceWith(other) {
      const parent = this.parentNode;
      if (!parent) return;
      parent.insertBefore(other, this);
      parent.removeChild(this);
    }
    replaceChildren() {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      markDirty();
    }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this._listeners.get(type) ?? [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    }
    /** 派发：先走 document 捕获监听（真实浏览器里 scroll/pointerdown 等会先被文档捕获），再走自身监听。 */
    dispatch(type, extra = {}) {
      const event = { type, target: this, ...extra };
      for (const fn of [...(document._docListeners.get(type) ?? [])]) fn(event);
      for (const fn of [...(this._listeners.get(type) ?? [])]) fn(event);
    }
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
        for (const c of node.childNodes) {
          if (match(c)) out.push(c);
          walk(c);
        }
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
    _docListeners: new Map(),
    addEventListener(type, fn) {
      if (!this._docListeners.has(type)) this._docListeners.set(type, []);
      this._docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = this._docListeners.get(type) ?? [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    /** 派发文档级事件（无具体 target，模拟 document 上的事件）。 */
    dispatch(type) {
      const event = { type, target: null };
      for (const fn of [...(this._docListeners.get(type) ?? [])]) fn(event);
    },
    createElement(tag) {
      const node = new FakeNode("element");
      node.tagName = String(tag).toUpperCase();
      node.tagNameLower = String(tag).toLowerCase();
      node.nodeName = String(tag).toUpperCase();
      node.setAttribute = (name, value) => { node[name] = value; };
      node.getAttribute = (name) => node[name];
      if (tag === "table") {
        node.tBodies = [];
        node.createTHead = () => { const n = new FakeNode("element"); n.tagName = "THEAD"; return n; };
        node.createTBody = () => { const n = new FakeNode("element"); n.tagName = "TBODY"; return n; };
      }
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
  return { document, FakeNode, clearDirty: () => { dirty = false; } };
}

// ── 运行真实渲染函数的最小运行时（可注入时钟 / 空闲回调 / 定时器）──────
const SLICED_FUNCTIONS = [
  "el",
  "messageText",
  "messageRoleLabel",
  "isFinalAssistant",
  "assistantText",
  "fileExtLabel",
  "formatBytes",
  "formatMessageTime",
  "appendInlineMarkdown",
  "buildMarkdownBlock",
  "markdownBlock",
  "renderAttachmentList",
  "conversationTurns",
  "turnIdentity",
  "processListStuck",
  "stickProcessList",
  "stickProcessLists",
  "firstProcessList",
  "timestampMs",
  "turnElapsedMs",
  "formatTurnDuration",
  "formatToolDuration",
  "countProcessToolCalls",
  "renderConversationTurn",
  "renderOlderEntryButton",
  "mountOlderEntryButton",
  "attachOlderScrollLoader",
  "loadOlderIntoView",
  "conversationPerfMark",
  "conversationPerfMeasure",
  "conversationNow",
  "conversationTurnAnchor",
  "insertConversationTurn",
  "locateRenderedTurns",
  "prepareConversationBody",
  "startConversationBody",
  "insertPendingTurn",
  "installBackfillYieldMonitor",
  "resumeHaltedBackfill",
  "scheduleConversationBackfill",
  "renderConversationBody",
  "syncOptimisticSends",
  "shouldRenderTurnWaiting",
  "optimisticEntryMatches",
  "isSyntheticUserMsg",
  "pruneConversationRenderCache",
  "loadConversationDetail",
  "loadOlderConversationDetail",
  "mergeConversationDetail",
  "fetchConversationDetailPage",
];

const SLICED_CONSTS = [
  "MARKDOWN_CACHE_MAX_ENTRIES",
  "MARKDOWN_CACHE_MAX_CHARS",
  "PROCESS_STICK_SLACK", "TOOL_DURATION_MIN_MS",
  "CONVERSATION_TOP_SLACK",
  "CONVERSATION_OLDER_COOLDOWN_MS",
  "BACKFILL_SLICE_BUDGET_MS",
  "BACKFILL_IDLE_TIMEOUT_MS",
  "BACKFILL_YIELD_QUIET_MS",
  "BACKFILL_ONDEMAND_MIN_TURNS",
  "BACKFILL_INTERACTION",
];

const runtimeSource = `
  ${SLICED_CONSTS.map(sliceConst).join("\n")}
  ${SLICED_FUNCTIONS.map(sliceFunction).join("\n")}
  return {
    conversationRenderCache, conversationDetailCache,
    renderConversationBody, loadConversationDetail, insertPendingTurn, scheduleConversationBackfill,
    installBackfillYieldMonitor, resumeHaltedBackfill, backfillInteraction: BACKFILL_INTERACTION,
    backfillQuietMs: BACKFILL_YIELD_QUIET_MS, backfillMinTurns: BACKFILL_ONDEMAND_MIN_TURNS,
  };
`;

function makeRuntime({ fetchImpl } = {}) {
  const layoutStats = { reads: 0, forcedReflows: 0 };
  const { document, clearDirty } = createFakeDom(layoutStats);
  const view = document.createElement("div");
  document.registerId("view", view);
  const idleQueue = [];
  const timers = [];
  let now = 0; // 可注入时钟（毫秒）
  const requestIdleCallback = (fn) => { idleQueue.push(fn); return idleQueue.length; };
  const setTimeoutImpl = (fn, _delay) => { timers.push(fn); return timers.length; };
  const runtime = new Function(
    "document", "fetch", "requestIdleCallback", "selected", "viewScrollState", "performance", "setTimeout",
    `
    const DETAIL_PROTOCOL_VERSION = 2;
    const conversationDetailCache = new Map();
    const conversationDetailRequests = new Map();
    const conversationRenderCache = new Map();
    const optimisticSends = new Map();
    const markdownCache = new Map();
    const conversationOlderLoading = new Set();
    const conversationOlderLoadedAt = new Map();
    ${runtimeSource}
    `,
  )(
    document, fetchImpl, requestIdleCallback,
    { type: "conversation", id: "7" },
    { top: 0, atBottom: true },
    { now: () => now, mark() {}, measure() {} },
    setTimeoutImpl,
  );
  return {
    ...runtime,
    document,
    view,
    layoutStats,
    setNow(v) { now = v; },
    now: () => now,
    /** 跑完当前排队的空闲分片（模拟浏览器后续空闲时段）。空闲/定时回调在渲染后执行，布局是干净的。 */
    flushIdle() {
      clearDirty();
      let guard = 0;
      while (idleQueue.length > 0 && guard < 200) {
        guard += 1;
        const fn = idleQueue.shift();
        fn({ timeRemaining: () => 8, didTimeout: false });
      }
    },
    /** 手动跑一片：自定义 deadline（用于模拟分片进行中的用户操作）。 */
    runSlice(deadline) {
      clearDirty();
      const fn = idleQueue.shift();
      assert.ok(fn, "没有排队的空闲分片");
      fn(deadline);
    },
    /** 跑当前队列里的定时器（一批）：批次内新排的定时器留给下一批（不会同步自旋）。 */
    flushTimers() {
      clearDirty();
      const batch = [...timers];
      timers.length = 0;
      for (const fn of batch) fn();
    },
    pendingIdle: () => idleQueue.length,
    pendingTimers: () => timers.length,
  };
}

// ── 数据构造 ────────────────────────────────────────────────────
const userEntry = (id, text) => ({
  id: String(id),
  conversationId: "7",
  kind: "pi.user",
  data: null,
  model: [{ role: "user", content: [{ type: "text", text }], timestamp: id }],
});
const assistantEntry = (id, text) => ({
  id: String(id),
  conversationId: "7",
  kind: "pi.assistant",
  data: null,
  model: [{ role: "assistant", content: [{ type: "text", text }], stopReason: "endTurn", timestamp: id }],
});
const turnEntries = (n) => [userEntry(n * 10 + 1, `第${n}题`), assistantEntry(n * 10 + 2, `答${n}毕`)];

function makePage(entries, { hasOlder = false } = {}) {
  const ids = entries.map((e) => Number(e.id));
  return {
    entries,
    hasOlder,
    olderCursor: hasOlder ? `before:${Math.min(...ids)}` : null,
    afterCursor: `after:${Math.max(...ids)}`,
    latestId: String(Math.max(...ids)),
  };
}

const tailOnlyApi = (entries) => ({
  ok: true,
  status: 200,
  json: async () => makePage(entries),
});

function renderedTurnCount(body) {
  return body.querySelectorAll(".conversation-user").length;
}

/** 渲染一个 N 轮会话的正文（首帧 + 已排队的第一片）。 */
async function renderConversation(turnCount) {
  const entries = [];
  for (let n = 1; n <= turnCount; n += 1) entries.push(...turnEntries(n));
  const fetchImpl = async () => tailOnlyApi(entries);
  const rt = makeRuntime({ fetchImpl });
  const detail = await rt.loadConversationDetail("7");
  const { body } = rt.renderConversationBody("7", detail);
  rt.view.appendChild(body);
  return { rt, body, entries };
}

// ── AC-1：用户操作时回填让路，交互结束后继续 ──────────────────────────────

test("AC-1：用户点击/输入后，回填分片在静默期内暂停；静默期过后自动继续", async () => {
  const { rt, body } = await renderConversation(10);
  const quiet = rt.backfillQuietMs;

  rt.setNow(1000);
  rt.document.dispatch("pointerdown"); // 用户点击（t=1000）

  // 空闲分片到了，但还在静默期内：一片都不插，改为等定时器重试。
  rt.flushIdle();
  assert.equal(renderedTurnCount(body), 1, "静默期内不插入任何回填轮次");
  assert.equal(rt.pendingIdle(), 0, "让路时不再排新的空闲分片");
  assert.ok(rt.pendingTimers() >= 1, "让路时排了一个静默期后的重试");

  // 用户持续操作：重试落在静默期内 → 继续让路（再排一个重试）。
  rt.setNow(1000 + quiet - 10);
  rt.document.dispatch("keydown");
  rt.flushTimers();
  assert.equal(renderedTurnCount(body), 1, "持续操作期间持续让路");
  assert.ok(rt.pendingTimers() >= 1, "仍在静默期：重试继续排队");

  // 交互结束：静默期过后重试真正执行，回填继续。
  rt.setNow(1000 + quiet + 200);
  rt.flushTimers();
  assert.equal(renderedTurnCount(body), 10, "交互结束后回填继续直到完成");
  const text = body.textContent;
  assert.ok(text.indexOf("第1题") < text.indexOf("第2题"), "更早的轮次仍按时间正序前插");
});

test("AC-1：滚动事件同样让路；静默期过后恢复并完成回填", async () => {
  const { rt, body } = await renderConversation(10);

  rt.setNow(2000);
  body.dispatch("scroll"); // 用户在正文上滚动（文档捕获监听标记账号）
  rt.flushIdle();
  assert.equal(renderedTurnCount(body), 1, "滚动后静默期内不回填");

  rt.setNow(2000 + rt.backfillQuietMs + 1);
  rt.flushTimers(); // 静默期后的重试：回填继续
  assert.equal(renderedTurnCount(body), 10, "滚动结束后回填继续完成");
});

test("AC-1：分片进行到一半时用户操作 → 本片立即停，不继续连插", async () => {
  const { rt, body } = await renderConversation(10);

  rt.setNow(5000);
  let calls = 0;
  // 自定义 deadline：第 2 次时间检查时用户点击（t=5005）。时间预算还剩，
  // 但用户操作中 → 本片必须立即停（不让回填形成连续长任务）。
  rt.runSlice({
    timeRemaining: () => {
      calls += 1;
      if (calls === 2) { rt.setNow(5005); rt.document.dispatch("pointerdown"); }
      return 8;
    },
  });
  const partial = renderedTurnCount(body);
  assert.ok(partial > 1 && partial < 10, `本片在用户操作处停住（部分插入 ${partial} 轮），实际 ${partial}`);

  // 静默期内：让路；静默期后：继续完成。
  rt.flushIdle();
  assert.equal(renderedTurnCount(body), partial, "静默期内不再插");
  rt.setNow(5005 + rt.backfillQuietMs + 1);
  rt.flushTimers();
  assert.equal(renderedTurnCount(body), 10, "交互结束后回填继续完成");
});

// ── AC-2：每片只做一次布局测量对（插入前后各一次），强制回流每片一次 ─────────

test("AC-2：一片回填的布局读取次数与片内插入轮次数无关 —— 插入前后各一次、强制回流恰好一次", async () => {
  const { rt, body } = await renderConversation(10);
  // 无交互：静默期外，第一片会把 pending（9 轮）在时间预算内一片插完
  // （时钟冻结 → 预算恒够，一片插多轮）。
  rt.setNow(10_000);
  const before = { ...rt.layoutStats };
  rt.flushIdle();
  assert.equal(renderedTurnCount(body), 10, "一片内插完 9 轮 pending");

  const reads = rt.layoutStats.reads - before.reads;
  const reflows = rt.layoutStats.forcedReflows - before.forcedReflows;
  assert.equal(reads, 2, `一片只读布局两次（插入前一次 + 插入后一次），实际 ${reads} 次`);
  assert.equal(reflows, 1, `一片内由回填引起的强制回流恰好一次（插入后那次读取），实际 ${reflows} 次`);

  // 滚动位置补偿仍成立（AC-4）：前插增高被补回。
  assert.ok(body.scrollTop > 0, "前插补偿生效（scrollTop 被补回）");
});

// ── AC-3：用户不向上滚动时按需回填（不回填全部历史）；向上滚动后继续 ─────────

test("AC-3：用户不向上滚动时回填到停止线即暂停；向上滚动后继续回填到完成", async () => {
  const total = 40;
  const { rt, body } = await renderConversation(total);
  const minTurns = rt.backfillMinTurns;
  assert.ok(minTurns < total, "测试前提：会话轮次数超过按需回填下限");

  rt.setNow(10_000);
  rt.flushIdle();
  rt.flushTimers();
  rt.flushIdle();
  const rendered = renderedTurnCount(body);
  assert.ok(rendered >= minTurns, `已回填到停止线（≥${minTurns}），实际 ${rendered}`);
  assert.ok(rendered < total, `未回填全部历史（还有 pending 等用户向上滚动），实际 ${rendered}/${total}`);
  assert.equal(rt.pendingIdle(), 0, "按需暂停后不再排空闲分片");
  assert.equal(rt.pendingTimers(), 0, "按需暂停后不再排定时器");
  const entry = rt.conversationRenderCache.get("7");
  assert.ok(entry.backfillHalted, "按需暂停标记已置位");
  assert.ok(entry.pending.length > 0, "剩余轮次仍在 pending 里（没有丢）");

  // 用户向上滚动（scrollTop 变小）→ 恢复回填。
  body.scrollTop = 500; // 先模拟已在一个滚动位置
  rt.setNow(20_000);
  body.dispatch("scroll"); // 第一次事件（可能消费回填补偿的 autoScroll 标记）
  body.scrollTop = 300;    // 向上滚动
  body.dispatch("scroll");
  // 滚动也是用户操作：静默期过后才继续。
  rt.setNow(20_000 + rt.backfillQuietMs + 1);
  rt.flushTimers();
  rt.flushIdle();
  assert.equal(renderedTurnCount(body), total, "向上滚动后回填继续直到全部完成");
  assert.equal(rt.pendingIdle(), 0);
  const text = body.textContent;
  assert.ok(text.indexOf("第1题") < text.indexOf(`第${total}题`), "顺序仍是时间正序");
  for (const n of [1, 2, minTurns, total]) {
    assert.equal((text.match(new RegExp(`第${n}题`, "g")) ?? []).length, 1, `第${n}题 只出现一次`);
  }
});

test("AC-3：小会话（不超过停止线）不受按需暂停影响，照常一次回填完成", async () => {
  const total = 5; // 远小于 BACKFILL_ONDEMAND_MIN_TURNS
  const { rt, body } = await renderConversation(total);
  rt.setNow(10_000);
  rt.flushIdle();
  rt.flushTimers();
  rt.flushIdle();
  assert.equal(renderedTurnCount(body), total, "小会话全部回填完成");
  const entry = rt.conversationRenderCache.get("7");
  assert.equal(entry.backfillHalted, false, "小会话不应触发按需暂停");
});

// ── AC-4 / AC-5：让路与恢复不造成内容重复 / 丢失；滚动位置补偿 ───────────────

test("AC-4/AC-5：多轮让路 + 恢复后内容不重复不丢失，滚动位置补偿正确", async () => {
  const total = 12;
  const { rt, body } = await renderConversation(total);

  // 多轮「操作 → 让路 → 恢复」交错，直到回填完成。
  let t = 1000;
  for (let round = 0; round < 3; round += 1) {
    t += 50;
    rt.setNow(t);
    rt.document.dispatch("pointerdown");
    rt.flushIdle();
    rt.flushTimers();
    t += rt.backfillQuietMs + 1;
    rt.setNow(t);
    rt.flushTimers();
    rt.flushIdle();
  }
  assert.equal(renderedTurnCount(body), total, "交错操作后回填完成");

  // 内容与顺序完整：每轮恰好出现一次，且按时间正序。
  const text = body.textContent;
  for (let n = 1; n <= total; n += 1) {
    assert.equal((text.match(new RegExp(`第${n}题`, "g")) ?? []).length, 1, `第${n}题 只出现一次`);
    if (n > 1) {
      assert.ok(text.indexOf(`第${n - 1}题`) < text.indexOf(`第${n}题`), `第${n - 1}题 在第${n}题 之前`);
    }
  }

  // 滚动位置：前插补偿把高度差补回了 scrollTop（首帧时 scrollTop=0，
  // 回填后应等于累计增高量）。
  assert.ok(body.scrollTop > 0, "回填补偿生效");

  // 让路结束后新到的轮次仍走增量路径（不整段重建，#165 不改增量语义）。
  const entries = [];
  for (let n = 1; n <= total + 1; n += 1) entries.push(...turnEntries(n));
  const detailNext = { ...makePage(entries) };
  const r = rt.renderConversationBody("7", detailNext);
  assert.deepEqual(r, { body, rebuilt: false }, "回填完成后追加新轮次仍是增量 patch");
  assert.equal(renderedTurnCount(body), total + 1, "新轮次已追加");
});

test("AC-1：没有用户操作时回填不让路（默认路径不受影响）", async () => {
  const { rt, body } = await renderConversation(10);
  rt.setNow(10_000);
  rt.flushIdle();
  assert.equal(renderedTurnCount(body), 10, "无交互时回填直接进行");
  assert.equal(rt.pendingTimers(), 0, "无交互时不排让路定时器");
});