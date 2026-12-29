import { conversationDisplayTitle, selectConversation, selected } from "../app.js";
import { conversationBusy, deleteConversation, deletingConversations, submitConversationRename } from "./conversation-actions.js";
import { conversationTreeIndex, treeConversationStatus } from "./conversation-tree.js";
import { focusInlineRenameInput, makeInlineRenameInput } from "./inline-rename.js";
import { el, isActiveConversationStatus, state } from "./snapshot.js";
import { conversationStatusDotPresentation, unreadConversations } from "./unread.js";
import { formatDateTime } from "./views.js";
import { t } from "./i18n.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

// 会话列表节点缓存：conversation id -> { node, dot, titleText, meta, conv }
// 会话状态点/标题变化时只改文本与 class，不重建节点。
export const sessionItemNodes = new Map();

// 会话分组节点缓存：分组 key -> details 节点（折叠分组复用）。
export const sessionBucketNodes = new Map();

// 抽屉展开/折叠的用户手动选择：分组 key -> 是否展开（票 #160）。
// 列表重渲染时优先沿用这里的用户选择，不再每次强制重置；仅内存态，不跨页面刷新记忆。
export const sessionBucketOpen = new Map();

// ─── 会话列表按时间分桶（票 #160 / 父 spec #159；票 #363 基准改为最后活跃时间） ───
// 阈值为写死常量（spec 决策，本期不提供配置）：
// 默认区 = 待读 ∪ 活跃 ∪ 3 小时内活跃的普通会话；
// 抽屉 = 一天以内（3 小时～1 天）、一周以内（1 天～7 天）、更早（> 7 天或无合法时间）。
const SESSION_BUCKET_FRESH_MS = 3 * 3600 * 1000;

const SESSION_BUCKET_DAY_MS = 86400000;

const SESSION_BUCKET_WEEK_MS = 7 * 86400000;

// 抽屉自上而下顺序：一天以内 → 一周以内 → 更早。
// 票 #733：只存 key，渲染时 t()（AC-7）。
const SESSION_DRAWER_DEFS = [
  ["withinDay", "sessions.withinADay"],
  ["withinWeek", "sessions.withinAWeek"],
  ["older", "common.earlier"],
];

/** 会话最后活跃时间的毫秒时间戳；lastActivityAt 缺失回落 createdAt（票 #363），
 *  均无合法时间返回 null（分组口径见 spec #159）。 */
function conversationActivityMs(conversation) {
  const time = new Date(conversation.lastActivityAt ?? conversation.createdAt ?? 0).getTime();
  return Number.isFinite(time) && time > 0 ? time : null;
}

/**
 * 把一组会话划分进「默认区 + 三个时间抽屉」（纯函数，当前时间可注入，测试不依赖墙钟）。
 * - 默认区顺序：待读 → 活跃 → 普通（最后活跃在 3 小时内）；待读与活跃无论时间都常驻默认区，
 *   同时满足待读与活跃的按待读处理；
 * - 抽屉按最后活跃时间（票 #363，原为创建时间）落入且仅落入一个：一天以内（3 小时～1 天）、
 *   一周以内（1 天～7 天）、更早（> 7 天）；无合法时间的普通会话归入「更早」；
 * - 各块内按最后活跃时间倒序（同刻按 id 倒序，保证稳定）。
 */
export function bucketSessions(conversations, { now = Date.now(), isUnread } = {}) {
  const unreadOf = isUnread ?? (() => false);
  const groups = { unread: [], active: [], fresh: [], withinDay: [], withinWeek: [], older: [] };
  for (const conversation of conversations ?? []) {
    if (unreadOf(conversation)) { groups.unread.push(conversation); continue; }
    if (isActiveConversationStatus(conversation.status)) { groups.active.push(conversation); continue; }
    const activityMs = conversationActivityMs(conversation);
    if (activityMs === null) { groups.older.push(conversation); continue; }
    const age = now - activityMs;
    if (age > SESSION_BUCKET_WEEK_MS) groups.older.push(conversation);
    else if (age >= SESSION_BUCKET_DAY_MS) groups.withinWeek.push(conversation);
    else if (age >= SESSION_BUCKET_FRESH_MS) groups.withinDay.push(conversation);
    else groups.fresh.push(conversation);
  }
  const byActivityDesc = (a, b) => {
    const ta = conversationActivityMs(a) ?? 0;
    const tb = conversationActivityMs(b) ?? 0;
    if (tb !== ta) return tb - ta;
    return String(b.id ?? "").localeCompare(String(a.id ?? ""));
  };
  return {
    default: [...groups.unread.sort(byActivityDesc), ...groups.active.sort(byActivityDesc), ...groups.fresh.sort(byActivityDesc)],
    drawers: SESSION_DRAWER_DEFS.map(([key, labelKey]) => ({ key, label: t(labelKey), items: groups[key].sort(byActivityDesc) })),
  };
}

