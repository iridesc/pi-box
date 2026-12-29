// #327 拆分：SSE 与连接自愈——连接建立 / 心跳 / 看门狗 / 退避重连 / 全量兜底。

import { DETAIL_POLL_ACTIVE_MS, SSE_DELTA_VERSION, detailRefreshState, selected } from "../app.js";
import { loadContextSummary } from "./context-usage.js";
import { renderView } from "./views.js";
import { conversationDetailCache, loadConversationDetail } from "./conversation-body.js";
import { applyResyncedSnapshot, applySnapshotFrame, heldStaticVersions, isActiveConversationStatus, state } from "./snapshot.js";
import { t } from "./i18n.js";

/** 更新 SSE 连接状态指示器（票 #435：由 <h1>pi-box</h1> 表达，文字不动）。
 *  ok = header h1 默认蓝；reconnecting = 橙色 + sse-blink 闪烁（style.css）。 */
function updateSseIndicator(state, reason) {
  const elx = document.querySelector("header h1");
  if (!elx) return;
  if (state === "reconnecting") {
    elx.className = "sse-reconnecting";
    elx.title = t("sse.sseIsReconnectingReasonClickTo", { reason: reason ? `（${reason}）` : "" });
    elx.style.cursor = "pointer";
    elx.onclick = () => {
      sseRetry = 0;
      if (sseRetryTimer) {
        clearTimeout(sseRetryTimer);
        sseRetryTimer = null;
      }
      restartSse(t("sse.reconnectManually"));
    };
  } else {
    elx.className = "sse-ok";
    elx.title = t("sse.sseConnectedHeartbeatEvery15Seconds");
    elx.style.cursor = "default";
    elx.onclick = null;
  }
}

// ─── SSE ────────────────────────────────────────────────────────────────────
/**
 * 按需重拉会话的详情（P0-2）。
 * 之前每条 SSE 都会 force 重拉完整会话（400 轮 ≈ 299KB），即使内容毫无变化。
 * 现在：状态跃迁（空闲 ↔ 运行中）或被标 stale（票 #316：用户切走期间
 * 发生过的跃迁）时立即拉；运行中按 DETAIL_POLL_ACTIVE_MS 节流；
 * 空闲且未标 stale 的会话零后台请求。
 */
export function maybeRefreshConversationDetail(conv) {
  const key = String(conv.id);
  // 详情还没加载过：交给 renderConversation 的首次加载分支处理
  // （首载成功后经 noteConversationDetailLoaded 建立已知状态基线，票 #316 AC-2）。
  if (!conversationDetailCache.has(key)) return;
  // 没有基线时按「未知」处理，不再缺省把当前 status 当已知（票 #316 AC-2）。
  const record = detailRefreshState.get(key) ?? { lastFetch: 0 };
  const active = isActiveConversationStatus(conv.status);
  const wasActive = isActiveConversationStatus(record.status);
  const now = Date.now();
  // 状态跃迁或已被标 stale：内容一定变了，立即拉并重置基线。
  if (active !== wasActive || record.stale) {
    refreshConversationDetail(conv, now);
    return;
  }
  if (!active) return; // 空闲且未标 stale：内容不变，零后台请求。
  if (now - record.lastFetch < DETAIL_POLL_ACTIVE_MS) return;
  refreshConversationDetail(conv, now);
}

/** 票 #316 AC-1/AC-3：观察 SSE 帧里**任意会话**（含未选中的）的运行态 ↔ 空闲态
 *  跃迁，把发生过跃迁的会话标为「详情可能过期（stale）」。只改状态机、
 *  不发任何请求；stale 的消费在 maybeRefreshConversationDetail（选中/渲染时）。
 *  没有基线的会话跳过：详情还没加载过，首载本身会拿到最新内容（AC-2）。 */
