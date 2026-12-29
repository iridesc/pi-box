// 票 #474：发送消息后的乐观用户消息 + 「正在等待响应」占位。
//
// 覆盖面（AC-1/AC-2/AC-3/AC-4/AC-5）：
// - AC-1：addOptimisticSend 同步插入用户气泡 + agent-response-running 占位（不触网、不等 SSE）；
// - AC-2：真实气泡先到时撤乐观气泡（不重复）、回复区可渲染时占位被替换（不闪失）；
// - AC-3：dropOptimisticSend 精确撤销本次条目（发送失败路径），不动其它未到达条目；
// - AC-4：非当前会话不插；乐观层不写进 conversationDetailCache；删除会话时清理；
// - AC-5：不发送时无占位；send() 的接线（队列通道排除 / catch 撤占位 / 请求体不变）源码级核对；
//   票 #626 AC-4：执行中的 followUp 与 steer 一样属于队列通道，同样不插乐观条目。
//
// 沿用既有 seam：从前端源码按函数名切片真实实现 + 最小 DOM 垫片
// （与 conversation-shard-render.test.mjs 同一套路，无浏览器可用）。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const source = await loadFrontendSource();

/** 从拼接源码里按 `function <name>(` 切出顶层函数的完整源码（花括号配平；带 async 前缀）。 */
function sliceFunction(name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `前端源码里找不到函数 ${name}`);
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

/** 从拼接源码里切一个顶层 `const NAME = ...;` 声明。 */
function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `前端源码里找不到常量 ${name}`);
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
// 票 #474 新增的乐观发送层函数。
const OPTIMISTIC_FUNCTIONS = [
  "optimisticBaseline",
  "buildOptimisticSendNodes",
  "addOptimisticSend",
  "dropOptimisticSend",
  "optimisticEntryMatches",
  "isSyntheticUserMsg",
  "optimisticSendState",
  "syncOptimisticSends",
];

const runtimeSource = `
  ${SLICED_CONSTS.map(sliceConst).join("\n")}
  ${[...SLICED_FUNCTIONS, ...OPTIMISTIC_FUNCTIONS].map(sliceFunction).join("\n")}
  return {
    conversationRenderCache, conversationDetailCache, optimisticSends,
    renderConversationBody,
    addOptimisticSend, dropOptimisticSend, optimisticSendState, syncOptimisticSends,
  };
`;

/** 造隔离运行时：真实渲染/乐观函数 + 最小 DOM + 计数 fetch。 */
function makeRuntime({ fetchImpl } = {}) {
  const { document } = createFakeDom();
  const view = document.createElement("div");
  document.registerId("view", view);
  const calls = [];
  const fetchWithCount = async (...args) => { calls.push(args[0]); return fetchImpl(...args); };
  const runtime = new Function(
    "document", "fetch", "requestIdleCallback", "selected", "viewScrollState", "performance", "setTimeout",
    `
    const DETAIL_PROTOCOL_VERSION = 2;
    const conversationDetailCache = new Map();
    const conversationDetailRequests = new Map();
    const conversationRenderCache = new Map();
    const markdownCache = new Map();
    const conversationOlderLoading = new Set();
    const conversationOlderLoadedAt = new Map();
    const optimisticSends = new Map();
    ${runtimeSource}
    `,
  )(document, fetchWithCount, undefined, { type: "conversation", id: "7" }, { top: 0, atBottom: true }, globalThis.performance, (fn) => fn());
  return { ...runtime, document, view, fetchCalls: calls };
}

// ── 数据构造 ────────────────────────────────────────────────────────────────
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

/** 先渲染一个带一轮历史的会话并把正文挂进视图（乐观插入要求正文已挂载）。 */
function mountedConversation(entries = [userEntry(1, "问题 1"), assistantEntry(2, "回答 1")]) {
  const rt = makeRuntime();
  const detail = { entries, hasOlder: false, olderCursor: null, afterCursor: "after:2", latestId: "2" };
  // 真实链路里详情先进缓存再渲染（loadConversationDetail），乐观基线从缓存读。
  rt.conversationDetailCache.set("7", detail);
  const { body } = rt.renderConversationBody("7", detail);
  rt.view.appendChild(body);
  return { rt, body, detail };
}

const countText = (body, needle) => body.textContent.split(needle).length - 1;

// ── AC-1 / AC-5：发送后立刻乐观显示，无需等 SSE/详情 ────────────────────────

test("AC-1：addOptimisticSend 同步插入用户气泡 + 「正在等待响应」占位（不触网、不等 SSE）", () => {
  const { rt, body } = mountedConversation();
  const record = rt.addOptimisticSend("7", { text: "刚发的消息", attachments: [] });
  assert.ok(record, "当前会话已挂载，必须返回乐观条目句柄");

  const bubble = body.querySelector(".conversation-user-wrap");
  assert.ok(body.textContent.includes("刚发的消息"), "用户消息气泡必须立即出现");
  const running = body.querySelectorAll(".agent-response-running");
  assert.ok(running.length > 0, "必须有 agent-response-running 占位框");
  const titles = running.map((node) => node.textContent).join("");
  assert.ok(titles.includes("正在等待响应…"), "占位标题必须是「正在等待响应…」");
  // 占位排在正文末尾（真实渲染替换时按节点摘除，顺序上位于历史内容之后）。
  assert.equal(body.childNodes.at(-1), record.nodes.at(-1), "占位必须挂在正文尾部");
  assert.equal(rt.fetchCalls.length, 0, "乐观插入不得触发任何请求（不等 SSE / 详情）");
});

