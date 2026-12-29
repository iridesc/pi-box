// 票 #318（父 spec #310）：会话详情刷新时机回归用例。
//
// 锁死「切走 → 会话跑完 → 点回」这条完整路径的详情刷新时机，
// 防止「正文停在『Agent 正在处理…』」再次回归（票 #315/#316/#317 之前的旧症状）。
// 与票 #316（状态机单测）、票 #317（入口一致性单测）互补：本票用**同一条
// 用户路径**把「跃迁标 stale → 选中必拉 → 合并后轮次闭合」串起来断言，
// 并覆盖「空闲首开会话后续跃迁仍被标 stale」（旧实现缺省记录 = 当前 status，
// 该路径下永不刷新）与「空闲零后台请求」（票 #56 约束）。
//
// 沿用既有 seam（与 conversation-detail-stale / conversation-select-entry /
// conversation-detail-polling 同一口径）：从前端源码按函数名切出真实实现
// （逐字），注入假 fetch 与最小 DOM 垫片，不依赖浏览器、不引入新依赖。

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

/** 切一个顶层 `const NAME = ...;` 声明。 */
function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `前端源码里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

// ── 最小 DOM 垫片（与 agent-process-flex / conversation-select-entry 同一套口径） ──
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

const SLICED_CONSTS = ["DETAIL_POLL_ACTIVE_MS"];

const SLICED_FUNCTIONS = [
  // 渲染边界（createSessionItemNode 依赖）。
  "el",
  // 详情加载链（AC-1 的增量合并、AC-4 的入口触发刷新）。
  "fetchConversationDetailPage", "mergeConversationDetail", "loadConversationDetail",
  // 刷新时机状态机（票 #316 的实现，本票按路径口径消费）。
  "isActiveConversationStatus", "maybeRefreshConversationDetail",
  "refreshConversationDetail", "noteConversationDetailLoaded",
  "observeConversationDetailStaleness",
  // 三个「点开会话」入口（票 #317 收敛后的统一入口）。
  "findConversationById", "selectConversation",
  "openConversationFromNotification", "jumpToActiveSessionRow",
  "createSessionItemNode",
];

function makeRuntime({ server }) {
  const { document } = createFakeDom();
  const stateBox = { conversations: [] };
  const convHistoryCache = new Map();
  const expandedProjects = new Set();
  const runtime = new Function(
    "document", "fetch", "state", "convHistoryCache", "expandedProjects", "selected",
    "render", "renderView", "loadContextSummary", "closeActiveSessionsModal", "setMobilePanel",
    // 票 #709 AC-3：selectConversation 统一强制展开后需持久化，这里给不写盘的桩。
    "saveExpandedProjects",
    `
    const DETAIL_PROTOCOL_VERSION = 2;
    const conversationDetailCache = new Map();
    const conversationDetailRequests = new Map();
    const detailRefreshState = new Map();
    ${SLICED_CONSTS.map(sliceConst).join("\n")}
    ${SLICED_FUNCTIONS.map(sliceFunction).join("\n")}
    return {
      conversationDetailCache, detailRefreshState, DETAIL_POLL_ACTIVE_MS,
      loadConversationDetail, maybeRefreshConversationDetail, refreshConversationDetail,
      noteConversationDetailLoaded, observeConversationDetailStaleness,
      selectConversation, openConversationFromNotification, jumpToActiveSessionRow,
      createSessionItemNode,
      getSelected: () => selected,
      setSelected: (next) => { selected = next; },
    };
    `,
  )(
    document, server.fetchImpl, stateBox, convHistoryCache, expandedProjects, null,
    () => {},
    () => {},
    async () => {},
    () => {},
    () => {},
    () => {},
  );
  return { ...runtime, stateBox, expandedProjects, document };
}

// ── 假服务端：与 #54/#317 服务端口径一致（尾部 / after= 增量 / before= 更早） ──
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
    /** 追加闭合轮次的最终 assistant 回复（stopReason 默认 stop）。 */
    appendFinalReply(text = "任务完成", stopReason = "stop") {
      nextId += 1;
      const entry = {
        id: String(nextId), conversationId: "7", kind: "pi.assistant", data: null,
        model: [{ role: "assistant", content: [{ type: "text", text }], stopReason, timestamp: nextId }],
      };
      entries.push(entry);
      return entry;
    },
  };
}

/** 等 refreshConversationDetail 的 fire-and-forget promise 链走完。 */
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

/** 合并后详情里该轮次是否闭合：最后一条 assistant 消息 stopReason 为 stop/endTurn。 */
function assertTurnClosed(rt, key = "7") {
  const entries = rt.conversationDetailCache.get(key).entries;
  const assistantEntries = entries.filter((e) => e.kind === "pi.assistant");
  assert.ok(assistantEntries.length > 0, "详情里必须有 assistant 消息");
  const lastMsg = assistantEntries.at(-1).model.at(-1);
  assert.ok(["stop", "endTurn"].includes(lastMsg.stopReason),
    `轮次未闭合：最后一条 assistant 消息 stopReason=${lastMsg.stopReason}`);
  return lastMsg;
}

// ── AC-1：切走 → 会话跑完 → 点回：必然一次详情请求，合并后轮次闭合 ────────

for (const stopReason of ["stop", "endTurn"]) {
  test(`AC-1：切走期间 running→idle，点回必发一次详情请求且轮次闭合（stopReason=${stopReason}）`, async () => {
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
    // 前提：轮次此刻未闭合（最后一条 assistant 是 toolUse）。
    assert.equal(rt.conversationDetailCache.get("7").entries.at(-1).model.at(-1).stopReason, "toolUse");

    // 用户切走（选中别的 actor），切走期间会话跑完。
    rt.setSelected({ type: "assistant", name: "其他角色" });
    const finalEntry = server.appendFinalReply("任务完成", stopReason);
    rt.stateBox.conversations = [{ id: 7, project: "proj-a", status: "idle" }];
    rt.observeConversationDetailStaleness(rt.stateBox, conversationDiff(["7"]));
    assert.equal(rt.detailRefreshState.get("7").stale, true, "前提：切走期间的跃迁已标 stale");
    assert.equal(server.detailRequests().length, 1, "标 stale 本身零请求");

    // 用户点回该会话（会话条目点击 = 真实入口）。
    const before = server.detailRequests().length;
    rt.createSessionItemNode({ id: 7, project: "proj-a", status: "idle" }).node.onclick();
    await settle();

    assert.equal(server.detailRequests().length, before + 1, "点回必须恰好发出一次详情请求");
    assert.notEqual(server.detailRequests().at(-1).after, null, "点回的拉取走 after= 增量游标");
    assert.ok(rt.conversationDetailCache.get("7").entries.some((e) => e.id === finalEntry.id),
      "最终回复必须进入合并后的详情");
    const lastMsg = assertTurnClosed(rt);
    assert.equal(lastMsg.stopReason, stopReason, "合并后详情即最终回复");
    assert.equal(rt.detailRefreshState.get("7").stale, false, "消费后 stale 复位");
  });
}

// ── AC-2：空闲首开的会话，后续状态变化仍被标 stale（旧实现缺省记录 = 当前 status，该路径永不刷新） ──

test("AC-2：空闲状态下首次打开的会话，之后 running/idle 跃迁都被标 stale 并被消费", async () => {
  const server = makeServer({
    initial: [
      { id: "1", conversationId: "7", kind: "pi.user", data: null,
        model: [{ role: "user", content: [{ type: "text", text: "跑一下" }], timestamp: 1 }] },
      { id: "2", conversationId: "7", kind: "pi.assistant", data: null,
        model: [{ role: "assistant", content: [{ type: "text", text: "先看一眼" }], stopReason: "toolUse", timestamp: 2 }] },
    ],
  });
  const rt = makeRuntime({ server });

  // 空闲时首次打开：无基线时状态机不得把当前 status 缺省成已知（旧实现在这里
  // 用 `{ status: conv.status }` 兜底，导致 active === wasActive 永远早退）。
  rt.setSelected({ type: "conversation", project: "proj-a", id: "7" });
  rt.stateBox.conversations = [{ id: 7, project: "proj-a", status: "idle" }];
  assert.equal(rt.detailRefreshState.has("7"), false, "首载前无基线");
  await rt.loadConversationDetail("7");
  rt.noteConversationDetailLoaded("7", "idle");
  assert.equal(rt.detailRefreshState.get("7").stale, false, "首载建立基线，不标 stale");

  // 会话跑起来：空闲→运行跃迁被标 stale（旧实现下这一步就不会发生）。
  rt.stateBox.conversations = [{ id: 7, project: "proj-a", status: "running" }];
  rt.observeConversationDetailStaleness(rt.stateBox, conversationDiff(["7"]));
  assert.equal(rt.detailRefreshState.get("7").stale, true, "空闲首开的会话跃迁也要标 stale");

  // 选中态例行检查消费 stale：立即拉一次（不等节流窗口）。
  const before = server.detailRequests().length;
  rt.maybeRefreshConversationDetail({ id: 7, status: "running" });
  await settle();
  assert.equal(server.detailRequests().length, before + 1, "stale 被消费：恰好一次拉取");
  assert.equal(rt.detailRefreshState.get("7").stale, false, "拉取后复位");

  // 跑完（运行期间产出最终回复）回空闲：再次标 stale、再次被消费。
  server.appendFinalReply("任务完成", "stop");
  rt.stateBox.conversations = [{ id: 7, project: "proj-a", status: "idle" }];
  rt.observeConversationDetailStaleness(rt.stateBox, conversationDiff(["7"]));
  assert.equal(rt.detailRefreshState.get("7").stale, true, "回空闲再次标 stale");
  const before2 = server.detailRequests().length;
  rt.maybeRefreshConversationDetail({ id: 7, status: "idle" });
  await settle();
  assert.equal(server.detailRequests().length, before2 + 1, "回空闲也拉一次到最终内容");
  assertTurnClosed(rt);
});

// ── AC-3：空闲会话零后台请求（延续票 #56 约束） ────────────────────────────

test("AC-3：选中空闲会话连续多帧无变化，后台详情请求数为 0", async () => {
  const server = makeServer({
    initial: [
      { id: "1", conversationId: "7", kind: "pi.user", data: null,
        model: [{ role: "user", content: [{ type: "text", text: "跑一下" }], timestamp: 1 }] },
    ],
  });
  const rt = makeRuntime({ server });
  await loadBaseline(rt, { running: false });
  rt.setSelected({ type: "conversation", project: "proj-a", id: "7" });
  rt.stateBox.conversations = [{ id: 7, project: "proj-a", status: "idle" }];
  const afterIdleOpen = server.detailRequests().length;

  // 连续多帧 SSE 例行动态检查（observe + maybeRefresh 都会被帧驱动走到）：零请求。
  for (let i = 0; i < 6; i += 1) {
    rt.observeConversationDetailStaleness(rt.stateBox, conversationDiff(["7"]));
    rt.maybeRefreshConversationDetail({ id: 7, status: "idle" });
    await settle();
  }
  assert.equal(server.detailRequests().length, afterIdleOpen,
    "空闲期间零后台详情请求（含节流窗口推过之后）");
  assert.equal(rt.detailRefreshState.get("7").stale, false, "空闲无跃迁：不标 stale");
});

// ── AC-4：三个点开入口一致：同一个选中入口、触发同一次刷新 ────────────────

test("AC-4：三个入口源码都收敛到 selectConversation（静态一致性）", () => {
  for (const name of ["openConversationFromNotification", "jumpToActiveSessionRow", "createSessionItemNode"]) {
    const body = sliceFunction(name);
    assert.match(body, /selectConversation\(/,
      `${name} 必须经统一选中入口 selectConversation`);
  }
  // selectConversation 自身是唯一强制刷新点：恰好一次 refreshConversationDetail。
  const selectBody = sliceFunction("selectConversation");
  assert.equal((selectBody.match(/refreshConversationDetail\(/g) ?? []).length, 1,
    "选中入口只触发一次刷新调用");
});

test("AC-4：会话条目 / 弹窗行 / 通知点击各触发恰好一次增量刷新且消费 stale", async () => {
  const triggers = {
    "会话条目点击": (rt) => {
      rt.createSessionItemNode({ id: 7, project: "proj-a", status: "idle" }).node.onclick();
    },
    "活跃弹窗行点击": (rt) => {
      rt.stateBox.conversations = [{ id: 7, project: "proj-a", status: "idle" }];
      rt.jumpToActiveSessionRow("7", "proj-a");
    },
    "通知点击": (rt) => {
      rt.openConversationFromNotification({ id: 7, project: "proj-a", status: "idle" });
    },
  };
  for (const [name, trigger] of Object.entries(triggers)) {
    const server = makeServer({
      initial: [
        { id: "1", conversationId: "7", kind: "pi.user", data: null,
          model: [{ role: "user", content: [{ type: "text", text: "跑一下" }], timestamp: 1 }] },
      ],
    });
    const rt = makeRuntime({ server });
    await loadBaseline(rt, { running: false });
    server.appendFinalReply();
    // 入口触发前置 stale（切走期间跑完的场景），验证入口刷新同时消费 stale。
    rt.detailRefreshState.set("7", { lastFetch: Date.now(), status: "running", stale: true });
    rt.stateBox.conversations = [{ id: 7, project: "proj-a", status: "idle" }];

    const before = server.detailRequests().length;
    trigger(rt);
    await settle();

    assert.deepEqual(rt.getSelected(), { type: "conversation", project: "proj-a", id: "7" },
      `${name}：selected 形态一致`);
    assert.equal(server.detailRequests().length, before + 1, `${name}：触发同一次（恰好一次）刷新`);
    assert.notEqual(server.detailRequests().at(-1).after, null, `${name}：刷新走增量游标`);
    assert.equal(rt.detailRefreshState.get("7").stale, false, `${name}：同一次刷新消费 stale`);
    assertTurnClosed(rt);
  }
});