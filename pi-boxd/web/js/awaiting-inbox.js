// 「人类信箱」（票 #651 / spec #646，票 #659 改名）：人工介入（awaiting-human）在人这一侧的入口。
//
// 核心不变量（spec #646）：通知存在 ⟺ parked 举手槽 ⟺ statusDetail === "waiting-human"。
// 三者是同一份 durable 事实——本模块只从快照 conversations 里筛
// statusDetail === "waiting-human"（AC-2，不新起全量扫描）；摘要 / 选项来自
// 随快照下发的 awaiting 字段（同一槽位 details，AC-3）。
// 条目出现 / 消失完全由快照驱动（AC-6）：点选项 → 槽 done → 下一帧快照里条目自然消失。
// 票 #705 AC-4/AC-5：无已阅概念——未读数 = 条目数（消息在就亮），
// 只有条目真的被处理掉（槽 done）才熄灭；本地已阅账本已删除，不留死状态。
// 票 #721 AC-1：条目数为 0 时整个入口按钮隐藏（全局 .hidden display:none，不占位）；
// >0 时显示、角标显条数（红闪判据照 #705 不变）；显隐翻转后重摆顶栏组合（AC-2/AC-3）。

import { conversationDisplayTitle, selectConversation } from "../app.js";
import { el, state } from "./snapshot.js";
// 票 #721 AC-2/AC-3：入口显隐翻转后重摆「头像条 | 竖线 | 信箱」组合与路由区锚点。
import { relayoutHeaderAfterInboxVisibilityChange } from "./active-sessions.js";
// 票 #662 AC-3：正文 MD 渲染复用会话正文的既有管线（markdownBlock），不自写解析。
import { markdownBlock } from "./conversation-body.js";
import { t } from "./i18n.js";

/** 纯函数（AC-2/AC-3）：快照 → 信箱条目。
 *  筛选判据唯一：statusDetail === "waiting-human"（核心不变量，无第二份存储）；
 *  摘要 / 选项来自该会话随快照下发的 awaiting 字段（= parked 槽 details）。
 *  输出按会话 id 升序（确定性）。
 *  票 #705 AC-5：不再接收已阅账本，条目不带 read 字段（无已阅概念）。 */
export function deriveAwaitingInbox(snapshot) {
  const conversations = Array.isArray(snapshot?.conversations) ? snapshot.conversations : [];
  const items = [];
  for (const conv of conversations) {
    if (conv?.statusDetail !== "waiting-human") continue;
    const awaiting = conv?.awaiting ?? {};
    const requestId = typeof awaiting.requestId === "string" ? awaiting.requestId : null;
    items.push({
      conversationId: String(conv.id),
      project: conv.project ?? "",
      actorName: conv.actorName ?? null,
      title: conv.title ?? null,
      question: typeof awaiting.question === "string" ? awaiting.question : "",
      options: (Array.isArray(awaiting.options) ? awaiting.options : []).filter((o) => typeof o === "string"),
      // 票 #662 AC-1/AC-3：补充背景随快照下发（服务端已截到 1000 字）；
      // 缺失 / 非字符串 → null（详情区不显示该块）。截断只在服务端做一次（SSOT）。
      context: typeof awaiting.context === "string" ? awaiting.context : null,
      requestId,
    });
  }
  return items.sort((a, b) => Number(a.conversationId) - Number(b.conversationId));
}

/** 未读数（AC-1 角标，票 #705 AC-4）：= 信箱条目数（消息在就亮，不看已阅）。
 *  只在条目消失（槽 done → 快照里没有 waiting-human）时减小。 */
export function awaitingUnreadCount(items) {
  return items.length;
}

/** 顶栏入口显隐 + 徽标 + 弹窗（开着时）的同步重绘。签名未变不动 DOM
 *  （SSE 高频推送下避免反复重建，同头像条口径）。
 *  票 #721 AC-1/AC-2：条目数为 0 时整个入口 hidden（全局 .hidden
 *  display:none，不占位；⚙ 设置在 flex 流内位置不变）；>0 时显示。 */