// ── 历史会话按需拉取（票 #167 快照瘦身）──
// 快照/SSE 通道的 conversations 只带「活跃 + 最近 N 条」（convCoverage 标记总量）；
// 其余历史会话按当前选中 actor 用游标接口 /api/conversations/query 分页拉全，
// 缓存在 convHistoryCache，渲染时与快照通道合并（同 id 以快照字段为准，快照更新鲜）。
// AC-2：分页拉到底才标记 done，列表在任意会话数下都完整呈现，不静默少显示。
// 票 #385：补拉由 dynamic.convCoverage 驱动（convSnapshotIncomplete），不再无条件打接口。
const CONV_HISTORY_TTL_MS = 60_000;

const CONV_HISTORY_PAGE_SIZE = 200;

let convHistoryInflight = null;

// actorKey -> { items: Map<id, conv>, done: boolean, fetchedAt: number }
export const convHistoryCache = new Map();

/** 快照会话列表是否为不完整子集（票 #385 AC-3：消费 convCoverage）。
 *  服务端随瘦身列表下发 { total, included, rule }；included < total 时
 *  列表缺历史会话，客户端必须按 actor 补拉。convCoverage 缺失或字段非法
 *  视为完整（不补拉）：服务端契约保证瘦身列表必带该标记。 */
export function convSnapshotIncomplete(snapshot) {
  const coverage = snapshot?.convCoverage;
  if (!coverage || typeof coverage !== "object") return false;
  return typeof coverage.included === "number"
    && typeof coverage.total === "number"
    && coverage.included < coverage.total;
}

// 新建会话的乐观并入（票 #384 AC-1/AC-2）：POST /api/role-conversations 已在服务端落库，
// 但 /api/state 走 staticFresh 重建要 1-2 秒，在途期间的旧快照/SSE 帧里没有新会话，
// renderSessions/renderConversation 会把刚选中的会话误报成「会话已不存在」。
// 创建成功后先并入占位会话，快照带出同 id 的真实会话时由 prunePendingConversations 移除。
// id -> 占位会话（只带渲染所需字段）。
export const pendingConversations = new Map();

/** actor 缓存键：项目 + 类型 + 身份，与端点过滤条件一一对应（AC-3 口径一致）。 */
export function actorConvCacheKey(actor) {
  return `${actor.project}\u0000${actor.actorType}\u0000${actor.agentPath ?? actor.actorName}`;
}

/** 快照通道里的会话是否属于该 actor：与服务端 query 过滤条件同口径（AC-3/AC-4）。 */
function convMatchesActor(conv, actor) {
  if (conv.project !== actor.project || conv.actorType !== actor.actorType) return false;
  if (actor.actorType === "agent") {
    return (conv.agentPath ?? conv.actorName) === (actor.agentPath ?? actor.actorName);
  }
  return true;
}

/** 合并后的 actor 会话列表：历史缓存 ∪ 快照通道 ∪ 新建占位（同 id 快照字段优先）。 */
export function actorConversationList(actor) {
  const byId = new Map();
  const cached = convHistoryCache.get(actorConvCacheKey(actor));
  if (cached) {
    for (const conv of cached.items.values()) byId.set(String(conv.id), conv);
  }
  for (const conv of state?.conversations ?? []) {
    if (convMatchesActor(conv, actor)) byId.set(String(conv.id), conv);
  }
  // 票 #384：新建占位立即参与列表（条目带 data-conv-id）；同 id 已有真实会话时以真实数据为准。
  for (const [id, pending] of pendingConversations) {
    if (byId.has(id) || !convMatchesActor(pending, actor)) continue;
    byId.set(id, pending);
  }
  return [...byId.values()];
}

