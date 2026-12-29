// #327 拆分：快照与增量渲染——快照差异比对 / 差量帧合并 / 增量应用到界面。
// 全局快照状态（state / agentsCache / schedulesCache）也住在这里：写入口收敛为 adoptSnapshot / applySnapshotFrame / applyResyncedSnapshot。

import { SSE_DELTA_VERSION, renderSessions, renderStatus, selected } from "../app.js";
import { renderActiveAgentStrip, renderActiveSessionsModal, renderProxyRoutesStrip } from "./active-sessions.js";
import { renderAwaitingInbox } from "./awaiting-inbox.js";
import { notifyConversationFinished } from "./notifications.js";
import { convHistoryCache, prunePendingConversations } from "./session-list.js";
import { trackUnreadConversations } from "./unread.js";
import { renderView } from "./views.js";
import { ensureFileBrowser, fileBrowser, filePanelOpen, renderFilePanels } from "./files.js";
import { refreshReportCachesIfStale, renderReportsPanels, reportPanelOpen } from "./reports.js";
import { maybeRefreshConversationDetail, observeConversationDetailStaleness } from "./sse.js";
import { patchTreeStatusDots, renderTree } from "./tree.js";

export let state = null;

export let agentsCache = {}; // project -> agent 列表（来自快照 agentsByProject）

export let schedulesCache = {}; // project -> schedule 列表

export function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** 维护态下的本地数据保留（票 #188 AC-1）。收到带维护标记的快照时，若服务端的
 *  列表字段是空占位形状（无上一份好快照的兜底），不用它覆盖本地已有的项目/会话/详情数据；
 *  非空数据照常采纳。没有维护标记的快照原样透传（AC-3：维护结束后实时快照直接驱动界面）。
 *  纯函数，便于按函数切出单测。 */
export function preserveSnapshotUnderMaintenance(prev, next) {
  if (!next || typeof next !== "object" || !next.maintenance) return next;
  if (!prev || typeof prev !== "object") return next;
  const isEmptyShape = (v) => v === undefined
    || (Array.isArray(v) && v.length === 0)
    || (v && typeof v === "object" && Object.keys(v).length === 0);
  const hasLocal = (v) => !isEmptyShape(v);
  const merged = { ...next };
  for (const key of [
    "projects", "conversations",
    "agentsByProject",
    "assistantByProject", "projectIcons", "projectReportsEnabled", "schedulesByProject", "availableTools",
  ]) {
    if (isEmptyShape(next[key]) && hasLocal(prev[key])) merged[key] = prev[key];
  }
  return merged;
}