export function renderAwaitingInbox() {
  const entry = document.getElementById("awaiting-inbox-entry");
  if (!entry) return;
  const items = deriveAwaitingInbox(state);
  const unread = awaitingUnreadCount(items);
  const signature = JSON.stringify(items);
  // 票 #721 AC-1：入口整体显隐 = 条目数是否为零（与角标同一判据）。
  const wasHidden = entry.classList.contains("hidden");
  const hidden = unread === 0;
  entry.classList.toggle("hidden", hidden);
  const badge = document.getElementById("awaiting-inbox-badge");
  if (badge) {
    badge.textContent = String(unread);
    // 未读数为 0 时角标不显示（AC-1）。
    badge.classList.toggle("hidden", unread === 0);
  }
  if (entry.dataset.signature !== signature) {
    entry.dataset.signature = signature;
    entry.title = unread > 0 ? t("inbox.humanInboxCountItemsWaitingFor", { count: unread }) : t("inbox.humanInboxNothingPendingRightNow");
  }
  const modal = document.getElementById("awaiting-inbox-modal");
  // 票 #721 AC-4：弹窗开着且条目归零时保持既有空态占位（确定、不崩）；
  // 入口按钮已随条目归零隐藏，用户用 × / 点弹窗外关闭。
  if (modal && !modal.classList.contains("hidden")) renderAwaitingInboxModal(items);
  // 票 #721 AC-2/AC-3：仅在显隐真正翻转后重摆顶栏组合（竖线 / 头像条 /
  // 路由区锚点 / 两侧预留按隐藏态口径回落）；未翻转不做多余实测。
  if (wasHidden !== hidden) relayoutHeaderAfterInboxVisibilityChange();
}

// 票 #662 AC-2：左列选中的条目（按会话 id）。纯前端视图状态：
// 选中项随快照消失时回落首条（见 renderAwaitingInboxModal），无服务端真相。
let selectedAwaitingConversationId = null;

/** 弹窗两栏重绘（票 #662 AC-2/AC-3）：左列消息列表（一行一条：question + 哪个 Agent，
 *  选中高亮；票 #705 AC-6：无已阅降级，条目一律同一样式）；
 *  右列选中条目的正文（question + context，MD 渲染）+ 选项按钮 + 打开会话。
 *  签名未变不动 DOM（同既有口径，SSE 高频推送下避免反复重建）。 */
function renderAwaitingInboxModal(items) {
  const nav = document.getElementById("awaiting-inbox-nav");
  const detail = document.getElementById("awaiting-inbox-detail");
  if (!nav || !detail) return;
  // 选中回落：选中条目已不在箱里（被处理 / 首帧）→ 选第一条；空箱置 null。
  if (!items.some((item) => item.conversationId === selectedAwaitingConversationId)) {
    selectedAwaitingConversationId = items.length > 0 ? items[0].conversationId : null;
  }
  const signature = JSON.stringify({ items, selected: selectedAwaitingConversationId });
  if (nav.dataset.signature === signature) return;
  nav.dataset.signature = signature;
  while (nav.firstChild) nav.removeChild(nav.firstChild);
  while (detail.firstChild) detail.removeChild(detail.firstChild);
  if (items.length === 0) {
    // 空态（沿用既有占位样式与文案口径）：左列留空，右列显示占位文案。
    detail.appendChild(el("div", "active-sessions-placeholder", t("inbox.humanInboxNothingPendingRightNow")));
    return;
  }
  for (const item of items) nav.appendChild(buildAwaitingNavItem(item));
  const selected = items.find((item) => item.conversationId === selectedAwaitingConversationId);
  if (selected) detail.appendChild(buildAwaitingInboxDetail(selected));
}

/** 左列单条（AC-2）：一行一条 —— question（过长由 CSS 截断）+ 哪个 Agent / 项目。
 *  选中项加 .active（复用 .drawer-nav-item.active 高亮）；红点 / 加粗对所有
 *  条目生效（票 #705 AC-6：无已阅概念，条目一律同一样式）。 */
function buildAwaitingNavItem(item) {
  const classes = ["drawer-nav-item", "awaiting-inbox-nav-item"];
  if (item.conversationId === selectedAwaitingConversationId) classes.push("active");
  const btn = el("button", classes.join(" "));
  btn.type = "button";
  const title = el("span", "awaiting-inbox-nav-title");
  // 红点钉在标题最前（question 过长时省略号截尾，红点不被裁）。
  title.appendChild(el("span", "awaiting-inbox-nav-dot"));
  title.appendChild(document.createTextNode(item.question || t("inbox.noSummary")));
  btn.appendChild(title);
  btn.appendChild(el("span", "awaiting-inbox-nav-meta",
    `${item.project || t("common.unknownProject")} · ${awaitingOwnerName(item)}`));
  btn.onclick = () => {
    selectedAwaitingConversationId = item.conversationId;
    renderAwaitingInbox();
  };
  return btn;
}