/** 会话查找兜底（票 #167）：快照通道优先，再查历史缓存——
 *  选中的会话可能在瘦身窗口之外（历史会话被点开时快照里没有它）。
 *  最后兜底查新建占位（票 #384）：真实数据到达前不误报「会话已不存在」。 */
export function findConversationById(id) {
  const key = String(id);
  const inState = (state?.conversations ?? []).find((c) => String(c.id) === key);
  if (inState) return inState;
  for (const entry of convHistoryCache.values()) {
    const hit = entry.items.get(key);
    if (hit) return hit;
  }
  return pendingConversations.get(key) ?? null;
}

/** 票 #384：新建会话成功后乐观并入占位会话，并失效当前 actor 的历史缓存
 *  （AC-3：否则 60s TTL 内的 done 条目不触发重拉，列表看不到新会话）。 */
export function trackPendingConversation(actor, id) {
  const key = String(id);
  const identity = actor.agentPath ?? actor.actorName;
  pendingConversations.set(key, {
    id: key,
    project: actor.project,
    actorType: actor.actorType,
    actorName: identity,
    agentPath: actor.actorType === "agent" ? identity : null,
    agentDepth: actor.actorType === "agent" ? (actor.agentDepth ?? 1) : null,
    status: "idle",
    source: "manual",
    createdAt: new Date().toISOString(),
  });
  convHistoryCache.delete(actorConvCacheKey(actor));
}

/** 票 #384：快照带出同 id 的真实会话后移除占位（真实数据优先；adoptSnapshot 调用，幂等）。 */
export function prunePendingConversations(snapshot) {
  if (pendingConversations.size === 0) return;
  for (const conv of snapshot?.conversations ?? []) {
    pendingConversations.delete(String(conv.id));
  }
}

/** 从全部历史缓存里摘掉一个会话（删除成功后的前端清理，票 #123 AC-5 延伸）。
 *  新建占位一并摘掉（票 #384）：会话已被删除，占位不应继续冒充存在的会话。 */
export function dropConversationFromHistoryCaches(id) {
  const key = String(id);
  for (const entry of convHistoryCache.values()) entry.items.delete(key);
  pendingConversations.delete(key);
}

/**
 * 按需拉取：把该 actor 的历史会话游标接口翻页拉全（TTL 60s 内复用缓存）。
 * 返回 true 表示本次真的拉了新数据（调用方据此重绘）；失败保留旧缓存不报错
 * （AC-9：不打断会话页其它部分）。
 */
export async function ensureConvHistory(actor) {
  const key = actorConvCacheKey(actor);
  if (convHistoryInflight === key) return false;
  const cached = convHistoryCache.get(key);
  if (cached?.done && Date.now() - cached.fetchedAt < CONV_HISTORY_TTL_MS) return false;
  convHistoryInflight = key;
  try {
    const items = new Map(cached?.items);
    const params = new URLSearchParams({
      project: actor.project,
      actorType: actor.actorType,
      limit: String(CONV_HISTORY_PAGE_SIZE),
    });
    if (actor.actorType === "agent") params.set("agentPath", actor.agentPath ?? actor.actorName);
    let cursor = null;
    for (;;) {
      if (cursor !== null) params.set("cursor", cursor);
      const response = await fetch(`/api/conversations/query?${params}`);
      if (!response.ok) return false; // 失败：保留旧缓存，等下次触发重拉
      const data = await response.json();
      for (const conv of Array.isArray(data.conversations) ? data.conversations : []) {
        items.set(String(conv.id), conv);
      }
      cursor = typeof data.nextCursor === "string" ? data.nextCursor : null;
      if (cursor === null) break;
    }
    convHistoryCache.set(key, { items, done: true, fetchedAt: Date.now() });
    return true;
  } catch {
    return false; // 网络错误：保留旧缓存
  } finally {
    if (convHistoryInflight === key) convHistoryInflight = null;
  }
}

