// 票 #317（父 spec #310）：统一「点开会话」入口 + 选中即强制拉一次增量详情（AC-1~AC-6）。
//
// 背景：用户切走期间跑完的会话，点回来时正文停在「Agent 正在处理…」——
// 「选中一条会话」这个动作原本从不拉详情（会话条目点击、活跃会话弹窗跳转
// 都只改 selected + 重绘），通知点击走的 maybeRefresh 也有早退分支。
// 本票把三个「点开会话」入口收敛到 selectConversation 一个函数：设置 selected
// 并重绘后强制拉一次增量详情，同时消费（清除）stale。
//
// 沿用既有 seam（与 conversation-detail-polling / conversation-detail-stale /
// agent-process-flex 同一口径）：从前端源码按函数名切出真实实现（逐字），
// 注入假 fetch 与最小 DOM 垫片，不依赖浏览器。

import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();

/** 按 `function <name>(` 切出顶层函数的完整源码（花括号配平）。 */
function sliceFunction(name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `前端源码里找不到函数 ${name}`);
  const start = source.lastIndexOf("async ", anchor) === anchor - 6 ? anchor - 6 : anchor;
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
      if (depth === 0) return source.slice(start, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完（花括号不配平）`);
}

/** 切一个顶层 `const NAME = ...;` 声明。 */
function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `前端源码里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

// ── 最小 DOM 垫片（与 agent-process-flex.test.mjs 同一套口径） ──────────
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
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    cloneNode(deep = false) {
      const copy = new FakeNode(this.kind);
      copy.className = this.className;
      copy.dataset = { ...this.dataset };
      copy._text = this._text;
      if (deep) for (const c of this.childNodes) copy.appendChild(c.cloneNode(true));
      return copy;
    }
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
  return { document };
}

const SLICED_CONSTS = [
  "DETAIL_POLL_ACTIVE_MS",
  "MARKDOWN_CACHE_MAX_ENTRIES",
  "MARKDOWN_CACHE_MAX_CHARS",
  "TOOL_DURATION_MIN_MS",
  "PROCESS_OPEN_MEMORY_MAX",
  "processOpenMemory",
];

const SLICED_FUNCTIONS = [
  // 渲染链（AC-1 的标题断言用真实渲染函数）。
  "el", "messageText", "messageRoleLabel", "isFinalAssistant", "assistantText",
  "formatMessageTime", "appendInlineMarkdown", "buildMarkdownBlock", "markdownBlock",
  "timestampMs", "turnElapsedMs", "formatTurnDuration", "formatToolDuration",
  "countProcessToolCalls", "renderConversationTurn",
  "rememberProcessOpen", "readProcessOpen", "markRestoringToggle", "processFrameKey", "processStepKey",
  "conversationTurns",
  // 详情加载链（AC-2 增量协议）。
  "fetchConversationDetailPage", "mergeConversationDetail",
  "loadConversationDetail", "loadOlderConversationDetail",
  // 状态机（AC-4 的 stale 消费与清除）。
  "isActiveConversationStatus", "maybeRefreshConversationDetail",
  "refreshConversationDetail", "noteConversationDetailLoaded",
  "observeConversationDetailStaleness",
  // 统一选中入口与三个入口（AC-3）。
  "findConversationById", "selectConversation",
  "openConversationFromNotification", "jumpToActiveSessionRow",
  "createSessionItemNode",
];

function makeRuntime({ server }) {
  const { document } = createFakeDom();
  const stateBox = { conversations: [] };
  const convHistoryCache = new Map();
  const expandedProjects = new Set();
  const calls = { render: 0, renderView: 0, setMobilePanel: [], closeActiveSessionsModal: 0, contextSummary: [] };
  const runtime = new Function(
    "document", "fetch", "state", "convHistoryCache", "expandedProjects", "selected",
    "render", "renderView", "loadContextSummary", "closeActiveSessionsModal", "setMobilePanel",
    // 票 #709 AC-3：selectConversation 统一强制展开后需持久化，这里给不写盘的桩。
    "saveExpandedProjects",
    `
    const DETAIL_PROTOCOL_VERSION = 2;
    // 票 #384：新建会话乐观占位（findConversationById 兜底查它）。
    const pendingConversations = new Map();
    const conversationDetailCache = new Map();
    const conversationDetailRequests = new Map();
    const detailRefreshState = new Map();
    const markdownCache = new Map();
    ${SLICED_CONSTS.map(sliceConst).join("\n")}
    ${SLICED_FUNCTIONS.map(sliceFunction).join("\n")}
    return {
      conversationDetailCache, detailRefreshState, DETAIL_POLL_ACTIVE_MS,
      loadConversationDetail, maybeRefreshConversationDetail, refreshConversationDetail,
      noteConversationDetailLoaded, observeConversationDetailStaleness,
      selectConversation, openConversationFromNotification, jumpToActiveSessionRow,
      createSessionItemNode, conversationTurns, renderConversationTurn,
      getSelected: () => selected,
    };
    `,
  )(
    document, server.fetchImpl, stateBox, convHistoryCache, expandedProjects, null,
    () => { calls.render += 1; },
    () => { calls.renderView += 1; },
    async (key) => { calls.contextSummary.push(String(key)); },
    () => { calls.closeActiveSessionsModal += 1; },
    (panel) => { calls.setMobilePanel.push(panel); },
    () => {},
  );
  return { ...runtime, stateBox, expandedProjects, calls, document };
}

