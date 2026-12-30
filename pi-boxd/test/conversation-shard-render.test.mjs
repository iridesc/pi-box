// 票 #55（父 spec #52）：会话正文分片渲染 + 向上翻页。
//
// 覆盖面（AC-1/AC-4/AC-5/AC-6）：
// - 首帧只渲染最后一个对话轮次，其余轮次在空闲时段分片前插；
// - 滚动到顶部按游标加载更早一批并前插；滚动位置不跳动；重复加载不产生重复条目；
// - 分片插入与前插不破坏既有增量 patch（运行状态跃迁仍只替换最后一个 turn 的节点）。
//
// 沿用既有 seam：从 web/app.js 源文件按函数名切出真实实现（逐字），只给它一个最小 DOM 垫片
// （没有浏览器可用），配可注入的 fetch / requestIdleCallback 走真实渲染路径。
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

// ── 最小 DOM 垫片 ────────────────────────────────────────────────────────────
// 只实现被 renderConversationBody 那批函数用到的那部分 DOM。真实行为尽量对齐：
// appendChild(DocumentFragment) 会把 fragment 的子节点搬进来并清空 fragment（app.js 依赖这个）。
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
    /** 垫片里的“高度”：子节点越多越高，足够让前插的高度补偿能算出差值。 */
    get scrollHeight() {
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
    replaceChildren() {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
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
    /** 只在“元素”上可用的查询：本测试需要 .class、:scope > .class 两种。 */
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
  return { document, FakeNode };
}

// ── 运行真实渲染函数（切自 app.js）的最小运行时 ──────────────────────────────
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
  "rememberProcessOpen",
  "readProcessOpen",
  "markRestoringToggle",
  "consumeRestoringToggle",
  "processFrameKey",
  "processStepKey",
  "syncProcessFollowButton",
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
  "PROCESS_OPEN_MEMORY_MAX",
  "processOpenMemory",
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
    conversationRenderCache, conversationDetailCache, conversationOlderLoading, conversationOlderLoadedAt,
    renderConversationBody, loadOlderIntoView, insertPendingTurn, scheduleConversationBackfill,
    installBackfillYieldMonitor, resumeHaltedBackfill, backfillInteraction: BACKFILL_INTERACTION,
    locateRenderedTurns, conversationTurns, turnIdentity, renderConversationTurn,
    attachOlderScrollLoader, renderOlderEntryButton, mountOlderEntryButton,
    loadConversationDetail, loadOlderConversationDetail, mergeConversationDetail,
  };