/** 创建一个会话列表条目节点（结构固定，后续只 patch 文本与 class）。
 *  票 #150 AC-1：行首不再有独立圆点；状态点在标题行末尾的操作按钮位，
 *  固定顺序 [状态点][重命名][删除]；无状态时不渲染状态点元素（懒创建）。 */
function createSessionItemNode(conversation) {
  const item = el("div", "session-item");
  item.dataset.convId = String(conversation.id);
  const titleDiv = el("div", "session-title");
  const titleText = el("span", "session-title-text");
  const renameBtn = el("button", "session-rename", "✎");
  renameBtn.type = "button";
  renameBtn.title = t("sessions.renameConversation");
  const deleteBtn = el("button", "session-delete", "🗑");
  deleteBtn.type = "button";
  deleteBtn.title = t("sessions.deleteConversation");
  // 票 #749：行内重命名的就地错误提示位（常驻行内，空文本不占视觉）。
  const titleError = el("span", "inline-rename-error", "");
  titleDiv.appendChild(titleText);
  titleDiv.appendChild(renameBtn);
  titleDiv.appendChild(deleteBtn);
  titleDiv.appendChild(titleError);
  item.appendChild(titleDiv);
  const meta = el("div", "session-meta");
  item.appendChild(meta);
  const entry = { node: item, dot: null, titleDiv, titleText, titleError, meta, conv: conversation, deleteBtn };
  renameBtn.onclick = (ev) => {
    ev.stopPropagation();
    startTitleInlineEdit(entry);
  };
  deleteBtn.onclick = (ev) => {
    ev.stopPropagation();
    // 忙碌时点击不触发确认、不发请求（AC-4）；禁用态下浏览器不会派发 click，这里再兜一层。
    deleteConversation(entry.conv, entry.deleteBtn);
  };
  item.onclick = () => {
    selectConversation(entry.conv.project, entry.conv);
  };
  return entry;
}

/** 票 #749：✎ 就地行内编辑 —— `.session-title-text` 原地换成输入框，
 *  Enter 提交 / Esc・blur 取消；空名与失败都就地提示（错误 span 常驻行内，
 *  空文本时不占视觉），成功后 refresh() 重绘新标题。 */
function startTitleInlineEdit(entry) {
  if (entry.editing) return;
  entry.editing = true;
  const current = conversationDisplayTitle(entry.conv);
  const error = entry.titleError;
  error.textContent = ""; // 清掉上一次失败的遗留提示
  const input = makeInlineRenameInput({
    value: current,
    placeholder: t("views.conversationName"),
    onEmpty: () => {
      error.textContent = t("common.nameCannotBeEmpty");
      input.focus();
    },
    onCancel: () => finishEdit(""),
    onCommit: (value) => {
      // 名称未变不发请求（AC-2）。
      if (value === current) { finishEdit(""); return; }
      submitConversationRename(entry.conv, value).then((result) => {
        finishEdit(result.ok ? "" : result.error);
      });
    },
  });
  function finishEdit(errorMessage) {
    if (!entry.editing) return;
    entry.editing = false;
    // titleText 文本由 patchSessionItemNode 随快照保持同步，这里只换回节点。
    input.replaceWith(entry.titleText);
    error.textContent = errorMessage;
  }
  entry.titleText.replaceWith(input);
  focusInlineRenameInput(input);
}

/** 只更新变化的字段：状态点形态、标题、meta 文本、选中态。
 *  票 #150 AC-2/AC-3：状态点常驻可见（不受悬停态影响），按映射懒创建/移除：
 *  无状态时不渲染元素；有色/悬停文字/无障碍标签（role="img" + aria-label）。 */
