// 票 #56（父 spec #52）：运行中会话详情的增量轮询（AC-1~AC-4）。
//
// 背景：#54 提供了尾部优先分页 + afterCursor 增量协议，#66 把前端调用切了过去，
// #55 做了分片渲染。本票把「运行中的 500ms 轮询」这一环在**轮询入口层**（app.js 的
// maybeRefreshConversationDetail / refreshConversationDetail）锁进回归测试：
// - AC-1 运行中的轮询请求只带 after=（已知最新条目之后的增量），单次响应体量小（<50KB）；
// - AC-2 运行期间不再出现一次性全量会话读取（除首载外没有任何无游标的 /api/conversation 请求）；
// - AC-3 增量到达的新条目按既有增量路径追加进 DOM：不重建已有节点、不打断滚动位置；
// - AC-4 运行 ↔ 空闲来回切换后增量基准正确续接：不重复、不丢条目（含「运行中翻更早」的 F-1 场景）。
//
// 沿用既有 seam：从 web/app.js 源文件按函数名切出真实实现（逐字），配最小 DOM 垫片
// （与 conversation-shard-render.test.mjs 同一套垫片口径）与可注入的假接口。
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


// ── 轮询运行时：真实加载/合并/刷新/渲染函数 + 假接口 ─────────────────────────
// 渲染依赖与 #55 的 shard-render 测试同一清单（renderConversationBody 那一组）。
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
  // 轮询入口本身（#56 的被测对象）。
  "isActiveConversationStatus",
  "maybeRefreshConversationDetail",
  "refreshConversationDetail",
];