// ─── 快照差异比对（P0-1）──────────────────────────────────────────────────────
// SSE 推送的是全量快照，但只有一小部分字段真正变化。这里算出差异，
// 让 SSE 刷新只 patch 受影响的部分，而不是四栏全量重建。
function sameJson(a, b) {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 比较前后两份快照，返回需要重建的部分。 */
export function diffSnapshot(prev, next) {
  const diff = {
    projects: false,
    agents: false,
    assistants: false, // 票 #180：助理定义（含名字）变化
    status: false,
    conversations: new Set(), // 字段发生变化的会话 id
    conversationList: false, // 会话增删（会影响第二栏的列表结构）
    reports: false, // 票 #452：报告开关变了要重绘左栏（📊 报告入口显隐）
  };
  if (!prev) {
    diff.projects = true;
    diff.agents = true;
    diff.status = true;
    diff.conversationList = true;
    return diff;
  }
  const prevProjects = prev.projects ?? [];
  const nextProjects = next.projects ?? [];
  if (prevProjects.length !== nextProjects.length || prevProjects.some((p, i) => p !== nextProjects[i])) {
    diff.projects = true;
  }
  if (!sameJson(prev.agentsByProject, next.agentsByProject)) diff.agents = true;
  // 票 #180 AC-7：助理定义（含名字）变了也要重绘树/会话列表/会话头部（改名后自动刷新）。
  if (!sameJson(prev.assistantByProject, next.assistantByProject)) diff.assistants = true;
  // 票 #452：报告开关变化只影响左栏「📊 报告」入口的显隐。
  if (!sameJson(prev.projectReportsEnabled, next.projectReportsEnabled)) diff.reports = true;
  // Agent / 助理运行状态变了也要重绘左栏（⚙ 转速/闪烁）
  if (!sameJson(prev.agentsStatus, next.agentsStatus)) diff.agents = true;
  if (!sameJson(prev.assistantStatus, next.assistantStatus)) diff.agents = true;
  if (!sameJson(prev.model, next.model) || prev.hasKey !== next.hasKey) diff.status = true;
  // 票 #188：维护标记出现/消失/换步骤都要重走状态栏 + 横幅渲染（AC-1/AC-3）。
  if (!sameJson(prev.maintenance ?? null, next.maintenance ?? null)) diff.status = true;

  const prevMap = new Map((prev.conversations ?? []).map((c) => [String(c.id), c]));
  const nextMap = new Map((next.conversations ?? []).map((c) => [String(c.id), c]));
  for (const [id, conv] of nextMap) {
    const before = prevMap.get(id);
    if (!before) {
      diff.conversationList = true;
      continue;
    }
    if (before.status !== conv.status || before.title !== conv.title
      || before.actorType !== conv.actorType || before.actorName !== conv.actorName
      || before.source !== conv.source || before.project !== conv.project) {
      diff.conversations.add(id);
    }
  }
  for (const id of prevMap.keys()) {
    if (!nextMap.has(id)) diff.conversationList = true;
  }
  return diff;
}

/** 会话是否处于「正在干活」状态（这类会话的内容会持续变化；排队中等额度、工具卡死处置中也算）。 */
export function isActiveConversationStatus(status) {
  return status === "running" || status === "waiting-tool" || status === "queued" || status === "stuck";
}

/**
 * 把快照差异应用到界面（P0-1）。
 * 只重建真正受影响的部分：项目树 / 会话列表 / 会话头部。
 */
export function applySnapshotDiff(prev, diff) {
  // 票 #316 AC-1：观察本帧里所有会话的运行态↔空闲态跃迁——未选中的
  // 会话也要标 stale。放在文件/报告视图早退分支**之前**（票 #316
  // findings F-1）：用户在文件/报告面板期间，任意会话的运行态跃迁同样
  // 要被观察到；observe 只写 detailRefreshState、不渲染 DOM、不发请求
  // （AC-3），放在前面无副作用。
  observeConversationDetailStaleness(state, diff);
  // 文件 / 报告面板（票 #444：内联展开的树 + 第二栏元信息 + 第四栏预览）自己接管
  // #session-list 与 #task-graph；不能继续走下面的会话列表重绘，否则 agent 一跑起来
  // SSE 每隔几秒推一次，正在看的文件就被顶掉了。是否接管由面板打开态决定（同 render()）。
  const filesPanel = filePanelOpen();
  const reportsPanel = !filesPanel && reportPanelOpen();
  if (filesPanel || reportsPanel) {
    if (diff.status) renderStatus();
    if (diff.projects || diff.agents || diff.assistants || diff.reports) renderTree();
    // 票 #741 AC-5：仅会话状态变化时只 patch 左栏 actor 行状态点，
    // 不重建整树（避免丢滚动 / 折叠态）。
    else if (diff.conversations.size > 0) patchTreeStatusDots();
    if (diff.conversations.size > 0 || diff.conversationList || diff.agents) renderActiveAgentStrip();
    renderProxyRoutesStrip(); // 票 #611：顶栏代理路由区随快照同步更新（TTL 门控拉取）
    renderActiveSessionsModal(); // 票 #96/#277：SSE 驱动弹窗实时更新
    renderAwaitingInbox(); // 票 #651：待人工信箱（入口角标 + 开着时的弹窗）随快照更新
    if (diff.projects || diff.conversationList) refreshReportCachesIfStale();
    if (filesPanel) {
      ensureFileBrowser(fileBrowser.project);
      renderFilePanels();
    } else {
      renderReportsPanels();
    }
    return;
  }
  if (diff.status) renderStatus();
  if (diff.projects || diff.agents || diff.assistants || diff.reports) renderTree();
  // 票 #741 AC-5：仅会话状态变化时只 patch 左栏 actor 行状态点，不重建整树。
  else if (diff.conversations.size > 0) patchTreeStatusDots();
  if (diff.conversations.size > 0 || diff.conversationList || diff.agents) renderActiveAgentStrip();
  renderProxyRoutesStrip(); // 票 #611：顶栏代理路由区随快照同步更新（TTL 门控拉取）
  renderActiveSessionsModal(); // 票 #96/#277：SSE 驱动弹窗实时更新
  renderAwaitingInbox(); // 票 #651：待人工信箱（入口角标 + 开着时的弹窗）随快照更新
  // 报告数据不在快照里，靠 TTL 自己刷新（agent 刚发完报告能很快看到）。
  if (diff.projects || diff.conversationList) refreshReportCachesIfStale();
  if (diff.conversations.size > 0 || diff.conversationList || diff.assistants) renderSessions();
  if (selected?.type !== "conversation") return;
  const key = String(selected.id);
  const conv = state.conversations.find((c) => String(c.id) === key);
  if (!conv) {
    // 会话已被删除：重建视图显示占位文案。
    renderView();
    return;
  }
  // 标题 / 状态变化需要更新头部（终止按钮可用性等）；助理改名后老会话也刷新（票 #180 AC-8）。
  if (diff.conversations.has(key) || diff.conversationList || diff.assistants) renderView();
  maybeRefreshConversationDetail(conv);
}

// 本端已持有的静态块版本（{ 块名: 版本 }），来自 /api/state 或历次 SSE 合并。
export let heldStaticVersions = {};

/** 会话集合增量合并（票 #164 AC-2）：
 *  - changed：按 id 原位替换（列表顺序保持稳定）；
 *  - added：追加到尾部（已存在同 id 则跳过，removed 里的不重新加回）；
 *  - removed：按 id 移除。
 * 非法条目（非对象 / 无 id）一律跳过，不污染本地列表。 */
function mergeConversationDelta(list, conv) {
  const base = Array.isArray(list) ? list : [];
  const changedById = new Map();
  for (const c of Array.isArray(conv?.changed) ? conv.changed : []) {
    if (c && typeof c === "object" && c.id !== undefined) changedById.set(String(c.id), c);
  }
  const removed = new Set();
  for (const id of Array.isArray(conv?.removed) ? conv.removed : []) removed.add(String(id));
  const kept = [];
  const present = new Set();
  for (const c of base) {
    const id = c && typeof c === "object" && c.id !== undefined ? String(c.id) : null;
    if (id !== null && removed.has(id)) continue;
    const merged = id !== null && changedById.has(id) ? changedById.get(id) : c;
    kept.push(merged);
    if (id !== null) present.add(id);
  }
  for (const c of Array.isArray(conv?.added) ? conv.added : []) {
    if (!c || typeof c !== "object" || c.id === undefined) continue;
    const id = String(c.id);
    if (present.has(id) || removed.has(id)) continue;
    present.add(id);
    kept.push(c);
  }
  return kept;
}

/** 合并一条 SSE 推送。自包含（不读外部状态），便于按函数切出单测。
 *  返回 { state, held }：state 是合并后的完整快照；held 是更新后的已持有版本。
 *  三种帧（票 #57 / #164）：
 *  - 全量帧 { dynamic, static? }：dynamic 整包覆盖，静态块按块并入；
 *  - 差量帧 { delta, conv?, fields?, removedFields?, static? }：会话集合按变更集合并，
 *    fields 整键覆盖，removedFields 删除本地键（票 #164）；
 *  - 旧版全量快照（既无 dynamic 也无 static 键）原样透传。
 *  静态块的 data 字段名与快照字段名一致（agentsByProject / …），直接并入；
 *  未变化的块不动，本地副本保留。 */
export function mergeSnapshotPayload(prev, payload, held) {
  const heldNext = { ...(held ?? {}) };
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { state: payload, held: heldNext };
  }
  // 差量帧（票 #164）：服务端只推了真正变的部分，合并成本地完整状态。
  // 票 #226：严格比对 SSE_DELTA_VERSION，避免未来裸快照偶然带数字 delta 字段被误判为差量帧。
  if (payload.delta === SSE_DELTA_VERSION) {
    const next = { ...(prev ?? {}) };
    if (payload.conv && typeof payload.conv === "object") {
      next.conversations = mergeConversationDelta(next.conversations, payload.conv);
    }
    if (payload.fields && typeof payload.fields === "object") Object.assign(next, payload.fields);
    if (Array.isArray(payload.removedFields)) {
      for (const key of payload.removedFields) delete next[key];
    }
    if (payload.static && typeof payload.static === "object") {
      for (const [name, entry] of Object.entries(payload.static)) {
        if (!entry || typeof entry !== "object" || typeof entry.version !== "string") continue;
        heldNext[name] = entry.version;
        if (entry.data && typeof entry.data === "object") Object.assign(next, entry.data);
      }
    }
    next.staticVersions = { ...heldNext };
    return { state: next, held: heldNext };
  }
  if (!("dynamic" in payload) && !("static" in payload)) {
    return { state: payload, held: heldNext };
  }
  const next = { ...(prev ?? {}) };
  if (payload.dynamic && typeof payload.dynamic === "object") Object.assign(next, payload.dynamic);
  if (payload.static && typeof payload.static === "object") {
    for (const [name, entry] of Object.entries(payload.static)) {
      if (!entry || typeof entry !== "object" || typeof entry.version !== "string") continue;
      heldNext[name] = entry.version;
      if (entry.data && typeof entry.data === "object") Object.assign(next, entry.data);
    }
  }
  next.staticVersions = { ...heldNext };
  return { state: next, held: heldNext };
}