function patchSessionItemNode(entry, conversation) {
  entry.conv = conversation;
  // 票 #558 AC-1：状态点的 status / statusDetail 从会话树同源索引派生
  // （树上有节点用节点值；不在树上 = 非种子 = idle），不再直接读
  // conversations[] 的状态字段；unread / humanIntervened 仍取自会话条目。
  const treeStatus = treeConversationStatus(conversationTreeIndex(), conversation.id);
  const presentation = conversationStatusDotPresentation(
    { ...conversation, ...treeStatus },
    { unread: unreadConversations.has(String(conversation.id)) },
  );
  if (!presentation) {
    if (entry.dot) {
      entry.dot.remove();
      entry.dot = null;
    }
  } else {
    if (!entry.dot) {
      entry.dot = el("span", "session-status-dot");
      entry.dot.setAttribute("role", "img");
      // 顺序固定 [状态点][重命名][删除]：插在重命名按钮之前，不被悬停态挤走。
      entry.titleDiv.insertBefore(entry.dot, entry.titleDiv.children[1]);
    }
    const dotClass = `session-status-dot session-status-dot-${presentation.kind}`;
    if (entry.dot.className !== dotClass) entry.dot.className = dotClass;
    if (entry.dot.title !== presentation.label) entry.dot.title = presentation.label;
    if (entry.dot.getAttribute("aria-label") !== presentation.label) {
      entry.dot.setAttribute("aria-label", presentation.label);
    }
  }
  const title = conversationDisplayTitle(conversation);
  if (entry.titleText.textContent !== title) entry.titleText.textContent = title;
  // 票 #363 AC-5：meta 行时间由创建时间改为最后活跃时间（缺失回落 createdAt）。
  const activityAt = conversation.lastActivityAt ?? conversation.createdAt;
  const metaText = `${sessionSourceLabel(conversation)} · #${conversation.id}${activityAt ? ` · ${formatDateTime(activityAt)}` : ""}`;
  if (entry.meta.textContent !== metaText) entry.meta.textContent = metaText;
  const itemClass = selected?.type === "conversation" && selected.id === conversation.id ? "session-item selected" : "session-item";
  if (entry.node.className !== itemClass) entry.node.className = itemClass;
  // 🗑 的忙碌置灰态（AC-4）与请求在途禁用态（AC-3）随快照同步。
  if (entry.deleteBtn) {
    const busy = conversationBusy(conversation);
    const pending = deletingConversations.has(String(conversation.id));
    const disabled = busy || pending;
    if (entry.deleteBtn.disabled !== disabled) entry.deleteBtn.disabled = disabled;
    // #567：置灰由 CSS :disabled 规则接管，不再叠禁用 class；title 解释禁用原因。
    const tip = busy ? t("sessions.stopTheConversationFirst") : pending ? t("common.deleting") : t("sessions.deleteConversation");
    if (entry.deleteBtn.title !== tip) entry.deleteBtn.title = tip;
  }
}

/** 把一组会话渲染到容器：复用已有节点，按需插入/移除，避免整列表重建。 */
export function renderSessionItemsInto(container, conversations) {
  const present = new Set();
  let previous = null;
  for (const conversation of conversations) {
    const id = String(conversation.id);
    present.add(id);
    let entry = sessionItemNodes.get(id);
    if (!entry) {
      entry = createSessionItemNode(conversation);
      sessionItemNodes.set(id, entry);
    }
    patchSessionItemNode(entry, conversation);
    // 顺序不对时只做一次 insertBefore（移动已有节点不重建子树）。
    const expected = previous ? previous.nextSibling : container.firstChild;
    if (entry.node !== expected) container.insertBefore(entry.node, expected);
    previous = entry.node;
  }
  for (const child of [...container.children]) {
    const id = child.dataset.convId;
    if (id === undefined || present.has(id)) continue;
    child.remove();
    sessionItemNodes.delete(id);
  }
}

export function sessionSourceLabel(conversation) {
  if (conversation.source === "main") return t("sessions.projectMainConversation");
  if (conversation.source === "schedule") return t("common.schedules");
  if (conversation.source === "subagent") {
    const parentId = conversation.parentConversationId ?? "—";
    // 直接上级路径只有一处推导实现（后端 directParentAgentPath，随快照下发）。
    // 前端不再自己从父会话推导，避免两套逻辑漂移（票 #34）。
    const parentPath = conversation.parentAgentPath ?? null;
    if (parentPath) return t("session.sourceSubagentPath", { path: parentPath, id: parentId });
    return t("session.sourceSubagentAssistant", { id: parentId });
  }
  if (conversation.source === "manual") return t("sessions.createdManually");
  return conversation.owner ? t("sessions.backgroundConversation") : t("sessions.projectConversation");
}
