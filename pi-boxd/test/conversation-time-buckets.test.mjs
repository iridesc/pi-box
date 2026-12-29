// 票 #160（父 spec #159）：会话列表按时间折叠（默认区 + 一天以内/一周以内/更早抽屉）。
//
// 覆盖面（AC-1~AC-8）：
// - 分桶：默认区 = 待读 ∪ 活跃 ∪ 3 小时内普通会话；抽屉 = 一天以内/一周以内/更早；
// - 默认区顺序：待读 → 活跃 → 普通，块内创建时间倒序；待读 ∩ 活跃按待读处理；
// - 抽屉标题「一天以内 · N 个会话」、计数、0 会话抽屉不渲染、无合法创建时间归入「更早」；
// - 抽屉为原生 details/summary，展开后行与默认区同一套样式；
// - 展开状态保持：用户手动展开/折叠在列表重渲染后不被强制重置；选中项落在抽屉内自动展开；
// - 收起的抽屉不渲染组内行；默认区行节点复用（不整表重建）。
//
// 沿用既有 seam：从 web/app.js 源文件按函数名切出真实实现（逐字），配最小 DOM 垫片，
// 判定用可注入的当前时间（now），不依赖真实墙钟。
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

/** 从 app.js 源文件里按 `function <name>(` 切出顶层函数的完整源码（花括号配平）。 */
function sliceFunction(name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  // async 函数要连 async 前缀一起切，否则切出来的函数体里的 await 非法。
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

/** 从源文件里切一个多行 `const NAME = [...];` 数组常量。 */
function sliceArrayConst(name) {
  const anchor = source.indexOf(`const ${name} = [`);
  assert.ok(anchor >= 0, `web/app.js 里找不到数组常量 ${name}`);
  const end = source.indexOf("];", anchor);
  assert.ok(end > 0, `常量 ${name} 没有收尾`);
  return source.slice(anchor, end + 2);
}

// ── 最小 DOM 垫片（对齐 conversation-shard-render.test.mjs 的 seam 做法） ──────
function createFakeDom() {
  const byId = new Map();

  class FakeNode {
    constructor(kind) {
      this.kind = kind; // "element" | "text"
      this.childNodes = [];
      this.parentNode = null;
      this._listeners = new Map();
      this.dataset = {};
      this.className = "";
      this._text = "";
      this._attributes = new Map();
    }
    setAttribute(name, value) { this._attributes.set(String(name), String(value)); }
    getAttribute(name) { return this._attributes.has(String(name)) ? this._attributes.get(String(name)) : null; }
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
    appendChild(node) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.push(node);
      return node;
    }
    insertBefore(node, anchor) {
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
    replaceChildren() {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    dispatch(type) { for (const fn of [...(this._listeners.get(type) ?? [])]) fn({ type, target: this }); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    querySelectorAll(selector) {
      const simple = String(selector).trim();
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
    getElementById(id) { return byId.get(id) ?? null; },
    registerId(id, node) { byId.set(id, node); node.id = id; return node; },
  };
  return { document, FakeNode };
}

// ── 运行真实实现的最小运行时 ────────────────────────────────────────────────
const SLICED_FUNCTIONS = [
  "el",
  "isActiveConversationStatus",
  // 票 #180：renderSessions 的会话区标题读助理名，seam 必须一并切出；
  // conversationDisplayTitle / state 由 makeRuntime 形参注入，不重复切。
  "assistantDisplayNameFor",
  // #232（票 #150）引入：patchSessionItemNode 经状态点纯函数渲染行内状态点，
  // seam 必须一并切出，否则渲染路径 ReferenceError（票 #255）。
  "isHumanFacingConversation",
  "conversationStatusDotPresentation",
  // 票 #558：状态点改吃会话树同源索引 —— 映射用真实实现，索引用空索引桩。
  "treeConversationStatus",
  // 票 #363：分桶/排序基准由 createdAt 改为 lastActivityAt（缺失回落 createdAt）。
  "conversationActivityMs",
  "bucketSessions",
  "createSessionItemNode",
  "patchSessionItemNode",
  "renderSessionItemsInto",
  // 票 #167：renderSessions 依赖历史会话按需拉取的一组函数。
  // 票 #385：补拉触发点由 convSnapshotIncomplete 门控，seam 必须一并切出。
  "convSnapshotIncomplete",
  "actorConvCacheKey",
  "convMatchesActor",
  "actorConversationList",
  "dropConversationFromHistoryCaches",
  "ensureConvHistory",
  // 票 #567 返工 F-1：renderSessions 的禁用态+title 收敛到 syncNewConversationButton，
  // seam 必须一并切出，否则渲染路径 ReferenceError。
  "syncNewConversationButton",
  "renderSessions",
];
const SLICED_CONSTS = ["SESSION_BUCKET_FRESH_MS", "SESSION_BUCKET_DAY_MS", "SESSION_BUCKET_WEEK_MS"];
const SLICED_ARRAYS = ["SESSION_DRAWER_DEFS"];

const runtimeSource = `
  ${SLICED_CONSTS.map((name) => source.match(new RegExp(`^(?:export )?const ${name} = [^\\n]*;`, "m"))[0]).join("\n")}
  ${SLICED_ARRAYS.map(sliceArrayConst).join("\n")}
  ${SLICED_FUNCTIONS.map(sliceFunction).join("\n")}
  return {
    bucketSessions, conversationActivityMs, renderSessions,
    sessionItemNodes, sessionBucketNodes, sessionBucketOpen,
  };
`;

/**
 * 造一个隔离的运行环境：真实的 renderSessions 那批函数 + 最小 DOM + 可注入的
 * state / selected / 待读集合 / 依赖桩。时间通过 bucketSessions 的 now 参数注入。
 */
function makeRuntime({ conversations = [], selected = null, unread = new Set() } = {}) {
  const { document } = createFakeDom();
  const body = document.createElement("div");
  document.registerId("session-list", body);
  const createButton = document.createElement("button");
  document.registerId("new-conversation", createButton);
  const state = { conversations };
  const actor = { project: "proj-1", actorType: "assistant", actorName: "助理甲" };
  // 选中项用可变对象：测试里改 type/id 字段来模拟切换选中，再重渲染。
  const selectedRef = { type: selected?.type ?? null, id: selected?.id ?? null };
  // 注入固定时间的 Date：切片出来的 bucketSessions 默认参数 now = Date.now()
  // 会命中这个形参，不依赖真实墙钟（AC-9）。
  class FixedDate extends Date {
    static now() { return NOW; }
  }
  const runtime = new Function(
    "document", "state", "selected", "unreadConversations",
    "actorFromSelection", "isNestedActor", "actorIcon",
    "formatDateTime", "sessionSourceLabel", "conversationDisplayTitle",
    "agentStatusLabel", "conversationBusy", "startTitleInlineEdit", "deleteConversation",
    "setMobilePanel", "render", "Date",
    `
    const sessionItemNodes = new Map();
    const sessionBucketNodes = new Map();
    const sessionBucketOpen = new Map();
    const deletingConversations = new Set();
    // 票 #167：历史会话按需拉取的容器与常量。
    const convHistoryCache = new Map();
    // 票 #384：新建会话乐观占位。
    const pendingConversations = new Map();
    let convHistoryInflight = null;
    // 票 #558：会话树索引桩（空索引：状态点按 idle 读，不触发拉取）。
    const conversationTreeIndex = () => null;
    const ensureConversationTree = async () => false;
    ${["CONV_HISTORY_TTL_MS", "CONV_HISTORY_PAGE_SIZE"].map((n) => source.match(new RegExp(`^(?:export )?const ${n} = [^\\n]*;`, "m"))[0]).join("\n")}
    ${runtimeSource}
    `,
  )(
    document, state, selectedRef, unread, // 第三参对应形参 selected（对象引用）
    () => actor, () => false, () => "",
    (value) => `T(${value})`, () => "会话", (conversation) => `会话 ${conversation.id}`,
    (status) => status, (conversation) => ["running", "waiting-tool", "queued"].includes(conversation.status),
    () => {}, () => {},
    () => {}, () => {}, FixedDate,
  );
  return { ...runtime, document, body, state, selectedRef };
}

// 说明：renderSessions 里读的是传入的 `selected` 形参（对象引用）。
// 测试要改选中项时直接改 `rt.selectedRef` 的字段再重渲染。

// ── 数据构造（时间可注入，不依赖墙钟） ──────────────────────────────────────
const NOW = Date.UTC(2026, 10, 1, 12, 0, 0);
const H = 3600 * 1000;
const D = 24 * H;
const W = 7 * D;

function makeConv(id, { createdAt = null, status = "idle", lastActivityAt = null } = {}) {
  return {
    id: String(id), project: "proj-1", actorType: "assistant", actorName: "助理甲",
    status, createdAt: createdAt === null ? undefined : createdAt, source: "direct",
    lastActivityAt: lastActivityAt === null ? undefined : lastActivityAt,
  };
}
const ago = (ms) => new Date(NOW - ms).toISOString();

/** 渲染视图的辅助：默认区行（body 直属的 .session-item）与抽屉。 */
function defaultRows(body) {
  return body.children.filter((c) => String(c.className).split(/\s+/).includes("session-item"));
}
function drawers(body) {
  return body.children.filter((c) => c.tagName === "DETAILS");
}
function drawerById(body, key) {
  const found = drawers(body).find((d) => d.__key === key);
  return found ?? null;
}
/** 模拟用户点击 summary 展开/折叠：改 open 并派发 toggle 事件。 */
function userToggle(folded, open) {
  folded.open = open;
  folded.dispatch("toggle");
}

// ── AC-1 / AC-2：分桶与默认区顺序 ───────────────────────────────────────────

test("AC-1/AC-2：默认区 = 待读 → 活跃 → 3 小时内普通，块内创建时间倒序；待读∩活跃按待读", () => {
  const rt = makeRuntime();
  const convs = [
    makeConv("u1", { createdAt: ago(5 * D) }),                       // 待读（10 天前也一样常驻）
    makeConv("ua", { createdAt: ago(10 * D), status: "queued" }),   // 待读 ∩ 活跃 → 待读块
    makeConv("a1", { createdAt: ago(10 * D), status: "running" }),   // 活跃
    makeConv("a2", { createdAt: ago(3 * D), status: "waiting-tool" }),
    makeConv("f2", { createdAt: ago(2 * H) }),                       // 普通（3 小时内）
    makeConv("f1", { createdAt: ago(1 * H) }),
  ];
  const unread = new Set(["u1", "ua"]);
  const grouped = rt.bucketSessions(convs, { now: NOW, isUnread: (c) => unread.has(String(c.id)) });

  assert.deepEqual(grouped.default.map((c) => c.id), ["u1", "ua", "a2", "a1", "f1", "f2"],
    "默认区顺序：待读（新→旧）→ 活跃（新→旧）→ 普通（新→旧）；待读∩活跃（ua）在待读块");
  // 待读与活跃无论创建时间都常驻默认区（AC-1）：10 天前的待读/活跃不进任何抽屉。
  for (const drawer of grouped.drawers) {
    assert.ok(!drawer.items.some((c) => ["u1", "ua", "a1", "a2"].includes(c.id)),
      `${drawer.label} 抽屉不应包含待读/活跃会话`);
  }
  assert.deepEqual(grouped.drawers.find((d) => d.key === "withinDay").items, []);
});

test("AC-1：待读集合为空时，10 天前的 running 会话仍在默认区（活跃常驻）", () => {
  const rt = makeRuntime();
  const convs = [makeConv("old-run", { createdAt: ago(30 * D), status: "running" })];
  const grouped = rt.bucketSessions(convs, { now: NOW, isUnread: () => false });
  assert.deepEqual(grouped.default.map((c) => c.id), ["old-run"]);
  assert.ok(grouped.drawers.every((d) => d.items.length === 0));
});

// ── AC-3：抽屉分桶与边界 ────────────────────────────────────────────────────

test("AC-3：3h/1d/7d 边界分桶正确，其余会话落入且仅落入一个抽屉", () => {
  const rt = makeRuntime();
  const convs = [
    makeConv("edge-3h", { createdAt: ago(3 * H) }),          // 恰好 3 小时 → 一天以内
    makeConv("edge-3h-minus", { createdAt: ago(3 * H - 1) }), // 差 1ms → 默认区
    makeConv("edge-1d", { createdAt: ago(D) }),               // 恰好 1 天 → 一周以内
    makeConv("edge-1d-minus", { createdAt: ago(D - 1) }),     // 差 1ms → 一天以内
    makeConv("edge-7d", { createdAt: ago(W) }),               // 恰好 7 天 → 一周以内
    makeConv("edge-7d-plus", { createdAt: ago(W + 1) }),      // 超 1ms → 更早
  ];
  const grouped = rt.bucketSessions(convs, { now: NOW, isUnread: () => false });
  assert.deepEqual(grouped.default.map((c) => c.id), ["edge-3h-minus"]);
  assert.deepEqual(grouped.drawers.map((d) => [d.key, d.items.map((c) => c.id)]), [
    ["withinDay", ["edge-3h", "edge-1d-minus"]],
    ["withinWeek", ["edge-1d", "edge-7d"]],
    ["older", ["edge-7d-plus"]],
  ], "三个抽屉自上而下顺序正确，组内创建时间倒序");
});

test("AC-3：更早抽屉内按时间基准倒序，组内顺序稳定", () => {
  const rt = makeRuntime();
  const convs = [
    makeConv("o-old", { createdAt: ago(30 * D) }),
    makeConv("o-new", { createdAt: ago(8 * D) }),
    makeConv("o-mid", { createdAt: ago(10 * D) }),
  ];
  const grouped = rt.bucketSessions(convs, { now: NOW, isUnread: () => false });
  assert.deepEqual(grouped.drawers.find((d) => d.key === "older").items.map((c) => c.id), ["o-new", "o-mid", "o-old"]);
});

// ── AC-4：抽屉标题与计数、0 会话不渲染、无合法创建时间归入更早 ──────────────

test("AC-4：抽屉标题形如「一天以内 · N 个会话」；0 会话抽屉不渲染；无合法创建时间归入「更早」", () => {
  const rt = makeRuntime({
    conversations: [
      makeConv("d1", { createdAt: ago(5 * H) }),
      makeConv("d2", { createdAt: ago(20 * H) }),
      makeConv("w1", { createdAt: ago(2 * D) }),
      makeConv("o1", { createdAt: ago(8 * D) }),
      makeConv("o-bad", { createdAt: "not-a-date" }), // 非法创建时间 → 更早
      makeConv("o-none"),                              // 无创建时间 → 更早
    ],
  });
  rt.renderSessions();
  const groups = drawers(rt.body);
  assert.equal(groups.length, 3, "三个抽屉都渲染（都非空）");
  const summaries = groups.map((g) => g.querySelector(".session-history-summary").textContent);
  assert.deepEqual(summaries, ["一天以内 · 2 个会话", "一周以内 · 1 个会话", "更早 · 3 个会话"]);

  // 只有「一天以内」有会话时，其余两个抽屉不渲染。
  const rt2 = makeRuntime({ conversations: [makeConv("d1", { createdAt: ago(5 * H) })] });
  rt2.renderSessions();
  const only = drawers(rt2.body);
  assert.equal(only.length, 1);
  assert.equal(only[0].querySelector(".session-history-summary").textContent, "一天以内 · 1 个会话");
});

// ── AC-5：原生 details/summary；抽屉内行与默认区同一套会话行样式 ────────────

test("AC-5：抽屉是原生 details/summary 结构；组内会话行与默认区同一套样式", () => {
  const rt = makeRuntime({
    conversations: [
      makeConv("f1", { createdAt: ago(1 * H) }),
      makeConv("d1", { createdAt: ago(5 * H) }),
    ],
  });
  rt.renderSessions();
  const group = drawers(rt.body)[0];
  assert.equal(group.tagName, "DETAILS");
  assert.ok(group.children[0].tagName === "SUMMARY", "第一个子是 summary，可点标题展开/收起");
  // 默认折叠；点标题展开后显示组内会话行。
  userToggle(group, true);
  const list = group.querySelector(".session-history-list");
  const rows = list.children;
  assert.equal(rows.length, 1, "展开后显示组内会话行");
  assert.ok(String(rows[0].className).split(/\s+/).includes("session-item"), "抽屉内行用 session-item 样式");
  assert.equal(rows[0].dataset.convId, "d1");
  // 与默认区行的样式类一致（同一套渲染）。
  assert.equal(defaultRows(rt.body)[0].className, rows[0].className);
});

// ── AC-6：展开状态保持 + 选中项自动展开 ────────────────────────────────────

test("AC-6：用户手动折叠的抽屉在列表重渲染（SSE 推送/新建会话）后保持折叠", () => {
  const rt = makeRuntime({
    conversations: [
      makeConv("d1", { createdAt: ago(5 * H) }),
      makeConv("w1", { createdAt: ago(2 * D) }),
    ],
  });
  // 选中项在「一周以内」抽屉内 → 首次渲染自动展开。
  rt.selectedRef.type = "conversation";
  rt.selectedRef.id = "w1";
  rt.renderSessions();
  const week = rt.sessionBucketNodes.get("withinWeek");
  assert.equal(week.open, true, "选中项落在抽屉内 → 自动展开");

  // 用户手动折叠。
  userToggle(week, false);
  assert.equal(rt.sessionBucketOpen.get("withinWeek"), false, "用户选择已记录");

  // SSE 推送 / 新建会话触发重渲染：抽屉保持用户选择（折叠），不被强制重置。
  rt.state.conversations.push(makeConv("d2", { createdAt: ago(6 * H) }));
  rt.renderSessions();
  assert.equal(rt.sessionBucketNodes.get("withinWeek").open, false, "重渲染后保持用户折叠状态");

  // 用户手动展开的抽屉同理保持展开。
  const day = rt.sessionBucketNodes.get("withinDay");
  assert.equal(day.open, false, "用户没动过、选中项也不在其中的抽屉默认折叠");
  userToggle(day, true);
  rt.state.conversations.push(makeConv("f-new", { createdAt: ago(10 * 60 * 1000) }));
  rt.renderSessions();
  assert.equal(rt.sessionBucketNodes.get("withinDay").open, true, "用户展开状态在重渲染后保持");
  // 此时选中项不在「一天以内」里，靠用户选择而非自动展开维持 —— 未被记成新的自动展开。
  assert.ok(!rt.sessionBucketOpen.has("older"));
});

test("AC-6：程序化自动展开不算用户选择——选中项移出后，未被用户动过的抽屉回到折叠", () => {
  const rt = makeRuntime({ conversations: [makeConv("w1", { createdAt: ago(2 * D) })] });
  rt.selectedRef.type = "conversation";
  rt.selectedRef.id = "w1";
  rt.renderSessions();
  const week = rt.sessionBucketNodes.get("withinWeek");
  assert.equal(week.open, true);
  assert.ok(!rt.sessionBucketOpen.has("withinWeek"), "程序化展开不写入用户选择");

  // 选中项移走（未动过的抽屉）→ 回到折叠。
  rt.selectedRef.type = "conversation";
  rt.selectedRef.id = "other";
  rt.renderSessions();
  assert.equal(rt.sessionBucketNodes.get("withinWeek").open, false);
});

test("AC-6：选中会话后来落入某个折叠抽屉时，该抽屉自动展开且渲染组内行", () => {
  const rt = makeRuntime({ conversations: [makeConv("w1", { createdAt: ago(2 * D) })] });
  rt.renderSessions(); // 无选中 → 折叠
  const week = rt.sessionBucketNodes.get("withinWeek");
  assert.equal(week.open, false);
  assert.equal(week.querySelector(".session-history-list").children.length, 0, "折叠时不渲染组内行");

  // 选中项落进该抽屉（例如通过其它入口切换选中）→ 重渲染后自动展开并补上行。
  rt.selectedRef.type = "conversation";
  rt.selectedRef.id = "w1";
  rt.renderSessions();
  assert.equal(week.open, true, "选中项自动展开");
  assert.equal(week.querySelector(".session-history-list").children.length, 1);
});

// ── 票 #363（AC-1/AC-2/AC-4/AC-5）：时间基准改为最后活跃时间 ─────────────────

test("AC-4（#363）：7 天前创建、昨天有新活跃的会话落「一天以内」抽屉而非「更早」", () => {
  const rt = makeRuntime();
  const convs = [
    // 创建 7 天前，昨天（23h59m 前）有新活跃 → 按最后活跃时间落「一天以内」。
    makeConv("revived", { createdAt: ago(7 * D), lastActivityAt: ago(D - 60 * 1000) }),
  ];
  const grouped = rt.bucketSessions(convs, { now: NOW, isUnread: () => false });
  assert.deepEqual(grouped.default.map((c) => c.id), []);
  assert.deepEqual(grouped.drawers.map((d) => [d.key, d.items.map((c) => c.id)]), [
    ["withinDay", ["revived"]],
    ["withinWeek", []],
    ["older", []],
  ], "若仍按创建时间基准会误落「更早」（age 恰好 7 天边界），必须按最后活跃时间");
});

test("AC-4（#363）：刚创建但无 lastActivityAt 的会话回落 createdAt，仍落默认区", () => {
  const rt = makeRuntime();
  const convs = [makeConv("brand-new", { createdAt: ago(30 * 60 * 1000) })];
  const grouped = rt.bucketSessions(convs, { now: NOW, isUnread: () => false });
  assert.deepEqual(grouped.default.map((c) => c.id), ["brand-new"]);
  assert.ok(grouped.drawers.every((d) => d.items.length === 0));
});

test("AC-2（#363）：块内按最后活跃时间倒序，同刻按 id 倒序保证稳定", () => {
  const rt = makeRuntime();
  // 三条最后活跃都在 3h~1d 之间 → 全进「一天以内」抽屉；创建时间与活跃顺序刻意相反。
  const convs = [
    makeConv("s1", { createdAt: ago(5 * D), lastActivityAt: ago(4 * H) }),
    makeConv("s2", { createdAt: ago(2 * H), lastActivityAt: ago(5 * H) }), // 创建最新、活跃最旧
    makeConv("s3", { createdAt: ago(10 * H), lastActivityAt: ago(4 * H) }), // 与 s1 同刻 → id 倒序在前
  ];
  const grouped = rt.bucketSessions(convs, { now: NOW, isUnread: () => false });
  assert.deepEqual(grouped.drawers.find((d) => d.key === "withinDay").items.map((c) => c.id), ["s3", "s1", "s2"]);
});

test("AC-5（#363）：条目 meta 行显示最后活跃时间，缺失时回落 createdAt", () => {
  const rt = makeRuntime({
    conversations: [
      makeConv("m1", { createdAt: ago(7 * D), lastActivityAt: ago(1 * H) }), // 活跃 1h 前 → 默认区
      makeConv("m2", { createdAt: ago(2 * H) }), // 无 lastActivityAt → 回落 createdAt，仍在默认区
    ],
  });
  rt.renderSessions();
  const metaOf = (id) => rt.sessionItemNodes.get(id).node.querySelector(".session-meta").textContent;
  assert.ok(metaOf("m1").endsWith(`T(${ago(1 * H)})`), `meta 显示最后活跃时间，实际：${metaOf("m1")}`);
  assert.ok(metaOf("m2").endsWith(`T(${ago(2 * H)})`), `无 lastActivityAt 回落 createdAt，实际：${metaOf("m2")}`);
});

// ── AC-7：默认区无标题 + 抽屉挂在列表上（分隔线由 .session-history-group 样式承担） ──

test("AC-7：默认区直接铺在列表里（无标题容器），抽屉紧随其后", () => {
  const rt = makeRuntime({
    conversations: [
      makeConv("f1", { createdAt: ago(1 * H) }),
      makeConv("d1", { createdAt: ago(5 * H) }),
    ],
  });
  rt.renderSessions();
  const kids = rt.body.children;
  // 默认区没有专属标题容器：行直接铺在列表里。
  const rowIdx = kids.findIndex((c) => String(c.className).split(/\s+/).includes("session-item"));
  const drawerIdx = kids.findIndex((c) => c.tagName === "DETAILS");
  assert.ok(rowIdx >= 0, "默认区行直接铺在列表里");
  assert.ok(drawerIdx > rowIdx, "抽屉排在默认区之后");
  assert.ok(!kids.some((c) => String(c.className).split(/\s+/).includes("session-default-heading")),
    "默认区没有自己的标题节点");
  assert.ok(String(kids[drawerIdx].className).split(/\s+/).includes("session-history-group"),
    "抽屉节点带 session-history-group（样式表里该节点有 border-top 分隔线）");
});

// ── AC-8：收起时不渲染行、不整表重建（节点复用） ────────────────────────────

test("AC-8：抽屉收起时清空组内会话行；重渲染时默认区行节点复用、不整表重建", () => {
  const rt = makeRuntime({
    conversations: [
      makeConv("f1", { createdAt: ago(1 * H) }),
      makeConv("d1", { createdAt: ago(5 * H) }),
      makeConv("d2", { createdAt: ago(6 * H) }),
    ],
  });
  rt.renderSessions();
  const dayRow = rt.sessionBucketNodes.get("withinDay").querySelector(".session-history-list").children[0];

  // 用户折叠「一天以内」→ toggle 里清空组内行（收起不渲染）。
  userToggle(rt.sessionBucketNodes.get("withinDay"), false);
  assert.equal(rt.sessionBucketNodes.get("withinDay").querySelector(".session-history-list").children.length, 0,
    "收起的抽屉不渲染组内会话行");

  // SSE 推送式重渲染：默认区行节点原样复用（引用不变，不是整表重建）。
  const f1Node = rt.sessionItemNodes.get("f1").node;
  rt.state.conversations.push(makeConv("f2", { createdAt: ago(30 * 60 * 1000) }));
  rt.renderSessions();
  assert.equal(rt.sessionItemNodes.get("f1").node, f1Node, "默认区已有行节点复用");
  assert.equal(defaultRows(rt.body).length, 2, "默认区新增一行（f1 复用 + f2 新增）");

  // 用户再展开「一天以内」→ toggle 里补渲染组内行。
  userToggle(rt.sessionBucketNodes.get("withinDay"), true);
  assert.equal(rt.sessionBucketNodes.get("withinDay").querySelector(".session-history-list").children.length, 2);
});