export function observeConversationDetailStaleness(nextState, diff) {
  for (const id of diff.conversations) {
    const conv = nextState.conversations.find((c) => String(c.id) === id);
    const record = conv && detailRefreshState.get(id);
    if (!conv || !record) continue;
    if (isActiveConversationStatus(conv.status) === isActiveConversationStatus(record.status)) continue;
    detailRefreshState.set(id, { ...record, status: conv.status, stale: true });
  }
}

/** 票 #316 AC-2：详情首载成功后建立「已知状态」基线。
 *  状态机只在这之后开始判 stale；此前一律按未知处理，不把当前 status 缺省当已知。 */
export function noteConversationDetailLoaded(key, status) {
  detailRefreshState.set(String(key), { lastFetch: Date.now(), status, stale: false });
}

export function refreshConversationDetail(conv, now) {
  const key = String(conv.id);
  detailRefreshState.set(key, { lastFetch: now, status: conv.status, stale: false });
  // 上下文占用跟着一起刷：运行中 token 会涨，用户要能看到它涨到哪儿了。
  loadContextSummary(key, { force: true }).then(() => {
    if (selected?.type === "conversation" && String(selected.id) === key) renderView();
  }).catch(() => {});
  loadConversationDetail(conv.id, { force: true }).then(() => {
    if (selected?.type === "conversation" && String(selected.id) === key) renderView();
  }).catch(() => {});
}

// ── SSE 连接自愈 ─────────────────────────────────────────────────────────
// 浏览器只在「正常断开」时自动重连。以下三种情况它不重连、UI 也看不出来：
//   TCP 半开、服务端持续报错只剩 event: error、解析失败被判 fail the connection。
// 表现统一是「页面不动了，刷新才有结果」。所以这里自己看着办：
//   - 25s 收不到任何字节（心跳或数据都没有）→ 判定假死，重建连接；
//   - 心跳（具名事件帧，票 #163）与数据一样刷新「最后一次收到事件流的时间」：
//     只有心跳、没有数据变化的安静期不判死、不重连，指示器保持「已连接」；
//   - onerror 且 readyState 已是 CLOSED → 立即重建（1s/2s/5s/10s 退避）；
//   - 回到前台 / 网络恢复 → 检查一次；
//   - 指示器可点击，手动救。
const SSE_SILENCE_MS = 25000;

const SSE_BACKOFF_MS = [1000, 2000, 5000, 10000];

let sseSource = null;

let sseWatchdog = null;

let sseRetry = 0;

let sseRetryTimer = null;

let sseLastRxAt = Date.now();

let sseStarted = false;

// ── 重连恢复（票 #168，spec #162）──
// 事件流的增量通道自身就能恢复断线期间的状态，重连不再无条件拉全量：
//   - 新连接的首个 tick（1s）必推一帧完整 dynamic（服务端按连接维护基线，
//     首推无基线走全量帧），断线期间漏掉的会话新增/删除/字段变化全部补齐；
//   - sv= 回报已持有静态块版本，服务端只补缺失/变化的块。
// 全量 /api/state 只保留为兜底（票 #168 AC-2）：
//   1. 首屏加载：页面初始加载走 /api/state（refresh()，行为不变）；
//   2. 协议版本不兼容 / 增量缺失：连接建立后超过 SSE_RECOVERY_FALLBACK_MS
//      一帧数据帧都没收到（支持本协议的服务端必在首个 tick 推完整 dynamic 帧）
//      → 拉一次 /api/state 重建本地状态；
//   3. 连续失败上限（AC-4）：全量兜底在「一段连续没收到数据帧」内至多触发一次，
//      收到数据帧（增量通道恢复工作）才清除上限，连续重连失败不会反复拉全量。
const SSE_RECOVERY_FALLBACK_MS = 6000;

let sseRecoveryTimer = null;

let sseFullFallbackDone = false;