// ── 假服务端：与 #54 服务端口径一致（tail / after= 增量 / before= 更早） ──
function readCursor(value) {
  if (value === null || value === "") return null;
  const match = /^(before|after):(\d+)$/.exec(value);
  if (match) return Number(match[2]);
  return /^\d+$/.test(value) ? Number(value) : null;
}

function makeServer({ initial = [] } = {}) {
  const entries = [...initial];
  const requests = [];
  let nextId = entries.length > 0 ? Math.max(...entries.map((e) => Number(e.id))) : 100;
  const fetchImpl = async (url) => {
    const parsed = new URL(url, "http://localhost");
    const before = parsed.searchParams.get("before");
    const after = parsed.searchParams.get("after");
    let selected;
    if (after !== null) selected = entries.filter((e) => Number(e.id) > readCursor(after));
    else if (before !== null) selected = entries.filter((e) => Number(e.id) < readCursor(before));
    else selected = entries;
    const ids = selected.map((e) => Number(e.id));
    const body = {
      entries: selected,
      hasOlder: false,
      olderCursor: null,
      afterCursor: ids.length > 0 ? `after:${Math.max(...ids)}` : null,
      latestId: ids.length > 0 ? String(Math.max(...ids)) : null,
    };
    requests.push({ url, after, before });
    return { ok: true, status: 200, json: async () => body };
  };
  return {
    requests, fetchImpl,
    detailRequests: () => requests.filter((r) => r.url.startsWith("/api/conversation?")),
    /** 追加最终 assistant 回复（stopReason=stop，轮次闭合）。 */
    appendFinalReply(text = "任务完成") {
      nextId += 1;
      const entry = {
        id: String(nextId), conversationId: "7", kind: "pi.assistant", data: null,
        model: [{ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: nextId }],
      };
      entries.push(entry);
      return entry;
    },
  };
}

/** 等 refreshConversationDetail 的 promise 链走完（fire-and-forget，没有返回值）。 */
async function settle() {
  for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
}

/** 首载完成并建立已知状态基线（票 #316 口径）。 */
async function loadBaseline(rt, { running }) {
  await rt.loadConversationDetail("7");
  rt.noteConversationDetailLoaded("7", running ? "running" : "idle");
}

function conversationDiff(ids) {
  return {
    projects: false, agents: false, assistants: false, status: false,
    conversations: new Set(ids), conversationList: false,
  };
}

// ── AC-1：选中「用户没在看时跑完」的会话，强制拉一次并闭合轮次 ──────────