/** 归属名（左列 meta 与右列归属行共用）：agent 会话取 actorName；
 *  助理会话取助理当前名（走统一显示名口径）。 */
function awaitingOwnerName(item) {
  return item.actorName || conversationDisplayTitle({
    id: Number(item.conversationId), title: item.title,
    actorType: (state?.conversations ?? []).find((c) => String(c.id) === item.conversationId)?.actorType ?? null,
    actorName: item.actorName, project: item.project,
  });
}

/** 右列详情（AC-3）：归属行 + question 正文 + context（MD 渲染，null 不显示该块）
 *  + 选项按钮 + 打开会话。正文走既有 markdownBlock 管线，不自写解析。 */
function buildAwaitingInboxDetail(item) {
  const wrap = el("div", "awaiting-inbox-detail");
  wrap.appendChild(el("div", "awaiting-inbox-item-head",
    `${item.project || t("common.unknownProject")} · ${awaitingOwnerName(item)} · #${item.conversationId}`));
  // 正文与 context 都走既有 markdownBlock 管线（markdown-body），不自写解析。
  wrap.appendChild(markdownBlock(item.question || t("inbox.noSummary")));
  // context 为 null 时该块不显示（不留空壳）。
  if (item.context !== null) {
    const context = el("div", "awaiting-inbox-detail-context");
    context.appendChild(markdownBlock(item.context));
    wrap.appendChild(context);
  }
  // 选项按钮（AC-4）：给了选项才可点选；requestId 缺失的异常条目不给选项。
  if (item.options.length > 0 && item.requestId !== null) {
    const choices = el("div", "awaiting-inbox-item-choices");
    for (const option of item.options) {
      const btn = el("button", "awaiting-inbox-choice", option);
      btn.type = "button";
      btn.onclick = () => answerAwaiting(item.requestId, option, btn);
      choices.appendChild(btn);
    }
    wrap.appendChild(choices);
  }
  const open = el("button", "awaiting-inbox-open", t("inbox.openConversation"));
  open.type = "button";
  open.onclick = () => openAwaitingConversation(item);
  wrap.appendChild(open);
  return wrap;
}

/** 点选项（AC-4）：调 #650 的回答路由投 choice signal → 槽 done → 条目随快照消失。
 *  不做本地删除（「被处理掉」只由 durable 事实驱动）；失败恢复按钮并用 title 给原因。 */
async function answerAwaiting(requestId, choice, btn) {
  btn.disabled = true;
  try {
    const res = await fetch("/api/awaiting/answer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId, choice }),
    });
    if (res.ok) return; // 条目消失由快照驱动（AC-4），这里不动 DOM。
    const data = await res.json().catch(() => null);
    btn.disabled = false;
    btn.title = data?.error ?? t("inbox.submitFailedHttpStatus", { status: res.status });
  } catch {
    btn.disabled = false;
    btn.title = t("inbox.submitFailedNetworkError");
  }
}

/** 点「打开会话」（票 #705 AC-7）：只跳转（走既有 selectConversation 路径）。
 *  不改任何计数、不记已阅（无已阅概念）；不发任何服务端请求。
 *  角标只在条目消失（槽 done）时变化，由下一帧快照驱动。 */
function openAwaitingConversation(item) {
  const conv = (state?.conversations ?? []).find((c) => String(c.id) === item.conversationId);
  if (!conv) return; // 会话已不在快照里：无处可跳（条目下一帧快照自然消失）。
  closeAwaitingInboxModal();
  selectConversation(conv.project ?? item.project, conv);
}

export function openAwaitingInboxModal() {
  document.getElementById("awaiting-inbox-modal")?.classList.remove("hidden");
  renderAwaitingInbox();
}

export function closeAwaitingInboxModal() {
  document.getElementById("awaiting-inbox-modal")?.classList.add("hidden");
}

// 开关接线（同 active-sessions.js 的既有模式）：入口按钮 / × / 点弹窗外空白关闭。
document.getElementById("awaiting-inbox-entry").onclick = openAwaitingInboxModal;
document.getElementById("close-awaiting-inbox").onclick = closeAwaitingInboxModal;
document.getElementById("awaiting-inbox-modal").onclick = (ev) => {
  if (ev.target.id === "awaiting-inbox-modal") closeAwaitingInboxModal();
};