function closeSse() {
  if (sseRetryTimer) {
    clearTimeout(sseRetryTimer);
    sseRetryTimer = null;
  }
  if (sseRecoveryTimer) {
    clearTimeout(sseRecoveryTimer);
    sseRecoveryTimer = null;
  }
  if (sseSource) {
    sseSource.onmessage = null;
    sseSource.onerror = null;
    sseSource.onopen = null;
    try {
      sseSource.close();
    } catch {
      // 已经关了
    }
    sseSource = null;
  }
}

/** 全量快照兜底（票 #168）：一段连续没收到数据帧的失败至多拉一次全量；
 *  收到数据帧（增量通道恢复工作）后由 connectSse 清除上限。 */
function fullSnapshotFallback(reason) {
  if (sseFullFallbackDone) return;
  sseFullFallbackDone = true;
  resyncSnapshot();
}

/** 拉一次全量快照并整包接管本地状态（首屏加载 / 兜底路径用，票 #168 AC-2）。 */
function resyncSnapshot() {
  fetch("/api/state")
    .then((r) => (r.ok ? r.json() : null)) // 票 #188 AC-4：非 2xx 不当状态用
    .then((next) => applyResyncedSnapshot(next))
    .catch(() => {});
}

/** 重建连接（票 #168：不再先拉全量快照）。断线期间的变化由新连接自身补齐：
 *  首个 tick 推完整 dynamic 帧、sv= 只补缺失静态块；连数据帧都收不到时
 *  由 SSE_RECOVERY_FALLBACK_MS 超时兜底拉一次全量（一段失败内至多一次）。 */
function restartSse(reason) {
  closeSse();
  if (!sseStarted) return;
  const delay = SSE_BACKOFF_MS[Math.min(sseRetry, SSE_BACKOFF_MS.length - 1)];
  sseRetry += 1;
  updateSseIndicator("reconnecting", reason);
  sseRetryTimer = setTimeout(() => {
    sseRetryTimer = null;
    connectSse(true);
  }, delay);
}

/** 建立 SSE 连接。isReconnect=true（重连路径）时启动重连恢复兜底计时（票 #168）；
 *  首屏连接不启动：首屏加载本就拉过一次全量，安静期由看门狗判死后
 *  走重连路径再兜底。 */
function connectSse(isReconnect = false) {
  if (!sseStarted) return;
  closeSse();
  sseLastRxAt = Date.now();
  let es;
  try {
    // sv= 回报本端已持有的静态块版本；服务端只补发缺失/变化的块（票 #57）。
    // delta= 回报增量合并能力；服务端才会推差量帧（票 #164，旧服务端忽略此参数）。
    es = new EventSource(`/api/events?sv=${encodeURIComponent(JSON.stringify(heldStaticVersions))}&delta=${SSE_DELTA_VERSION}`);
  } catch {
    restartSse(t("sse.failedToCreateTheConnection"));
    return;
  }
  sseSource = es;
  // 重连恢复兜底（票 #168）：支持本协议的服务端必在首个 tick（1s）推完整
  // dynamic 帧；重连后超时一帧数据都没有 → 协议不兼容 / 增量缺失，
  // 全量兜底一次（一段连续失败内至多一次，AC-4）。
  if (isReconnect) {
    sseRecoveryTimer = setTimeout(() => {
      sseRecoveryTimer = null;
      if (!sseSource || sseSource.readyState === EventSource.CLOSED) return;
      fullSnapshotFallback(t("sse.noDataFrameReceivedAfterReconnecting"));
    }, SSE_RECOVERY_FALLBACK_MS);
  }
  es.onopen = () => {
    sseRetry = 0;
    sseLastRxAt = Date.now();
    updateSseIndicator("ok");
  };
  es.onmessage = (ev) => {
    sseLastRxAt = Date.now();
    sseRetry = 0;
    // 收到数据帧：增量通道在正常工作，撤掉全量兜底计时（票 #168）。
    if (sseRecoveryTimer) {
      clearTimeout(sseRecoveryTimer);
      sseRecoveryTimer = null;
    }
    let next;
    try {
      next = JSON.parse(ev.data);
    } catch {
      // 半截包：直接重连，别再拿坏数据去 diff（新连接首推的完整
      // dynamic 帧会补回坏帧覆盖的状态，票 #168）。
      restartSse(t("sse.receivedUnparseableData"));
      return;
    }
    // 增量通道恢复工作：清除「连续失败内全量兜底至多一次」的上限（票 #168 AC-4）。
    sseFullFallbackDone = false;
    // 票 #327 拆分：合并 → diff → 接管快照 → 未读跟踪 → 增量应用，整体搬入 snapshot.js。
    applySnapshotFrame(next);
    updateSseIndicator("ok");
  };
  es.onerror = () => {
    // readyState === CLOSED 表示浏览器已经放弃这条连接，不会自己再来
    if (es.readyState === EventSource.CLOSED) restartSse(t("sse.connectionClosed"));
    else updateSseIndicator("reconnecting");
  };
  // 心跳（票 #163）：服务端具名事件帧 event: heartbeat，每 15s 一帧。
  // 与数据帧一样刷新「最后一次收到事件流数据的时间」：安静期只有心跳时
  // 看门狗不判死、不重连；同时把可能处于退避重连中的指示器拉回「已连接」。
  es.addEventListener("heartbeat", () => {
    sseLastRxAt = Date.now();
    sseRetry = 0;
    updateSseIndicator("ok");
  });
}