test("AC-1：选中跑完后未再刷新的会话，强制拉取一次详情，轮次闭合、标题为「Agent 回复」", async () => {
  const server = makeServer({
    initial: [
      { id: "1", conversationId: "7", kind: "pi.user", data: null,
        model: [{ role: "user", content: [{ type: "text", text: "跑一下" }], timestamp: 1 }] },
      { id: "2", conversationId: "7", kind: "pi.assistant", data: null,
        model: [{ role: "assistant", content: [{ type: "text", text: "先看一眼" }], stopReason: "toolUse", timestamp: 2 }] },
    ],
  });
  const rt = makeRuntime({ server });
  await loadBaseline(rt, { running: true });
  // 选中前渲染的标题确实是「Agent 正在处理…」（没有 stopReason 的最终回复）。
  const runningTitle = () => {
    const turns = rt.conversationTurns(rt.conversationDetailCache.get("7").entries);
    const wrapper = rt.document.createElement("div");
    wrapper.appendChild(rt.renderConversationTurn(turns.at(-1), "7"));
    return wrapper.querySelectorAll(".agent-response-title")[0].textContent;
  };
  assert.equal(runningTitle(), "Agent 正在处理…", "前提：拉取前轮次未闭合");

  // 用户切走期间会话跑完：SSE 帧把跃迁标成 stale（票 #316 的状态机）。
  const finalEntry = server.appendFinalReply();
  rt.stateBox.conversations = [{ id: 7, project: "proj-a", status: "idle" }];
  rt.observeConversationDetailStaleness(rt.stateBox, conversationDiff(["7"]));
  assert.equal(rt.detailRefreshState.get("7").stale, true, "前提：已被标 stale");

  // 用户点回来（会话条目点击入口）。
  const item = rt.createSessionItemNode({ id: 7, project: "proj-a", status: "idle" });
  item.node.onclick();
  await settle();

  assert.equal(server.detailRequests().length, 2, "首载 + 选中强制拉取，恰好各一次");
  assert.ok(rt.conversationDetailCache.get("7").entries
    .some((e) => e.id === finalEntry.id), "最终回复必须进入详情缓存");
  assert.equal(runningTitle(), "Agent 回复", "轮次闭合后标题必须变为「Agent 回复」");
  const wrapper = rt.document.createElement("div");
  const turns = rt.conversationTurns(rt.conversationDetailCache.get("7").entries);
  wrapper.appendChild(rt.renderConversationTurn(turns.at(-1), "7"));
  assert.equal(wrapper.querySelectorAll(".agent-response-running").length, 0, "不应再挂运行中样式");
});

// ── AC-2：强制拉取走增量协议（after 游标），不是整段历史全量 ────────────

test("AC-2：选中触发的强制拉取带 after= 游标，只取已知之后的新增", async () => {
  const server = makeServer({
    initial: [
      { id: "1", conversationId: "7", kind: "pi.user", data: null,
        model: [{ role: "user", content: [{ type: "text", text: "跑一下" }], timestamp: 1 }] },
    ],
  });
  const rt = makeRuntime({ server });
  await loadBaseline(rt, { running: false });
  server.appendFinalReply();
  rt.stateBox.conversations = [{ id: 7, project: "proj-a", status: "idle" }];

  rt.selectConversation("proj-a", { id: 7, project: "proj-a" });
  await settle();

  const detail = server.detailRequests();
  assert.equal(detail.length, 2, "首载 + 选中各一次");
  const forced = detail[1];
  assert.notEqual(forced.after, null, "选中触发的拉取必须带 after= 增量游标");
  assert.equal(forced.before, null);
  // 增量只返回了新增那一条：合并后缓存里旧条目仍在、新条目已进。
  const entries = rt.conversationDetailCache.get("7").entries;
  assert.deepEqual(entries.map((e) => Number(e.id)), [1, 2], "增量合并：旧条目保留、新增追加");
});

test("AC-2：没有缓存的会话被选中时取尾部一批首载（同样不是整段历史全量之外的路径）", async () => {
  const server = makeServer({
    initial: [
      { id: "1", conversationId: "7", kind: "pi.user", data: null,
        model: [{ role: "user", content: [{ type: "text", text: "跑一下" }], timestamp: 1 }] },
    ],
  });
  const rt = makeRuntime({ server });
  rt.selectConversation("proj-a", { id: 7, project: "proj-a" });
  await settle();

  const detail = server.detailRequests();
  assert.equal(detail.length, 1, "首载只发一次请求（在途去重后不与 render 路径叠加）");
  assert.equal(detail[0].after, null, "首载是无游标的尾部一批（ADR 0006 首屏）");
  assert.ok(rt.conversationDetailCache.get("7").entries.length > 0);
});

// ── AC-3：三个「点开会话」入口行为一致，都走同一入口触发同一次刷新 ──────

