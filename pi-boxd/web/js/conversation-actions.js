import { composerCache, conversationDisplayTitle, draftCache, selected, setSelected } from "../app.js";
import { conversationDetailCache, conversationRenderCache, optimisticSends } from "./conversation-body.js";
import { updateTitleBadge } from "./notifications.js";
import { refresh } from "./render-pipeline.js";
import { convHistoryCache, dropConversationFromHistoryCaches } from "./session-list.js";
import { steerQueueCache, steerRendered } from "./steer-queue.js";
import { previousConvStatus, saveUnread, unreadConversations } from "./unread.js";
import { uiAlert, uiConfirm } from "./ui-dialog.js";
import { t } from "./i18n.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

/** 会话是否正在处理中（有正在运行、等待工具、排队中等额度或工具卡死处置中的任务）。 */
export function conversationBusy(conversation) {
  return ["running", "waiting-tool", "queued", "stuck"].includes(conversation?.status);
}

/** 提交会话重命名（票 #749：prompt 已退役，由行内编辑入口调用）。
 *  契约：value 已 trim() 且非空；调用方保证 value !== 当前显示名（相同不发请求）。
 *  返回 { ok: true }（成功，快照已刷新）或 { ok: false, error }（供就地提示，不弹窗）。 */
export async function submitConversationRename(conversation, value) {
  try {
    const response = await fetch("/api/conversation/rename", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: conversation.id, title: value }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) return { ok: false, error: data.error || t("common.renameFailedHttpStatus", { status: response.status }) };
    // 票 #167：重命名后的会话可能落在快照瘦身窗口之外，历史缓存里是旧标题，作废重拉。
    convHistoryCache.clear();
    await refresh();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

// 正在删除中的会话 id（请求在途期间禁用 🗑，避免重复点击，票 #123 AC-3）。
const deletingConversations = new Set();
export { deletingConversations };

/** 删除会话（票 #123）：二次确认 → POST /api/conversation/delete → 成功后清理选中/缓存/未读。 */
export async function deleteConversation(conversation, button) {
  if (conversationBusy(conversation)) return; // 忙碌会话不可删（同时有按钮置灰兜底）
  const id = String(conversation.id);
  if (deletingConversations.has(id)) return;
  // 票 #733 AC-4：整段确认文案是单个字典条目（插值），不用拼接拼句子。
  // 票 #750：自建确认弹窗替换原生二次确认（删除类 → danger）。
  const ok = await uiConfirm({ message: t("conv.deleteConfirm", { title: conversationDisplayTitle(conversation) }), danger: true });
  if (!ok) return;
  deletingConversations.add(id);
  if (button) button.disabled = true;
  try {
    const response = await fetch("/api/conversation/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: conversation.id }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      // 409 / 404 / 503 / 400 等：提示服务端文案，界面状态保持不变（AC-3）。
      // 票 #751 AC-3：会话行无就地状态位，删除失败走 uiAlert。
      await uiAlert({ message: data.error || t("conv.deleteFailedHttpStatus", { status: response.status }) });
      return;
    }
    forgetDeletedConversation(id);
    await refresh();
    // 票 #187 AC-2/AC-4：回传的定时任务停用清单 / 停用失败项如实提示。
    const disabledSchedules = Array.isArray(data.disabledSchedules) ? data.disabledSchedules : [];
    const disableFailures = Array.isArray(data.scheduleDisableFailures) ? data.scheduleDisableFailures : [];
    if (disabledSchedules.length > 0 || disableFailures.length > 0) {
      const parts = [];
      if (disabledSchedules.length > 0) {
        parts.push(t("conv.disabledCountSchedulesNames", { count: disabledSchedules.length, names: disabledSchedules.map((s) => s.name).join("、") }));
      }
      if (disableFailures.length > 0) {
        parts.push(t("conv.failedToDisableCountSchedulesThey", { count: disableFailures.length, names: disableFailures.map((s) => s.name).join("、") }));
      }
      await uiAlert({ message: parts.join("；") });
    }
  } catch (error) {
    await uiAlert({ message: error?.message ?? String(error) });
  } finally {
    deletingConversations.delete(id);
    if (button) button.disabled = false;
  }
}

/** 删除成功后的前端清理（票 #123 AC-5/AC-6）：清空选中、详情/渲染/输入框/草稿缓存、未读标记。 */
function forgetDeletedConversation(id) {
  const key = String(id);
  conversationDetailCache.delete(key);
  conversationRenderCache.delete(key);
  composerCache.delete(key);
  draftCache.delete(key);
  previousConvStatus.delete(key);
  // 票 #314：悬浮引导队列的缓存与已渲染条目一并清掉，不给已删会话留浮层。
  steerQueueCache.delete(key);
  steerRendered.delete(key);
  // 票 #474：已删会话不留乐观发送占位。
  optimisticSends.delete(key);
  // 票 #167：历史会话缓存里可能还持有已删会话的陈旧条目，立即摘除。
  dropConversationFromHistoryCaches(key);
  if (selected?.type === "conversation" && String(selected.id) === key) setSelected(null);
  if (unreadConversations.delete(key)) saveUnread();
  updateTitleBadge();
}

/** agent 状态 → 中文提示词（用于圆点 tooltip / flash hint）。 */
export function agentStatusLabel(status) {
  return {
    idle: t("conv.idle"),
    running: t("common.running"),
    "waiting-tool": t("common.waitingForToolResult"),
    // 票 #211 AC-5：排队中等额度是独立一档，与 running / waiting-tool / idle 区分开。
    queued: t("conv.queuedForQuota"),
    // 票 #381 AC-3：watchdog 判定工具卡死是独立一档。
    stuck: t("conv.stuckToolTimeoutAnomaly"),
    error: t("common.lastRunErrored"),
    unknown: t("conv.notStarted"),
  }[status] ?? status;
}

/** 未启动 agent 节点的轻量提示，不占用任何 modal。（票 #751 AC-2：会话视图终止失败的就地状态位复用本函数。） */
export function flashHint(node, msg) {
  const old = node.style.boxShadow;
  node.style.transition = "box-shadow 0.2s";
  node.style.boxShadow = "inset 3px 0 0 #d29922";
  node.title = msg;
  setTimeout(() => { node.style.boxShadow = old; }, 1200);
}
