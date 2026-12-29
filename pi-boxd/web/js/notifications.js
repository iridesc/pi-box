import { assistantDisplayNameFor, selectConversation } from "../app.js";
import { DEFAULT_APP_TITLE_KEY, appIconHref } from "./branding.js";
import { conversationDetailCache, messageText } from "./conversation-body.js";
import { unreadConversations } from "./unread.js";
import { t } from "./i18n.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

// ── agent 回复后的提醒 ────────────────────────────────────────────────
// 三项独立开关（票 #424），全部由 trackUnreadConversations 的 finished 列表
//（刚跑完且进入未读）触发，互不干扰（AC-4 / AC-5）：
//   1) 完成时声音：WebAudio 现场合成一声「叮」（playCompletionSound）；
//   2) 标签页未读数字：document.title 前缀 (N)（updateTitleBadge）；
//   3) 系统弹窗（Notification API）：只在 HTTPS 或 localhost 下可用，
//      内网 http://<ip>:<port> 属于非安全上下文，Chrome 直接禁用，
//      不可用时靠前两项兜底。
// 字段默认值与服务端 DEFAULT_PREFS（io.mjs）一致；浏览器通知已是二态 off|always。
export let appPrefs = { browserNotify: "always", completionSound: true, unreadTitleBadge: true };

/** appPrefs 的写入口（票 #327 拆分）：设置弹窗（系统 Tab）经此更新偏好。 */
export function setAppPrefs(next) {
  appPrefs = next;
}

let notifyPermissionAsked = false;

/** 二态读取（票 #424 AC-3）：只有 "off" | "always"；旧值 "hidden" 由服务端
 *  normalizePrefs 归一化为 "off"，前端不再区分前后台。 */
function browserNotifyMode() {
  return appPrefs?.browserNotify === "off" ? "off" : "always";
}

/** 系统通知是否真的能发：开关不是 off、权限已授予、API 存在。 */
function canUseSystemNotification() {
  if (browserNotifyMode() === "off") return false;
  if (typeof Notification === "undefined") return false;
  return Notification.permission === "granted";
}

/** 主动申请权限。必须由用户手势触发（浏览器规定），所以只从设置里的按钮调。 */
export async function requestNotifyPermission() {
  if (typeof Notification === "undefined") {
    return { ok: false, reason: t("notify.thisEnvironmentDoesNotSupportBrowser") };
  }
  if (!window.isSecureContext) {
    return { ok: false, reason: t("notify.thisIsAnInsecureContextHttp") };
  }
  notifyPermissionAsked = true;
  const permission = await Notification.requestPermission();
  if (permission === "granted") return { ok: true };
  if (permission === "denied") return { ok: false, reason: t("notify.rejectedByTheBrowserAllowIt") };
  return { ok: false, reason: t("notify.notificationPermissionNotGranted") };
}

/** 标题前缀显示未读条数；没有未读就还原成偏好的标题。
 *  票 #424 AC-2：开关关闭时标题文本保留，只是不加数字前缀。
 *  导出给设置页（票 #424）：切换开关后立即重刷标题，不等下一次状态跃迁。 */
export function updateTitleBadge() {
  const base = appPrefs?.appTitle || t(DEFAULT_APP_TITLE_KEY);
  const count = appPrefs?.unreadTitleBadge !== false ? unreadConversations.size : 0;
  const next = count > 0 ? `(${count}) ${base}` : base;
  if (document.title !== next) document.title = next;
}

/** 票 #424 AC-1：WebAudio 现场合成一声「叮」，不引入音频文件/依赖。
 *  AudioContext 不可用或被自动播放策略拦截时静默跳过，不影响另两项提醒。 */
function playCompletionSound() {
  try {
    const ctx = new AudioContext();
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    oscillator.type = "sine";
    oscillator.frequency.value = 880;
    gain.gain.setValueAtTime(0.2, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.35);
    oscillator.connect(gain);
    gain.connect(ctx.destination);
    oscillator.start();
    oscillator.stop(ctx.currentTime + 0.35);
    oscillator.onended = () => ctx.close();
  } catch {
    // 不可用 / 被自动播放策略拦截：静默跳过，见函数注释。
  }
}

/** 会话标题：项目 / 助理或 Agent 名；没有就用会话标题。票 #180：助理取当前名字（老会话也显示新名字）。 */
function conversationNotifyTitle(conv) {
  const who = conv.actorType === "assistant" ? assistantDisplayNameFor(conv.project) : (conv.actorName || "");
  const project = conv.project || "";
  if (project && who) return `${project} · ${who}`;
  return conv.title || project || "pi-box";
}

/** 取最后一条 assistant 文本当通知正文，拿不到就退化成状态描述。 */
async function conversationSummary(conv) {
  const key = String(conv.id);
  try {
    let detail = conversationDetailCache.get(key);
    if (!detail) detail = await (await fetch(`/api/conversation?id=${encodeURIComponent(key)}`)).json();
    const entries = Array.isArray(detail?.entries) ? detail.entries : [];
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      const messages = entry?.model;
      if (!Array.isArray(messages)) continue;
      for (let j = messages.length - 1; j >= 0; j -= 1) {
        const msg = messages[j];
        if (msg?.role !== "assistant") continue;
        const text = messageText(msg).replace(/\s+/g, " ").trim();
        if (text && !text.startsWith("[thinking]")) return text.slice(0, 120);
      }
    }
  } catch {
    // 摘要拿不到不影响提醒本身
  }
  return t("notify.repliedOpenItToSeeThe");
}

/** Agent 跑完了（刚跑完且进入未读，AC-4）：按三项偏好开关分别触发
 *  声音 / 标题数字 / 系统通知，三个开关互不干扰（票 #424 AC-5）。 */
export async function notifyConversationFinished(conv) {
  updateTitleBadge();
  if (appPrefs?.completionSound !== false) playCompletionSound();
  if (browserNotifyMode() === "off") return;
  if (!canUseSystemNotification()) return;
  const title = conversationNotifyTitle(conv);
  const body = await conversationSummary(conv);
  try {
    const notification = new Notification(title, {
      body,
      tag: `pibox-conv-${conv.id}`, // 同一会话重复完成会替换，不会堆一屏
      icon: appIconHref(appPrefs?.appIcon),
      silent: false,
    });
    notification.onclick = () => {
      window.focus();
      notification.close();
      openConversationFromNotification(conv);
    };
  } catch {
    // 某些环境（如 macOS 未授权）构造会抛错，忽略即可
  }
}

/** 点通知回到该会话：展开由统一入口 selectConversation 强制（票 #709 AC-3）。 */
function openConversationFromNotification(conv) {
  if (!conv?.project) return;
  selectConversation(conv.project, conv);
}