test("AC-3：会话条目点击 / 弹窗跳转 / 通知点击都经统一入口，行为一致", async () => {
  // 票 #709 AC-3：选中必然展开项目——三条入口一律 expands=true（展开收敛在 selectConversation）。
  for (const [name, [trigger, expands]] of Object.entries({
    "会话条目点击": [(rt) => {
      const item = rt.createSessionItemNode({ id: 7, project: "proj-a", status: "idle" });
      item.node.onclick();
    }, true],
    "活跃会话弹窗跳转": [(rt) => {
      rt.stateBox.conversations = [{ id: 7, project: "proj-a", status: "idle" }];
      rt.jumpToActiveSessionRow("7", "proj-a");
    }, true],
    "桌面通知点击": [(rt) => {
      rt.openConversationFromNotification({ id: 7, project: "proj-a", status: "idle" });
    }, true],
  })) {
    const server = makeServer({ initial: [
      { id: "1", conversationId: "7", kind: "pi.user", data: null,
        model: [{ role: "user", content: [{ type: "text", text: "跑一下" }], timestamp: 1 }] },
    ] });
    const rt = makeRuntime({ server });
    await loadBaseline(rt, { running: false });
    server.appendFinalReply();

    trigger(rt);
    await settle();

    const sel = rt.getSelected();
    assert.deepEqual(sel, { type: "conversation", project: "proj-a", id: "7" }, `${name}：selected 形态一致`);
    assert.ok(rt.calls.render >= 1, `${name}：必须重绘`);
    assert.equal(rt.calls.setMobilePanel.at(-1), "view", `${name}：移动端面板一致切到会话视图`);
    assert.equal(rt.expandedProjects.has("proj-a"), expands, `${name}：项目展开行为`);
    const detail = server.detailRequests();
    assert.equal(detail.length, 2, `${name}：恰好一次首载 + 一次强制增量`);
    assert.notEqual(detail[1].after, null, `${name}：强制拉取走增量游标`);
    assert.equal(rt.calls.closeActiveSessionsModal, name === "活跃会话弹窗跳转" ? 1 : 0,
      `${name}：只有弹窗入口需要关弹窗`);
  }
});

// ── AC-4：stale 必拉并清除；重复点同一条会话不堆积请求 ──────────────────

test("AC-4：选中 stale 会话必拉一次并清除 stale 标记", async () => {
  const server = makeServer({ initial: [
    { id: "1", conversationId: "7", kind: "pi.user", data: null,
      model: [{ role: "user", content: [{ type: "text", text: "跑一下" }], timestamp: 1 }] },
  ] });
  const rt = makeRuntime({ server });
  await loadBaseline(rt, { running: true });
  rt.detailRefreshState.set("7", { lastFetch: Date.now(), status: "running", stale: true });
  rt.stateBox.conversations = [{ id: 7, project: "proj-a", status: "idle" }];

  rt.selectConversation("proj-a", { id: 7, project: "proj-a" });
  await settle();

  assert.equal(rt.detailRefreshState.get("7").stale, false, "选中后 stale 必须被清除");
  assert.equal(server.detailRequests().length, 2, "必拉一次（首载 + 强制增量）");
});

test("AC-4：重复点同一条会话，在途请求合并不堆积", async () => {
  const server = makeServer({ initial: [
    { id: "1", conversationId: "7", kind: "pi.user", data: null,
      model: [{ role: "user", content: [{ type: "text", text: "跑一下" }], timestamp: 1 }] },
  ] });
  const rt = makeRuntime({ server });
  await loadBaseline(rt, { running: false });
  rt.stateBox.conversations = [{ id: 7, project: "proj-a", status: "idle" }];

  // 连续点 3 次（同一 tick，前一次还在途）：详情请求只有 1 次新增。
  rt.selectConversation("proj-a", { id: 7, project: "proj-a" });
  rt.selectConversation("proj-a", { id: 7, project: "proj-a" });
  rt.selectConversation("proj-a", { id: 7, project: "proj-a" });
  await settle();

  assert.equal(server.detailRequests().length, 2, "首载 1 次 + 在途合并后仅 1 次强制增量");
});

// ── AC-5：空闲会话不因本改动产生后台轮询 ────────────────────────────────

test("AC-5：选中后的空闲会话没有后续 SSE 帧时，不产生任何后台请求", async () => {
  const server = makeServer({ initial: [
    { id: "1", conversationId: "7", kind: "pi.user", data: null,
      model: [{ role: "user", content: [{ type: "text", text: "跑一下" }], timestamp: 1 }] },
  ] });
  const rt = makeRuntime({ server });
  await loadBaseline(rt, { running: false });
  rt.stateBox.conversations = [{ id: 7, project: "proj-a", status: "idle" }];

  rt.selectConversation("proj-a", { id: 7, project: "proj-a" });
  await settle();
  const afterSelect = server.detailRequests().length;

  // 之后只有后台的 maybeRefresh（SSE 帧驱动）：空闲且未标 stale → 零请求。
  for (let i = 0; i < 3; i += 1) {
    rt.maybeRefreshConversationDetail({ id: 7, status: "idle" });
    await settle();
  }
  assert.equal(server.detailRequests().length, afterSelect, "空闲会话零后台请求（票 #56 约束不回退）");
});