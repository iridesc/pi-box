// 票 #316（父 spec #310）：会话详情刷新状态机（AC-1~AC-5）。
//
// 背景：旧实现有两处缺陷——
// 1. SSE 帧只对「当前选中的会话」观察运行态↔空闲态跃迁，用户切走期间
//    会话跑完后节流记录永远停在 running，点回来正文停在「Agent 正在处理…」；
// 2. 缺省记录把「未知」当「已知」（`?? { lastFetch: 0, status: conv.status }`），
//    空闲时首次打开的会话 active === wasActive 且 !active → 直接 return，
//    此后永远不再刷新。
// 本票把「任意会话跃迁标 stale」与「首载建立已知状态基线」锁进回归测试。
//
// 沿用既有 seam（与 conversation-detail-polling.test.mjs 同一口径）：
// 从前端源码按函数/常量名切出真实实现，注入可注入的假接口，不依赖浏览器。

import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource } from "./frontend-source.mjs";

const source = await loadFrontendSource();

function sliceFunction(name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `前端源码里找不到函数 ${name}`);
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
      if (depth === 0) return source.slice(anchor, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完（花括号不配平）`);
}

function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `前端源码里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

// 状态机的真实实现（逐字切片）+ 渲染/加载边界用计数桩替换：
// 本票只锁状态机判定；真实详情合并（尾部/增量/更早翻页）由
// conversation-detail-polling.test.mjs 继续覆盖。
const SLICED_FUNCTIONS = [
  "isActiveConversationStatus",
  "maybeRefreshConversationDetail",
  "refreshConversationDetail",
  "observeConversationDetailStaleness",
  "noteConversationDetailLoaded",
  "applySnapshotDiff",
];

function makeRuntime() {
  // selected / state 用可变容器注入：切片代码按 `selected?.type`、
  // `state.conversations` 读属性，测试里改容器即可模拟「用户切会话」。
  const selectedBox = { type: "conversation", id: "9" };
  const stateBox = { conversations: [] };
  const detailFetches = []; // { id, force }：refreshConversationDetail 发出的详情请求
  const contextFetches = [];
  const renderCalls = { view: 0, status: 0, tree: 0, sessions: 0, statusDots: 0 };
  const noop = () => {};
  const runtime = new Function(
    "selected", "state", "loadContextSummary", "loadConversationDetail",
    "renderView", "renderStatus", "renderTree", "renderSessions", "patchTreeStatusDots",
    "renderActiveAgentStrip", "renderActiveSessionsModal", "renderProxyRoutesStrip", "renderAwaitingInbox",
    "refreshReportCachesIfStale", "ensureFileBrowser", "fileBrowser", "renderFilePanels", "renderReportsPanels",
    "filePanelOpen", "reportPanelOpen",
    `
    const conversationDetailCache = new Map();
    const detailRefreshState = new Map();
    ${sliceConst("DETAIL_POLL_ACTIVE_MS")}
    ${SLICED_FUNCTIONS.map(sliceFunction).join("\n")}
    return {
      conversationDetailCache, detailRefreshState, DETAIL_POLL_ACTIVE_MS,
      maybeRefreshConversationDetail, refreshConversationDetail,
      observeConversationDetailStaleness, noteConversationDetailLoaded,
      applySnapshotDiff,
    };
    `,
  );
  const rt = runtime(
    selectedBox, stateBox,
    async (key) => { contextFetches.push(String(key)); },
    async (id, opts) => { detailFetches.push({ id: String(id), force: Boolean(opts?.force) }); },
    () => { renderCalls.view += 1; },
    () => { renderCalls.status += 1; },
    () => { renderCalls.tree += 1; },
    () => { renderCalls.sessions += 1; },
    () => { renderCalls.statusDots += 1; }, // 票 #741 AC-5：只 patch 左栏状态点。
    noop, noop, noop, noop, noop, noop, { project: "proj-a" }, noop, noop,
    // 票 #444：面板打开态由 filePanelOpen / reportPanelOpen 决定（内联树 + 元信息面板）。
    // 本票只验证「文件/报告面板接管时 SSE 早退分支」的 stale 观察，所以这里复刻
    // 「selected.type 为 files/reports 即面板开着」的旧语义，跑真实切片逻辑的是这两个函数本身。
    () => selectedBox.type === "files",
    () => selectedBox.type === "reports",
  );
  return { ...rt, selected: selectedBox, state: stateBox, detailFetches, contextFetches, renderCalls };
}

/** 构造一个只含会话字段变化的 diff（与 diffSnapshot 的输出形状一致）。 */
function conversationDiff(ids) {
  return {
    projects: false, agents: false, assistants: false, status: false,
    conversations: new Set(ids), conversationList: false,
  };
}

/** 模拟用户切会话：selected 在 runtime 里是注入的可变容器，原地改属性。 */
function selectConversation(rt, id) {
  rt.selected.type = "conversation";
  rt.selected.id = id;
}

/** 详情已加载过并建立基线（首载成功后的状态）。 */
function loadBaseline(rt, key, status) {
  rt.conversationDetailCache.set(key, { entries: [] });
  rt.noteConversationDetailLoaded(key, status);
}

// ── AC-1：未选中会话的跃迁也标 stale，随后被选中时必然触发一次详情拉取 ──────

test("AC-1：SSE 帧里未选中会话 running→idle 被标 stale（不发请求），随后选中时必拉一次详情", () => {
  const rt = makeRuntime();
  loadBaseline(rt, "7", "running");
  loadBaseline(rt, "9", "running");
  rt.state.conversations = [
    { id: 7, status: "idle" }, // 用户切走期间跑完了
    { id: 9, status: "running" },
  ];
  // 当前选中的是 9（makeRuntime 默认容器）。

  // SSE 帧到达：会话 7 的字段变化进入 diff.conversations。
  rt.applySnapshotDiff(null, conversationDiff(["7"]));
  assert.equal(rt.detailRefreshState.get("7").stale, true, "未选中会话的跃迁也要标 stale");
  assert.equal(rt.detailRefreshState.get("7").status, "idle", "基线 status 随观测更新");
  assert.equal(rt.detailFetches.length, 0, "标 stale 本身不触发任何请求（AC-3）");

  // 用户切回会话 7：下一帧应用时必然触发一次详情拉取。
  selectConversation(rt, "7");
  rt.applySnapshotDiff(null, conversationDiff(["7"]));
  const fetched7 = rt.detailFetches.filter((f) => f.id === "7");
  assert.equal(fetched7.length, 1, "被选中的 stale 会话必须触发恰好一次详情拉取");
  assert.equal(fetched7[0].force, true);
  assert.equal(rt.detailRefreshState.get("7").stale, false, "拉取后 stale 复位");
});

test("AC-1：运行态内部变化（running→waiting-tool）不算跃迁，不标 stale", () => {
  const rt = makeRuntime();
  loadBaseline(rt, "7", "running");
  rt.state.conversations = [{ id: 7, status: "waiting-tool" }];
  rt.observeConversationDetailStaleness(rt.state, conversationDiff(["7"]));
  assert.notEqual(rt.detailRefreshState.get("7").stale, true, "同为运行态不算跃迁");
  assert.equal(rt.detailFetches.length, 0);
});

test("AC-1/F-1：文件视图期间任意会话跃迁也标 stale，切回会话后必拉一次详情", () => {
  const rt = makeRuntime();
  loadBaseline(rt, "7", "running");
  // 用户处于文件视图（selected.type='files'）：applySnapshotDiff 走早退分支。
  rt.selected.type = "files";
  rt.state.conversations = [{ id: 7, status: "idle" }];
  rt.applySnapshotDiff(null, conversationDiff(["7"]));
  assert.equal(rt.detailRefreshState.get("7").stale, true, "文件视图期间的跃迁也要被观察（F-1）");
  assert.equal(rt.detailFetches.length, 0, "标 stale 本身不触发请求（AC-3）");

  // 用户切回会话 7：必须触发恰好一次详情拉取。
  selectConversation(rt, "7");
  rt.applySnapshotDiff(null, conversationDiff(["7"]));
  const fetched7 = rt.detailFetches.filter((f) => f.id === "7");
  assert.equal(fetched7.length, 1, "文件视图期间被标 stale 的会话切回后必拉一次");
  assert.equal(rt.detailRefreshState.get("7").stale, false, "拉取后 stale 复位");
});

test("AC-1/F-1：文件视图期间净状态不变的往返跃迁（running→idle→running）也能被检出", () => {
  const rt = makeRuntime();
  loadBaseline(rt, "7", "running");
  rt.selected.type = "files";
  // 帧 1：running→idle（标 stale）；帧 2：idle→running（净状态与基线相同，
  // 若 observe 未生效则永远不会刷新——正是本票要修的症状）。
  rt.state.conversations = [{ id: 7, status: "idle" }];
  rt.applySnapshotDiff(null, conversationDiff(["7"]));
  rt.state.conversations = [{ id: 7, status: "running" }];
  rt.applySnapshotDiff(null, conversationDiff(["7"]));
  assert.equal(rt.detailRefreshState.get("7").stale, true, "往返跃迁后 stale 必须保持");
  assert.equal(rt.detailFetches.length, 0, "文件视图期间仍零请求");

  selectConversation(rt, "7");
  rt.applySnapshotDiff(null, conversationDiff(["7"]));
  assert.equal(rt.detailFetches.filter((f) => f.id === "7").length, 1,
    "往返跃迁后的会话切回时必须拉一次，才能看到最终内容");
});

test("AC-1/F-1：报告视图（selected.type='reports'）期间跃迁同样标 stale", () => {
  const rt = makeRuntime();
  loadBaseline(rt, "7", "idle");
  rt.selected.type = "reports";
  rt.state.conversations = [{ id: 7, status: "running" }];
  rt.applySnapshotDiff(null, conversationDiff(["7"]));
  assert.equal(rt.detailRefreshState.get("7").stale, true, "报告视图期间的跃迁也要被观察");
  assert.equal(rt.detailFetches.length, 0);
});

// ── AC-2：首载后持有确定基线，不再把「未知」缺省成「当前 status」 ────────────

test("AC-2：空闲首次打开的会话建立基线后，状态变化能被标 stale（旧实现下永不刷新）", () => {
  const rt = makeRuntime();
  // 空闲时点开会话：首载成功 → noteConversationDetailLoaded 建立基线。
  loadBaseline(rt, "7", "idle");
  selectConversation(rt, "7");
  rt.state.conversations = [{ id: 7, status: "idle" }];

  // 空闲帧：无变化、无请求。
  rt.applySnapshotDiff(null, conversationDiff([]));
  assert.equal(rt.detailFetches.length, 0, "空闲且未标 stale：零请求");

  // 会话跑起来：observe 标 stale → maybeRefresh 立即拉。
  rt.state.conversations = [{ id: 7, status: "running" }];
  rt.applySnapshotDiff(null, conversationDiff(["7"]));
  assert.equal(rt.detailFetches.filter((f) => f.id === "7").length, 1, "基线后的跃迁必须触发拉取");

  // 跑完回空闲：再标 stale → 再拉一次（旧实现在这里永远不再刷新）。
  rt.state.conversations = [{ id: 7, status: "idle" }];
  rt.applySnapshotDiff(null, conversationDiff(["7"]));
  assert.equal(rt.detailFetches.filter((f) => f.id === "7").length, 2, "回空闲也要刷新到最终内容");
});

test("AC-2：没有基线时不把当前 status 缺省成已知——不伪造基线、不发请求", () => {
  const rt = makeRuntime();
  // 详情缓存在（如首载在途/降级路径）但基线未建立：状态机必须按「未知」处理。
  rt.conversationDetailCache.set("7", { entries: [] });
  selectConversation(rt, "7");
  rt.state.conversations = [{ id: 7, status: "idle" }];
  rt.maybeRefreshConversationDetail({ id: 7, status: "idle" });
  assert.equal(rt.detailRefreshState.has("7"), false, "缺省路径不得伪造已知状态基线");
  assert.equal(rt.detailFetches.length, 0);
  // observe 同样跳过无基线的会话：首载本身会拿到最新内容。
  rt.observeConversationDetailStaleness(rt.state, conversationDiff(["7"]));
  assert.equal(rt.detailRefreshState.has("7"), false);
  // 首载成功后基线建立，此后判定恢复工作。
  rt.noteConversationDetailLoaded("7", "idle");
  assert.equal(rt.detailRefreshState.get("7").stale, false);
  assert.equal(rt.detailRefreshState.get("7").status, "idle");
});

// ── AC-3：空闲会话零后台轮询保持不变 ─────────────────────────────────────────

test("AC-3：连续空闲期间详情请求数为 0，stale 标记本身也不发请求", () => {
  const rt = makeRuntime();
  loadBaseline(rt, "7", "idle");
  selectConversation(rt, "7");
  rt.state.conversations = [{ id: 7, status: "idle" }];

  // 连续多次例行动态检查（SSE 帧/独立轮询器都会走这里）：全部零请求。
  for (let i = 0; i < 5; i += 1) {
    rt.maybeRefreshConversationDetail({ id: 7, status: "idle" });
  }
  assert.equal(rt.detailFetches.length, 0, "空闲会话不得产生任何后台详情请求");

  // 跃迁被标 stale：只改状态机，仍零请求（请求只发生在被消费时）。
  rt.state.conversations = [{ id: 7, status: "running" }];
  rt.observeConversationDetailStaleness(rt.state, conversationDiff(["7"]));
  assert.equal(rt.detailFetches.length, 0, "标 stale 不触发请求");
});

// ── AC-4：既有行为不回归 ─────────────────────────────────────────────────────

test("AC-4：选中的运行中会话保持 500ms 级节流轮询", () => {
  const rt = makeRuntime();
  assert.equal(rt.DETAIL_POLL_ACTIVE_MS, 500, "节流窗口保持 500ms（本票不调间隔）");
  loadBaseline(rt, "7", "running");
  selectConversation(rt, "7");

  // 基线刚建立（lastFetch=now）：立即再查会被节流。
  rt.maybeRefreshConversationDetail({ id: 7, status: "running" });
  assert.equal(rt.detailFetches.length, 0, "节流窗口内的运行中轮询不发请求");

  // 把节流窗口推过：恢复轮询。
  const record = rt.detailRefreshState.get("7");
  record.lastFetch = Date.now() - rt.DETAIL_POLL_ACTIVE_MS - 1;
  rt.maybeRefreshConversationDetail({ id: 7, status: "running" });
  assert.equal(rt.detailFetches.length, 1, "超过节流窗口的运行中轮询必须发请求");
  assert.equal(rt.detailFetches[0].force, true);
});

test("AC-4：选中会话状态跃迁立即拉，不等节流窗口", () => {
  const rt = makeRuntime();
  loadBaseline(rt, "7", "running");
  selectConversation(rt, "7");
  rt.maybeRefreshConversationDetail({ id: 7, status: "running" }); // 建立 lastFetch=now
  // 刚跑完（基线仍在节流窗口内）：跃迁必须立即拉。
  rt.maybeRefreshConversationDetail({ id: 7, status: "idle" });
  assert.equal(rt.detailFetches.length, 1, "running→idle 跃迁立即刷新一次");
  // 回到空闲例行检查：零请求。
  rt.maybeRefreshConversationDetail({ id: 7, status: "idle" });
  assert.equal(rt.detailFetches.length, 1);
});