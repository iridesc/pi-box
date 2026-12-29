import { selected } from "../app.js";
import { updateTitleBadge } from "./notifications.js";
import { isActiveConversationStatus } from "./snapshot.js";
import { t } from "./i18n.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

// ── 未读标记 ──
// 没有后端时间戳可用（LiveDoc 不带时间、entries 表无时间列），所以用「跑完的瞬间」判定：
// 会话状态从 running/waiting-tool 掉回 idle 就标未读，用户点进该会话后清除。
const UNREAD_STORAGE_KEY = "pi-box.unread-conversations.v1";

function loadUnread() {
  try {
    const saved = JSON.parse(localStorage.getItem(UNREAD_STORAGE_KEY) || "[]");
    return new Set(Array.isArray(saved) ? saved.map(String) : []);
  } catch {
    return new Set();
  }
}

export let unreadConversations = loadUnread();

export const previousConvStatus = new Map();

/** 「面向人类」判定（票 #152 AC-1/AC-5，纯函数）：唯一判据是 humanIntervened——
 *  覆盖语义（票 #149 引入字段，#152 改为「最后一次写入者是不是人类」）：
 *  人类发消息覆盖写 true，非人类写入（定时任务 persistent 复用、派发/回流）
 *  覆盖写 false。不再看 source；老会话缺该字段时后端读取侧按 false 下发
 *  （?? false）→ 视为不需通知。 */
function isHumanFacingConversation(conversation) {
  return conversation?.humanIntervened === true;
}

/** 状态 → 会话行状态点形态映射（票 #150 AC-2/AC-3，纯函数；票 #741 统一色板）。
 *  返回 { kind, label }：kind ∈ "running"（绿闪）/ "queued"（黄静）/
 *  "error"（红静）/ "unread"（蓝静）；返回 null 表示不渲染状态点元素
 *  （idle / 未知 / 降级）。waiting-tool 与 running 同色合并（绿闪）。
 *  票 #742 集合版 actorStatusDotPresentation 复用本词表产出多点。 */
export function conversationStatusDotPresentation(conversation, { unread = false } = {}) {
  const status = conversation?.status ?? "idle";
  if (status === "running" || status === "waiting-tool") {
    return { kind: "running", label: t("common.running") };
  }
  // 票 #741 AC-2：排队中等并发额度 → 黄静点（票 #742 集合版继续复用该档）。
  if (status === "queued") {
    return { kind: "queued", label: t("common.queuedWaitingForConcurrency") };
  }
  // 票 #381 AC-3：watchdog 判定工具卡死的会话用错误色点，与「模型慢」区分开。
  // 票 #741：label 与活跃会话弹窗的 activeSessionStatusLabel 统一为「工具卡死」。
  if (status === "stuck") {
    return { kind: "error", label: t("common.stuckTool") };
  }
  if (status === "error") {
    return { kind: "error", label: t("common.lastRunErrored") };
  }
  if (unread && isHumanFacingConversation(conversation)) {
    return { kind: "unread", label: t("unread.newUnreadResultsOpensAwayOnce") };
  }
  return null;
}

/** actor 行（助理 / agent）名下状态集合 → 行尾状态点形态数组（票 #742 集合版，纯函数）。
 *  入参是 actorStatusFromTree 的 { statuses, conversationIds }；产出 0–4 个
 *  { kind, label }，固定顺序红→绿→黄→蓝（AC-2）：
 *  红 = stuck / error 同色合并只 1 个（title 优先「工具卡死」，AC-3）；
 *  绿 = running / waiting-tool 合并只 1 个；黄 = queued；
 *  蓝 = 未读（口径不变：unreadIds 已被 trackUnreadConversations 收窄到
 *  「面向人类」的会话，命中即成立；与其它点并存，AC-6）。
 *  label 一律复用 conversationStatusDotPresentation 的词表（AC-5），不新造。
 *  空数组 = 无任何状态（不渲染 .tree-actor-dots 容器）。 */
export function actorStatusDotPresentation(actorState, unreadIds) {
  if (!actorState) return [];
  // actorState 恒来自 actorStatusFromTree：statuses / conversationIds 两字段必在。
  const statuses = new Set(actorState.statuses);
  const dots = [];
  // 红：stuck 与 error 同色合并，只 1 个红点（AC-3）。
  if (statuses.has("stuck") || statuses.has("error")) {
    dots.push(conversationStatusDotPresentation({ status: statuses.has("stuck") ? "stuck" : "error" }));
  }
  // 绿：running / waiting-tool 合并，只 1 个绿点。
  if (statuses.has("running") || statuses.has("waiting-tool")) {
    dots.push(conversationStatusDotPresentation({ status: "running" }));
  }
  // 黄：queued。
  if (statuses.has("queued")) {
    dots.push(conversationStatusDotPresentation({ status: "queued" }));
  }
  // 蓝：未读与其它点并存（AC-6）；走映射的 unread 分支拿蓝点词表。
  const convIds = actorState.conversationIds.map(String);
  if (convIds.some((id) => unreadIds.has(id))) {
    dots.push(conversationStatusDotPresentation({ status: "idle", humanIntervened: true }, { unread: true }));
  }
  return dots;
}

export function saveUnread() {
  try {
    localStorage.setItem(UNREAD_STORAGE_KEY, JSON.stringify([...unreadConversations].slice(-500)));
  } catch {
    /* 隐私模式下 localStorage 可能不可写，忽略 */
  }
}

/** 观察会话状态跃迁，返回 { changed, finished }。
 *  changed 用于触发左栏重绘；finished 是「刚跑完、值得提醒」的会话，交给通知逻辑。 */
export function trackUnreadConversations(conversations) {
  const alive = new Set();
  const finished = [];
  let changed = false;
  const pageVisible = document.visibilityState === "visible";
  for (const conv of conversations ?? []) {
    const id = String(conv.id);
    alive.add(id);
    const prev = previousConvStatus.get(id);
    // 首次见到该会话不标记（打开页面不该刷出一屏未读）
    if (prev !== undefined && isActiveConversationStatus(prev) && !isActiveConversationStatus(conv.status)) {
      // 只有「页面在前台且正看着这个会话」才算真的看过了；
      // 切到后台时即便它还选中着，也应该标未读并提醒。
      const viewing = pageVisible && selected?.type === "conversation" && String(selected.id) === id;
      // 票 #150 AC-4 / 票 #152：待读只对「面向人类的会话」成立（唯一判据 humanIntervened）——
      // 非人类写入覆盖写 false 后跑完不标未读（提醒全都不触发：完成时声音、
      // 系统弹窗、标题角标、左栏 ⚙ 蓝闪都由这份未读集合驱动，票 #424 AC-4）。
      if (!viewing && isHumanFacingConversation(conv) && !unreadConversations.has(id)) {
        unreadConversations.add(id);
        finished.push(conv);
        changed = true;
      }
    }
    previousConvStatus.set(id, conv.status);
  }
  for (const id of [...unreadConversations]) {
    if (!alive.has(id)) {
      unreadConversations.delete(id);
      changed = true;
    }
  }
  if (changed) {
    saveUnread();
    updateTitleBadge();
  }
  return { changed, finished };
}