test("AC-5：不发送时没有占位", () => {
  const { rt, body } = mountedConversation();
  rt.renderConversationBody("7", rt.conversationDetailCache.get("7"));
  assert.equal(countText(body, "正在等待响应…"), 0, "没发送过就不该有等待占位");
  assert.equal(rt.optimisticSends.size, 0);
});

test("AC-4：非当前会话不插乐观条目（正文没挂载）", () => {
  const { rt } = mountedConversation();
  // 会话 8 的正文从未渲染/挂载 → addOptimisticSend 返回 null，不产生占位。
  assert.equal(rt.addOptimisticSend("8", { text: "别处的消息", attachments: [] }), null);
  assert.equal(rt.optimisticSends.size, 0);
});

test("AC-4：乐观条目不写进 conversationDetailCache，到达后整条作废", () => {
  const { rt, body, detail } = mountedConversation();
  const before = JSON.stringify(detail.entries);
  rt.addOptimisticSend("7", { text: "刚发的消息", attachments: [] });
  assert.equal(JSON.stringify(rt.conversationDetailCache.get("7").entries), before, "详情缓存不得被乐观条目污染");

  // 详情带回真实消息（id > 基线，文本一致）：乐观气泡撤掉、占位保留到回复区可渲染。
  const arrived = { ...detail, entries: [...detail.entries, userEntry(21, "刚发的消息")] };
  rt.renderConversationBody("7", arrived);
  assert.equal(rt.optimisticSends.size, 1, "回复区未渲染前乐观条目保留（占位继续盖住等待）");
  const finished = { ...arrived, entries: [...arrived.entries, assistantEntry(22, "回答")] };
  rt.renderConversationBody("7", finished);
  assert.equal(rt.optimisticSends.size, 0, "回复区可渲染后乐观层整条作废");
  assert.equal(JSON.stringify(rt.conversationDetailCache.get("7").entries), before, "渲染乐观占位不改变详情缓存");
  void body;
});

// ── AC-2：详情回来后无缝替换，不重复、不闪失 ────────────────────────────────

test("AC-2：详情带回真实消息后无缝替换，消息只出现一次", () => {
  const { rt, body, detail } = mountedConversation();
  rt.addOptimisticSend("7", { text: "刚发的消息", attachments: [] });
  // 真实用户气泡先到（回复区还没内容）：乐观气泡撤掉不重复，占位继续盖住等待窗口。
  const arrived = { ...detail, entries: [...detail.entries, userEntry(21, "刚发的消息")] };
  rt.renderConversationBody("7", arrived);
  assert.equal(countText(body, "刚发的消息"), 1, "不得出现乐观气泡 + 真实气泡并列");
  assert.equal(countText(body, "正在等待响应…"), 1, "回复区未渲染前占位不闪失");
  // 回复区可渲染（运行中）后：占位被真实渲染替换。
  const running = { ...arrived, entries: [...arrived.entries, { ...assistantEntry(22, "思考中"), model: [{ role: "assistant", content: [{ type: "text", text: "思考中" }], stopReason: "toolUse", timestamp: 22 }] }] };
  rt.renderConversationBody("7", running);
  assert.equal(countText(body, "正在等待响应…"), 0, "回复区渲染后占位必须被替换");
  assert.equal(countText(body, "刚发的消息"), 1, "替换后仍不重复");
  // 最终回复到达后同样不重复。
  const finished = { ...running, entries: [...running.entries, assistantEntry(23, "最终回答")] };
  rt.renderConversationBody("7", finished);
  assert.equal(countText(body, "刚发的消息"), 1);
  assert.equal(rt.optimisticSends.size, 0);
});

test("AC-2：消息未到达时，增量/重建渲染都不丢占位（不闪失）", () => {
  const { rt, body, detail } = mountedConversation();
  rt.addOptimisticSend("7", { text: "刚发的消息", attachments: [] });
  // 增量渲染（详情还没有这条消息）：占位保留。
  rt.renderConversationBody("7", detail);
  assert.equal(countText(body, "正在等待响应…"), 1, "未到达时占位必须保留");
  // 整段重建（结构变了、正文被清空重画）：占位重新挂回，不能凭空消失。
  const changed = { entries: [userEntry(50, "换了结构")], hasOlder: false, olderCursor: null, afterCursor: "after:50", latestId: "50" };
  const out = rt.renderConversationBody("7", changed);
  assert.equal(out.rebuilt, true, "前置条件：这次渲染确实走了整段重建");
  assert.equal(countText(out.body, "正在等待响应…"), 1, "重建后占位必须重新挂回正文");
});