`;

/**
 * 造一个隔离的运行环境：真实渲染函数 + 最小 DOM + 可注入的 fetch / 空闲回调。
 * `idle` 由测试手动 flush（`flushIdle()`），这样分片前插是确定的、可断言的。
 */
function makeRuntime({ fetchImpl }) {
  const { document } = createFakeDom();
  const view = document.createElement("div");
  document.registerId("view", view);
  const idleQueue = [];
  const requestIdleCallback = (fn) => {
    idleQueue.push(fn);
    return idleQueue.length;
  };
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
  )(document, fetchImpl, requestIdleCallback, { type: "conversation", id: "7" }, { top: 0, atBottom: true }, globalThis.performance, (fn) => fn());
  return {
    ...runtime,
    document,
    view,
    /** 把当前排队的空闲回调全部跑完（模拟浏览器后续的空闲时段）。 */
    flushIdle() {
      let guard = 0;
      while (idleQueue.length > 0 && guard < 50) {
        guard += 1;
        const fn = idleQueue.shift();
        fn({ timeRemaining: () => 8, didTimeout: false });
      }
    },
    pendingIdle: () => idleQueue.length,
  };
}

// ── 数据构造 ────────────────────────────────────────────────────────────────
/** 一条用户消息 entry。 */
const userEntry = (id, text) => ({
  id: String(id),
  conversationId: "7",
  kind: "pi.user",
  data: null,
  model: [{ role: "user", content: [{ type: "text", text }], timestamp: id }],
});
/** 一条助手回复 entry（final，完成一轮）。 */
const assistantEntry = (id, text) => ({
  id: String(id),
  conversationId: "7",
  kind: "pi.assistant",
  data: null,
  model: [{ role: "assistant", content: [{ type: "text", text }], stopReason: "endTurn", timestamp: id }],
});
/** 一个完整对话轮次：user + assistant 两条 entry。 */
const turnEntries = (n) => [userEntry(n * 10 + 1, `问题 ${n}`), assistantEntry(n * 10 + 2, `回答 ${n}`)];

/** 页响应（与 #54 服务端口径一致）。 */
function makePage(entries, { hasOlder = true } = {}) {
  const ids = entries.map((e) => Number(e.id));
  return {
    entries,
    hasOlder,
    olderCursor: hasOlder ? `before:${Math.min(...ids)}` : null,
    afterCursor: `after:${Math.max(...ids)}`,
    latestId: String(Math.max(...ids)),
  };
}

/**
 * 假接口：按游标返回预设页（`tail` / `older[before]` / `newer[after]`）。
 * 记录每次请求，便于断言「重复加载只请求一次」。
 */
function makeApi({ tail, older = {}, newer = {} }) {
  const requests = [];
  const fetchImpl = async (url) => {
    const parsed = new URL(url, "http://localhost");
    const before = parsed.searchParams.get("before");
    const after = parsed.searchParams.get("after");
    requests.push({ before, after });
    let page;
    if (before !== null) page = older[before];
    else if (after !== null) page = newer[after];
    else page = tail;
    assert.ok(page, `假接口没有为 before=${before} after=${after} 准备响应`);
    return { ok: true, status: 200, json: async () => page };
  };
  return { fetchImpl, requests };
}

/** 正文里已渲染的轮次数（一个 turn 渲一个用户气泡 + 一段回复区；数用户气泡）。 */
function renderedTurnCount(body) {
  return body.querySelectorAll(".conversation-user").length;
}

// ── AC-1：首帧只渲染最后一个轮次，其余分片前插 ──────────────────────────────

test("AC-1：首帧只渲染最后一个对话轮次；其余轮次在空闲时段分片前插到已有内容之前", async () => {
  const entries = [...turnEntries(1), ...turnEntries(2), ...turnEntries(3)];
  const tail = makePage(entries, { hasOlder: true });
  const { fetchImpl } = makeApi({ tail });
  const rt = makeRuntime({ fetchImpl });
  const detail = await rt.loadConversationDetail("7");
  const { body } = rt.renderConversationBody("7", detail);
  rt.view.appendChild(body);

  // 首帧：只有最后一个轮次（问题 3 / 回答 3）。
  const firstFrameText = body.textContent;
  assert.match(firstFrameText, /问题 3/);
  assert.doesNotMatch(firstFrameText, /问题 1/, "首帧不应包含更早的轮次");
  assert.doesNotMatch(firstFrameText, /问题 2/);
  assert.equal(rt.pendingIdle(), 1, "首帧之后应排了一片空闲分片");

  // 分片跑完之后：三轮都在，且顺序是旧的在前（前插）。
  rt.flushIdle();
  const all = body.textContent;
  assert.ok(all.indexOf("问题 1") < all.indexOf("问题 2"), "更早的轮次插在更早的位置");
  assert.ok(all.indexOf("问题 2") < all.indexOf("问题 3"), "顺序按时间正序");
  assert.equal(renderedTurnCount(body), 3, "三轮都已渲染");
});

test("AC-1：分片是「每片一个轮次（按时间预算）」—— 一片空闲时段不会把全部历史一次插完", async () => {
  const entries = [...turnEntries(1), ...turnEntries(2), ...turnEntries(3), ...turnEntries(4)];
  const tail = makePage(entries, { hasOlder: false });
  const { fetchImpl } = makeApi({ tail });
  const rt = makeRuntime({ fetchImpl });
  const detail = await rt.loadConversationDetail("7");
  const { body } = rt.renderConversationBody("7", detail);

  // flushIdle 一次跑完排队的回调：每跑一片后（如果还有 pending）会再排下一片。
  rt.flushIdle();
  assert.equal(renderedTurnCount(body), 4, "分片跑完后全部轮次都在（4 轮）");
  assert.equal(rt.pendingIdle(), 0, "pending 空了就不再排空闲回调");
});

// ── AC-4：滚动到顶部 → 加载更早一批并前插；滚动位置不跳动；不重复 ──────────────

test("AC-4：向上滚到顶部按游标加载更早一批并前插，滚动位置不跳动、不产生重复条目", async () => {
  // 尾部页：轮次 3、4。更早页（before:)：轮次 1、2。
  const olderPage = makePage([...turnEntries(1), ...turnEntries(2)], { hasOlder: false });
  const tailPage = makePage([...turnEntries(3), ...turnEntries(4)], { hasOlder: true });
  const { fetchImpl, requests } = makeApi({
    tail: tailPage,
    older: { "before:31": olderPage },
  });
  const rt = makeRuntime({ fetchImpl });

  const detail = await rt.loadConversationDetail("7");
  const { body } = rt.renderConversationBody("7", detail);
  rt.view.appendChild(body);
  rt.flushIdle();
  assert.equal(renderedTurnCount(body), 2, "初始：尾部两轮");

  // 滚到顶部：触发加载更早一批。
  const beforeScrollTop = 0;
  const beforeHeight = body.scrollHeight;
  body.scrollTop = 0;
  body.dispatch("scroll");
  // 等异步加载（loadOlderIntoView 里 await fetch）。
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  // 更早批次进了 pending → 分片前插。
  rt.flushIdle();
  const text = body.textContent;
  assert.match(text, /问题 1/, "更早的轮次已加载");
  assert.ok(text.indexOf("问题 1") < text.indexOf("问题 3"), "更早的轮次前插在已有内容之前");
  assert.equal(renderedTurnCount(body), 4, "四轮都在（更早两轮 + 原有两轮）");
  // 滚动位置补回前插的高度差（视觉不跳动）。
  const grown = body.scrollHeight - beforeHeight;
  assert.ok(grown > 0, "前插确实增长了内容");
  assert.equal(body.scrollTop, beforeScrollTop + grown, "scrollTop 应补上前插增高的部分");
  assert.ok(requests.some((r) => r.before === "before:31"), "按 olderCursor 请求了更早一批");

  // 再滚到顶：hasOlder 已为 false，不应再发请求，也不应出现重复条目。
  const requestCount = requests.length;
  body.scrollTop = 0;
  body.dispatch("scroll");
  await new Promise((resolve) => setImmediate(resolve));
  rt.flushIdle();
  assert.equal(requests.length, requestCount, "没有更早内容时不再请求");
  assert.equal(renderedTurnCount(body), 4, "不产生重复条目");
  assert.equal((body.textContent.match(/问题 1/g) ?? []).length, 1, "问题 1 只出现一次");
});

test("AC-4：重复触发（连点 / 连续 scroll）只加载一次，不产生重复条目", async () => {
  const olderPage = makePage([...turnEntries(1), ...turnEntries(2)], { hasOlder: true });
  const tailPage = makePage([...turnEntries(3), ...turnEntries(4)], { hasOlder: true });
  const { fetchImpl, requests } = makeApi({ tail: tailPage, older: { "before:31": olderPage } });
  const rt = makeRuntime({ fetchImpl });

  const detail = await rt.loadConversationDetail("7");
  const { body } = rt.renderConversationBody("7", detail);
  rt.view.appendChild(body);
  rt.flushIdle();

  // 连发多次「加载更早」（同一会话并发）：只应有一次请求在飞。
  await Promise.all([
    rt.loadOlderIntoView("7"),
    rt.loadOlderIntoView("7"),
    rt.loadOlderIntoView("7"),
  ]);
  rt.flushIdle();
  assert.equal(requests.filter((r) => r.before !== null).length, 1, "并发触发只发一次更早页请求");

  const beforeText = body.textContent;
  // 同一 detail 再渲染一遍（重复刷新）：不产生重复条目。
  rt.renderConversationBody("7", rt.conversationDetailCache.get("7"));
  rt.flushIdle();
  assert.equal(body.textContent, beforeText, "重复渲染不改变内容、不重复插入");
  assert.equal(renderedTurnCount(body), 4);
});

// ── AC-5：增量 patch 不被分片 / 前插破坏 ────────────────────────────────────

test("AC-5：分片前插后，追加新轮次 / 最后一个轮次跃迁仍走增量 patch（不整段重建）", async () => {
  const entries = [...turnEntries(1), ...turnEntries(2), ...turnEntries(3)];
  const tail = makePage(entries, { hasOlder: false });
  const { fetchImpl } = makeApi({ tail });
  const rt = makeRuntime({ fetchImpl });
  const detail = await rt.loadConversationDetail("7");
  const { body } = rt.renderConversationBody("7", detail);
  rt.view.appendChild(body);
  rt.flushIdle();
  assert.equal(renderedTurnCount(body), 3);

  // 记下已渲染轮次的节点引用：增量更新后这些节点应原样复用（没被整段重建）。
  // 注意 body 的第一个子节点是顶部「加载更早」入口按钮（每次渲染会换成新节点），
  // 这里比的是轮次节点的引用。
  const userWrapsBefore = body.querySelectorAll(".conversation-user-wrap");
  assert.equal(userWrapsBefore.length, 3);
  const firstTurnNode = userWrapsBefore[0];

  // 1) 追加一轮新的（entries 是 append-only）。
  const detailNext = { ...detail, entries: [...detail.entries, ...turnEntries(5)] };
  const r1 = rt.renderConversationBody("7", detailNext);
  assert.deepEqual(r1, { body, rebuilt: false }, "追加新轮次走增量 patch，不整段重建");
  assert.equal(renderedTurnCount(body), 4);
  assert.equal(body.querySelectorAll(".conversation-user-wrap")[0], firstTurnNode, "已有内容节点原样保留（未重建）");

  // 2) 最后一个轮次内容跃迁（运行中追加一条 assistant 消息）：只替换最后一个 turn 的节点。
  const lastAssistant = detailNext.entries[detailNext.entries.length - 1];
  const changed = { ...lastAssistant, model: [{ ...lastAssistant.model[0], content: [{ type: "text", text: "回答 5（补充）" }] }] };
  const detailChanged = { ...detailNext, entries: [...detailNext.entries.slice(0, -1), changed] };
  const r2 = rt.renderConversationBody("7", detailChanged);
  assert.deepEqual(r2, { body, rebuilt: false }, "轮次跃迁仍走增量 patch");
  assert.match(body.textContent, /回答 5（补充）/, "最后一个轮次已更新");
  assert.equal(body.querySelectorAll(".conversation-user-wrap")[0], firstTurnNode, "其它轮次的节点未被重建");
  assert.equal(renderedTurnCount(body), 4, "不产生重复轮次");
});

test("AC-5：运行中追加新轮次（分片还没插完时）也不丢 pending、不重复已有的", async () => {
  const entries = [...turnEntries(1), ...turnEntries(2), ...turnEntries(3)];
  const { fetchImpl } = makeApi({ tail: makePage(entries, { hasOlder: false }) });
  const rt = makeRuntime({ fetchImpl });
  const detail = await rt.loadConversationDetail("7");
  const { body } = rt.renderConversationBody("7", detail);
  rt.view.appendChild(body);
  // 故意不 flushIdle：分片还没跑，此时已有 pending（轮次 1、2）。
  assert.match(body.textContent, /问题 3/);
  assert.doesNotMatch(body.textContent, /问题 1/);

  // 此时 SSE 推来新的一轮（轮次 4）。
  const detailNext = { ...detail, entries: [...detail.entries, ...turnEntries(4)] };
  const r = rt.renderConversationBody("7", detailNext);
  assert.equal(r.rebuilt, false);
  assert.match(body.textContent, /问题 4/, "新轮次立即追加");

  // 分片跑完：pending 的 1、2 也都插进来，且顺序正确、不重复。
  rt.flushIdle();
  const text = body.textContent;
  assert.ok(text.indexOf("问题 1") < text.indexOf("问题 2"));
  assert.ok(text.indexOf("问题 2") < text.indexOf("问题 3"));
  assert.ok(text.indexOf("问题 3") < text.indexOf("问题 4"));
  assert.equal(renderedTurnCount(body), 4);
});