/** 看门狗：连接对象可能还「OPEN」，但字节早就不来了。
 *  健康判据（票 #163）：「最近一次收到心跳或数据」超时；
 *  sseLastRxAt 由 onopen / 数据帧 / heartbeat 事件共同刷新，
 *  只有真正长时间收不到任何字节（连心跳都没有）才重建。 */
function startSseWatchdog() {
  if (sseWatchdog) clearInterval(sseWatchdog);
  sseWatchdog = setInterval(() => {
    if (!sseStarted) return;
    if (sseSource && sseSource.readyState === EventSource.CLOSED) {
      restartSse(t("sse.connectionClosed"));
      return;
    }
    if (Date.now() - sseLastRxAt > SSE_SILENCE_MS) {
      restartSse(t("sse.noHeartbeatOrDataForOver"));
    }
  }, 5000);
}

/** 会话详情轮询不该依赖 SSE：SSE 一静默，正在跑的会话就再也不刷新了。
 *  这里给它一个独立定时器，只对「当前选中且正在跑」的会话发请求。 */
let detailPoller = null;

function startDetailPoller() {
  if (detailPoller) clearInterval(detailPoller);
  detailPoller = setInterval(() => {
    if (document.hidden) return;
    if (selected?.type !== "conversation" || !state) return;
    const key = String(selected.id);
    const conv = state.conversations.find((c) => String(c.id) === key);
    if (!conv || !isActiveConversationStatus(conv.status)) return;
    if (!conversationDetailCache.has(key)) return; // 首次加载由 renderConversation 负责
    const record = detailRefreshState.get(key);
    if (record && Date.now() - record.lastFetch < DETAIL_POLL_ACTIVE_MS) return;
    maybeRefreshConversationDetail(conv);
  }, DETAIL_POLL_ACTIVE_MS);
}

/** 建立 SSE 连接。报告阅读页不需要它，所以包成函数，只在主界面调用。 */
export function startEventStream() {
  sseStarted = true;
  connectSse();
  startSseWatchdog();
  startDetailPoller();
  // 回到前台、网络恢复时主动检查一次：手机切回来最容易是假死状态。
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    if (!sseSource || sseSource.readyState === EventSource.CLOSED || Date.now() - sseLastRxAt > SSE_SILENCE_MS) {
      sseRetry = 0;
      restartSse(t("sse.pageBecameVisibleAgain"));
    }
  });
  window.addEventListener("online", () => {
    sseRetry = 0;
    restartSse(t("sse.networkRecovered"));
  });
  return () => closeSse();
}