test("AC-2：附件消息按附件 path 命中（纯附件发送也算），回复区渲染后作废", () => {
  const { rt, body, detail } = mountedConversation();
  const attachments = [{ path: "uploads/a.png", name: "a.png", size: 10, inline: true, mimeType: "image/png" }];
  rt.addOptimisticSend("7", { text: "", attachments });
  const entry = { id: "30", conversationId: "7", kind: "pi.user", data: { attachments: [{ path: "uploads/a.png" }] }, model: [{ role: "user", content: [{ type: "text", text: "" }], timestamp: 30 }] };
  const withUser = { ...detail, entries: [...detail.entries, entry] };
  rt.renderConversationBody("7", withUser);
  assert.equal(rt.optimisticSends.size, 1, "附件 path 命中后气泡撤掉、占位保留");
  const withReply = { ...withUser, entries: [...withUser.entries, assistantEntry(31, "收到附件")] };
  rt.renderConversationBody("7", withReply);
  assert.equal(countText(body, "正在等待响应…"), 0, "回复区渲染后占位作废");
  assert.equal(rt.optimisticSends.size, 0);
});

test("AC-2：合成消息（[Agent … 回复]）夹在中间不截断扫描，回复到达后照常作废", () => {
  const { rt, body, detail } = mountedConversation();
  rt.addOptimisticSend("7", { text: "刚发的消息", attachments: [] });
  const synthetic = { id: "22", conversationId: "7", kind: "pi.user", data: null, model: [
    { role: "user", content: [{ type: "text", text: "[Agent Coder 回复] 转述" }], timestamp: 22 },
    { role: "assistant", content: [{ type: "text", text: "转述内容" }], stopReason: "endTurn", timestamp: 22 },
  ] };
  const withSynthetic = { ...detail, entries: [...detail.entries, userEntry(21, "刚发的消息"), synthetic] };
  rt.renderConversationBody("7", withSynthetic);
  assert.equal(countText(body, "正在等待响应…"), 0, "合成 entry 里的回复同样算回复区可渲染");
  assert.equal(rt.optimisticSends.size, 0);
});

// ── AC-3：发送失败撤占位 ────────────────────────────────────────────────────

test("AC-3：dropOptimisticSend 只撤本次条目，不影响其它未到达条目", () => {
  const { rt, body } = mountedConversation();
  const first = rt.addOptimisticSend("7", { text: "第一条", attachments: [] });
  const second = rt.addOptimisticSend("7", { text: "第二条", attachments: [] });
  rt.dropOptimisticSend("7", first);
  assert.equal(countText(body, "正在等待响应…"), 1, "失败条目的占位必须撤掉");
  assert.equal(countText(body, "第一条"), 0, "失败条目的气泡必须撤掉");
  assert.ok(rt.optimisticSends.get("7").includes(second), "其它未到达条目不受影响");
  // 全部撤完后乐观层清空（不留残余）。
  rt.dropOptimisticSend("7", second);
  assert.equal(rt.optimisticSends.size, 0);
  assert.equal(countText(body, "第二条"), 0);
});

// ── AC-5：send() 接线（源码级核对，send 是 getComposer 内闭包无法直接切片运行） ──

test("AC-5：send() 接线 —— 成功后有乐观占位、失败 catch 撤占位、队列通道（steer/执行中 followUp）不插、请求体不变", () => {
  const anchor = source.indexOf("const send = async (whenBusy) => {");
  assert.ok(anchor >= 0, "找不到 send() 定义");
  let depth = 0;
  let end = -1;
  for (let i = source.indexOf("{", anchor); i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  const sendSrc = source.slice(anchor, end + 1);

  assert.ok(sendSrc.includes("addOptimisticSend(convKey"), "send() 必须接入乐观插入");
  // 票 #626 AC-4：队列通道口径 = steer 或执行中的 followUp。
  assert.match(sendSrc, /const queued = whenBusy === "steer" \|\| \(whenBusy === "followUp" && busy\);/,
    "队列通道口径：steer 或执行中的 followUp");
  assert.match(sendSrc, /if \(!queued\) \{[\s\S]{0,200}addOptimisticSend/,
    "队列通道（含执行中 followUp）必须排除在乐观插入之外");
  assert.match(sendSrc, /if \(queued\) \{[\s\S]{0,200}steerQueueCache\.delete\(convKey\)/,
    "队列条目提交成功后强刷悬浮队列视图");
  assert.match(sendSrc, /catch \(error\) \{[\s\S]{0,200}dropOptimisticSend\(convKey, optimistic\)/, "失败 catch 必须先撤占位");
  // 请求体契约不变：/api/send 仍只收 { path }。
  assert.ok(sendSrc.includes("attachments: attachments.map((item) => ({ path: item.path }))"), "发送请求体必须保持 { path } 口径");
});

test("AC-4：删除会话时乐观层一并清理（不留已删会话的占位）", () => {
  assert.ok(source.includes("optimisticSends.delete(key)"), "forgetDeletedConversation 必须清理 optimisticSends");
});