const SLICED_CONSTS = [
  "DETAIL_POLL_ACTIVE_MS",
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

function makeRuntime({ server }) {
  const { document } = createFakeDom();
  const view = document.createElement("div");
  document.registerId("view", view);
  const idleQueue = [];
  const requestIdleCallback = (fn) => { idleQueue.push(fn); return idleQueue.length; };
  const contextCalls = [];
  const renderViewCalls = [];
  const viewScrollState = { top: 0, atBottom: false };
  const runtime = new Function(
    "document", "fetch", "requestIdleCallback", "selected", "viewScrollState", "performance", "setTimeout",
    "loadContextSummary", "renderView",
    `
    const DETAIL_PROTOCOL_VERSION = 2;
    const conversationDetailCache = new Map();
    const conversationDetailRequests = new Map();
    const conversationRenderCache = new Map();
    const optimisticSends = new Map();
    const markdownCache = new Map();
    const detailRefreshState = new Map();
    const conversationOlderLoading = new Set();
    const conversationOlderLoadedAt = new Map();
    ${SLICED_CONSTS.map(sliceConst).join("\n")}
    ${SLICED_FUNCTIONS.map(sliceFunction).join("\n")}
    return {
      conversationDetailCache, detailRefreshState, DETAIL_POLL_ACTIVE_MS,
      loadConversationDetail, loadOlderConversationDetail, mergeConversationDetail,
      maybeRefreshConversationDetail, refreshConversationDetail, renderConversationBody,
    };
    `,
  )(
    document, server.fetchImpl, requestIdleCallback,
    { type: "conversation", id: "7" }, viewScrollState, globalThis.performance, (fn) => fn(),
    async (key) => { contextCalls.push(String(key)); return {}; },
    () => { renderViewCalls.push(1); },
  );
  return {
    ...runtime, document, view, viewScrollState, contextCalls, renderViewCalls,
    flushIdle() {
      let guard = 0;
      while (idleQueue.length > 0 && guard < 50) { guard += 1; idleQueue.shift()({ timeRemaining: () => 8, didTimeout: false }); }
    },
  };
}

// ── 假服务端：与 #54 服务端口径一致（tail / after= 增量 / before= 更早） ─────
// 游标解析同服务端口径：既认 `after:105` 也认裸数字 `0`（前端的空会话兜底锚点）。
function readCursor(value) {
  if (value === null || value === "") return null;
  const match = /^(before|after):(\d+)$/.exec(value);
  if (match) return Number(match[2]);
  return /^\d+$/.test(value) ? Number(value) : null;
}

function makeServer({ initial = [], maxTail = 200 } = {}) {
  const entries = [...initial];
  const requests = [];
  let nextId = entries.length > 0 ? Math.max(...entries.map((e) => Number(e.id))) : 100;
  const page = (selected, { hasOlder = false, olderBefore = null } = {}) => {
    const ids = selected.map((e) => Number(e.id));
    return {
      entries: selected,
      hasOlder: Boolean(hasOlder),
      olderCursor: olderBefore === null ? null : `before:${olderBefore}`,
      afterCursor: ids.length > 0 ? `after:${Math.max(...ids)}` : null,
      latestId: ids.length > 0 ? String(Math.max(...ids)) : null,
    };
  };
  const fetchImpl = async (url) => {
    const parsed = new URL(url, "http://localhost");
    const before = parsed.searchParams.get("before");
    const after = parsed.searchParams.get("after");
    let selected;
    let meta = { hasOlder: false };
    if (after !== null) {
      selected = entries.filter((e) => Number(e.id) > readCursor(after));
    } else if (before !== null) {
      const older = entries.filter((e) => Number(e.id) < readCursor(before));
      selected = older.slice(-maxTail);
      meta = { hasOlder: older.length > selected.length, olderBefore: selected.length > 0 ? Number(selected[0].id) : null };
    } else {
      selected = entries.slice(-maxTail);
      meta = { hasOlder: entries.length > selected.length, olderBefore: selected.length > 0 ? Number(selected[0].id) : null };
    }
    const body = page(selected, meta);
    const bytes = Buffer.byteLength(JSON.stringify(body), "utf8");
    requests.push({ url, after, before, bytes });
    return { ok: true, status: 200, json: async () => body };
  };
  return {
    requests,
    fetchImpl,
    /** 服务端新增 n 条完整轮次（user+assistant），返回新增的 entry。 */
    appendTurns(n, textBytes = 2000) {
      const added = [];
      for (let i = 0; i < n; i += 1) {
        nextId += 1;
        added.push({ id: String(nextId), conversationId: "7", kind: "pi.user", data: null,
          model: [{ role: "user", content: [{ type: "text", text: `问题${nextId} ${"x".repeat(textBytes)}` }], timestamp: nextId }] });
        nextId += 1;
        added.push({ id: String(nextId), conversationId: "7", kind: "pi.assistant", data: null,
          model: [{ role: "assistant", content: [{ type: "text", text: `回答${nextId} ${"y".repeat(textBytes)}` }], stopReason: "endTurn", timestamp: nextId }] });
      }
      entries.push(...added);
      return added;
    },
    allIds: () => entries.map((e) => Number(e.id)),
  };
}

/** 把节流状态推到「上次拉取已过 DETAIL_POLL_ACTIVE_MS」，让 maybeRefresh 这一下真的发请求。 */
function tickPastThrottle(rt, key) {
  const record = rt.detailRefreshState.get(key);
  if (record) record.lastFetch = Date.now() - rt.DETAIL_POLL_ACTIVE_MS - 1;
}

const pollRequests = (server) => server.requests.filter((r) => r.url.startsWith("/api/conversation?"));
const fullRequests = (server) => pollRequests(server).filter((r) => r.after === null && r.before === null);
const incrRequests = (server) => pollRequests(server).filter((r) => r.after !== null);

// ── AC-1：运行中轮询只请求增量，单次响应体量小 ─────────────────────────────

test("AC-1：首载取尾部后，运行中的轮询全部带 after= 增量游标，单次响应 < 50KB", async () => {
  // 首载时会话还是空的（真实场景：打开新会话再发消息）：验证空会话兜底锚点 after=0 也不退化。
  const server = makeServer();
  const rt = makeRuntime({ server });
  // 首载：一次尾部全量（这是打开会话时的第一次，不属于运行中轮询）。
  await rt.loadConversationDetail("7");
  server.appendTurns(2);
  // 模拟运行中的 4 轮 500ms 轮询（走真实入口 maybeRefreshConversationDetail）。
  for (let i = 0; i < 4; i += 1) {
    server.appendTurns(2); // 每 500ms 到 2 条新 entry（每条 ~2KB 文本）
    tickPastThrottle(rt, "7");
    rt.detailRefreshState.set("7", { lastFetch: Date.now() - 600, status: "running" });
    await rt.maybeRefreshConversationDetail({ id: 7, status: "running" });
    await Promise.resolve(); // 让 refreshConversationDetail 的 promise 链走完
    await new Promise((r) => setImmediate(r));
  }
  const polls = pollRequests(server).slice(1); // 去掉首载
  assert.ok(polls.length >= 4, `应发生轮询请求，实际 ${polls.length}`);
  for (const req of polls) {
    assert.notEqual(req.after, null, `运行中轮询必须带 after= 增量游标：${req.url}`);
    assert.equal(req.before, null);
    assert.ok(req.bytes < 50 * 1024, `单次增量响应不得超过 50KB，实际 ${req.bytes}`);
  }
  // 增量锚点逐轮前进（空会话兜底的 0 之后，每轮锚在上一轮已知最新条目之后）。
  const afterIds = polls.map((r) => readCursor(r.after));
  for (let i = 1; i < afterIds.length; i += 1) assert.ok(afterIds[i] > afterIds[i - 1], "afterCursor 必须逐轮前进");
  // 缓存里条目不重不漏、按 id 升序。
  const cached = rt.conversationDetailCache.get("7");
  assert.deepEqual(cached.entries.map((e) => Number(e.id)), server.allIds());
});

// ── AC-2：运行期间没有一次性全量会话读取 ────────────────────────────────────

test("AC-2：连续运行（模拟 10 分钟节奏的 1200 轮轮询）期间，除首载外零全量请求", async () => {
  const server = makeServer();
  const rt = makeRuntime({ server });
  assert.equal(rt.DETAIL_POLL_ACTIVE_MS, 500, "轮询间隔保持 500ms（本票不调间隔）");
  await rt.loadConversationDetail("7");
  assert.equal(fullRequests(server).length, 1, "打开会话时应恰有一次尾部首载");
  // 10 分钟 × 每秒 2 轮 = 1200 轮轮询；每轮服务端都有新增。
  for (let i = 0; i < 1200; i += 1) {
    if (i % 2 === 0) server.appendTurns(1);
    rt.detailRefreshState.set("7", { lastFetch: Date.now() - 600, status: "running" });
    await rt.maybeRefreshConversationDetail({ id: 7, status: "running" });
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(fullRequests(server).length, 1, "运行期间不得再出现无游标的全量 /api/conversation 请求");
  assert.ok(incrRequests(server).length >= 1200);
  const cached = rt.conversationDetailCache.get("7");
  assert.deepEqual(cached.entries.map((e) => Number(e.id)), server.allIds(), "1200 轮之后缓存仍不重不漏");
});

// ── AC-3：增量条目追加进 DOM，不重建已有内容、不打断滚动位置 ────────────────

test("AC-3：轮询到达的新轮次走增量追加：已有节点原样复用、滚动位置不被打回", async () => {
  const server = makeServer();
  const rt = makeRuntime({ server });
  server.appendTurns(3); // 3 个完整轮次
  await rt.loadConversationDetail("7");
  const detail = rt.conversationDetailCache.get("7");
  const { body, rebuilt } = rt.renderConversationBody("7", detail);
  assert.equal(rebuilt, true, "首帧是重建");
  rt.view.appendChild(body);
  rt.flushIdle(); // 分片前插跑完
  rt.viewScrollState.atBottom = false;
  rt.viewScrollState.top = 50;
  body.scrollTop = 50; // 用户停在中间位置

  const beforeNodes = body.querySelectorAll(".conversation-user-wrap");
  const firstNode = beforeNodes[0];
  const countBefore = beforeNodes.length;

  // 运行中：服务端来了 1 个新轮次 → 轮询增量 → 再渲染。
  server.appendTurns(1);
  rt.detailRefreshState.set("7", { lastFetch: Date.now() - 600, status: "running" });
  await rt.maybeRefreshConversationDetail({ id: 7, status: "running" });
  await new Promise((r) => setImmediate(r));
  const next = rt.conversationDetailCache.get("7");
  const second = rt.renderConversationBody("7", next);
  assert.equal(second.rebuilt, false, "增量到达必须走增量路径（不整段重建）");
  assert.equal(second.body, body, "正文节点复用同一个");
  assert.equal(body.querySelectorAll(".conversation-user-wrap")[0], firstNode, "已有轮次节点原样保留（未重建）");
  assert.equal(body.querySelectorAll(".conversation-user-wrap").length, countBefore + 1, "新轮次被追加");
  assert.match(body.textContent, /问题\d+/, "新内容进了 DOM");
  assert.equal(body.scrollTop, 50, "滚动位置不被打断");
});

// ── AC-4：运行 ↔ 空闲来回切换，增量基准正确续接 ─────────────────────────────

test("AC-4：运行→空闲→运行切换后基准续接：空闲期不轮询，恢复后只拉新增、不重不漏", async () => {
  const server = makeServer();
  const rt = makeRuntime({ server });
  server.appendTurns(2);
  await rt.loadConversationDetail("7");

  // 运行一轮。
  server.appendTurns(1);
  rt.detailRefreshState.set("7", { lastFetch: Date.now() - 600, status: "running" });
  await rt.maybeRefreshConversationDetail({ id: 7, status: "running" });
  await new Promise((r) => setImmediate(r));

  // 转入空闲：SSE 状态跃迁触发一次刷新后，空闲期间内容不变、不再发请求。
  const idleRequestsBefore = pollRequests(server).length;
  rt.detailRefreshState.set("7", { lastFetch: Date.now() - 600, status: "running" });
  await rt.maybeRefreshConversationDetail({ id: 7, status: "idle" }); // 跃迁刷新（拉一次增量）
  await new Promise((r) => setImmediate(r));
  const afterTransition = pollRequests(server).length;
  assert.ok(afterTransition > idleRequestsBefore, "跃迁到空闲时应立即刷新一次");
  rt.detailRefreshState.set("7", { lastFetch: Date.now() - 600, status: "idle" });
  await rt.maybeRefreshConversationDetail({ id: 7, status: "idle" }); // 空闲中的例行检查
  assert.equal(pollRequests(server).length, afterTransition, "空闲期间不做无效轮询");

  // 空闲期服务端又积累了新条目；会话再次运行 → 跃迁刷新只拉空闲期之后的新增。
  server.appendTurns(2);
  rt.detailRefreshState.set("7", { lastFetch: Date.now() - 600, status: "idle" });
  await rt.maybeRefreshConversationDetail({ id: 7, status: "running" });
  await new Promise((r) => setImmediate(r));
  const polls = pollRequests(server);
  for (const req of polls.slice(1)) assert.notEqual(req.after, null, "切换前后所有轮询都必须是增量");

  // 不重不漏：缓存与服务端一致。
  const cached = rt.conversationDetailCache.get("7");
  assert.deepEqual(cached.entries.map((e) => Number(e.id)), server.allIds());
  const ids = cached.entries.map((e) => Number(e.id));
  assert.equal(new Set(ids).size, ids.length, "无重复条目");
});

test("AC-4：运行中「加载更早」后，后续增量轮询不丢更早条目（F-1 回归）", async () => {
  // tail 上限压20 条：60 条里只有最后 20 条在首载尾部页，其余在「更早页」。
  const server = makeServer({ maxTail: 20 });
  const rt = makeRuntime({ server });
  server.appendTurns(30);
  await rt.loadConversationDetail("7");
  assert.ok(rt.conversationDetailCache.get("7").olderCursor, "应有更早页游标");

  // 运行中：用户滚到顶加载更早 → 更早批次前插（一直翻到没有更早页）。
  for (let i = 0; i < 5 && rt.conversationDetailCache.get("7").hasOlder; i += 1) {
    await rt.loadOlderConversationDetail("7");
  }
  assert.ok(!rt.conversationDetailCache.get("7").hasOlder, "更早页应已翻完");
  const afterOlder = rt.conversationDetailCache.get("7").entries.map((e) => Number(e.id));

  // 随后的增量轮询：新条目追加，更早条目仍在。
  server.appendTurns(2);
  rt.detailRefreshState.set("7", { lastFetch: Date.now() - 600, status: "running" });
  await rt.maybeRefreshConversationDetail({ id: 7, status: "running" });
  await new Promise((r) => setImmediate(r));
  const cached = rt.conversationDetailCache.get("7");
  const ids = cached.entries.map((e) => Number(e.id));
  for (const id of afterOlder) assert.ok(ids.includes(id), `更早条目 ${id} 不得被增量合并丢弃`);
  assert.equal(new Set(ids).size, ids.length, "无重复条目");
  assert.deepEqual(ids, server.allIds(), "合并结果 = 服务端全集，不重不漏");
});