/** 从完整快照（/api/state / resync）记下静态块版本，作为下次 SSE 连接的 sv= 回报。 */
export function rememberStaticVersions(snapshot) {
  const versions = snapshot && typeof snapshot === "object" ? snapshot.staticVersions : null;
  heldStaticVersions = versions && typeof versions === "object" ? { ...versions } : {};
  return snapshot;
}

/** 快照接管（state 的唯一写入口之一）：更新全局快照与由其派生的项目级缓存。
 *  票 #327 拆分：原先散落在 refresh / resyncSnapshot / SSE onmessage 里的三行赋值收敛到这里。 */
export function adoptSnapshot(next) {
  state = next;
  agentsCache = state.agentsByProject ?? {};
  schedulesCache = state.schedulesByProject ?? {};
  // 票 #384：新快照带出同 id 的真实会话后移除新建乐观占位（真实数据优先）。
  prunePendingConversations(next);
}

/** 应用一帧 SSE 数据（票 #327 拆分：从 connectSse 的 onmessage 原样搬出）。
 *  动静分离合并 → 维护保留 → diff → 接管快照 → 未读跟踪 → 增量渲染。 */
export function applySnapshotFrame(incoming) {
  const prev = state;
  // 动静分离推送：合并到本地完整快照（未变化的静态块保留本地副本）；
  // 旧版全量快照原样透传。
  const merged = mergeSnapshotPayload(prev, incoming, heldStaticVersions);
  heldStaticVersions = merged.held;
  // 票 #188 AC-1：维护标记快照的空占位不覆盖本地已有数据。
  const next = preserveSnapshotUnderMaintenance(prev, merged.state);
  const diff = diffSnapshot(prev, next);
  adoptSnapshot(next);
  const unread = trackUnreadConversations(state.conversations);
  if (unread.changed) diff.agents = true;
  for (const conv of unread.finished) notifyConversationFinished(conv);
  applySnapshotDiff(prev, diff);
}

/** 拉一次全量快照并整包接管本地状态（票 #327 拆分：从 resyncSnapshot 的回调原样搬出）。 */
export function applyResyncedSnapshot(next) {
  if (!next || !Array.isArray(next.conversations)) return;
  const merged = preserveSnapshotUnderMaintenance(state, next);
  if (!merged) return;
  rememberStaticVersions(merged);
  // 票 #167：重建连接时重拉快照，历史会话缓存一并作废，
  // 下次 renderSessions 会按当前 actor 重新补拉（及时反映外部删除）。
  convHistoryCache.clear();
  const prev = state;
  const diff = diffSnapshot(prev, merged);
  adoptSnapshot(merged);
  applySnapshotDiff(prev, diff);
}
