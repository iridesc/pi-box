// pi-boxd 前端：项目/角色 → 会话 → 对话
let state = null;
// selected = { type: "conversation"|"assistant"|"agent", project, id?, name? }
let selected = null;
const EXPANDED_PROJECTS_STORAGE_KEY = "pi-box.expanded-projects.v1";

function loadExpandedProjects() {
  try {
    const saved = JSON.parse(localStorage.getItem(EXPANDED_PROJECTS_STORAGE_KEY) || "[]");
    return new Set(Array.isArray(saved) ? saved.filter((name) => typeof name === "string") : []);
  } catch {
    return new Set();
  }
}

function saveExpandedProjects() {
  try {
    localStorage.setItem(EXPANDED_PROJECTS_STORAGE_KEY, JSON.stringify([...expandedProjects]));
  } catch {
    // localStorage 可能被浏览器策略禁用；此时仍保留当前页面内的展开状态。
  }
}

let expandedProjects = loadExpandedProjects();

// ── #145：项目/会话栏拖宽 + 宽度记忆 ──────────────────────────────
// 拖动「项目」「会话」栏右边界调宽；结果写入 main 的内联变量
// （--col-tree / --col-sessions），优先于各模式块/断点里的栏宽；
// 移动端（≤760px）不渲染把手、也不应用记忆宽度（AC-5，CSS 侧另隐藏把手）。
const COLUMN_WIDTHS_STORAGE_KEY = "pi-box.col-widths.v1";
const COLUMN_WIDTH_MIN_PX = 180;
const COLUMN_WIDTH_MAX_RATIO = 0.4; // 上限 = 视口宽度 40%（AC-2）
const COLUMN_WIDTH_SLOTS = [
  { key: "tree", panelId: "panel-tree", variable: "--col-tree" },
  { key: "sessions", panelId: "panel-sessions", variable: "--col-sessions" },
];

/** 拖宽夹取在 [180px, 视口宽度 40%] 内（AC-2）；视口小到 40% < 180 时保留 180。 */
function clampColumnWidth(width, viewportWidth) {
  const max = Math.floor(viewportWidth * COLUMN_WIDTH_MAX_RATIO);
  return Math.min(Math.max(Math.round(width), COLUMN_WIDTH_MIN_PX), Math.max(COLUMN_WIDTH_MIN_PX, max));
}

/** 读写风格对齐 expanded-projects（AC-3）：版本号 key + try/catch 容错。 */
function loadColumnWidths() {
  try {
    const saved = JSON.parse(localStorage.getItem(COLUMN_WIDTHS_STORAGE_KEY) || "{}");
    return saved !== null && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  } catch {
    return {};
  }
}

function saveColumnWidths(widths) {
  try {
    localStorage.setItem(COLUMN_WIDTHS_STORAGE_KEY, JSON.stringify(widths));
  } catch {
    // localStorage 可能被浏览器策略禁用；此时仅本次会话内保留宽度，不持久化。
  }
}

/** 刷新后恢复记忆宽度（按当前视口再夹取一次）；返回实际应用的槽位数。 */
function applyStoredColumnWidths(mainEl, viewportWidth) {
  const stored = loadColumnWidths();
  let applied = 0;
  for (const slot of COLUMN_WIDTH_SLOTS) {
    const raw = Number(stored[slot.key]);
    if (!Number.isFinite(raw) || raw <= 0) continue;
    mainEl.style.setProperty(slot.variable, `${clampColumnWidth(raw, viewportWidth)}px`);
    applied += 1;
  }
  return applied;
}

/** 断点降到移动端时清掉内联变量，回到模式样式表的栏宽（AC-5）。 */
function clearColumnWidthOverrides(mainEl) {
  for (const slot of COLUMN_WIDTH_SLOTS) mainEl.style.removeProperty(slot.variable);
}

/** 给一个栏槽位创建拖拽把手并接上 pointer 拖拽（AC-1）。 */
function setupColumnResizer(mainEl, slot) {
  const panel = document.getElementById(slot.panelId);
  if (!panel) return;
  const handle = el("div", "col-resizer");
  handle.setAttribute("role", "separator");
  handle.setAttribute("aria-orientation", "vertical");
  handle.setAttribute("aria-label", slot.key === "tree" ? "拖动调整项目栏宽度" : "拖动调整会话栏宽度");
  handle.title = "拖动调整栏宽";
  panel.appendChild(handle);

  let drag = null; // { startX, startWidth }
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    drag = { startX: event.clientX, startWidth: panel.getBoundingClientRect().width };
    handle.classList.add("dragging");
    document.body.classList.add("col-dragging");
    handle.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  });
  handle.addEventListener("pointermove", (event) => {
    if (!drag) return;
    // 拖动过程实时夹取、无 transition（AC-2）。
    const width = clampColumnWidth(drag.startWidth + (event.clientX - drag.startX), window.innerWidth);
    mainEl.style.setProperty(slot.variable, `${width}px`);
  });
  const endDrag = (event) => {
    if (!drag) return;
    const raw = drag.startWidth + (event.clientX - drag.startX);
    const width = clampColumnWidth(raw, window.innerWidth);
    drag = null;
    handle.classList.remove("dragging");
    document.body.classList.remove("col-dragging");
    mainEl.style.setProperty(slot.variable, `${width}px`);
    const widths = loadColumnWidths();
    widths[slot.key] = width;
    saveColumnWidths(widths);
    if (raw !== width) {
      // 仅拖出界、松手归位时用一次 transition（AC-2），动画结束后移除。
      mainEl.classList.add("col-settle");
      setTimeout(() => mainEl.classList.remove("col-settle"), 200);
    }
  };
  handle.addEventListener("pointerup", endDrag);
  handle.addEventListener("pointercancel", endDrag);
}

const COLUMN_DESKTOP_MEDIA = "(min-width: 761px)";

function initColumnResizers() {
  const main = document.querySelector("main");
  if (!main) return;
  const desktop = typeof window.matchMedia === "function" ? window.matchMedia(COLUMN_DESKTOP_MEDIA) : null;
  const sync = () => {
    if (!desktop || desktop.matches) applyStoredColumnWidths(main, window.innerWidth);
    else clearColumnWidthOverrides(main); // ≤760px：不应用拖出的宽度（AC-5）
  };
  sync();
  if (desktop?.addEventListener) desktop.addEventListener("change", sync);
  else desktop?.addListener?.(sync);
  window.addEventListener("resize", () => {
    // 视口变窄时按 40% 上限重新夹取已应用的宽度（不回写存储；只有拖动才回写）。
    if (desktop && !desktop.matches) return;
    for (const slot of COLUMN_WIDTH_SLOTS) {
      const cur = parseFloat(main.style.getPropertyValue(slot.variable));
      if (Number.isFinite(cur)) main.style.setProperty(slot.variable, `${clampColumnWidth(cur, window.innerWidth)}px`);
    }
  });
  for (const slot of COLUMN_WIDTH_SLOTS) setupColumnResizer(main, slot);
}

// ── 未读标记 ──
// 没有后端时间戳可用（LiveDoc 不带时间、entries 表无时间列），所以用「跑完的瞬间」判定：
// 会话状态从 running/waiting-tool/pending 掉回 idle 就标未读，用户点进该会话后清除。
const UNREAD_STORAGE_KEY = "pi-box.unread-conversations.v1";
function loadUnread() {
  try {
    const saved = JSON.parse(localStorage.getItem(UNREAD_STORAGE_KEY) || "[]");
    return new Set(Array.isArray(saved) ? saved.map(String) : []);
  } catch {
    return new Set();
  }
}
let unreadConversations = loadUnread();
const previousConvStatus = new Map();

/** 「面向人类」判定（票 #150 AC-4，纯函数）：会话来源属于项目主会话或手动新建，
 *  或该会话被人类发过消息（humanIntervened，票 #149 的标记）。派生子会话与定时任务会话
 *  即使跑完也不算面向人类——不产生待读、不弹通知、不加角标、左栏 ⚙ 不闪。 */
function isHumanFacingConversation(conversation) {
  if (!conversation) return false;
  if (conversation.humanIntervened === true) return true;
  return conversation.source === "main" || conversation.source === "manual";
}

/** 状态 → 会话行状态点形态映射（票 #150 AC-2/AC-3，纯函数）。
 *  返回 { kind, label }：kind ∈ "running"（绿闪）/ "error"（红静）/ "unread"（蓝静）；
 *  返回 null 表示不渲染状态点元素（空闲且无待读、未知状态、排队等额度）。 */
function conversationStatusDotPresentation(conversation, { unread = false } = {}) {
  const status = conversation?.status ?? "idle";
  if (status === "running" || status === "waiting-tool" || status === "pending") {
    return { kind: "running", label: "运行中" };
  }
  if (status === "error") {
    return { kind: "error", label: "上次运行出错" };
  }
  if (unread && isHumanFacingConversation(conversation)) {
    return { kind: "unread", label: "有新结果未查看，点开对应会话后消失" };
  }
  return null;
}
function saveUnread() {
  try {
    localStorage.setItem(UNREAD_STORAGE_KEY, JSON.stringify([...unreadConversations].slice(-500)));
  } catch {
    /* 隐私模式下 localStorage 可能不可写，忽略 */
  }
}
/** 观察会话状态跃迁，返回 { changed, finished }。
 *  changed 用于触发左栏重绘；finished 是「刚跑完、值得提醒」的会话，交给通知逻辑。 */
function trackUnreadConversations(conversations) {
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
      // 票 #150 AC-4/AC-5：待读只对「面向人类的会话」成立——派生子会话与定时任务会话
      // 跑完不标未读（三者都不触发：桌面通知、标题角标、左栏 ⚙ 蓝闪都由这份未读集合驱动）。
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
let expandedProjectSchedules = new Set();
let agentsCache = {}; // project -> agent 列表（来自快照 agentsByProject）
let schedulesCache = {}; // project -> schedule 列表

// 报告组不在快照里（快照要瘦）：按需拉取 + 短 TTL 缓存。
// 结构：project -> { at, groups }； `${project}/${group}` -> { at, reports }
let reportGroupsCache = {};
let reportItemsCache = {};
const REPORT_CACHE_TTL = 15_000;
// 展开的报告组（key = `${project}/${slug}`），只存内存，不需要跨刷新持久化。
let expandedReportGroups = new Set();
let scheduleRunsCache = {}; // project -> 最近运行记录
// conversation id -> 会话详情（ADR 0006 尾部优先分页协议）：
// { entries, hasOlder, olderCursor, afterCursor, latestId }
// entries 只含已加载的那一段（尾部一批 + 已向前翻的批次），不是全量历史。
// 服务端响应字段口径（票 #68）：hasOlder 只表示「还有更早内容」；增量（after=）响应
// 另有 hasMore 表示「还有新增没取完」（截断后拿新 afterCursor 续取，运行中轮询会自然续上）。
const conversationDetailCache = new Map();
// 会话详情请求的合并键：普通加载 / 增量 / 向更早翻页各用各的 key，互不吞并。
const conversationDetailRequests = new Map();
// 会话详情已加载状态的初始标记：老版本缓存（带全量 entries）在页面加载时会被丢弃，
// 强制刷新一次即可切到新协议（旧全量语义已下线）。
const DETAIL_PROTOCOL_VERSION = 2;
// 每个会话独立的输入框节点与草稿：SSE 全局刷新时复用节点，避免清空输入、打断输入法。
// 一条消息最多几个附件。后端也有一份（attachments.mjs），这里是提前拦住，别等服务器报错。
const ATTACH_MAX_COUNT = 10;

const composerCache = new Map(); // conversation id -> { form, input, btn }
const draftCache = new Map(); // conversation id -> 未发送的输入文本
let viewScrollState = { top: 0, atBottom: true }; // 当前视图的滚动位置
let lastViewKey = "";

// ── 增量渲染基础设施 ────────────────────────────────────────────────────────
// SSE 每 300ms 推送一次快照，变更才推。此前每条消息都会把四栏全量重建，
// 长会话下单个 renderView 就要 200ms+，主线程被占满导致滚动/输入掉帧。
// 以下缓存让 SSE 刷新只做「差异 patch」，不再推倒重建。

// 会话区渲染缓存：conversation id -> { body, turns: [{ key, count, sig, nodes }], pending, backfillScheduled }
// turns 是已渲染的轮次（旧→新）；key 是该 turn 的首个 entry id，count 是条目数，
// sig 是内容指纹。内容未变的 turn 直接复用已有 DOM 节点。
// pending 是还没插的更早轮次（票 #55：首帧只画最后一个轮次，其余在空闲时段分片前插）。
const conversationRenderCache = new Map();
// 会话列表节点缓存：conversation id -> { node, dot, titleText, meta, conv }
// 会话状态点/标题变化时只改文本与 class，不重建节点。
const sessionItemNodes = new Map();
// 会话分组节点缓存：分组 key -> details 节点（折叠分组复用）。
const sessionBucketNodes = new Map();
// 抽屉展开/折叠的用户手动选择：分组 key -> 是否展开（票 #160）。
// 列表重渲染时优先沿用这里的用户选择，不再每次强制重置；仅内存态，不跨页面刷新记忆。
const sessionBucketOpen = new Map();
// Markdown 渲染缓存：原始文本 -> DOM 模板（用 cloneNode 复用，避免重复解析）。
const markdownCache = new Map();
// 会话详情拉取节流状态：conversation id -> { lastFetch, status }
const detailRefreshState = new Map();

// 详情重拉节流窗口（毫秒）。运行中的会话需要跟上流式输出，空闲会话只做兜底。
const DETAIL_POLL_ACTIVE_MS = 500;
const DETAIL_POLL_IDLE_MS = 2000;
// Markdown 缓存上限（条目数 / 单条文本长度），避免长会话把内存吃满。
const MARKDOWN_CACHE_MAX_ENTRIES = 120;
const MARKDOWN_CACHE_MAX_CHARS = 200 * 1024;

let cfgSettings = { version: 4, defaultModel: null, currentModel: null, sources: [], catalog: [], apis: [] };
const MASKED_API_KEY = "********";
const MOBILE_PANELS = new Set(["tree", "sessions", "view", "tasks"]);
let activeMobilePanel = "tree";

function setMobilePanel(panel) {
  if (!MOBILE_PANELS.has(panel)) return;
  activeMobilePanel = panel;
  for (const section of document.querySelectorAll("main > section")) {
    section.classList.toggle("mobile-active", section.id === `panel-${panel}`);
  }
  for (const button of document.querySelectorAll("[data-mobile-panel]")) {
    const active = button.dataset.mobilePanel === panel;
    button.classList.toggle("active", active);
    button.setAttribute("aria-current", active ? "page" : "false");
  }
}

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

// ─── 品牌（浏览器标签页标题 / 图标） ────────────────────────────────────────
const DEFAULT_APP_TITLE = "pi-box · 多 Agent 平台";
const APP_ICON_MODES = [
  ["default", "默认图标"],
  ["emoji", "Emoji"],
  ["upload", "上传图片"],
];

function escapeXml(value) {
  return String(value).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);
}

/** 由图标偏好算出 <link rel="icon"> 的 href。 */
function appIconHref(icon) {
  if (icon?.type === "emoji" && icon.emoji) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><text x="32" y="52" font-size="52" text-anchor="middle">${escapeXml(icon.emoji)}</text></svg>`;
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }
  if (icon?.type === "upload") return `/api/branding/icon?v=${icon.version ?? Date.now()}`;
  return "/favicon.svg";
}

/** 应用标题 / 图标 / 主题 / 密度（页面初次加载与保存后都走这里）。 */
function applyBranding(prefs) {
  if (prefs && typeof prefs === "object") appPrefs = { ...appPrefs, ...prefs };
  updateTitleBadge();
  const link = document.getElementById("app-favicon");
  if (link) link.href = appIconHref(prefs?.appIcon);
  if (prefs?.density) document.body.classList.toggle("density-compact", prefs.density === "compact");
  if (prefs?.theme) document.body.classList.toggle("theme-light", prefs.theme === "light");
}

async function savePrefsPatch(patch) {
  const r = await fetch("/api/prefs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || "保存失败");
  return r.json();
}

/** 会话是否正在处理中（有正在运行、等待工具或排队中等额度的任务）。 */
function conversationBusy(conversation) {
  return ["running", "waiting-tool", "pending", "queued"].includes(conversation?.status);
}

/** 票 #180：助理当前生效的名字——快照 assistantByProject[project].name，
 * 缺省回落「助理」。typeof 守卫：单测会把本函数切片到无 state 的最小求值环境。 */
function assistantDisplayNameFor(project) {
  const root = typeof state !== "undefined" ? state : null;
  const name = root?.assistantByProject?.[project]?.name;
  return typeof name === "string" && name.trim() ? name.trim() : "助理";
}

/** 会话显示名（重命名前的默认值）。票 #180：助理会话默认标题用助理当前名字。 */
function conversationDisplayTitle(conversation) {
  return conversation.title
    || (conversation.actorType === "assistant" ? `${assistantDisplayNameFor(conversation.project)}会话` : conversation.actorName)
    || `会话 #${conversation.id}`;
}

/** 票 #180 AC-5：定时任务角色下拉里的助理项标签——自定义名 + 「项目助理」身份提示。 */
function scheduleAssistantRoleLabel(project) {
  return `${assistantDisplayNameFor(project)}（项目助理）`;
}

/** 重命名会话：只改显示名。 */
async function renameConversation(conversation) {
  const current = conversationDisplayTitle(conversation);
  const title = prompt("会话名称：", current);
  if (title === null) return;
  const value = title.trim();
  if (!value) {
    alert("名称不能为空");
    return;
  }
  if (value === current) return;
  const response = await fetch("/api/conversation/rename", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId: conversation.id, title: value }),
  });
  const data = await response.json();
  if (!response.ok) {
    alert(data.error || "重命名失败");
    return;
  }
  // 票 #167：重命名后的会话可能落在快照瘦身窗口之外，历史缓存里是旧标题，作废重拉。
  convHistoryCache.clear();
  await refresh();
}

// 正在删除中的会话 id（请求在途期间禁用 🗑，避免重复点击，票 #123 AC-3）。
const deletingConversations = new Set();

/** 删除会话（票 #123）：二次确认 → POST /api/conversation/delete → 成功后清理选中/缓存/未读。 */
async function deleteConversation(conversation, button) {
  if (conversationBusy(conversation)) return; // 忙碌会话不可删（同时有按钮置灰兜底）
  const id = String(conversation.id);
  if (deletingConversations.has(id)) return;
  const ok = confirm(
    `删除会话「${conversationDisplayTitle(conversation)}」？\n`
    + "删除后不可恢复，该会话的全部历史都会一并删除。",
  );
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
      alert(data.error || `删除失败（HTTP ${response.status}）`);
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
        parts.push(`已停用 ${disabledSchedules.length} 个定时任务：${disabledSchedules.map((s) => s.name).join("、")}`);
      }
      if (disableFailures.length > 0) {
        parts.push(`${disableFailures.length} 个定时任务停用失败（仍可能在报错）：${disableFailures.map((s) => s.name).join("、")}`);
      }
      alert(parts.join("；"));
    }
  } catch (error) {
    alert(error?.message ?? String(error));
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
  // 票 #167：历史会话缓存里可能还持有已删会话的陈旧条目，立即摘除。
  dropConversationFromHistoryCaches(key);
  if (selected?.type === "conversation" && String(selected.id) === key) selected = null;
  if (unreadConversations.delete(key)) saveUnread();
  updateTitleBadge();
}

/** agent 状态 → 中文提示词（用于圆点 tooltip / flash hint）。 */
function agentStatusLabel(status) {
  return {
    idle: "空闲",
    running: "运行中",
    "waiting-tool": "等待工具结果",
    // 票 #211 AC-5：排队中等额度是独立一档，与 running / waiting-tool / idle 区分开。
    queued: "排队中等额度",
    pending: "待启动",
    error: "上次运行出错",
    unknown: "未启动",
  }[status] ?? status;
}

/** 未启动 agent 节点的轻量提示，不占用任何 modal。 */
function flashHint(node, msg) {
  const old = node.style.boxShadow;
  node.style.transition = "box-shadow 0.2s";
  node.style.boxShadow = "inset 3px 0 0 #d29922";
  node.title = msg;
  setTimeout(() => { node.style.boxShadow = old; }, 1200);
}

/** 更新右上角 SSE 连接指示器。 */
function updateSseIndicator(state, reason) {
  const elx = document.getElementById("sse-indicator");
  if (!elx) return;
  if (state === "reconnecting") {
    elx.className = "sse-indicator sse-reconnecting";
    elx.textContent = "🟡 重连中…";
    elx.title = `SSE 正在重新连接${reason ? `（${reason}）` : ""}；点击立即重连`;
    elx.style.cursor = "pointer";
    elx.onclick = () => {
      sseRetry = 0;
      if (sseRetryTimer) {
        clearTimeout(sseRetryTimer);
        sseRetryTimer = null;
      }
      restartSse("手动重连");
    };
  } else {
    elx.className = "sse-indicator sse-ok";
    elx.textContent = "🟢";
    elx.title = "SSE 已连接（15 秒一次心跳）";
    elx.style.cursor = "default";
    elx.onclick = null;
  }
}

/** 维护态下的本地数据保留（票 #188 AC-1）。收到带维护标记的快照时，若服务端的
 *  列表字段是空占位形状（无上一份好快照的兜底），不用它覆盖本地已有的项目/会话/详情数据；
 *  非空数据照常采纳。没有维护标记的快照原样透传（AC-3：维护结束后实时快照直接驱动界面）。
 *  纯函数，便于按函数切出单测。 */
function preserveSnapshotUnderMaintenance(prev, next) {
  if (!next || typeof next !== "object" || !next.maintenance) return next;
  if (!prev || typeof prev !== "object") return next;
  const isEmptyShape = (v) => v === undefined
    || (Array.isArray(v) && v.length === 0)
    || (v && typeof v === "object" && Object.keys(v).length === 0);
  const hasLocal = (v) => !isEmptyShape(v);
  const merged = { ...next };
  for (const key of [
    "projects", "conversations",
    "agentsByProject", "metaAgents",
    "assistantByProject", "projectIcons", "schedulesByProject", "availableTools",
  ]) {
    if (isEmptyShape(next[key]) && hasLocal(prev[key])) merged[key] = prev[key];
  }
  return merged;
}

async function refresh() {
  const res = await fetch("/api/state");
  // 票 #188 AC-4：先判 HTTP 状态码。非 2xx 的响应体（错误文案 / 503 维护提示）
  // 不是状态，不得覆盖本地已有状态；保持现状等下一次推送。
  if (!res.ok) return;
  const incoming = preserveSnapshotUnderMaintenance(state, await res.json());
  if (!incoming) return;
  state = rememberStaticVersions(incoming);
  agentsCache = state.agentsByProject ?? {};
  schedulesCache = state.schedulesByProject ?? {};
  // 清掉已经删除或重命名的旧项目记录，避免本地状态无限累积。
  const existingProjects = new Set(state?.projects ?? []);
  const restoredProjects = new Set([...expandedProjects].filter((name) => existingProjects.has(name)));
  if (restoredProjects.size !== expandedProjects.size) {
    expandedProjects = restoredProjects;
    saveExpandedProjects();
  }
  render();
}

function render() {
  // 正在看的会话算已读；清除后本轮 renderTree 就会把未读点去掉。
  if (selected?.type === "conversation" && selected.id
    && unreadConversations.delete(String(selected.id))) {
    saveUnread();
    updateTitleBadge();
  }
  const filesMode = selected?.type === "files";
  const reportsMode = selected?.type === "reports";
  setFilesChrome(filesMode);
  setReportsChrome(reportsMode);
  renderStatus();
  renderActiveAgentStrip();
  renderActiveSessionsModal(); // 票 #96/#277：弹窗开着时随全量重绘同步更新
  renderTree();
  if (filesMode) {
    // 文件模式：第二/第四栏由 renderFilePanels 接管，SSE 周期刷新不重绘，避免丢滚动位置和图片重载。
    ensureFileBrowser(selected.project);
    renderFilePanels();
    return;
  }
  if (reportsMode) {
    renderReportsPanels();
    return;
  }
  renderSessions();
  renderView();
}

function renderStatus() {
  const m = state?.model ?? {};
  // 票 #188 AC-2：只有明确拿到 hasKey === false 才提示「未配置 API Key」。
  // 维护态兜底快照 / 加载中 hasKey 可能是 undefined，不能把「不知道」当成「没配」。
  const noKey = state?.hasKey === false;
  const bar = document.getElementById("status-bar");
  // 内容没变就不动 DOM：SSE 推送频率高，避免每次重建状态栏节点。
  const signature = `${m.provider}/${m.modelId}|${state?.projects?.length ?? 0}|${noKey}`;
  if (bar.dataset.signature !== signature) {
    bar.dataset.signature = signature;
    bar.innerHTML =
      `模型 <b style="color:#58a6ff">${m.provider}/${m.modelId}</b> · 项目 ${state?.projects?.length ?? 0}` +
      (noKey ? ' · <span style="color:#d29922">⚠ 未配置 API Key</span>' : "");
  }
  document.getElementById("new-project").disabled = noKey;
  renderMaintenanceBanner();
}

/** 维护横幅（票 #188 AC-1/AC-3）：按快照里的 maintenance 标记显隐，步骤文案与清理抽屉共用
 *  cleanupStepLabel。标记消失（维护结束）后下一次快照渲染时横幅自动移除。 */
function renderMaintenanceBanner() {
  const banner = document.getElementById("maintenance-banner");
  if (!banner) return;
  const m = state?.maintenance;
  if (!m || typeof m !== "object") {
    if (!banner.classList.contains("hidden")) {
      banner.classList.add("hidden");
      banner.textContent = "";
    }
    return;
  }
  const step = m.step ? cleanupStepLabel(m.step) : "准备中";
  const recovering = m.recovering ? "，故障恢复中" : "";
  banner.textContent = `🔧 维护中（${step}）：界面显示的是最近一次可用数据${recovering}，维护结束后自动恢复。`;
  banner.classList.remove("hidden");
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
function diffSnapshot(prev, next) {
  const diff = {
    projects: false,
    agents: false,
    assistants: false, // 票 #180：助理定义（含名字）变化
    status: false,
    conversations: new Set(), // 字段发生变化的会话 id
    conversationList: false, // 会话增删（会影响第二栏的列表结构）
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

/** 会话是否处于「正在干活」状态（这类会话的内容会持续变化；排队中等额度也算）。 */
function isActiveConversationStatus(status) {
  return status === "running" || status === "waiting-tool" || status === "pending" || status === "queued";
}

// ─── 顶栏：活跃 Agent 条（票 #95） ─────────────────────────────────────────────
// 从 SSE 快照派生「此刻哪些 Agent 在跑」：在 SSE 指示器与设置按钮之间排头像，
// 每个头像带角标 = 该 Agent 此刻的活跃会话数。头像条是活跃会话弹窗的入口，
// 弹窗内容（会话列表）由依赖票补齐，本票只做开关路径。
const ACTIVE_STRIP_MOBILE_MEDIA = "(max-width: 760px)";
// 移动端（既有 760px 断点）最多展示前 N 个头像，其余收进「＋N」入口（AC-6）。
const ACTIVE_STRIP_MOBILE_MAX_VISIBLE = 3;

/** 纯函数（AC-2/AC-3/AC-4/AC-8）：SSE 快照形状 → 头像条项与计数。
 * 输入 { conversations, agentsByProject }；输出：
 * - items：按 (project, agentPath) 聚合后的头像条项（project+agentPath 排序），
 *   每项 { project, agentPath, name, count, icon }；
 * - overflowCount：因 maxVisible 收起的头像数（options.maxVisible 缺省不限）；
 * - totalAgents / totalActiveConversations：聚合前后总数（弹窗占位文案用）。
 * 判据：只收 actorType === "agent" 且 status ∈ {running, waiting-tool, pending} 的会话；
 * icon 与左栏同源：agentsByProject[project][path].icon，缺省 DEFAULT_ICONS.agent。 */
function deriveActiveAgentStrip(snapshot, options = {}) {
  const conversations = Array.isArray(snapshot?.conversations) ? snapshot.conversations : [];
  const agentsByProject = snapshot?.agentsByProject ?? {};
  const maxVisible = Number.isFinite(options?.maxVisible) && options.maxVisible > 0
    ? Math.floor(options.maxVisible) : Infinity;
  const groups = new Map();
  for (const conv of conversations) {
    if (conv?.actorType !== "agent") continue; // 助理不进头像条
    if (!isActiveConversationStatus(conv.status)) continue;
    const project = conv.project ?? "";
    const agentPath = conv.agentPath ?? conv.actorName ?? "";
    if (!agentPath) continue;
    const key = `${project}\u0000${agentPath}`;
    const existing = groups.get(key);
    if (existing) { existing.count += 1; continue; }
    groups.set(key, {
      project,
      agentPath,
      name: conv.actorName || agentPath.split("/").pop() || agentPath,
      count: 1,
    });
  }
  const items = [...groups.values()].sort((a, b) =>
    (a.project < b.project ? -1 : a.project > b.project ? 1 : 0)
    || (a.agentPath < b.agentPath ? -1 : a.agentPath > b.agentPath ? 1 : 0));
  for (const item of items) {
    const entries = Array.isArray(agentsByProject[item.project]) ? agentsByProject[item.project] : [];
    const agent = entries.find((entry) => entry?.path === item.agentPath);
    item.icon = agent?.icon || DEFAULT_ICONS.agent;
  }
  const overflowCount = Math.max(0, items.length - maxVisible);
  return {
    items: overflowCount > 0 ? items.slice(0, maxVisible) : items,
    overflowCount,
    totalAgents: items.length,
    totalActiveConversations: items.reduce((sum, item) => sum + item.count, 0),
  };
}

// ─── 活跃会话弹窗：快照 → 项目分区 + Agent 树（含助理节点）+ 活跃行（票 #96 / #277）──
/** 节点状态取该节点全部活跃行里优先级最高的一个：
 *  running > compacting > waiting-tool > pending > queued（票 #277 扩到排队/压缩行）。 */
function activeNodeStatus(rows) {
  const rank = { running: 5, compacting: 4, "waiting-tool": 3, pending: 2, queued: 1 };
  let best = null;
  for (const row of rows) {
    if (best === null || (rank[row.status] ?? 0) > (rank[best] ?? 0)) best = row.status;
  }
  return best;
}

/** 活跃行状态 → 弹窗行尾中文标签（票 #277 AC-7）。与 agentStatusLabel 分开：
 *  合并后的弹窗是「谁在干活」视图，排队口径用「排队中」、压缩用「压缩中」。 */
function activeSessionRowStatusLabel(status) {
  return {
    running: "运行中",
    "waiting-tool": "等待工具结果",
    pending: "待启动",
    queued: "排队中",
    compacting: "压缩中",
  }[status] ?? status;
}

/** 排队已等待时长的紧凑格式（秒 → 「37s」/「4m 05s」/「1h 02m」）。票 #211 引入、
 *  票 #277 随合并继续用：已等待时长由前端 1s ticker 用 enqueuedAt 现算。 */
function formatWaitedMs(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** 纯函数（票 #277 AC-1 ~ AC-6）：SSE 快照 → 活跃会话弹窗结构（唯一运行视图）。
 * 输入 { conversations, agentsByProject, assistantByProject, modelRuns }（快照契约不动）；输出：
 * - sections：每个有活跃行的项目一段（按项目名排序），{ project, nodes }；
 * - 节点：{ kind, path, name, icon, depth, skeleton, status, rows }。
 *   kind="assistant" 的助理节点是项目根层节点（path=null），由
 *   assistantByProject[project] 的 name/icon 合成（缺省回落「助理」/
 *   DEFAULT_ICONS.assistant），与 Agent 节点结构同构（AC-1）；
 *   Agent 树按 agentsByProject[project] 的 parentPath 递归展平，只保留有活跃行
 *   的节点及其祖先链；仅作骨架的祖先节点 skeleton=true，depth 从 1 起。
 * - rows 三种来源：
 *   1. 会话运行/排队：conversations[] 判据 isActiveConversationStatus（含 queued，
 *      AC-2），不按 actorType 过滤（AC-1）；排队行经 modelRuns.queued[] 按
 *      conversationId 关联出 position/waitedLabel，无关联条目退化为不带位置/时长
 *      的「排队中」（AC-5）；
 *   2. 压缩 / 定时任务 LLM 段：modelRuns.runs[] 里 type ∈ {compaction, schedule-llm}
 *      的运行按 conversationId 反查会话 → 同一节点下的一行，带类型标签与状态
 *      （AC-3）；
 *   3. 反查不到节点归属的 run（快照瘦身只带「活跃 + 最近 60 条」）不静默丢弃：
 *      兜底挂到该项目根层（助理节点），orphan=true；run 无 project 时落在
 *      project 为空的分区里，结构里仍可见（AC-4）。
 * - empty：一整窗没有任何行（含排队/压缩/定时任务）才为空态（AC-6）。
 * now 只影响排队已等待时长的现算值（1s ticker 驱动）。 */
function deriveActiveSessionsModal(snapshot, now = Date.now()) {
  const conversations = Array.isArray(snapshot?.conversations) ? snapshot.conversations : [];
  const agentsByProject = snapshot?.agentsByProject ?? {};
  const assistantByProject = snapshot?.assistantByProject ?? {};
  const groups = Array.isArray(snapshot?.modelRuns?.groups) ? snapshot.modelRuns.groups : [];

  // 排队账本索引：conversationId → 闸门排队条目（位置 + enqueuedAt；AC-5）。
  const queuedByConv = new Map();
  for (const group of groups) {
    for (const item of group?.queued ?? []) {
      if (item?.conversationId != null && !queuedByConv.has(String(item.conversationId))) {
        queuedByConv.set(String(item.conversationId), item);
      }
    }
  }

  const convById = new Map();
  for (const conv of conversations) {
    if (conv?.id != null) convById.set(String(conv.id), conv);
  }

  // 活跃会话（AC-1/AC-2）：不按 actorType 过滤，判据 isActiveConversationStatus（含 queued）。
  const activeByKey = new Map(); // "project\0agentPath" → conv[]
  const assistantConvs = new Map(); // project → conv[]（挂助理节点）
  const projectSet = new Set();
  for (const conv of conversations) {
    if (!isActiveConversationStatus(conv?.status)) continue;
    const project = conv.project ?? "";
    projectSet.add(project);
    if (conv.actorType === "assistant") {
      if (!assistantConvs.has(project)) assistantConvs.set(project, []);
      assistantConvs.get(project).push(conv);
      continue;
    }
    const agentPath = conv.agentPath ?? conv.actorName ?? "";
    if (!agentPath) continue;
    const key = `${project}\u0000${agentPath}`;
    if (!activeByKey.has(key)) activeByKey.set(key, []);
    activeByKey.get(key).push(conv);
  }

  // 压缩 / 定时任务 LLM 段（AC-3）：按 conversationId 反查会话归属；反查不到
  // 兜底挂项目根层（AC-4，orphan=true 不静默丢弃）；排队条目查不到会话时同口径兜底。
  const runBuckets = new Map(); // project → { assistant: entry[], agent: Map<path, entry[]> }
  const ensureBucket = (project) => {
    if (!runBuckets.has(project)) runBuckets.set(project, { assistant: [], agent: new Map() });
    return runBuckets.get(project);
  };
  for (const group of groups) {
    for (const run of group?.runs ?? []) {
      if (run?.type !== "compaction" && run?.type !== "schedule-llm") continue;
      const conv = run.conversationId != null ? convById.get(String(run.conversationId)) ?? null : null;
      let project;
      let agentPath = null;
      if (conv) {
        project = conv.project ?? "";
        if (conv.actorType !== "assistant") agentPath = conv.agentPath ?? conv.actorName ?? null;
      } else {
        project = run.project ?? "";
      }
      projectSet.add(project);
      const bucket = ensureBucket(project);
      const entry = { run, orphan: !conv };
      if (agentPath) {
        if (!bucket.agent.has(agentPath)) bucket.agent.set(agentPath, []);
        bucket.agent.get(agentPath).push(entry);
      } else {
        bucket.assistant.push(entry);
      }
    }
    for (const item of group?.queued ?? []) {
      if (item?.conversationId == null) continue;
      if (convById.has(String(item.conversationId))) continue; // 已随会话行显示（AC-5 关联）
      const project = item.project ?? "";
      projectSet.add(project);
      ensureBucket(project).assistant.push({ queued: item, orphan: true });
    }
  }

  const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const byId = (a, b) => (Number(a) || 0) - (Number(b) || 0);
  const convRow = (conv) => {
    const q = queuedByConv.get(String(conv.id)) ?? null;
    return {
      kind: "conversation",
      id: conv.id,
      title: conversationDisplayTitle(conv),
      status: conv.status,
      typeLabel: null,
      position: q && Number.isInteger(q.position) ? q.position : null,
      waitedLabel: q?.enqueuedAt != null ? formatWaitedMs(now - q.enqueuedAt) : null,
      orphan: false,
    };
  };
  const runRow = (entry) => {
    const { run } = entry;
    const isSchedule = run.type === "schedule-llm";
    const conv = run.conversationId != null ? convById.get(String(run.conversationId)) ?? null : null;
    return {
      kind: "run",
      runType: run.type,
      id: run.conversationId ?? null,
      title: conv
        ? conversationDisplayTitle(conv)
        : (run.scheduleName || run.title || `会话 #${run.conversationId ?? "?"}`),
      // 类型标签（AC-3）：定时任务取 scheduleName/title，压缩取「压缩」。
      typeLabel: isSchedule ? (run.scheduleName || run.title || "定时任务") : "压缩",
      status: run.status ?? "running",
      position: null,
      waitedLabel: null,
      orphan: entry.orphan === true,
    };
  };
  const orphanQueuedRow = (entry) => {
    const item = entry.queued;
    return {
      kind: "queued",
      id: item.conversationId,
      title: item.title || `会话 #${item.conversationId}`,
      typeLabel: "排队",
      status: "queued",
      position: Number.isInteger(item.position) ? item.position : null,
      waitedLabel: item.enqueuedAt != null ? formatWaitedMs(now - item.enqueuedAt) : null,
      orphan: true,
    };
  };

  const sections = [];
  for (const project of [...projectSet].sort(byName)) {
    const entries = (Array.isArray(agentsByProject[project]) ? agentsByProject[project] : [])
      .filter((entry) => entry?.path);
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    // parentPath 建父子关系；上级缺失/不在表内时按根处理，孤儿节点不丢。
    const childrenOf = new Map();
    const roots = [];
    for (const entry of entries) {
      if (entry.parentPath == null || !byPath.has(entry.parentPath)) roots.push(entry.path);
      else {
        if (!childrenOf.has(entry.parentPath)) childrenOf.set(entry.parentPath, []);
        childrenOf.get(entry.parentPath).push(entry.path);
      }
    }
    // 保留集：活跃路径本身 + 它的祖先链；其余分支不进弹窗。
    const keep = new Set();
    const prefix = `${project}\u0000`;
    const unknownRoots = [];
    const retainChain = (path) => {
      keep.add(path);
      if (!byPath.has(path)) { unknownRoots.push(path); return; }
      let cursor = path;
      const seen = new Set();
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        keep.add(cursor);
        cursor = byPath.get(cursor)?.parentPath ?? null;
      }
    };
    for (const key of activeByKey.keys()) {
      if (!key.startsWith(prefix)) continue;
      retainChain(key.slice(prefix.length));
    }
    // run 的节点归属同样点亮目标路径与祖先链（AC-3/AC-4）。
    const bucket = runBuckets.get(project);
    const runPaths = bucket?.agent ?? new Map();
    for (const path of runPaths.keys()) retainChain(path);
    // 节点是否要画：自己在保留集里，或子树里有要画的后代。
    const displayed = (path, seen = new Set()) => {
      if (seen.has(path)) return false;
      seen.add(path);
      if (keep.has(path)) return true;
      return (childrenOf.get(path) ?? []).some((child) => displayed(child, seen));
    };
    const nodes = [];
    const walk = (path, depth) => {
      const entry = byPath.get(path) ?? null;
      const convs = (activeByKey.get(`${prefix}${path}`) ?? []).slice().sort((a, b) => byId(a.id, b.id));
      const runs = (runPaths.get(path) ?? []).slice()
        .sort((a, b) => byId(a.run.conversationId, b.run.conversationId));
      const rows = [...convs.map(convRow), ...runs.map(runRow)];
      nodes.push({
        kind: "agent",
        path,
        name: entry?.name || path.split("/").pop() || path,
        icon: entry?.icon || DEFAULT_ICONS.agent,
        depth,
        skeleton: rows.length === 0, // 仅作结构骨架的祖先链（视觉区分依据）
        status: activeNodeStatus(rows),
        rows,
      });
      for (const childPath of [...(childrenOf.get(path) ?? [])].sort(byName)) {
        if (displayed(childPath)) walk(childPath, depth + 1);
      }
    };
    for (const root of [...roots, ...unknownRoots].filter((path) => displayed(path)).sort(byName)) walk(root, 1);
    // 助理节点（AC-1）：根层、与 Agent 节点同构；name/icon 由 assistantByProject 合成。
    const assistantEntries = bucket?.assistant ?? [];
    const asstConvs = (assistantConvs.get(project) ?? []).slice().sort((a, b) => byId(a.id, b.id));
    const assistantRows = [
      ...asstConvs.map(convRow),
      ...assistantEntries.filter((entry) => entry.run).map(runRow),
      ...assistantEntries.filter((entry) => entry.queued).map(orphanQueuedRow),
    ];
    if (assistantRows.length > 0) {
      const asstMeta = assistantByProject[project] ?? {};
      const asstName = typeof asstMeta.name === "string" && asstMeta.name.trim() ? asstMeta.name.trim() : "助理";
      nodes.unshift({
        kind: "assistant",
        path: null,
        name: asstName,
        icon: asstMeta.icon || DEFAULT_ICONS.assistant,
        depth: 1,
        skeleton: false,
        status: activeNodeStatus(assistantRows),
        rows: assistantRows,
      });
    }
    if (nodes.length > 0) sections.push({ project, nodes });
  }
  return { sections, empty: sections.length === 0 };
}

// ─── 左：项目树 ─────────────────────────────────────────────────────────────
function renderTree() {
  const root = document.getElementById("tree");
  root.innerHTML = "";
  const projects = state?.projects ?? [];
  if (projects.length === 0) {
    root.appendChild(el("div", "tree-empty", "（还没有项目，点右上角 +新建项目）"));
    return;
  }
  for (const proj of projects) {
    const open = expandedProjects.has(proj);
    const isMeta = proj === state.metaProject;
    // 项目行
    const row = el("div", isMeta ? "tree-project tree-project-meta" : "tree-project");
    const arrow = el("span", "tree-arrow", open ? "▼" : "▶");
    arrow.onclick = (ev) => {
      ev.stopPropagation();
      if (open) expandedProjects.delete(proj);
      else expandedProjects.add(proj);
      saveExpandedProjects();
      render();
    };
    row.appendChild(arrow);
    const projIcon = iconButton(iconOf("project", proj), isMeta ? "元项目图标固定" : "点击修改图标", () => {
      if (isMeta) return;
      openIconPicker({
        title: `项目图标 · ${proj}`,
        current: state?.projectIcons?.[proj] ?? null,
        onPick: (icon) => saveEntityIcon({ kind: "project", project: proj, icon }),
      });
    }, isMeta ? "entity-icon-fixed" : "entity-icon-project");
    row.appendChild(projIcon);
    row.appendChild(el("span", "tree-label", isMeta ? `${proj}（元项目）` : proj));
    if (!isMeta) {
      const projectSettings = el("button", "tree-settings", "⚙");
      projectSettings.type = "button";
      projectSettings.title = "项目设置（名称 / 定时任务）";
      projectSettings.setAttribute("aria-label", `设置项目 ${proj}`);
      projectSettings.onclick = (ev) => {
        ev.stopPropagation();
        openProjectSettings(proj);
      };
      row.appendChild(projectSettings);
    }
    if (selected?.type === "project" && selected.project === proj) row.classList.add("selected");
    root.appendChild(row);
    if (!open) continue;

    // 助理
    const aNode = el("div", "tree-item tree-assistant");
    aNode.classList.add("tree-level-1");
    const selectedConversation = selected?.type === "conversation" ? (state?.conversations ?? []).find((item) => item.id === selected.id) : null;
    const aSel = (selected?.type === "actor" && selected.project === proj && selected.actorType === "assistant")
      || (selectedConversation?.project === proj && selectedConversation.actorType === "assistant");
    if (aSel) aNode.classList.add("selected");
    aNode.appendChild(el("span", "tree-arrow", ""));
    const asstIcon = iconButton(iconOf("assistant", proj), "点击修改图标", () => {
      openIconPicker({
        title: `助理图标 · ${proj}`,
        current: state?.assistantByProject?.[proj]?.icon ?? null,
        onPick: (icon) => saveEntityIcon({ kind: "assistant", project: proj, icon }),
      });
    }, "entity-icon-assistant");
    aNode.appendChild(asstIcon);
    aNode.appendChild(el("span", "tree-label", assistantDisplayNameFor(proj)));
    const assistantSettings = el("button", "tree-settings", "⚙");
    assistantSettings.type = "button";
    assistantSettings.title = "助理设置";
    assistantSettings.setAttribute("aria-label", `设置 ${proj} 的助理`);
    assistantSettings.onclick = (ev) => {
      ev.stopPropagation();
      openAssistantEditor(proj);
    };
    // 和 Agent 同一套表达：在跑 → ⚙ 转起来；跑完且有未读结果 → ⚙ 蓝色闪烁。
    // 助理会话不止主会话一个（手动新建、定时任务派生），所以看全量 conversationIds。
    const assistantState = state?.assistantStatus?.[proj];
    if (assistantState) {
      const convIds = (assistantState.conversationIds ?? (assistantState.conversationId ? [assistantState.conversationId] : [])).map(String);
      if (isActiveConversationStatus(assistantState.status)) {
        assistantSettings.classList.add("tree-settings-busy");
        assistantSettings.title = `${agentStatusLabel(assistantState.status)}（${convIds.length} 个会话）`;
      } else if (convIds.some((id) => unreadConversations.has(id))) {
        assistantSettings.classList.add("tree-settings-unread");
        assistantSettings.title = "有新结果未查看，点开对应会话后消失";
      }
    }
    aNode.appendChild(assistantSettings);
    aNode.onclick = () => {
      selected = { type: "actor", project: proj, actorType: "assistant", actorName: "助理" };
      setMobilePanel("sessions");
      render();
    };
    root.appendChild(aNode);

    // 项目文件浏览入口（第二栏变文件树，第四栏变预览）
    const filesNode = el("div", "tree-item tree-files");
    filesNode.classList.add("tree-level-1");
    filesNode.appendChild(el("span", "tree-arrow", ""));
    // 不用 📄（那是一个文档，而这里是浏览整个项目的文件集合），
    // 也不用 🗂️/📂（黄色文件夹系，和项目行的 📁 撞色，看着像又一个子文件夹）。
    // 🗄️ 是灰色文件柜：语义是“存放文件的地方”，且视觉重量弱于父项，层级更清楚。
    filesNode.appendChild(el("span", "tree-label", "🗄️ 文件"));
    if (selected?.type === "files" && selected.project === proj) filesNode.classList.add("selected");
    filesNode.onclick = () => openProjectFiles(proj);
    root.appendChild(filesNode);

    // 报告入口：和「助理 / 文件」同构 —— 左栏一行，点开在第二栏展示报告组
    const reportsNode = el("div", "tree-item tree-reports");
    reportsNode.classList.add("tree-level-1");
    reportsNode.appendChild(el("span", "tree-arrow", ""));
    reportsNode.appendChild(el("span", "tree-label", "📊 报告"));
    if (selected?.type === "reports" && selected.project === proj) reportsNode.classList.add("selected");
    reportsNode.onclick = () => openProjectReports(proj);
    root.appendChild(reportsNode);


    // Agent（助理的直属 + 更深层级）：按父子树缩进展示。
    // 身份用 path（相对助理根的路径）：根层 path === name，所以存量行为不变；
    // 嵌套的同名 Agent 靠 path 区分，不会互相覆盖。
    const agents = agentsCache[proj] ?? [];
    root.appendChild(el("div", "tree-divider"));
    if (agents.length === 0) {
      // 票 #158：元项目与业务项目同一套管理入口，都在助理配置弹窗里新建直属 Agent。
      const hint = el("div", "tree-agent-empty tree-level-1", "在助理的配置弹窗里新建直属 Agent");
      hint.style.cursor = "pointer";
      hint.onclick = (event) => {
        event.stopPropagation();
        openAssistantEditor(proj);
      };
      root.appendChild(hint);
    }
    const agentsByPath = new Map(agents.map((a) => [a.path, a]));
    const renderAgentNode = (a, depth) => {
      const n = el("div", "tree-item tree-level-1");
      if (depth > 1) n.style.paddingLeft = `${28 + (depth - 1) * 16}px`;
      const isSel = (selected?.type === "actor" && selected.project === proj && selected.actorType === "agent"
        && (selected.actorName === a.path || selected.agentPath === a.path))
        || (selectedConversation?.project === proj && selectedConversation.actorType === "agent"
          && (selectedConversation.agentPath ?? selectedConversation.actorName) === a.path);
      if (isSel) n.classList.add("selected");
      n.appendChild(el("span", "tree-arrow", ""));
      const avatarText = a.icon || DEFAULT_ICONS.agent;
      // 票 #158：全局 Agent 库已废除，只剩「元项目 / 项目」两种 scope；图标都可改。
      const scopeLabel = a.scope === "meta" ? "元项目 Agent" : "项目 Agent";
      const pathHint = a.parentPath
        ? (a.parentMissing ? `上级：${a.parentPath}（已失效）` : `上级：${a.parentPath}`)
        : "直属项目助理";
      const avatar = iconButton(avatarText, `${scopeLabel} · 点击修改图标`, () => {
        openIconPicker({
          title: `Agent 图标 · ${a.path}`,
          current: a.icon ?? null,
          onPick: (icon) => saveEntityIcon({ kind: "agent", project: proj, name: a.path, scope: a.scope, icon }),
        });
      }, `agent-avatar agent-avatar-${a.scope} entity-icon-avatar`);
      n.appendChild(avatar);
      const label = el("span", "tree-label", a.name);
      label.title = `${a.path}（${pathHint}）`;
      n.appendChild(label);
      if (a.parentMissing) {
        // 上级定义不在了 —— 明确提示，不静默当作项目根。
        const orphan = el("span", "tree-tag tree-tag-warn", "上级失效");
        orphan.title = `上级 Agent “${a.parentPath}” 的定义已不存在；请先恢复上级定义或删除它`;
        n.appendChild(orphan);
      }

      // 配置入口：name 后的 ⚙ 小按钮
      const agentSettings = el("button", "tree-settings", a.locked ? "🔒" : "⚙");
      agentSettings.type = "button";
      agentSettings.title = a.locked
        ? "Agent 已锁定（locked=true），不可删除，可通过 tools:[] 软停用"
        : "Agent 配置";
      agentSettings.setAttribute("aria-label", `配置 Agent ${a.path}`);
      // 状态用这个 ⚙ 表达，不再额外插入元素：
      //   在跑 → 转起来；跑完且结果会回到助理/用户 → 蓝色闪烁；纯后台任务跑完 → 静止。
      const agentState = state?.agentsStatus?.[proj]?.[a.path] ?? state?.agentsStatus?.[proj]?.[a.name];
      if (agentState) {
        const convIds = (agentState.conversationIds ?? (agentState.conversationId ? [agentState.conversationId] : [])).map(String);
        if (isActiveConversationStatus(agentState.status)) {
          agentSettings.classList.add("tree-settings-busy");
          agentSettings.title = `${agentStatusLabel(agentState.status)}（${convIds.length} 个会话）`;
        } else if (convIds.some((id) => unreadConversations.has(id))) {
          agentSettings.classList.add("tree-settings-unread");
          agentSettings.title = "有新结果未查看，点开对应会话后消失";
        }
      }
      if (!a.locked) {
        agentSettings.onclick = (ev) => {
          ev.stopPropagation();
          openAgentEditor({ scope: a.scope, project: proj, existing: a });
        };
      } else {
        agentSettings.disabled = true;
        agentSettings.style.opacity = "0.4";
        agentSettings.style.cursor = "not-allowed";
      }
      n.appendChild(agentSettings);
      const tag = a.scope === "meta" ? "元" : "项目";
      n.appendChild(el("span", "tree-tag", tag));

      // 单击角色：第二栏展示该 Agent 的全部会话。
      n.onclick = () => {
        selected = { type: "actor", project: proj, actorType: "agent", actorName: a.path, agentPath: a.path, agentDepth: a.depth };
        setMobilePanel("sessions");
        render();
      };
      root.appendChild(n);
      for (const childPath of a.children ?? []) {
        const child = agentsByPath.get(childPath);
        if (child) renderAgentNode(child, depth + 1);
      }
    };
    for (const a of agents.filter((agent) => agent.parentPath === null)) {
      renderAgentNode(a, 1);
    }

  }
}

// ─── 实体图标（emoji，可自定义） ───────────────────────────────────────────
// 项目 / 助理 / Agent 的图标都是 emoji，默认值分别为 📁 / 🤖 / 🤖。
// 自定义不落库、不写全局配置：项目存 <project>/.pi/project.json，助理与 Agent
// 存各自 .md 的 frontmatter，所以换机器、git 备份都能带走。
const DEFAULT_ICONS = { project: "📁", meta: "🔧", assistant: "🤖", agent: "🤖" };
const ICON_EMOJI_GROUPS = [
  ["常用", ["📁", "📂", "🗂️", "📦", "🗃️", "🎯", "🚀", "🔧", "⚙️", "💡", "🔥", "⭐", "✨", "🧩", "🛠️", "📌", "🔖", "🏷️"]],
  ["角色", ["🤖", "🧑‍💻", "🧑‍🔬", "🕵️", "🎓", "👷", "🧙", "🧑‍🍳", "👨‍💼", "🐱", "🦊", "🐧", "🐳", "🦀", "🐍", "🐹"]],
  ["物件", ["📄", "📝", "📊", "📈", "📜", "🗒️", "🔒", "🔑", "🧪", "🧰", "📡", "🖥️", "⌨️", "🗄️", "🧭", "🔬"]],
  ["符号", ["✅", "❌", "⚠️", "❓", "💠", "🔷", "🔶", "🟢", "🟡", "🔴", "🟣", "⚡", "♻️", "🔁", "⏱️", "🎨"]],
];
const ICON_MAX_POINTS = 8;

/** 读取实体图标：自定义值优先，否则回落到默认 emoji。 */
function iconOf(kind, key) {
  if (kind === "project") {
    if (key === state?.metaProject) return DEFAULT_ICONS.meta;
    return state?.projectIcons?.[key] || DEFAULT_ICONS.project;
  }
  if (kind === "assistant") return state?.assistantByProject?.[key]?.icon || DEFAULT_ICONS.assistant;
  return DEFAULT_ICONS.agent;
}

/** 保存实体图标（icon=null → 恢复默认）。成功后静默刷新快照。 */
async function saveEntityIcon({ kind, project, name, scope, icon }) {
  const body = { kind, icon };
  if (project !== undefined) body.project = project;
  if (name !== undefined) body.name = name;
  if (scope !== undefined) body.scope = scope;
  const res = await fetch("/api/entities/icon", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "保存图标失败");
  // 本地立即生效，不必等下一帧 SSE（后端快照会随后确认）。
  if (kind === "project") {
    state.projectIcons = state.projectIcons ?? {};
    if (data.icon) state.projectIcons[project] = data.icon;
    else delete state.projectIcons[project];
  } else if (kind === "assistant" && state.assistantByProject?.[project]) {
    state.assistantByProject[project].icon = data.icon ?? null;
  } else if (kind === "agent") {
    const list = agentsCache?.[project];
    // 身份是路径；根层 path === name，所以两种都匹配（存量会话用 name）。
    const target = list?.find((agent) => (agent.path ?? agent.name) === name && agent.scope === (scope ?? "project"))
      ?? list?.find((agent) => agent.name === name && agent.scope === (scope ?? "project"));
    if (target) target.icon = data.icon ?? null;
  }
}

/** emoji 选择器弹层。onPick(emoji|null) 由调用方决定保存到哪个实体。 */
function openIconPicker({ title, current, onPick }) {
  const overlay = el("div", "drawer-submodal-backdrop icon-picker-backdrop");
  const modal = el("div", "drawer-submodal icon-picker-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.appendChild(el("h3", "", title || "选择图标"));

  // 自由输入：可直接粘贴任意 emoji（不限于下方网格）。
  const input = document.createElement("input");
  input.type = "text";
  input.className = "icon-picker-input";
  input.placeholder = "直接输入或粘贴 emoji，回车确认";
  input.maxLength = ICON_MAX_POINTS;
  input.value = current ?? "";
  modal.appendChild(input);

  const gridWrap = el("div", "icon-picker-groups");
  for (const [label, list] of ICON_EMOJI_GROUPS) {
    gridWrap.appendChild(el("div", "icon-picker-group-label", label));
    const grid = el("div", "icon-picker-grid");
    for (const emoji of list) {
      const btn = el("button", "icon-picker-cell", emoji);
      btn.type = "button";
      btn.title = emoji;
      if (emoji === current) btn.classList.add("current");
      btn.onclick = () => commit(emoji);
      grid.appendChild(btn);
    }
    gridWrap.appendChild(grid);
  }
  modal.appendChild(gridWrap);

  const actions = el("div", "form-actions");
  const reset = el("button", "btn-secondary", "恢复默认");
  reset.type = "button";
  reset.onclick = () => commit(null);
  const close = el("button", "btn-secondary", "关闭");
  close.type = "button";
  close.onclick = () => overlay.remove();
  actions.append(reset, close);
  modal.appendChild(actions);

  const commit = async (emoji) => {
    const value = emoji === null ? null : Array.from(String(emoji).trim()).slice(0, ICON_MAX_POINTS).join("") || null;
    overlay.remove();
    try {
      await onPick(value);
      render();
    } catch (error) {
      alert(error.message || "保存图标失败");
    }
  };

  input.onkeydown = (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      const value = input.value.trim();
      if (value) commit(value);
    } else if (event.key === "Escape") {
      overlay.remove();
    }
  };

  overlay.onclick = (event) => {
    if (event.target === overlay) overlay.remove();
  };
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  input.focus();
  input.select();
}

/** 取 actor（助理 / Agent）的显示图标，用于会话区标题与列表头像。 */
function actorIcon(project, actorType, actorName) {
  if (actorType === "assistant") return iconOf("assistant", project);
  const list = agentsCache?.[project] ?? [];
  // 身份是路径；存量会话用 name，根层 path === name，两者都匹配。
  const found = list.find((agent) => (agent.path ?? agent.name) === actorName)
    ?? list.find((agent) => agent.name === actorName);
  return found?.icon || DEFAULT_ICONS.agent;
}

/** 可点击的图标元素：hover 显示可编辑提示。 */
function iconButton(text, title, onClick, className = "") {
  const btn = el("button", `entity-icon ${className}`.trim(), text);
  btn.type = "button";
  btn.title = title;
  btn.onclick = (event) => {
    event.stopPropagation();
    onClick();
  };
  return btn;
}

// ─── 项目文件浏览（第二栏：文件树 / 第四栏：预览） ─────────────────────────
// 方案 B：文件模式下第三栏（对话）让位，预览占据最右侧整块。
const FILE_ICONS = {
  md: "📝", markdown: "📝", mdx: "📝", txt: "📄", log: "📜", csv: "🧮", tsv: "🧮",
  json: "🧾", jsonc: "🧾", yaml: "🧾", yml: "🧾", toml: "🧾", ini: "🧾", conf: "🧾", cfg: "🧾",
  js: "🟨", mjs: "🟨", cjs: "🟨", jsx: "🟨", ts: "🟦", tsx: "🟦", vue: "🟩",
  py: "🐍", go: "🐹", rs: "🦀", java: "☕", kt: "🟣", rb: "💎", php: "🐘",
  c: "🔵", h: "🔵", cc: "🔵", cpp: "🔵", hpp: "🔵", cs: "🟪",
  sh: "🐚", bash: "🐚", zsh: "🐚", fish: "🐚", ps1: "🐚", sql: "🗄",
  html: "🌐", htm: "🌐", xml: "🌐", svg: "🖼", css: "🎨", scss: "🎨", less: "🎨",
  png: "🖼", jpg: "🖼", jpeg: "🖼", gif: "🖼", webp: "🖼", bmp: "🖼", ico: "🖼", avif: "🖼",
  pdf: "📕", zip: "🗜", gz: "🗜", tgz: "🗜", tar: "🗜", "7z": "🗜", rar: "🗜",
  mp3: "🎵", wav: "🎵", ogg: "🎵", m4a: "🎵", flac: "🎵",
  mp4: "🎬", webm: "🎬", mov: "🎬", mkv: "🎬",
  lock: "🔒", env: "🔑", wasm: "⚙", proto: "🧩", diff: "🧩", patch: "🧩",
};
const MARKDOWN_RE = /\.(md|markdown|mdx)$/i;
const HIGHLIGHT_MAX_CHARS = 400 * 1024;

// { project, dirs: Map<rel, {items, loaded, loading, error, truncated}>, expanded: Set,
//   currentDir, selected, preview, previewError, previewLoading, markdownSource, notice }
let fileBrowser = null;
// 文件面板当前是否「已经占着」第二/第四栏。退出文件模式时会被其它渲染函数覆盖，
// 再次进入必须强制重画一次，否则 dirty 标记为 false 会导致面板空白。
let filesModeMounted = false;

function fileIcon(item) {
  if (item.type === "dir") return item.link ? "🔗" : "📁";
  const name = item.name.toLowerCase();
  if (name === "dockerfile") return "🐳";
  if (name === "makefile") return "🔨";
  if (name === ".env" || name.startsWith(".env.")) return "🔑";
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  return FILE_ICONS[ext] ?? "📄";
}

function filesApi(name, params) {
  return `/api/files/${name}?${new URLSearchParams(params).toString()}`;
}

function rawFileUrl(project, path, download = false) {
  const params = { project, path };
  if (download) params.download = "1";
  return `/api/files/raw?${new URLSearchParams(params).toString()}`;
}

function parentDirOf(path) {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index);
}

/** 进入某个项目的文件浏览：第二栏展示文件树，第四栏展示预览。 */
/** 打开项目的报告面板：和第二栏/第三栏联动，和文件模式同构。 */
function openProjectReports(project) {
  selected = { type: "reports", project };
  setMobilePanel("sessions");
  reportPanelsDirty = true;
  if (!reportGroupsCache[project]) loadReportGroups(project);
  render();
}

let reportsModeMounted = false;
// 报告数据不在快照里，SSE 每帧重绘会把滚动位置和展开状态冲掉；
// 和文件模式一样用 dirty 标记，只有数据/交互变化时才整块重画。
let reportPanelsDirty = true;

/** 报告模式的栏样式：第二栏加宽放列表；文件预览容器（第四栏）正常态本就隐藏。 */
function setReportsChrome(on) {
  const sessionsTitle = document.getElementById("sessions-title");
  if (!sessionsTitle) return;
  document.body.classList.toggle("mode-reports", on);
  if (on !== reportsModeMounted) {
    reportsModeMounted = on;
    // 重新进入时第二/三栏 DOM 已不属于报告面板，强制整块重画。
    if (on) reportPanelsDirty = true;
  }
  if (on) {
    if (sessionsTitle.textContent !== "报告") sessionsTitle.textContent = "报告";
    // 报告模式下这个按钮没有意义；disable + 隐藏，避免误点，退出后 renderSessions 会恢复。
    const createButton = document.getElementById("new-conversation");
    if (createButton) {
      createButton.disabled = true;
      createButton.hidden = true;
    }
  } else {
    const createButton = document.getElementById("new-conversation");
    if (createButton) createButton.hidden = false;
  }
}

function renderReportsPanels() {
  if (!reportPanelsDirty) return;
  reportPanelsDirty = false;
  const project = selected?.project;
  const listBody = document.getElementById("session-list");
  const view = document.getElementById("view");
  if (!project) return;

  // ── 第二栏：报告组 + 展开后的历次报告 ──
  const entry = reportGroupsCache[project];
  const scrollTop = listBody.scrollTop;
  listBody.replaceChildren();
  if (!entry) {
    listBody.appendChild(el("div", "session-empty", "加载中…"));
  } else if (entry.groups.length === 0) {
    const empty = el("div", "report-empty");
    empty.appendChild(el("div", "report-empty-text", "还没有报告组"));
    const createFirst = el("button", "btn-secondary", "＋ 新建报告组");
    createFirst.type = "button";
    createFirst.onclick = () => openReportGroupEditor({ project });
    empty.appendChild(createFirst);
    listBody.appendChild(empty);
  } else {
    for (const group of entry.groups) {
      const key = `${project}/${group.slug}`;
      const isOpen = expandedReportGroups.has(key);
      const row = el("div", "report-group-row");
      if (isOpen) row.classList.add("open");
      const arrow = el("span", "report-arrow", isOpen ? "▼" : "▶");
      row.appendChild(arrow);
      row.appendChild(el("span", "report-icon", "📊"));
      const main = el("div", "report-main");
      main.appendChild(el("div", "report-name", group.name));
      const sub = el("div", "report-sub");
      const when = group.lastReportAt ? reportTime(group.lastReportAt, true) : "还没有报告";
      sub.textContent = `${group.reportCount} 份 · ${when}`;
      main.appendChild(sub);
      row.appendChild(main);
      if (group.visibility === "public") {
        const badge = el("span", "report-badge public", "公开");
        badge.title = "任何拿到链接的人都能看";
        row.appendChild(badge);
      }
      const settings = el("button", "report-settings-btn", "⚙");
      settings.type = "button";
      settings.title = "报告组设置（名称 / 可见性 / 保留期 / 删除）";
      settings.onclick = (event) => {
        event.stopPropagation();
        openReportGroupEditor({ project, group });
      };
      row.appendChild(settings);
      row.onclick = () => {
        if (isOpen) expandedReportGroups.delete(key);
        else expandedReportGroups.add(key);
        if (!reportItemsCache[key]) loadReportItems(project, group.slug);
        reportPanelsDirty = true;
        render();
      };
      listBody.appendChild(row);

      if (!isOpen) continue;
      const itemEntry = reportItemsCache[key];
      if (!itemEntry) {
        listBody.appendChild(el("div", "report-empty-child", "加载中…"));
        loadReportItems(project, group.slug);
        continue;
      }
      if (itemEntry.reports.length === 0) {
        listBody.appendChild(el("div", "report-empty-child", "这个组还没有报告"));
        continue;
      }
      for (const item of itemEntry.reports.slice(0, 20)) {
        const line = el("div", "report-item-row");
        line.appendChild(el("span", "report-item-time", reportTime(item.createdAt, true)));
        line.appendChild(el("span", "report-item-format", item.format === "html" ? "HTML" : "MD"));
        line.appendChild(el("span", "report-item-open", "↗"));
        line.title = `${item.title} · ${item.agent || "未知来源"}\n在新标签页打开`;
        line.onclick = () => window.open(reportViewUrl(project, group.slug, item.stamp), "_blank", "noopener");
        listBody.appendChild(line);
      }
      if (itemEntry.reports.length > 20) {
        const more = el("div", "report-more", `还有 ${itemEntry.reports.length - 20} 份，在阅读页右侧面板里看全部`);
        listBody.appendChild(more);
      }
    }
  }
  if (entry?.groups?.length) {
    const addRow = el("button", "report-add-row", "＋ 新建报告组");
    addRow.type = "button";
    addRow.onclick = () => openReportGroupEditor({ project });
    listBody.appendChild(addRow);
  }
  listBody.scrollTop = scrollTop;

  // ── 第三栏：引导 / 统计 ──
  // 必须清 class：之前 renderView 可能留下 view-empty（它有 letter-spacing:8px，会继承给正文）。
  view.className = "view-report";
  view.replaceChildren();
  const panel = el("div", "report-guide");
  panel.appendChild(el("h2", "", "报告"));
  panel.appendChild(
    el(
      "p",
      "",
      "点第二栏的报告组可以展开历次报告；点具体报告会在新标签页打开全屏阅读（右下角 ⇅ 可在组内前后翻）。",
    ),
  );
  panel.appendChild(
    el(
      "p",
      "",
      "报告由 agent 通过 report_publish 工具写入。先在 agent 编辑器的「报告组」里勾选，agent 才有写权限。",
    ),
  );
  if (entry?.groups?.length) {
    const totalReports = entry.groups.reduce((sum, group) => sum + group.reportCount, 0);
    const publicCount = entry.groups.filter((group) => group.visibility === "public").length;
    const stats = el("div", "report-guide-stats");
    stats.append(
      el("span", "", `报告组 ${entry.groups.length} 个`),
      el("span", "", `报告 ${totalReports} 份`),
      el("span", "", publicCount ? `其中 ${publicCount} 个组已公开` : "全部私有"),
    );
    panel.appendChild(stats);
  }
  view.appendChild(panel);
}

function openProjectFiles(project) {
  selected = { type: "files", project };
  ensureFileBrowser(project);
  setMobilePanel("sessions");
  render();
}

function ensureFileBrowser(project) {
  if (fileBrowser?.project === project) return fileBrowser;
  fileBrowser = {
    project,
    dirs: new Map(),
    expanded: new Set([""]),
    currentDir: "",
    selected: null,
    preview: null,
    previewError: null,
    previewLoading: false,
    markdownSource: false,
    notice: null,
    noticeError: false,
    treeDirty: true,
    previewDirty: true,
    // 行内编辑：{ type: "mkdir", dir } | { type: "rename", path, dir, value }
    edit: null,
    // 上传进度：{ dir, index, total, name, percent }，只影响目标目录那一行
    uploading: null,
  };
  loadFileDir("");
  return fileBrowser;
}

async function loadFileDir(rel, { force = false } = {}) {
  const fb = fileBrowser;
  if (!fb) return;
  const known = fb.dirs.get(rel);
  if (known?.loading) return;
  if (known?.loaded && !force) return;
  fb.dirs.set(rel, { ...(known ?? {}), loading: true, error: null });
  fb.treeDirty = true;
  renderFilePanels();
  try {
    const response = await fetch(filesApi("list", { project: fb.project, path: rel }));
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "读取目录失败");
    if (fileBrowser !== fb) return;
    fb.dirs.set(rel, {
      items: data.entries ?? [],
      truncated: Boolean(data.truncated),
      loaded: true,
      loading: false,
      error: null,
    });
  } catch (error) {
    if (fileBrowser !== fb) return;
    fb.dirs.set(rel, { items: [], loaded: false, loading: false, error: error.message, truncated: false });
  }
  fb.treeDirty = true;
  renderFilePanels();
}

function toggleFileDir(fb, path) {
  fb.currentDir = path;
  if (fb.expanded.has(path)) {
    fb.expanded.delete(path);
  } else {
    fb.expanded.add(path);
    loadFileDir(path);
  }
  fb.treeDirty = true;
  renderFilePanels();
}

async function openFilePreview(fb, path) {
  setMobilePanel("tasks");
  fb.selected = path;
  fb.currentDir = parentDirOf(path);
  fb.preview = null;
  fb.previewError = null;
  fb.previewLoading = true;
  fb.markdownSource = false;
  fb.treeDirty = true;
  fb.previewDirty = true;
  renderFilePanels();
  try {
    const response = await fetch(filesApi("read", { project: fb.project, path }));
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "读取文件失败");
    if (fileBrowser !== fb) return;
    fb.preview = data;
  } catch (error) {
    if (fileBrowser !== fb) return;
    fb.previewError = error.message;
  } finally {
    if (fileBrowser === fb) {
      fb.previewLoading = false;
      fb.previewDirty = true;
      renderFilePanels();
    }
  }
}

/** 文件模式下的面板头（标题 / 上传 / 下载 / 刷新）。幂等，可反复调用。 */
function setFilesChrome(on) {
  const sessionsTitle = document.getElementById("sessions-title");
  const download = document.getElementById("file-download-btn");
  const refresh = document.getElementById("file-refresh-btn");
  if (!sessionsTitle) return;
  document.body.classList.toggle("mode-files", on);
  // 模式切换：重新进入时面板 DOM 已不属于文件浏览器，强制整块重画。
  if (on !== filesModeMounted) {
    filesModeMounted = on;
    if (on && fileBrowser) {
      fileBrowser.treeDirty = true;
      fileBrowser.previewDirty = true;
    }
  }
  if (on) {
    if (sessionsTitle.textContent !== "文件") sessionsTitle.textContent = "文件";
    const hasFile = Boolean(fileBrowser?.selected);
    download.hidden = !hasFile;
    // 预览刷新跟文件无关，始终可用（以前跟「选中文件」绑定，没选文件就刷不了目录）
    refresh.hidden = false;
  } else {
    if (sessionsTitle.textContent !== "会话") sessionsTitle.textContent = "会话";
    download.hidden = true;
    refresh.hidden = true;
  }
  if (download.hidden && refresh.hidden) return;
  download.href = fileBrowser?.selected ? rawFileUrl(fileBrowser.project, fileBrowser.selected, true) : "#";
}

function renderFilePanels() {
  const fb = fileBrowser;
  if (!fb || selected?.type !== "files" || selected.project !== fb.project) return;
  if (fb.treeDirty) {
    renderFileTree(fb);
    fb.treeDirty = false;
  }
  if (fb.previewDirty) {
    renderFilePreview(fb);
    fb.previewDirty = false;
  }
  setFilesChrome(true);
}

function renderFileTree(fb) {
  const root = document.getElementById("session-list");
  root.innerHTML = "";
  if (fb.notice) root.appendChild(el("div", fb.noticeError ? "file-notice err" : "file-notice", fb.notice));
  root.appendChild(fileOpsRow(fb, "", "（项目根目录）", 0, { isRoot: true }));
  const tree = el("div", "file-tree");
  root.appendChild(tree);
  appendFileRows(tree, fb, "", 0);
}

/** 受保护目录：后端也会拒，这里不给按钮，少一次误点。 */
const PROTECTED_FILE_HEADS = new Set([".git", ".pi", ".pi-box"]);
function isProtectedPath(rel) {
  return PROTECTED_FILE_HEADS.has(String(rel ?? "").split("/")[0]);
}

/** 拖拽的是外部文件（不是页面内元素拖动）。 */
function isFileDrag(event) {
  const types = event.dataTransfer?.types;
  return Boolean(types) && [...types].includes("Files");
}

/** 一行的操作区：目录 ⬆ ＋ ✕，文件 ⬇ ✕。 */
function fileRowOps(fb, item) {
  const isDir = item.type === "dir";
  const ops = el("span", "file-row-ops");
  const mkBtn = (text, title, handler) => {
    const btn = el("button", "file-op", text);
    btn.type = "button";
    btn.title = title;
    btn.onclick = (event) => {
      event.stopPropagation();
      handler();
    };
    return btn;
  };
  if (isDir) {
    // 上传进度占位：上传到这一层时把 ⬆ 就地换成百分比
    if (fb.uploading && fb.uploading.dir === item.path) {
      const pct = el("span", "file-op-upload", `${fb.uploading.index}/${fb.uploading.total} ${fb.uploading.percent}%`);
      pct.title = `正在上传 ${fb.uploading.name}`;
      ops.appendChild(pct);
    } else {
      ops.appendChild(mkBtn("⬆", `上传文件到 ${item.name}`, () => pickFilesFor(fb, item.path)));
    }
    ops.appendChild(mkBtn("＋", `在 ${item.name} 里新建文件夹`, () => startMkdir(fb, item.path)));
  } else {
    const download = el("a", "file-op", "⬇");
    download.href = rawFileUrl(fb.project, item.path, true);
    download.title = `下载 ${item.name}`;
    download.download = item.name;
    download.onclick = (event) => event.stopPropagation();
    ops.appendChild(download);
  }
  if (!isProtectedPath(item.path)) {
    ops.appendChild(mkBtn("✕", `删除 ${item.name}`, () => deleteFileEntry(fb, item)));
  }
  return ops;
}

/** 顶部「项目根目录」那行：作为根层级的落点与入口。 */
function fileOpsRow(fb, rel, label, depth, { isRoot = false } = {}) {
  const row = el("div", isRoot ? "file-row file-row-root" : "file-row file-row-dir");
  row.style.paddingLeft = `${4 + depth * 12}px`;
  row.dataset.path = rel;
  row.appendChild(el("span", "file-arrow", isRoot ? "⌂" : ""));
  row.appendChild(el("span", "file-name", label));
  const ops = el("span", "file-row-ops");
  const mkBtn = (text, title, handler) => {
    const btn = el("button", "file-op", text);
    btn.type = "button";
    btn.title = title;
    btn.onclick = (event) => {
      event.stopPropagation();
      handler();
    };
    return btn;
  };
  if (fb.uploading && fb.uploading.dir === rel) {
    const pct = el("span", "file-op-upload", `${fb.uploading.index}/${fb.uploading.total} ${fb.uploading.percent}%`);
    pct.title = `正在上传 ${fb.uploading.name}`;
    ops.appendChild(pct);
  } else {
    ops.appendChild(mkBtn("⬆", `上传文件到${isRoot ? "项目根目录" : label}`, () => pickFilesFor(fb, rel)));
  }
  ops.appendChild(mkBtn("＋", `在${isRoot ? "项目根目录" : label}里新建文件夹`, () => startMkdir(fb, rel)));
  row.appendChild(ops);
  attachDirDropTarget(row, fb, rel);
  return row;
}

/** 目录行既是展开按钮，也是拖拽上传的落点。 */
function attachDirDropTarget(row, fb, rel) {
  row.addEventListener("dragover", (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    row.classList.add("file-row-drop");
  });
  row.addEventListener("dragleave", () => row.classList.remove("file-row-drop"));
  row.addEventListener("drop", async (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    row.classList.remove("file-row-drop");
    const files = [...(event.dataTransfer?.files ?? [])];
    if (files.length > 0) await uploadFiles(files, rel);
  });
}

/** 行内输入框（新建文件夹 / 重命名共用一个外观）。 */
function inlineFileInput(fb, { value, placeholder, onCommit }) {
  const input = el("input", "file-inline-input");
  input.type = "text";
  input.value = value ?? "";
  input.placeholder = placeholder ?? "";
  input.spellcheck = false;
  let settled = false;
  const finish = (commit) => {
    if (settled) return;
    settled = true;
    const next = input.value.trim();
    fb.edit = null;
    if (commit && next) onCommit(next);
    else {
      fb.treeDirty = true;
      renderFilePanels();
    }
  };
  input.onkeydown = (event) => {
    event.stopPropagation();
    if (event.key === "Enter") finish(true);
    else if (event.key === "Escape") finish(false);
  };
  input.onblur = () => finish(false);
  input.onclick = (event) => event.stopPropagation();
  return input;
}

function startMkdir(fb, dir) {
  fb.edit = { type: "mkdir", dir };
  fb.treeDirty = true;
  if (dir) {
    fb.expanded.add(dir);
    loadFileDir(dir);
  }
  renderFilePanels();
}

async function submitMkdir(fb, dir, name) {
  const target = dir ? `${dir}/${name}` : name;
  try {
    const response = await fetch("/api/files/mkdir", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project: fb.project, path: target }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    if (fileBrowser !== fb) return;
    fb.notice = `已创建文件夹 ${target}`;
    fb.noticeError = false;
    if (dir) fb.expanded.add(dir);
    await loadFileDir(dir, { force: true });
  } catch (error) {
    if (fileBrowser !== fb) return;
    fb.notice = `新建文件夹失败：${error.message}`;
    fb.noticeError = true;
    fb.treeDirty = true;
    renderFilePanels();
  }
}

function startRename(fb, item) {
  fb.edit = { type: "rename", path: item.path, dir: parentDirOf(item.path), value: item.name };
  fb.treeDirty = true;
  renderFilePanels();
}

async function submitRename(fb, item, name) {
  if (name === item.name) {
    fb.treeDirty = true;
    renderFilePanels();
    return;
  }
  try {
    const response = await fetch("/api/files/rename", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project: fb.project, path: item.path, name }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    if (fileBrowser !== fb) return;
    // 改名后原来的选中路径就没了，跟着换过去（目录则连同其下的选中项一起换）
    if (fb.selected === item.path || (item.type === "dir" && fb.selected?.startsWith(`${item.path}/`))) {
      fb.selected = fb.selected.replace(item.path, data.path);
    }
    if (fb.expanded.has(item.path)) {
      const nextExpanded = new Set();
      for (const dir of fb.expanded) nextExpanded.add(dir.replace(item.path, data.path));
      fb.expanded = nextExpanded;
    }
    fb.notice = `已重命名为 ${name}`;
    fb.noticeError = false;
    await loadFileDir(parentDirOf(item.path), { force: true });
    if (fb.selected) await openFilePreview(fb, fb.selected);
  } catch (error) {
    if (fileBrowser !== fb) return;
    fb.notice = `重命名失败：${error.message}`;
    fb.noticeError = true;
    fb.treeDirty = true;
    renderFilePanels();
  }
}

async function deleteFileEntry(fb, item) {
  const isDir = item.type === "dir";
  const hint = isDir ? `删除目录「${item.name}」及其全部内容？此操作不可恢复。` : `删除文件「${item.name}」？`;
  if (!confirm(hint)) return;
  try {
    const response = await fetch("/api/files/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project: fb.project, path: item.path }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    if (fileBrowser !== fb) return;
    fb.dirs.delete(item.path);
    fb.expanded.delete(item.path);
    if (fb.selected === item.path || (isDir && fb.selected?.startsWith(`${item.path}/`))) {
      fb.selected = null;
      fb.preview = null;
      fb.previewError = null;
      fb.previewDirty = true;
    }
    fb.notice = `已删除 ${item.path}`;
    fb.noticeError = false;
    await loadFileDir(parentDirOf(item.path), { force: true });
  } catch (error) {
    if (fileBrowser !== fb) return;
    fb.notice = `删除失败：${error.message}`;
    fb.noticeError = true;
    fb.treeDirty = true;
    renderFilePanels();
  }
}

function appendFileRows(container, fb, rel, depth) {
  const node = fb.dirs.get(rel);
  const indent = 4 + depth * 12;
  if (node?.error) {
    const row = el("div", "file-error", node.error);
    row.style.paddingLeft = `${indent}px`;
    container.appendChild(row);
    const retry = el("div", "file-loading", "点击重试");
    retry.style.paddingLeft = `${indent}px`;
    retry.onclick = () => loadFileDir(rel, { force: true });
    container.appendChild(retry);
    return;
  }
  if (!node?.loaded) {
    const row = el("div", "file-loading", node?.loading === false ? "（空目录）" : "加载中…");
    row.style.paddingLeft = `${indent}px`;
    container.appendChild(row);
    return;
  }
  if (node.items.length === 0 && !(fb.edit?.type === "mkdir" && fb.edit.dir === rel)) {
    const row = el("div", "file-empty", "（空目录）");
    row.style.paddingLeft = `${indent}px`;
    container.appendChild(row);
    return;
  }
  for (const item of node.items) {
    const isDir = item.type === "dir";
    const open = isDir && fb.expanded.has(item.path);
    const row = el("div", isDir ? "file-row file-row-dir" : "file-row file-row-file");
    row.style.paddingLeft = `${indent}px`;
    row.dataset.path = item.path;
    if (!isDir && fb.selected === item.path) row.classList.add("selected");
    if (isDir && fb.currentDir === item.path) row.classList.add("file-row-current");
    row.appendChild(el("span", "file-arrow", isDir ? (open ? "▼" : "▶") : ""));
    row.appendChild(el("span", "file-icon", fileIcon(item)));

    const renaming = fb.edit?.type === "rename" && fb.edit.path === item.path;
    if (renaming) {
      const input = inlineFileInput(fb, {
        value: fb.edit.value,
        placeholder: "新名字",
        onCommit: (name) => submitRename(fb, item, name),
      });
      row.appendChild(input);
      queueMicrotask(() => {
        input.focus();
        // 只选中主文件名，扩展名留给用户手动改
        const dot = input.value.lastIndexOf(".");
        if (!isDir && dot > 0) input.setSelectionRange(0, dot);
        else input.select();
      });
    } else {
      const name = el("span", "file-name", item.name);
      name.title = `${item.path}（双击重命名）`;
      if (!isProtectedPath(item.path)) {
        name.ondblclick = (event) => {
          event.stopPropagation();
          startRename(fb, item);
        };
      }
      row.appendChild(name);
      if (!isDir && item.size !== null && item.size !== undefined) row.appendChild(el("span", "file-size", formatBytes(item.size)));
    }
    row.appendChild(fileRowOps(fb, item));
    row.onclick = (event) => {
      if (event.target.closest("button, a, input")) return;
      if (isDir) toggleFileDir(fb, item.path);
      else openFilePreview(fb, item.path);
    };
    container.appendChild(row);
    if (isDir) attachDirDropTarget(row, fb, item.path);
    if (isDir && open) {
      appendFileRows(container, fb, item.path, depth + 1);
      if (fb.edit?.type === "mkdir" && fb.edit.dir === item.path) {
        container.appendChild(mkdirInputRow(fb, item.path, depth + 1));
      }
    }
  }
  if (fb.edit?.type === "mkdir" && fb.edit.dir === rel) {
    container.appendChild(mkdirInputRow(fb, rel, depth));
  }
  if (node.truncated) {
    const row = el("div", "file-loading", "目录条目过多，仅显示前一部分");
    row.style.paddingLeft = `${indent + 12}px`;
    container.appendChild(row);
  }
}

/** 「在这里新建文件夹」的输入行。 */
function mkdirInputRow(fb, dir, depth) {
  const row = el("div", "file-row file-row-mkdir");
  row.style.paddingLeft = `${4 + depth * 12}px`;
  row.appendChild(el("span", "file-arrow", ""));
  row.appendChild(el("span", "file-icon", "📁"));
  const input = inlineFileInput(fb, {
    value: "",
    placeholder: "新文件夹名，回车创建",
    onCommit: (name) => submitMkdir(fb, dir, name),
  });
  row.appendChild(input);
  queueMicrotask(() => input.focus());
  row.onclick = (event) => event.stopPropagation();
  return row;
}

function renderFilePreview(fb) {
  const box = document.getElementById("task-graph");
  box.innerHTML = "";
  box.className = "scroll file-preview";
  if (!fb.selected) {
    box.appendChild(el("div", "file-preview-hint", "← 在左侧文件树里点文件预览，点文件夹展开/收起。"));
    return;
  }
  if (fb.previewLoading) {
    box.appendChild(el("div", "file-preview-hint", `读取 ${fb.selected} …`));
    return;
  }
  if (fb.previewError) {
    const wrap = el("div", "file-preview-body");
    wrap.appendChild(el("div", "file-preview-error", fb.previewError));
    const retry = el("button", "btn-secondary", "重试");
    retry.onclick = () => openFilePreview(fb, fb.selected);
    wrap.appendChild(retry);
    box.appendChild(wrap);
    return;
  }
  const preview = fb.preview;
  if (!preview) {
    box.appendChild(el("div", "file-preview-hint", "读取中…"));
    return;
  }

  const bar = el("div", "file-preview-bar");
  const title = el("strong", "", preview.path);
  bar.appendChild(title);
  bar.appendChild(el("span", "", `${formatBytes(preview.size)} · ${formatDateTime(preview.mtime)}`));
  if (preview.truncated) {
    bar.appendChild(el("span", "file-size", `已截断，仅显示前 ${formatBytes(preview.previewBytes ?? 0)}`));
  }
  if (preview.kind === "text" && MARKDOWN_RE.test(preview.path)) {
    const toggle = el("button", "btn-secondary", fb.markdownSource ? "渲染" : "源码");
    toggle.onclick = () => {
      fb.markdownSource = !fb.markdownSource;
      fb.previewDirty = true;
      renderFilePanels();
    };
    bar.appendChild(toggle);
  }
  // 只有媒体类型允许 inline，其它类型走 raw 会触发下载，所以不给「新标签打开」。
  if (preview.kind === "media") {
    const openRaw = el("a", "panel-link", "↗ 新标签打开");
    openRaw.href = rawFileUrl(fb.project, preview.path);
    openRaw.target = "_blank";
    openRaw.rel = "noopener noreferrer";
    bar.appendChild(openRaw);
  }
  box.appendChild(bar);

  const body = el("div", "file-preview-body");
  box.appendChild(body);
  if (preview.kind === "media") renderMediaPreview(body, fb, preview);
  else if (preview.kind === "binary") renderBinaryPreview(body, fb, preview);
  else if (fb.markdownSource === false && MARKDOWN_RE.test(preview.path)) {
    body.appendChild(markdownBlock(preview.content));
    body.firstChild?.classList.add("file-md");
  } else renderTextPreview(body, preview);
}

function renderMediaPreview(body, fb, preview) {
  const url = rawFileUrl(fb.project, preview.path);
  if (preview.mediaKind === "image") {
    const img = el("img", "file-image");
    img.src = url;
    img.alt = preview.path;
    img.title = "点击在新标签打开";
    img.onclick = () => window.open(url, "_blank", "noopener");
    body.appendChild(img);
    return;
  }
  if (preview.mediaKind === "pdf") {
    const frame = el("iframe", "file-pdf");
    frame.src = url;
    frame.title = preview.path;
    body.appendChild(frame);
    return;
  }
  const tag = preview.mediaKind === "video" ? "video" : "audio";
  const mime = String(preview.mime ?? "").split(";")[0].trim();
  // canPlayType 只能判断「容器」，判断不了编码；返回空串就是明确不支持，别硬渲染个黑框。
  const probe = document.createElement(tag);
  if (mime && probe.canPlayType(mime) === "") {
    renderUnplayableMedia(body, fb, preview, mime, "容器格式不受支持");
    return;
  }
  const node = document.createElement(tag);
  node.className = "file-media";
  node.controls = true;
  node.preload = "metadata";
  node.src = url;
  // 容器支持但编码不支持（典型 H.265/HEVC）时，浏览器只会静默失败，这里兜住。
  node.onerror = () => {
    node.remove();
    renderUnplayableMedia(body, fb, preview, mime, "解码失败");
  };
  body.appendChild(node);
}

/** 浏览器放不出来的媒体：给原因 + 下载入口，而不是留一个点了没反应的播放器。 */
function renderUnplayableMedia(body, fb, preview, mime, detail) {
  const wrap = el("div", "file-binary");
  wrap.appendChild(el("div", "", `浏览器无法直接播放 ${preview.name ?? preview.path}。`));
  wrap.appendChild(el("div", "muted", `${formatBytes(preview.size)} · ${mime || "未知类型"}${detail ? ` · ${detail}` : ""}`));
  wrap.appendChild(el("div", "muted", "常见原因：.mov / .avi / .wmv 容器，或 H.265(HEVC) 编码。下载后用本地播放器打开即可。"));
  const link = el("a", "panel-link", "⬇ 下载文件");
  link.href = rawFileUrl(fb.project, preview.path, true);
  link.download = preview.name ?? "";
  wrap.appendChild(link);
  body.appendChild(wrap);
}

function renderBinaryPreview(body, fb, preview) {
  const wrap = el("div", "file-binary");
  wrap.appendChild(el("div", "", `${preview.name ?? preview.path} 是二进制文件，不能直接预览。`));
  wrap.appendChild(el("div", "muted", `${formatBytes(preview.size)} · ${preview.mime}`));
  const link = el("a", "panel-link", "⬇ 下载文件");
  link.href = rawFileUrl(fb.project, preview.path, true);
  link.download = preview.name ?? "";
  wrap.appendChild(link);
  body.appendChild(wrap);
}

function highlightToHtml(code, language) {
  const hljs = window.hljs;
  if (!hljs || code.length > HIGHLIGHT_MAX_CHARS) return null;
  try {
    if (language && hljs.getLanguage(language)) {
      return hljs.highlight(code, { language, ignoreIllegals: true }).value;
    }
    if (!language && code.length <= 100 * 1024) return hljs.highlightAuto(code).value;
    return null;
  } catch {
    return null;
  }
}

function renderTextPreview(body, preview) {
  const text = String(preview.content ?? "").replace(/\r\n/g, "\n").replace(/\n$/, "");
  const lineCount = text.split("\n").length;
  const wrap = el("div", "file-code-wrap");
  const gutter = el("pre", "file-gutter");
  gutter.textContent = Array.from({ length: lineCount }, (_, index) => index + 1).join("\n");
  const code = el("pre", "file-code");
  const codeEl = el("code", "hljs");
  const html = highlightToHtml(text, preview.language);
  if (html === null) codeEl.textContent = text;
  else codeEl.innerHTML = html;
  code.appendChild(codeEl);
  wrap.appendChild(gutter);
  wrap.appendChild(code);
  body.appendChild(wrap);
}

// ── agent 回复后的提醒 ────────────────────────────────────────────────
// 两条路并行，谁可用用谁：
//   1) 系统通知（Notification API）：只在 HTTPS 或 localhost 下可用，
//      内网 http://<ip>:<port> 属于非安全上下文，Chrome 直接禁用；
//   2) 标签页标题计数（(3) 前缀）：任何环境都能用，通知不可用时靠它兜底。
let appPrefs = { browserNotify: "hidden" };
let notifyPermissionAsked = false;

function browserNotifyMode() {
  return appPrefs?.browserNotify ?? "hidden";
}

/** 系统通知是否真的能发：开关不是 off、权限已授予、API 存在。 */
function canUseSystemNotification() {
  if (browserNotifyMode() === "off") return false;
  if (typeof Notification === "undefined") return false;
  return Notification.permission === "granted";
}

/** 主动申请权限。必须由用户手势触发（浏览器规定），所以只从设置里的按钮调。 */
async function requestNotifyPermission() {
  if (typeof Notification === "undefined") {
    return { ok: false, reason: "当前环境不支持浏览器通知（需要 HTTPS 或 localhost）" };
  }
  if (!window.isSecureContext) {
    return { ok: false, reason: "当前是非安全上下文（http + IP），浏览器不允许通知。用 https 或 localhost 访问才行" };
  }
  notifyPermissionAsked = true;
  const permission = await Notification.requestPermission();
  if (permission === "granted") return { ok: true };
  if (permission === "denied") return { ok: false, reason: "已被浏览器拒绝，需要到站点设置里手动允许" };
  return { ok: false, reason: "未授予通知权限" };
}

/** 标题前缀显示未读条数；没有未读就还原成偏好的标题。 */
function updateTitleBadge() {
  const base = appPrefs?.appTitle || DEFAULT_APP_TITLE;
  const count = unreadConversations.size;
  const next = count > 0 ? `(${count}) ${base}` : base;
  if (document.title !== next) document.title = next;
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
  return "已回复，点开查看结果";
}

/** Agent 跑完了：按偏好弹通知，并把未读计数刷到标题上。 */
async function notifyConversationFinished(conv) {
  updateTitleBadge();
  const mode = browserNotifyMode();
  if (mode === "off") return;
  if (mode === "hidden" && document.visibilityState === "visible") return;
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

/** 点通知回到该会话：项目要展开，并把它选中。 */
function openConversationFromNotification(conv) {
  if (!conv?.project) return;
  expandedProjects.add(conv.project);
  selected = { type: "conversation", id: String(conv.id) };
  render();
  maybeRefreshConversationDetail(conv);
}

/** 文件选择器：选完直接传到指定目录。 */
let pendingUploadDir = null;
function pickFilesFor(fb, dir) {
  const input = document.getElementById("file-upload-input");
  if (!input) return;
  pendingUploadDir = { fb, dir };
  input.value = "";
  input.click();
}

/** XHR 才能拿上传进度（fetch 的 body 流不支持 progress）。 */
function uploadOne(fb, file, dir, { overwrite = false, onProgress } = {}) {
  return new Promise((resolve) => {
    const params = new URLSearchParams({ project: fb.project, dir, name: file.name });
    if (overwrite) params.set("overwrite", "1");
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/files/upload?${params.toString()}`);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(Math.floor((event.loaded / event.total) * 100));
    };
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || "{}");
      } catch {
        data = {};
      }
      resolve({ status: xhr.status, ok: xhr.status >= 200 && xhr.status < 300, data });
    };
    xhr.onerror = () => resolve({ status: 0, ok: false, data: { error: "网络错误" } });
    xhr.onabort = () => resolve({ status: 0, ok: false, data: { error: "已取消" } });
    xhr.send(file);
  });
}

async function uploadFiles(files, dirOverride = null) {
  const fb = fileBrowser;
  if (!fb || files.length === 0) return;
  const dir = dirOverride ?? fb.currentDir ?? "";
  const failures = [];
  let done = 0;
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    const paint = (percent) => {
      fb.uploading = { dir, index: done + 1, total: files.length, name: file.name, percent };
      paintUploadProgress(fb, dir, percent);
    };
    paint(0);
    let response = await uploadOne(fb, file, dir, { onProgress: paint });
    if (response.status === 409) {
      fb.uploading = null;
      renderFilePanels();
      if (!confirm(`${file.name} 已存在，覆盖？`)) {
        failures.push(`${file.name}：已跳过`);
        continue;
      }
      fb.uploading = { dir, index: done + 1, total: files.length, name: file.name, percent: 0 };
      paintUploadProgress(fb, dir, 0);
      response = await uploadOne(fb, file, dir, { overwrite: true, onProgress: paint });
    }
    if (!response.ok) {
      failures.push(`${file.name}：${response.data.error || `HTTP ${response.status}`}`);
      continue;
    }
    done += 1;
  }
  // 上传过程中用户可能切到别的项目，旧 fb 不能再动新状态。
  if (fileBrowser !== fb) return;
  fb.uploading = null;
  fb.expanded.add(dir);
  const notice = failures.length
    ? `已上传 ${done} 个，失败 ${failures.length} 个：${failures.join("；")}`
    : `✅ 已上传 ${done} 个文件到 ${dir || "项目根目录"}`;
  fb.notice = notice;
  fb.noticeError = failures.length > 0;
  await loadFileDir(dir, { force: true });
  // 成功提示几秒后自动消失，失败信息保留给用户看清楚。
  if (failures.length === 0) {
    setTimeout(() => {
      if (fileBrowser === fb && fb.notice === notice) {
        fb.notice = null;
        fb.treeDirty = true;
        renderFilePanels();
      }
    }, 4000);
  }
}

/**
 * 只改那一行的进度，不整树重绘：上传时 onprogress 会触发得很频繁。
 * 行被重绘掉（找不到节点）就退回整树画一次。
 */
function paintUploadProgress(fb, dir, percent) {
  const rows = document.querySelectorAll("#session-list .file-row");
  let row = null;
  for (const candidate of rows) {
    if (candidate.dataset.path === dir && (candidate.classList.contains("file-row-dir") || candidate.classList.contains("file-row-root"))) {
      row = candidate;
      break;
    }
  }
  if (!row) {
    fb.treeDirty = true;
    renderFilePanels();
    return;
  }
  const state = fb.uploading;
  if (!state) return;
  let label = row.querySelector(".file-op-upload");
  if (!label) {
    label = el("span", "file-op-upload");
    const ops = row.querySelector(".file-row-ops");
    if (!ops) return;
    const upBtn = ops.querySelector(".file-op");
    if (upBtn) upBtn.replaceWith(label);
    else ops.prepend(label);
  }
  const text = `${state.index}/${state.total} ${percent}%`;
  if (label.textContent !== text) label.textContent = text;
  label.title = `正在上传 ${state.name}`;
  let bar = row.querySelector(".file-progress");
  if (!bar) {
    bar = el("i", "file-progress");
    bar.appendChild(el("i", "file-progress-fill"));
    row.appendChild(bar);
  }
  const fill = bar.firstChild;
  if (fill) fill.style.width = `${percent}%`;
  row.classList.add("file-row-uploading");
}

function sessionSourceLabel(conversation) {
  if (conversation.source === "main") return "项目主会话";
  if (conversation.source === "schedule") return "定时任务";
  if (conversation.source === "subagent") {
    const parentId = conversation.parentConversationId ?? "—";
    // 直接上级路径只有一处推导实现（后端 directParentAgentPath，随快照下发）。
    // 前端不再自己从父会话推导，避免两套逻辑漂移（票 #34）。
    const parentPath = conversation.parentAgentPath ?? null;
    if (parentPath) return `由上级 ${parentPath}（会话 #${parentId}）派发`;
    return `由助理会话 #${parentId} 派发`;
  }
  if (conversation.source === "manual") return "手动创建";
  return conversation.owner ? "后台会话" : "项目会话";
}

function actorFromSelection() {
  if (selected?.type === "actor") return selected;
  if (selected?.type !== "conversation") return null;
  // 票 #167：选中会话可能在瘦身窗口外，兜底查历史缓存。
  const conversation = findConversationById(selected.id);
  if (!conversation?.actorType) return null;
  const identity = conversation.agentPath ?? conversation.actorName;
  return {
    project: conversation.project,
    actorType: conversation.actorType,
    actorName: identity,
    agentPath: identity,
    agentDepth: conversation.agentDepth ?? null,
  };
}

/** 当前选中的是否是嵌套 Agent（深度 > 1）：只能由上级派发，不能直接建会话。 */
function isNestedActor(actor) {
  if (!actor || actor.actorType !== "agent") return false;
  if (Number(actor.agentDepth ?? 0) > 1) return true;
  const identity = actor.agentPath ?? actor.actorName;
  const node = (agentsCache?.[actor.project] ?? []).find((item) => (item.path ?? item.name) === identity);
  return Number(node?.depth ?? 1) > 1;
}

// ─── 上下文占用 ─────────────────────────────────────────────────────────────
// 会话顶部显示：估算/实测 token、上限、内联图片体积、压缩任务状态。
// 压缩只有手动一条路（harness 里关了 durable 的自动压缩），所以按钮就在这里。
const contextSummaryCache = new Map(); // conversationId -> /api/context 的响应
const contextSummaryRequests = new Map();
const contextPolling = new Set(); // 正在等压缩落地的会话 id

async function loadContextSummary(id, { force = false } = {}) {
  const key = String(id);
  if (!force && contextSummaryCache.has(key)) return contextSummaryCache.get(key);
  if (contextSummaryRequests.has(key)) return contextSummaryRequests.get(key);
  const request = fetch(`/api/context?id=${encodeURIComponent(key)}`)
    .then(async (response) => {
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "加载上下文占用失败");
      contextSummaryCache.set(key, result);
      return result;
    })
    .catch(() => null)
    .finally(() => contextSummaryRequests.delete(key));
  contextSummaryRequests.set(key, request);
  return request;
}

/** 83_000 → 83k，1_000_000 → 1M。 */
function formatTokens(value) {
  if (!Number.isFinite(value)) return "?";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1).replace(/\.0$/, "")}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1).replace(/\.0$/, "")}k`;
  return String(Math.round(value));
}

// 票 #114：上下文占用的颜色/按钮判定（纯函数，便于单测）。
// 阈值口径 = 该会话实际生效的压缩配置（/api/context 的 summary.compaction，与后端 #111/#112 换算同一份 token 数）：
//   - 自动压缩开着：黄 = 后台压缩起点（blocking − backgroundTokens），红 = 过阻塞阈值（contextWindow − reserveTokens）
//     或压缩失败（summary.failure）。
//   - 自动压缩没开（或旧会话没有该字段）：沿用原有提醒语义 —— 80% 黄、95% 红。
//   红始终也包含「压缩失败」这一条（failure 非空），提醒用户手动压。
const CONTEXT_LEGACY_WARN_RATIO = 0.8;
const CONTEXT_LEGACY_DANGER_RATIO = 0.95;

/** 从 /api/context 响应算出占用条颜色与压缩按钮建议状态。
 *  返回 { ratio, level: "none" | "warn" | "danger", suggest, warnAt, dangerAt, compactionOn }。
 *  - ratio: used / contextWindow（没有窗口/用量时 null）；
 *  - level 对应 CSS class（warn / danger）；
 *  - suggest：手动「压缩上下文」按钮用「建议」样式，与颜色联动（level !== "none"，且压缩失败也算）——
 *    自动压缩开着时达到后台起点（warn）就给建议（不再等硬编码的 95%）；
 *    未开自动压缩时沿用原有 80% / 95% 提醒语义，所以 warn 就已经建议了。
 *  - warnAt / dangerAt 是算出的 ratio 阈值（供提示文案/测试使用，不参与其它逻辑）。 */
function contextUsageState(summary) {
  const tokens = summary?.tokens ?? {};
  const used = Number.isFinite(tokens.measured) ? tokens.measured : tokens.estimated;
  const window = summary?.contextWindow;
  const ratio = Number.isFinite(used) && window ? used / window : null;
  const compaction = summary?.compaction ?? null;
  const compactionOn = compaction?.enabled === true;
  const failed = Boolean(summary?.failure?.error);
  let warnAt = null;
  let dangerAt = null;
  if (compactionOn && window) {
    const reserve = Number.isFinite(compaction.reserveTokens) ? compaction.reserveTokens : null;
    const background = Number.isFinite(compaction.backgroundTokens) ? compaction.backgroundTokens : null;
    // 与 durable thresholdCompaction 同一口径：blocking = window − reserveTokens，background = blocking − backgroundTokens。
    if (reserve !== null) dangerAt = (window - reserve) / window;
    if (reserve !== null && background !== null) warnAt = (window - reserve - background) / window;
  }
  if (warnAt === null) warnAt = CONTEXT_LEGACY_WARN_RATIO;
  if (dangerAt === null) dangerAt = CONTEXT_LEGACY_DANGER_RATIO;
  let level = "none";
  if (failed) level = "danger";
  else if (ratio !== null && ratio >= dangerAt) level = "danger";
  else if (ratio !== null && ratio >= warnAt) level = "warn";
  // 压缩失败或占用过阈值时，手动压缩按钮给「建议」样式（自动压缩开着时也不再硬编码 95%）。
  const suggest = level !== "none";
  return { ratio, level, suggest, warnAt, dangerAt, compactionOn };
}

/** 占用条：一行文字 + 压缩按钮。数据没到就显示「正在计算」。 */
function renderContextBar(conv) {
  const key = String(conv.id);
  const wrap = el("div", "view-context");
  const summary = contextSummaryCache.get(key);
  if (summary === undefined) {
    loadContextSummary(key, { force: true }).then(() => {
      if (selected?.type === "conversation" && String(selected.id) === key) renderView();
    });
    wrap.appendChild(el("span", "view-context-text muted", "上下文：正在计算…"));
    return wrap;
  }

  const tokens = summary.tokens ?? {};
  const used = Number.isFinite(tokens.measured) ? tokens.measured : tokens.estimated;
  const window = summary.contextWindow;
  const state = contextUsageState(summary);
  const ratio = state.ratio;
  const parts = [];
  parts.push(ratio === null ? `上下文 ${formatTokens(used)}` : `上下文 ${(ratio * 100).toFixed(ratio < 0.1 ? 1 : 0)}%`);
  parts.push(ratio === null ? "上限未知" : `${formatTokens(used)} / ${formatTokens(window)}`);
  if (summary.images?.count > 0) {
    const stored = formatBytes(summary.images.bytes);
    const sending = summary.images.sending?.bytes;
    // 存量 vs 本轮实际发送：请求级预算会把老图换成占位，两者可能差一个数量级。
    const trimmed = Number.isFinite(sending) && sending < summary.images.bytes - 1024;
    parts.push(`图 ${summary.images.count} 张 ${stored}${trimmed ? ` → 本轮 ${formatBytes(sending)}` : ""}`);
  }
  parts.push(`${summary.messages} 条消息`);

  const busy = (summary.compactions ?? []).length > 0;
  if (busy) parts.push("压缩中…");
  const text = el("span", `view-context-text${busy ? " busy" : ""}`, parts.join(" · "));
  text.title = "token 取模型最近一次请求上报的实测值；图片按 base64 体积单列（token 估算看不见字节）";
  if (summary.failure?.error) {
    text.classList.add("failed");
    text.textContent = `${parts.join(" · ")} · 上次压缩失败：${summary.failure.error}`;
  }
  // 只是提醒，不自动做任何事：颜色阈值来自该会话的压缩配置（票 #114）。
  if (state.level === "danger") wrap.classList.add("danger");
  else if (state.level === "warn") wrap.classList.add("warn");
  wrap.appendChild(text);

  const nearLimit = state.suggest;
  const compactBtn = el(
    "button",
    `btn view-context-compact${nearLimit && !busy ? " suggest" : ""}`,
    busy ? "压缩中…" : nearLimit ? "压缩上下文（建议）" : "压缩上下文",
  );
  compactBtn.type = "button";
  compactBtn.disabled = busy;
  // 提示文案：自动压缩开着时把「何时该手动压」说清（失败 / 已达后台起点）；未开时沿用旧说法。
  const compactHint = summary.failure?.error
    ? `上次压缩失败（${summary.failure.error}），建议手动压一次`
    : state.compactionOn
      ? `自动压缩起点 ${Math.round(state.warnAt * 100)}%、阻塞阈值 ${Math.round(state.dangerAt * 100)}%；达到起点后按钮会变「建议」`
      : "把早期历史摘要成一段文字（原始记录仍保留在页面历史里，但不再发给模型）";
  compactBtn.title = busy
    ? "压缩任务正在跑，完成后这里会自动刷新"
    : compactHint;
  compactBtn.onclick = async () => {
    const ok = confirm(
      "把早期历史压缩成一段摘要？\n\n" +
        "· 压缩后早期消息不再发给模型，原始记录仍能在页面里翻看\n" +
        "· 需要保留的细节，先让助理写进文件或笔记再压",
    );
    if (!ok) return;
    compactBtn.disabled = true;
    compactBtn.textContent = "已提交…";
    try {
      const res = await fetch("/api/compact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: key }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "压缩失败");
      if (data.skipped) {
        alert(data.skipped);
        compactBtn.disabled = false;
        compactBtn.textContent = "压缩上下文";
        return;
      }
      pollContextUntilIdle(key);
    } catch (error) {
      alert(error.message);
      compactBtn.disabled = false;
      compactBtn.textContent = "压缩上下文";
    }
  };
  wrap.appendChild(compactBtn);
  return wrap;
}

/** 压缩任务落地前后轮询占用信息，完成后再刷新一次会话详情。 */
function pollContextUntilIdle(id, attempt = 0) {
  const key = String(id);
  if (contextPolling.has(key)) return;
  contextPolling.add(key);
  const tick = async () => {
    const summary = await loadContextSummary(key, { force: true });
    const busy = (summary?.compactions ?? []).length > 0;
    if (selected?.type === "conversation" && String(selected.id) === key) renderView();
    if (busy && attempt < 150) {
      attempt += 1;
      setTimeout(tick, 1200);
      return;
    }
    contextPolling.delete(key);
    if (!busy) {
      refreshConversationDetail({ id: key, status: "running" }, Date.now());
      if (selected?.type === "conversation" && String(selected.id) === key) renderView();
    }
  };
  setTimeout(tick, 800);
}

/** 调一次会话详情接口（新协议：尾部优先分页 + 游标）。 */
async function fetchConversationDetailPage(key, query = "") {
  const response = await fetch(`/api/conversation?id=${encodeURIComponent(key)}${query}`);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "加载会话失败");
  return result;
}

/** 把一页响应（尾部 / 更早 / 新增）合进已加载的详情缓存。 */
function mergeConversationDetail(key, current, page, { direction = "tail" } = {}) {
  const incoming = Array.isArray(page?.entries) ? page.entries : [];
  const known = current?.entries ?? [];
  if (direction === "older") {
    // 向更早翻页：把更早的一批插到前面（都在已加载条目之前）。
    const ids = new Set(incoming.map((entry) => String(entry.id)));
    const merged = [...incoming, ...known.filter((entry) => !ids.has(String(entry.id)))];
    return {
      entries: merged,
      hasOlder: Boolean(page?.hasOlder),
      olderCursor: page?.olderCursor ?? null,
      afterCursor: current?.afterCursor ?? page?.afterCursor ?? null,
      latestId: current?.latestId ?? page?.latestId ?? null,
    };
  }
  // 尾部 / 增量：按 id 合并（append-only，id 升序），保留已加载的更早部分。
  const byId = new Map(known.map((entry) => [String(entry.id), entry]));
  for (const entry of incoming) byId.set(String(entry.id), entry);
  const merged = [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id));
  const base = current ?? {};
  return {
    entries: merged,
    // 增量响应里 page.hasOlder 恒为 false（服务端口径：hasOlder 只表示「还有更早内容」），
    // 「还有没有更早」由已加载基线 base.hasOlder 决定，不能被增量页覆盖。
    hasOlder: direction === "tail" ? Boolean(page?.hasOlder) : Boolean(base.hasOlder ?? page?.hasOlder),
    olderCursor: direction === "tail" ? (page?.olderCursor ?? null) : (base.olderCursor ?? page?.olderCursor ?? null),
    afterCursor: page?.afterCursor ?? base.afterCursor ?? null,
    latestId: page?.latestId ?? base.latestId ?? null,
  };
}

/**
 * 加载会话详情（ADR 0006 新协议）。
 * - 首次 / 无缓存：取尾部一批（≤200 条且 ≤512KB，必含最后一个完整对话轮次），带 hasOlder + olderCursor；
 * - 已有缓存且 force：按增量锚点（afterCursor，空会话时用 0）只取已知之后的新增；
 * - 向更早翻页：用 olderCursor 调 loadOlderConversationDetail。
 */
async function loadConversationDetail(id, { force = false } = {}) {
  const key = String(id);
  if (!force && conversationDetailCache.has(key)) return conversationDetailCache.get(key);
  const requestKey = `detail:${key}`;
  if (conversationDetailRequests.has(requestKey)) return conversationDetailRequests.get(requestKey);
  const cached = conversationDetailCache.get(key);
  // 有缓存时一律走增量：带上增量锚点，只取它之后的新增条目。
  // 锚点缺失（首载时会话还是空的：尾部页 0 条 → afterCursor 为 null）用 0 兜底：
  // 语义是「取全部已知条目之后的新增」，不会重发已加载内容；没有这个兜底，
  // 「打开新会话 → 发消息 → 运行中」的每次轮询都会退化成无游标全量请求（票 #56 AC-1/AC-2）。
  const anchor = cached?.entries?.length ? (cached.afterCursor ?? "0") : "0";
  const query = cached ? `&after=${encodeURIComponent(anchor)}` : "";
  const request = (async () => {
    const page = await fetchConversationDetailPage(key, query);
    // 合并基线取「合并时刻的当前缓存」而不是请求发起前的快照：请求在途期间用户可能已
    // 通过「加载更早」把更早的批次前插进缓存，用陈旧快照合并会把它们静默丢弃。
    // 与 loadOlderConversationDetail 同一基线口径。
    const latest = conversationDetailCache.get(key) ?? cached;
    const merged = mergeConversationDetail(key, latest, page, { direction: latest ? "newer" : "tail" });
    merged.protocolVersion = DETAIL_PROTOCOL_VERSION;
    conversationDetailCache.set(key, merged);
    return merged;
  })().finally(() => conversationDetailRequests.delete(requestKey));
  conversationDetailRequests.set(requestKey, request);
  return request;
}

/** 向更早翻页：用当前详情的 olderCursor 取更早的一批，前插进已加载条目。 */
async function loadOlderConversationDetail(id) {
  const key = String(id);
  const cached = conversationDetailCache.get(key);
  if (!cached?.hasOlder || !cached.olderCursor) return cached;
  const requestKey = `older:${key}`;
  if (conversationDetailRequests.has(requestKey)) return conversationDetailRequests.get(requestKey);
  const request = (async () => {
    const page = await fetchConversationDetailPage(key, `&before=${encodeURIComponent(cached.olderCursor)}`);
    const merged = mergeConversationDetail(key, conversationDetailCache.get(key) ?? cached, page, { direction: "older" });
    merged.protocolVersion = DETAIL_PROTOCOL_VERSION;
    conversationDetailCache.set(key, merged);
    return merged;
  })().finally(() => conversationDetailRequests.delete(requestKey));
  conversationDetailRequests.set(requestKey, request);
  return request;
}

// ─── 会话列表按时间分桶（票 #160 / 父 spec #159） ───
// 阈值为写死常量（spec 决策，本期不提供配置）：
// 默认区 = 待读 ∪ 活跃 ∪ 3 小时内创建的普通会话；
// 抽屉 = 一天以内（3 小时～1 天）、一周以内（1 天～7 天）、更早（> 7 天或无合法创建时间）。
const SESSION_BUCKET_FRESH_MS = 3 * 3600 * 1000;
const SESSION_BUCKET_DAY_MS = 86400000;
const SESSION_BUCKET_WEEK_MS = 7 * 86400000;
// 抽屉自上而下顺序：一天以内 → 一周以内 → 更早。
const SESSION_DRAWER_DEFS = [
  ["withinDay", "一天以内"],
  ["withinWeek", "一周以内"],
  ["older", "更早"],
];

/** 会话创建时间的毫秒时间戳；无合法创建时间返回 null（分组口径见 spec #159）。 */
function conversationCreatedAtMs(conversation) {
  const time = new Date(conversation.createdAt ?? 0).getTime();
  return Number.isFinite(time) && time > 0 ? time : null;
}

/**
 * 把一组会话划分进「默认区 + 三个时间抽屉」（纯函数，当前时间可注入，测试不依赖墙钟）。
 * - 默认区顺序：待读 → 活跃 → 普通（3 小时内）；待读与活跃无论创建时间都常驻默认区，
 *   同时满足待读与活跃的按待读处理；
 * - 抽屉按创建时间落入且仅落入一个：一天以内（3 小时～1 天）、一周以内（1 天～7 天）、
 *   更早（> 7 天）；无合法创建时间的普通会话归入「更早」；
 * - 各块内按创建时间倒序（创建时间相同的按 id 倒序，保证稳定）。
 */
function bucketSessions(conversations, { now = Date.now(), isUnread } = {}) {
  const unreadOf = isUnread ?? (() => false);
  const groups = { unread: [], active: [], fresh: [], withinDay: [], withinWeek: [], older: [] };
  for (const conversation of conversations ?? []) {
    if (unreadOf(conversation)) { groups.unread.push(conversation); continue; }
    if (isActiveConversationStatus(conversation.status)) { groups.active.push(conversation); continue; }
    const createdAtMs = conversationCreatedAtMs(conversation);
    if (createdAtMs === null) { groups.older.push(conversation); continue; }
    const age = now - createdAtMs;
    if (age > SESSION_BUCKET_WEEK_MS) groups.older.push(conversation);
    else if (age >= SESSION_BUCKET_DAY_MS) groups.withinWeek.push(conversation);
    else if (age >= SESSION_BUCKET_FRESH_MS) groups.withinDay.push(conversation);
    else groups.fresh.push(conversation);
  }
  const byCreatedDesc = (a, b) => {
    const ta = conversationCreatedAtMs(a) ?? 0;
    const tb = conversationCreatedAtMs(b) ?? 0;
    if (tb !== ta) return tb - ta;
    return String(b.id ?? "").localeCompare(String(a.id ?? ""));
  };
  return {
    default: [...groups.unread.sort(byCreatedDesc), ...groups.active.sort(byCreatedDesc), ...groups.fresh.sort(byCreatedDesc)],
    drawers: SESSION_DRAWER_DEFS.map(([key, label]) => ({ key, label, items: groups[key].sort(byCreatedDesc) })),
  };
}

// ── 历史会话按需拉取（票 #167 快照瘦身）──
// 快照/SSE 通道的 conversations 只带「活跃 + 最近 N 条」（convCoverage 标记总量）；
// 其余历史会话按当前选中 actor 用游标接口 /api/conversations/query 分页拉全，
// 缓存在 convHistoryCache，渲染时与快照通道合并（同 id 以快照字段为准，快照更新鲜）。
// AC-2：分页拉到底才标记 done，列表在任意会话数下都完整呈现，不静默少显示。
const CONV_HISTORY_TTL_MS = 60_000;
const CONV_HISTORY_PAGE_SIZE = 200;
// actorKey -> { items: Map<id, conv>, done: boolean, fetchedAt: number }
const convHistoryCache = new Map();
let convHistoryInflight = null;

/** actor 缓存键：项目 + 类型 + 身份，与端点过滤条件一一对应（AC-3 口径一致）。 */
function actorConvCacheKey(actor) {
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

/** 合并后的 actor 会话列表：历史缓存 ∪ 快照通道（同 id 快照字段优先）。 */
function actorConversationList(actor) {
  const byId = new Map();
  const cached = convHistoryCache.get(actorConvCacheKey(actor));
  if (cached) {
    for (const conv of cached.items.values()) byId.set(String(conv.id), conv);
  }
  for (const conv of state?.conversations ?? []) {
    if (convMatchesActor(conv, actor)) byId.set(String(conv.id), conv);
  }
  return [...byId.values()];
}

/** 会话查找兜底（票 #167）：快照通道优先，再查历史缓存——
 *  选中的会话可能在瘦身窗口之外（历史会话被点开时快照里没有它）。 */
function findConversationById(id) {
  const key = String(id);
  const inState = (state?.conversations ?? []).find((c) => String(c.id) === key);
  if (inState) return inState;
  for (const entry of convHistoryCache.values()) {
    const hit = entry.items.get(key);
    if (hit) return hit;
  }
  return null;
}

/** 从全部历史缓存里摘掉一个会话（删除成功后的前端清理，票 #123 AC-5 延伸）。 */
function dropConversationFromHistoryCaches(id) {
  const key = String(id);
  for (const entry of convHistoryCache.values()) entry.items.delete(key);
}

/**
 * 按需拉取：把该 actor 的历史会话游标接口翻页拉全（TTL 60s 内复用缓存）。
 * 返回 true 表示本次真的拉了新数据（调用方据此重绘）；失败保留旧缓存不报错
 * （AC-9：不打断会话页其它部分）。
 */
async function ensureConvHistory(actor) {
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
  renameBtn.title = "重命名会话";
  const deleteBtn = el("button", "session-delete", "🗑");
  deleteBtn.type = "button";
  deleteBtn.title = "删除会话";
  titleDiv.appendChild(titleText);
  titleDiv.appendChild(renameBtn);
  titleDiv.appendChild(deleteBtn);
  item.appendChild(titleDiv);
  const meta = el("div", "session-meta");
  item.appendChild(meta);
  const entry = { node: item, dot: null, titleDiv, titleText, meta, conv: conversation, deleteBtn };
  renameBtn.onclick = (ev) => {
    ev.stopPropagation();
    renameConversation(entry.conv);
  };
  deleteBtn.onclick = (ev) => {
    ev.stopPropagation();
    // 忙碌时点击不触发确认、不发请求（AC-4）；禁用态下浏览器不会派发 click，这里再兜一层。
    deleteConversation(entry.conv, entry.deleteBtn);
  };
  item.onclick = () => {
    selected = { type: "conversation", project: entry.conv.project, id: entry.conv.id };
    setMobilePanel("view");
    render();
  };
  return entry;
}

/** 只更新变化的字段：状态点形态、标题、meta 文本、选中态。
 *  票 #150 AC-2/AC-3：状态点常驻可见（不受悬停态影响），按映射懒创建/移除：
 *  无状态时不渲染元素；有色/悬停文字/无障碍标签（role="img" + aria-label）。 */
function patchSessionItemNode(entry, conversation) {
  entry.conv = conversation;
  const presentation = conversationStatusDotPresentation(conversation, {
    unread: unreadConversations.has(String(conversation.id)),
  });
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
  const metaText = `${sessionSourceLabel(conversation)} · #${conversation.id}${conversation.createdAt ? ` · ${formatDateTime(conversation.createdAt)}` : ""}`;
  if (entry.meta.textContent !== metaText) entry.meta.textContent = metaText;
  const itemClass = selected?.type === "conversation" && selected.id === conversation.id ? "session-item selected" : "session-item";
  if (entry.node.className !== itemClass) entry.node.className = itemClass;
  // 🗑 的忙碌置灰态（AC-4）与请求在途禁用态（AC-3）随快照同步。
  if (entry.deleteBtn) {
    const busy = conversationBusy(conversation);
    const pending = deletingConversations.has(String(conversation.id));
    const disabled = busy || pending;
    if (entry.deleteBtn.disabled !== disabled) entry.deleteBtn.disabled = disabled;
    const busyClass = disabled ? "session-delete session-delete-disabled" : "session-delete";
    if (entry.deleteBtn.className !== busyClass) entry.deleteBtn.className = busyClass;
    const tip = busy ? "先终止会话" : "删除会话";
    if (entry.deleteBtn.title !== tip) entry.deleteBtn.title = tip;
  }
}

/** 把一组会话渲染到容器：复用已有节点，按需插入/移除，避免整列表重建。 */
function renderSessionItemsInto(container, conversations) {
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

function renderSessions() {
  const body = document.getElementById("session-list");
  const createButton = document.getElementById("new-conversation");
  const actor = actorFromSelection();
  const nestedActor = isNestedActor(actor);
  createButton.disabled = !actor || nestedActor;
  createButton.title = !actor
    ? "请先选择助理或 Agent"
    : nestedActor
      ? "嵌套 Agent 不能直接新建会话，必须由它的上级派发"
      : `为${actor.actorType === "assistant" ? assistantDisplayNameFor(actor.project) : ` Agent ${actor.actorName}`}新建独立会话`;
  if (!actor) {
    body.replaceChildren(el("div", "session-empty", "请在第一栏选择一个助理或 Agent，这里会显示它的全部会话。"));
    sessionItemNodes.clear();
    sessionBucketNodes.clear();
    return;
  }
  const heading = el("div", "session-context");
  heading.appendChild(el("strong", "", `${actorIcon(actor.project, actor.actorType, actor.actorName)} ${actor.actorType === "assistant" ? assistantDisplayNameFor(actor.project) : actor.actorName}`));
  heading.appendChild(el("span", "", actor.project));
  if (nestedActor) heading.appendChild(el("span", "muted", "嵌套 Agent 只能由上级派发，不能直接建会话"));
  body.replaceChildren(heading);
  const conversations = actorConversationList(actor);
  // 快照只带瘦身后的子集；异步补拉该 actor 的历史会话，拉到后重绘（AC-2）。
  void ensureConvHistory(actor).then((refreshed) => {
    if (!refreshed) return;
    const current = actorFromSelection();
    if (current && actorConvCacheKey(current) === actorConvCacheKey(actor)) renderSessions();
  });
  if (conversations.length === 0) {
    body.appendChild(el("div", "session-empty", actor.actorType === "agent" ? "这个 Agent 还没有会话；助理首次派发任务后会自动创建。" : "暂无会话。"));
    sessionItemNodes.clear();
    sessionBucketNodes.clear();
    return;
  }
  // 按创建时间分桶：默认区（待读 → 活跃 → 3 小时内普通）+ 三个时间抽屉（票 #160）。
  const grouped = bucketSessions(conversations, { isUnread: (conversation) => unreadConversations.has(String(conversation.id)) });
  renderSessionItemsInto(body, grouped.default);
  for (const drawer of grouped.drawers) {
    const items = drawer.items;
    if (items.length === 0) continue; // 会话数为 0 的抽屉不渲染（AC-4）。
    let folded = sessionBucketNodes.get(drawer.key);
    if (!folded) {
      folded = el("details", "session-history-group");
      folded.appendChild(el("summary", "session-history-summary", ""));
      folded.appendChild(el("div", "session-history-list"));
      // 用户手动展开/折叠时记录选择（AC-6）；程序化设置的开合（open 与 __expectedOpen 一致）不算用户选择。
      folded.addEventListener("toggle", () => {
        if (folded.open === folded.__expectedOpen) return;
        sessionBucketOpen.set(drawer.key, folded.open);
        // 抽屉收起时不渲染组内会话行、展开时补渲染（AC-8）。
        renderSessionItemsInto(folded.querySelector(".session-history-list"), folded.open ? (folded.__items ?? []) : []);
      });
      sessionBucketNodes.set(drawer.key, folded);
    }
    const summary = folded.querySelector(".session-history-summary");
    const summaryText = `${drawer.label} · ${items.length} 个会话`;
    if (summary.textContent !== summaryText) summary.textContent = summaryText;
    folded.__items = items;
    const selectedIn = items.some((conversation) => selected?.type === "conversation" && String(selected.id) === String(conversation.id));
    // 展开状态：用户手动选择优先；用户没动过的抽屉，仅当选中会话落在其中时自动展开（AC-6）。
    const open = sessionBucketOpen.has(drawer.key) ? sessionBucketOpen.get(drawer.key) : selectedIn;
    folded.__expectedOpen = open;
    if (folded.open !== open) folded.open = open;
    const list = folded.querySelector(".session-history-list");
    renderSessionItemsInto(list, open ? items : []);
    // 分组节点位置可能变化（新建分组时需要挂到列表末尾）。
    if (folded.parentElement !== body) body.appendChild(folded);
  }
  // 清掉本次不再出现的折叠分组。
  const liveGroups = new Set(grouped.drawers.filter((drawer) => drawer.items.length > 0).map((drawer) => drawer.key));
  for (const [key, node] of [...sessionBucketNodes]) {
    if (liveGroups.has(key)) continue;
    node.remove();
    sessionBucketNodes.delete(key);
  }
  // 当前角色不可见的会话条目节点一并回收，避免缓存无限增长。
  const visible = new Set(conversations.map((c) => String(c.id)));
  for (const [id, entry] of [...sessionItemNodes]) {
    if (visible.has(id)) continue;
    entry.node.remove();
    sessionItemNodes.delete(id);
  }
}

document.getElementById("new-conversation").onclick = async () => {
  const actor = actorFromSelection();
  if (!actor) return;
  const button = document.getElementById("new-conversation");
  const oldText = button.textContent;
  button.disabled = true;
  button.textContent = "创建中…";
  try {
    const response = await fetch("/api/role-conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(actor),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "创建会话失败");
    selected = { type: "conversation", project: actor.project, id: String(result.conversationId) };
    setMobilePanel("view");
    await refresh();
  } catch (error) {
    alert(error.message);
  } finally {
    button.textContent = oldText;
    button.disabled = !actorFromSelection();
  }
};

// ─── 第三栏：对话 / 配置视图 ────────────────────────────────────────────────
function renderView() {
  const view = document.getElementById("view");
  // 切换到不同视图时重置滚动状态；同一视图内刷新则保留原滚动位置。
  const key = selected ? `${selected.type}:${selected.id ?? selected.project ?? ""}` : "";
  const sameView = key !== "" && key === lastViewKey;
  lastViewKey = key;
  const oldBody = view.querySelector(".view-body");
  if (sameView && oldBody) {
    const atBottom = oldBody.scrollHeight - oldBody.scrollTop - oldBody.clientHeight < 40;
    viewScrollState = { top: oldBody.scrollTop, atBottom };
  } else {
    viewScrollState = { top: 0, atBottom: true };
  }
  // 同一会话内刷新时保留输入框节点：直接 innerHTML="" 会把聚焦的输入框从 DOM 摘掉，
  // 导致焦点、光标位置和输入法组合状态丢失。
  const convKey = selected?.type === "conversation" ? String(selected.id) : "";
  const keep = convKey ? composerCache.get(convKey)?.form : undefined;
  // 增量渲染：属于当前会话的正文节点保留在 DOM 里，不摘除再挂回——
  // 摘除/挂回会丢失滚动位置，并且额外触发一次布局。
  const preserve = convKey && oldBody && oldBody.dataset.convId === convKey ? oldBody : null;
  for (const child of [...view.children]) {
    if (child !== keep && child !== preserve) child.remove();
  }
  if (!selected) {
    view.className = "view-empty";
    view.textContent = "pi-box";
    return;
  }
  view.className = "";
  if (selected.type === "project") return renderProjectForm(view);
  if (selected.type === "actor") {
    view.className = "view-empty";
    view.textContent = "选择一个会话";
    return;
  }
  if (selected.type === "conversation") return renderConversation(view);
}

function formatDateTime(value) {
  if (!value) return "—";
  try { return new Date(value).toLocaleString("zh-CN", { hour12: false }); } catch { return value; }
}

function formatMessageTime(value) {
  if (value === undefined || value === null) return "";
  try {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const today = new Date();
    const sameDay = date.getFullYear() === today.getFullYear()
      && date.getMonth() === today.getMonth()
      && date.getDate() === today.getDate();
    return date.toLocaleString("zh-CN", sameDay
      ? { hour: "2-digit", minute: "2-digit", hour12: false }
      : { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  } catch {
    return "";
  }
}

function timezoneLabel(value) {
  return ({ "Asia/Shanghai": "北京时间", "Asia/Tokyo": "东京时间", "Europe/London": "伦敦时间", "America/New_York": "纽约时间", UTC: "协调世界时" })[value] || value;
}

async function reloadSchedules(project) {
  const response = await fetch(`/api/schedules?project=${encodeURIComponent(project)}`);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "读取定时任务失败");
  schedulesCache[project] = data.schedules ?? [];
  scheduleRunsCache[project] = data.runs ?? [];
  if (state) state.schedulesByProject = schedulesCache;
  return data;
}

const SCHEDULE_KIND_LABEL = {
  command: "命令",
  llm: "LLM",
  "command+llm": "命令 + LLM",
};

function scheduleKindLabel(schedule) {
  const kind = schedule.kind ?? (schedule.command ? (schedule.llm ? "command+llm" : "command") : "llm");
  return SCHEDULE_KIND_LABEL[kind] ?? kind;
}

function runStatusLabel(run) {
  if (!run) return null;
  if (run.status === "skipped-running") return "跳过（上一轮仍在运行）";
  // 空跳（票 #48）：命令退出码 3，跳过 LLM 段；与 skipped-running 区分。
  if (run.status === "skipped") return "跳过（空跳）";
  if (run.status === "submitted") return "已提交";
  const parts = [run.status === "completed" ? "完成" : run.status === "aborted" ? "中断" : "失败"];
  if (run.exitCode !== undefined && run.exitCode !== null) parts.push(`exit ${run.exitCode}`);
  if (typeof run.durationMs === "number") parts.push(`${(run.durationMs / 1000).toFixed(1)}s`);
  if (run.llmStatus && run.llmStatus !== "none") parts.push(`LLM ${run.llmStatus}`);
  return parts.join(" · ");
}

function fillScheduleList(body, project, schedules) {
  body.replaceChildren();
  if (schedules.length === 0) {
    body.appendChild(el("div", "schedule-empty", "还没有定时任务。点击“新建定时任务”开始配置。"));
    return;
  }
  for (const schedule of schedules) {
    const card = el("div", "schedule-card");
    if (selected?.scheduleId === schedule.id) card.classList.add("selected");
    const title = el("div", "schedule-card-title");
    title.appendChild(el("span", schedule.enabled ? "schedule-badge enabled" : "schedule-badge", schedule.enabled ? "已启用" : "已停用"));
    title.appendChild(el("span", "schedule-kind", scheduleKindLabel(schedule)));
    title.appendChild(el("strong", "", schedule.name));
    card.appendChild(title);
    card.appendChild(el("div", "schedule-cron", schedule.description || "自定义时间规则"));
    card.appendChild(el("div", "muted schedule-timezone", `时区：${timezoneLabel(schedule.timezone)}（${schedule.timezone}）`));

    if (schedule.command?.run) {
      card.appendChild(el("div", "schedule-prompt schedule-command", `命令：${schedule.command.run}`));
    }
    if (schedule.llm?.prompt) {
      const agentLabel = schedule.llm.agent && schedule.llm.agent !== "assistant"
        ? String(schedule.llm.agent).replace(/^agent:/, "")
        : "项目助理";
      const sessionLabel = schedule.llm.session === "persistent" ? "沿用助理会话" : "每次新建会话";
      card.appendChild(el("div", "muted schedule-session-mode", `LLM：${agentLabel} · ${sessionLabel}`));
      card.appendChild(el("div", "schedule-prompt", schedule.llm.prompt));
    } else if (!schedule.command?.run) {
      card.appendChild(el("div", "schedule-prompt", schedule.prompt || ""));
    }
    if (schedule.log?.retentionDays !== undefined) {
      card.appendChild(el("div", "muted", `日志保留：${schedule.log.retentionDays} 天`));
    }
    card.appendChild(el("div", "muted", `上次触发：${formatDateTime(schedule.lastRunAt)}　下次执行：${formatDateTime(schedule.nextRunAt)}`));

    const runs = (scheduleRunsCache[project] ?? []).filter((item) => item.scheduleId === schedule.id);
    const latestRun = runs[0];
    if (latestRun) {
      const line = el("div", "muted schedule-last-run", `最近运行：${runStatusLabel(latestRun) ?? latestRun.status}`);
      if (latestRun.finishedAt) line.textContent += `　${formatDateTime(latestRun.finishedAt)}`;
      // 票 #187 AC-5：重新启用后若目标会话已不存在，失败原因要看得见。
      if (latestRun.status === "failed" && latestRun.error) line.textContent += `（${latestRun.error}）`;
      card.appendChild(line);
    }
    if (latestRun?.llmConversationId) {
      card.appendChild(el("div", "muted schedule-last-run", `最近运行会话：#${latestRun.llmConversationId}`));
    }

    const actions = el("div", "schedule-actions");
    const run = el("button", "btn-secondary", "立即运行");
    run.onclick = async () => {
      run.disabled = true;
      run.textContent = "提交中…";
      const response = await fetch("/api/schedules/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project, id: schedule.id }) });
      const result = await response.json();
      run.disabled = false;
      run.textContent = response.ok ? "已提交" : `失败：${result.error || "未知错误"}`;
      if (response.ok) {
        await Promise.all([refresh(), reloadSchedules(project)]);
        render();
      }
    };
    const edit = el("button", "btn-secondary", "编辑");
    edit.onclick = () => openScheduleEditor(project, schedule);
    const logs = el("button", "btn-secondary", "日志");
    logs.onclick = () => openScheduleLog(project, schedule);
    actions.append(run, edit, logs);
    if (latestRun?.llmConversationId) {
      const viewRun = el("button", "btn-secondary", "查看最近会话");
      viewRun.onclick = async () => {
        if (!state.conversations.some((item) => item.id === String(latestRun.llmConversationId))) await refresh();
        selected = { type: "conversation", project, id: String(latestRun.llmConversationId) };
        setMobilePanel("view");
        render();
      };
      actions.appendChild(viewRun);
    }
    card.appendChild(actions);
    body.appendChild(card);
  }
}

/** 定时任务运行日志抽屉：可按最近运行记录切换。 */
async function openScheduleLog(project, schedule) {
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal schedule-log-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.appendChild(el("h3", "", `运行日志 · ${schedule.name}`));

  const runs = (scheduleRunsCache[project] ?? []).filter((item) => item.scheduleId === schedule.id).slice(0, 20);
  const picker = document.createElement("select");
  const latestOption = document.createElement("option");
  latestOption.value = "";
  latestOption.textContent = "最近一次运行（latest.log）";
  picker.appendChild(latestOption);
  for (const item of runs) {
    const option = document.createElement("option");
    option.value = item.id;
    option.textContent = `${formatDateTime(item.triggeredAt)} · ${runStatusLabel(item) ?? item.status}`;
    picker.appendChild(option);
  }
  modal.appendChild(formRow("运行记录", picker));

  const meta = el("div", "muted schedule-log-meta", "加载中…");
  const pre = el("pre", "schedule-log-body", "");
  modal.append(meta, pre);

  const load = async (runId) => {
    meta.textContent = "加载中…";
    pre.textContent = "";
    const query = new URLSearchParams({ project, scheduleId: schedule.id, tail: "500" });
    if (runId) query.set("runId", runId);
    const response = await fetch(`/api/schedules/logs?${query}`);
    const result = await response.json();
    if (!response.ok) {
      meta.textContent = `❌ ${result.error || "读取日志失败"}`;
      return;
    }
    // 去掉 ANSI 控制序列，避免终端颜色码污染页面
    const text = (result.lines ?? []).join("\n").replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "").replace(/\r/g, "");
    pre.textContent = text || "（日志为空）";
    meta.textContent = `${(result.bytes / 1024).toFixed(1)} KB${result.truncatedFromStart ? "（只显示末尾 512 KB）" : ""}　${result.path}`;
    pre.scrollTop = pre.scrollHeight;
  };
  picker.onchange = () => load(picker.value);

  const actions = el("div", "form-actions");
  const reload = el("button", "btn-secondary", "刷新");
  reload.onclick = () => load(picker.value);
  const close = el("button", "btn-primary", "关闭");
  close.onclick = () => overlay.remove();
  actions.append(reload, close);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  overlay.onclick = (event) => {
    if (event.target === overlay) overlay.remove();
  };
  document.body.appendChild(overlay);
  await load("");
}

function openScheduleEditor(project, existing = null) {
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal schedule-editor-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.appendChild(el("h3", "", existing ? `编辑定时任务 · ${existing.name}` : "新建定时任务"));

  const name = document.createElement("input");
  name.value = existing?.name ?? "";
  name.placeholder = "例如：每日项目巡检";
  modal.appendChild(formRow("名称", name));

  const initialRule = existing?.rule ?? { type: "daily", time: "09:00" };
  const frequency = document.createElement("select");
  for (const [value, label] of [["interval", "每隔一段时间"], ["daily", "每天"], ["weekdays", "工作日"], ["weekly", "每周"], ["monthly", "每月"], ["once", "仅执行一次"]]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    frequency.appendChild(option);
  }
  frequency.value = initialRule.type || "daily";
  modal.appendChild(formRow("执行频率", frequency));

  const ruleFields = el("div", "schedule-rule-fields");
  modal.appendChild(ruleFields);

  const timezone = document.createElement("select");
  const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
  const timezoneValues = [...new Set([existing?.timezone, browserTimezone, "Asia/Shanghai", "Asia/Tokyo", "Europe/London", "America/New_York", "UTC"].filter(Boolean))];
  for (const value of timezoneValues) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = `${timezoneLabel(value)}（${value}${value === browserTimezone ? "，本地" : ""}）`;
    timezone.appendChild(option);
  }
  timezone.value = existing?.timezone ?? browserTimezone;
  modal.appendChild(formRow("时区", timezone));

  let readRule = () => initialRule;
  const renderRuleFields = () => {
    ruleFields.replaceChildren();
    const type = frequency.value;
    if (type === "interval") {
      const line = el("div", "schedule-inline-rule");
      line.appendChild(el("span", "", "每隔"));
      const every = document.createElement("input");
      every.type = "number";
      every.min = "1";
      every.value = initialRule.type === type ? String(initialRule.every ?? 30) : "30";
      const unit = document.createElement("select");
      for (const [value, label] of [["minute", "分钟"], ["hour", "小时"], ["day", "天"]]) {
        const option = document.createElement("option"); option.value = value; option.textContent = label; unit.appendChild(option);
      }
      unit.value = initialRule.type === type ? initialRule.unit ?? "minute" : "minute";
      line.append(every, unit, el("span", "", "执行一次"));
      ruleFields.appendChild(line);
      readRule = () => ({ type, every: Number(every.value), unit: unit.value });
      return;
    }
    if (type === "once") {
      const runAt = document.createElement("input");
      runAt.type = "datetime-local";
      const fallback = new Date(Date.now() + 3_600_000);
      fallback.setSeconds(0, 0);
      const date = initialRule.type === type ? new Date(initialRule.runAt) : fallback;
      const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
      runAt.value = local;
      ruleFields.appendChild(formRow("执行时间", runAt));
      readRule = () => ({ type, localDateTime: runAt.value });
      return;
    }
    const time = document.createElement("input");
    time.type = "time";
    time.value = initialRule.type === type ? initialRule.time ?? "09:00" : "09:00";
    if (type === "weekly") {
      const weekdayWrap = el("div", "schedule-weekdays");
      const selectedDays = new Set(initialRule.type === type ? initialRule.weekdays ?? [1] : [1]);
      for (const [day, label] of [[1, "一"], [2, "二"], [3, "三"], [4, "四"], [5, "五"], [6, "六"], [0, "日"]]) {
        const item = el("label", "schedule-weekday");
        const checkbox = document.createElement("input"); checkbox.type = "checkbox"; checkbox.value = String(day); checkbox.checked = selectedDays.has(day);
        item.append(checkbox, el("span", "", label)); weekdayWrap.appendChild(item);
      }
      ruleFields.appendChild(formRow("星期", weekdayWrap));
      ruleFields.appendChild(formRow("执行时间", time));
      readRule = () => ({ type, weekdays: [...weekdayWrap.querySelectorAll("input:checked")].map((item) => Number(item.value)), time: time.value });
      return;
    }
    if (type === "monthly") {
      const day = document.createElement("select");
      for (let value = 1; value <= 28; value += 1) {
        const option = document.createElement("option"); option.value = String(value); option.textContent = `${value} 日`; day.appendChild(option);
      }
      day.value = String(initialRule.type === type ? initialRule.day ?? 1 : 1);
      ruleFields.appendChild(formRow("每月", day));
      ruleFields.appendChild(formRow("执行时间", time));
      readRule = () => ({ type, day: Number(day.value), time: time.value });
      return;
    }
    ruleFields.appendChild(formRow("执行时间", time));
    readRule = () => ({ type, time: time.value });
  };
  frequency.onchange = renderRuleFields;
  renderRuleFields();

  // ── 执行方式：命令 / LLM / 命令 + LLM ──────────────────────────────
  const hasCommand = Boolean(existing?.command?.run);
  const hasLlm = Boolean(existing?.llm?.prompt);
  const initialKind = hasCommand && hasLlm ? "command+llm" : hasCommand ? "command" : "llm";

  const kindSelect = document.createElement("select");
  for (const [value, label, help] of [
    ["command", "只执行命令（不调用模型）", "定时直接跑命令，不创建会话，不消耗 token。"],
    ["llm", "只调用模型（LLM 任务）", "把提示词交给模型执行，会产生会话。"],
    ["command+llm", "执行命令，再交给模型处理", "先跑命令，再把输出作为上下文交给模型出结论/报告。"],
  ]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    option.dataset.help = help;
    kindSelect.appendChild(option);
  }
  kindSelect.className = "schedule-kind-select";
  kindSelect.value = initialKind;
  modal.appendChild(formRow("执行方式", kindSelect));
  const kindHelp = el("div", "muted schedule-session-help", "");
  modal.appendChild(kindHelp);

  // 命令段
  const commandWrap = el("div", "schedule-section");
  const commandText = document.createElement("textarea");
  commandText.className = "cfg-textarea code-textarea schedule-command-input";
  commandText.rows = 4;
  commandText.placeholder = "例如：/workspace/demo/run.sh /workspace/.venv/bin/python script.py";
  commandText.value = existing?.command?.run ?? "";
  commandWrap.appendChild(el("div", "form-label", "执行命令（由 bash -c 执行，工作目录默认是项目目录）"));
  commandWrap.appendChild(commandText);

  const commandOptions = el("div", "schedule-inline-rule");
  const timeout = document.createElement("input");
  timeout.type = "number";
  timeout.min = "1";
  timeout.max = "86400";
  timeout.value = String(existing?.command?.timeoutSec ?? 900);
  const concurrency = document.createElement("select");
  for (const [value, label] of [["skip", "跳过本次"], ["queue", "允许并行"]]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    concurrency.appendChild(option);
  }
  concurrency.value = existing?.command?.concurrency ?? "skip";
  commandOptions.append(el("span", "", "超时"), timeout, el("span", "", "秒；同一任务重叠时"), concurrency);
  commandWrap.appendChild(commandOptions);
  commandWrap.appendChild(el("div", "muted", "输出写入项目 .pi/schedule-logs/，单次上限 20MB。环境变量沿用容器全局配置。"));
  modal.appendChild(commandWrap);

  // LLM 段
  const llmWrap = el("div", "schedule-section");
  llmWrap.appendChild(el("div", "form-label", "交给哪个角色执行"));

  const agentSelect = document.createElement("select");
  agentSelect.className = "schedule-agent-select";
  const assistantOption = document.createElement("option");
  assistantOption.value = "assistant";
  // 票 #180 AC-5：助理项显示自定义名，同时保留「项目助理」身份提示（避免与同名 Agent 混淆）。
  assistantOption.textContent = scheduleAssistantRoleLabel(project);
  agentSelect.appendChild(assistantOption);
  agentSelect.value = existing?.llm?.agent && existing.llm.agent !== "assistant" ? String(existing.llm.agent) : "assistant";
  llmWrap.appendChild(agentSelect);
  fetch(`/api/agents?project=${encodeURIComponent(project)}`)
    .then((response) => (response.ok ? response.json() : { agents: [] }))
    .then((data) => {
      // 定时任务只认助理的直属 Agent：嵌套 Agent 由它自己的上级去派（见 ADR-0001）。
      for (const agent of (data.agents ?? []).filter((a) => a.parentPath === null)) {
        const option = document.createElement("option");
        option.value = `agent:${agent.name}`;
        option.textContent = `${agent.name}（项目直属 Agent）`;
        agentSelect.appendChild(option);
      }
      agentSelect.value = existing?.llm?.agent && existing.llm.agent !== "assistant" ? String(existing.llm.agent) : "assistant";
    })
    .catch(() => {});

  const sessionMode = document.createElement("select");
  for (const [value, label] of [["ephemeral", "每次新建会话（推荐）"], ["persistent", "沿用该角色的持久会话"]]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    sessionMode.appendChild(option);
  }
  sessionMode.value = existing?.llm?.session ?? (existing?.sessionMode === "assistant" ? "persistent" : "ephemeral");
  llmWrap.appendChild(formRow("会话方式", sessionMode));

  const onCommandFailure = document.createElement("select");
  for (const [value, label] of [["run", "继续交给模型处理"], ["skip", "跳过 LLM 段"]]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    onCommandFailure.appendChild(option);
  }
  onCommandFailure.value = existing?.llm?.onCommandFailure ?? "run";
  llmWrap.appendChild(formRow("命令失败时", onCommandFailure));

  llmWrap.appendChild(el("div", "form-label", "提示词（可用 {{stdout}} / {{exitCode}} / {{logPath}} / {{durationMs}} 引用命令结果）"));
  const prompt = document.createElement("textarea");
  prompt.className = "cfg-textarea schedule-prompt-input";
  prompt.rows = 7;
  prompt.value = existing?.llm?.prompt ?? existing?.prompt ?? "请检查当前项目的状态，完成需要处理的工作，并汇报结果。";
  llmWrap.appendChild(prompt);
  llmWrap.appendChild(el("div", "muted", "模型可以派发当前项目中已启用的直属 Agent；结果写入运行日志，需要回流主会话时可在任务里配置 reportTo。"));
  modal.appendChild(llmWrap);

  const logRetention = document.createElement("input");
  logRetention.type = "number";
  logRetention.min = "0";
  logRetention.max = "365";
  logRetention.value = String(existing?.log?.retentionDays ?? 7);
  modal.appendChild(formRow("日志保留（天）", logRetention));

  const updateKindVisibility = () => {
    const kind = kindSelect.value;
    const help = kindSelect.selectedOptions[0]?.dataset.help ?? "";
    kindHelp.textContent = help;
    commandWrap.style.display = kind === "llm" ? "none" : "";
    llmWrap.style.display = kind === "command" ? "none" : "";
  };
  kindSelect.onchange = updateKindVisibility;
  updateKindVisibility();

  const readExecution = () => {
    const kind = kindSelect.value;
    const command = kind === "llm"
      ? null
      : {
          run: commandText.value.trim(),
          timeoutSec: Number(timeout.value) || 900,
          concurrency: concurrency.value,
        };
    let llm = null;
    if (kind !== "command") {
      llm = {
        prompt: prompt.value.trim(),
        agent: agentSelect.value,
        session: sessionMode.value,
        onCommandFailure: onCommandFailure.value,
        reportTo: existing?.llm?.reportTo ?? "none",
      };
    }
    return { command, llm };
  };
  const enabledWrap = el("label", "checkbox-item schedule-enabled");
  const enabled = document.createElement("input");
  enabled.type = "checkbox";
  enabled.checked = existing?.enabled !== false;
  enabledWrap.append(enabled, el("span", "", "启用这个定时任务"));
  modal.appendChild(enabledWrap);

  const status = el("div", "form-status");
  modal.appendChild(status);

  const actions = el("div", "form-actions");
  if (existing) {
    const remove = el("button", "btn-danger", "删除");
    remove.onclick = async () => {
      if (!confirm(`确认删除定时任务“${existing.name}”？`)) return;
      const response = await fetch("/api/schedules/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project, id: existing.id }) });
      if (!response.ok) return status.textContent = `❌ ${(await response.json()).error}`;
      overlay.remove();
      selected = { type: "project", project };
      expandedProjectSchedules.add(project);
      await reloadSchedules(project);
      render();
    };
    actions.appendChild(remove);
  }
  const cancel = el("button", "btn-secondary", "取消");
  cancel.onclick = () => overlay.remove();
  const save = el("button", "btn-primary", "保存");
  save.onclick = async () => {
    save.disabled = true;
    status.className = "form-status";
    status.textContent = "正在保存…";
    const response = await fetch("/api/schedules", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project,
        id: existing?.id,
        name: name.value,
        rule: readRule(),
        timezone: timezone.value,
        enabled: enabled.checked,
        ...readExecution(),
        log: { retentionDays: Number(logRetention.value) || 0 },
      }),
    });
    const result = await response.json();
    save.disabled = false;
    if (!response.ok) {
      status.className = "form-status err";
      status.textContent = `❌ ${result.error || "保存失败"}`;
      return;
    }
    overlay.remove();
    selected = { type: "project", project, scheduleId: result.schedule.id };
    expandedProjectSchedules.add(project);
    await reloadSchedules(project);
    render();
  };
  actions.append(cancel, save);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  overlay.onclick = (event) => { if (event.target === overlay) overlay.remove(); };
  document.body.appendChild(overlay);
  name.focus();
}

function renderProjectForm(view) {
  const oldName = selected.project;
  if (!state.projects.includes(oldName)) {
    view.textContent = "（项目已不存在）";
    return;
  }
  const head = el("div", "view-head");
  head.appendChild(el("span", "view-title", `${iconOf("project", oldName)} 项目设置 · ${oldName}`));
  view.appendChild(head);
  buildProjectSettings(view, oldName, {
    onRenamed: (newName) => {
      selected = { type: "project", project: newName };
    },
  });
}

/** 项目设置弹窗：和助理 / Agent 的设置保持一致的交互。 */
function openProjectSettings(project) {
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal project-settings-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.appendChild(el("h3", "", `${iconOf("project", project)} 项目设置 · ${project}`));

  const body = el("div", "project-settings-body");
  modal.appendChild(body);

  let currentProject = project;
  const close = async () => {
    overlay.remove();
    await refresh();
  };

  const actions = el("div", "form-actions");
  const closeBtn = el("button", "btn-secondary", "关闭");
  closeBtn.type = "button";
  closeBtn.onclick = close;
  actions.appendChild(closeBtn);
  modal.appendChild(actions);

  buildProjectSettings(body, project, {
    onRenamed: async (newName) => {
      currentProject = newName;
      // 改名后整块重画，标题跟着更新，避免关掉再开
      overlay.remove();
      openProjectSettings(newName);
    },
  });

  overlay.appendChild(modal);
  overlay.onclick = (event) => {
    if (event.target === overlay) close();
  };
  document.body.appendChild(overlay);
}

/**
 * 项目设置面板内容（改名 / 删除 / 定时任务）。
 * 抽成独立函数是因为它现在主要作为弹窗使用（和助理、Agent 的设置一致），
 * 第三栏的 renderProjectForm 只是复用同一份内容。
 */
function buildProjectSettings(container, oldName, { onRenamed } = {}) {
  if (!state.projects.includes(oldName)) {
    container.appendChild(el("div", "muted", "（项目已不存在）"));
    return;
  }
  const form = el("div", "view-form project-settings-form");
  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.value = oldName;
  nameInput.placeholder = "项目名（字母/数字/-/_）";
  form.appendChild(formRow("项目名称", nameInput));
  form.appendChild(el("div", "muted", "保存后会同时重命名工作区目录，并更新该项目所有会话的工作目录。"));

  const status = el("div", "form-status", "");
  const save = el("button", "btn-primary", "保存项目名称");
  save.onclick = async () => {
    const newName = nameInput.value.trim();
    if (!newName) {
      status.className = "form-status err";
      status.textContent = "❌ 项目名称不能为空";
      return;
    }
    save.disabled = true;
    status.className = "form-status";
    status.textContent = "正在重命名…";
    const response = await fetch("/api/projects/rename", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ oldName, newName }),
    });
    const data = await response.json();
    save.disabled = false;
    if (!response.ok) {
      status.className = "form-status err";
      status.textContent = `❌ ${data.error || "重命名失败"}`;
      return;
    }
    // agents-* 标记已废弃（Agent 始终展开），仅迁移项目本身。
    expandedProjects.delete(oldName);
    expandedProjects.delete(`agents-${oldName}`);
    expandedProjects.add(newName);
    saveExpandedProjects();
    if (onRenamed) onRenamed(newName);
    else selected = { type: "project", project: newName };
    await refresh();
  };
  const bar = el("div", "form-actions");
  bar.appendChild(save);
  const remove = el("button", "btn-danger", "删除项目");
  remove.type = "button";
  remove.onclick = () => openProjectDeleteDialog(oldName);
  bar.appendChild(remove);
  bar.appendChild(status);
  form.appendChild(bar);

  const scheduleSection = el("details", "project-schedules");
  scheduleSection.open = expandedProjectSchedules.has(oldName);
  scheduleSection.ontoggle = () => {
    if (scheduleSection.open) expandedProjectSchedules.add(oldName);
    else expandedProjectSchedules.delete(oldName);
  };
  const summary = el("summary", "project-schedules-summary");
  const summaryTitle = el("span", "project-schedules-title", "定时任务");
  const count = el("span", "project-schedules-count", String((schedulesCache[oldName] ?? []).length));
  const addSchedule = el("button", "btn-primary project-schedules-add", "＋ 新建定时任务");
  addSchedule.type = "button";
  addSchedule.onclick = (event) => {
    event.preventDefault();
    event.stopPropagation();
    expandedProjectSchedules.add(oldName);
    scheduleSection.open = true;
    openScheduleEditor(oldName);
  };
  summary.append(summaryTitle, count, addSchedule);
  scheduleSection.appendChild(summary);
  scheduleSection.appendChild(el("div", "muted schedule-intro", "任务分三类：只执行命令（不调用模型）、只调用模型、先执行命令再把输出交给模型。运行日志与退出码可在卡片上的「日志」里查看。"));
  const scheduleList = el("div", "schedule-list project-schedule-list");
  fillScheduleList(scheduleList, oldName, schedulesCache[oldName] ?? []);
  scheduleSection.appendChild(scheduleList);
  form.appendChild(scheduleSection);
  container.appendChild(form);

  reloadSchedules(oldName).then((data) => {
    // 弹窗场景下 selected 不是 project，只判断节点是否还在 DOM 里。
    if (!scheduleList.isConnected) return;
    count.textContent = String(data.schedules.length);
    fillScheduleList(scheduleList, oldName, data.schedules);
  }).catch((error) => {
    if (!scheduleList.isConnected) return;
    scheduleList.replaceChildren(el("div", "form-status err", `❌ ${error.message}`));
  });
}

function openProjectDeleteDialog(project) {
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal project-delete-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.appendChild(el("h3", "", `删除项目 · ${project}`));
  modal.appendChild(el("div", "delete-warning", "删除将物理销毁项目目录与其下全部会话历史，不可恢复、无回收站。库内会话数据由后台维护窗口清理。"));
  // 影响面预检（AC-6）：确认框展示将销毁的会话数 / 历史条目数 / 目录体积。
  const impact = el("div", "muted delete-impact", "正在统计影响面…");
  modal.appendChild(impact);
  fetch(`/api/projects/delete-impact?project=${encodeURIComponent(project)}`)
    .then(async (response) => {
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "预检失败");
      impact.textContent = `将销毁：${data.conversations} 个会话、${data.entries} 条历史记录，目录占用 ${formatBytes(data.dirBytes ?? 0)}。`;
    })
    .catch((error) => { impact.textContent = `影响面统计失败：${error.message}`; });
  modal.appendChild(el("div", "muted", `请输入项目名称“${project}”确认删除：`));
  const input = document.createElement("input");
  input.className = "confirm-name-input";
  input.placeholder = project;
  modal.appendChild(input);
  const status = el("div", "form-status");
  modal.appendChild(status);
  const actions = el("div", "form-actions");
  const cancel = el("button", "btn-secondary", "取消");
  cancel.onclick = () => overlay.remove();
  const confirmDelete = el("button", "btn-danger", "确认删除项目");
  confirmDelete.disabled = true;
  input.oninput = () => { confirmDelete.disabled = input.value !== project; };
  confirmDelete.onclick = async () => {
    confirmDelete.disabled = true;
    status.textContent = "正在删除…";
    const response = await fetch("/api/projects/delete", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: project, confirmation: input.value }),
    });
    const result = await response.json();
    if (!response.ok) {
      status.className = "form-status err";
      status.textContent = `❌ ${result.error || "删除失败"}`;
      confirmDelete.disabled = false;
      return;
    }
    overlay.remove();
    expandedProjects.delete(project);
    saveExpandedProjects();
    selected = null;
    await refresh();
  };
  actions.append(cancel, confirmDelete);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  overlay.onclick = (event) => { if (event.target === overlay) overlay.remove(); };
  document.body.appendChild(overlay);
  input.focus();
}

/** 附件 chip 上的扩展名标签（没有扩展名就给个通用图标）。 */
function fileExtLabel(name) {
  const match = /\.([A-Za-z0-9]{1,6})$/.exec(String(name ?? ""));
  return match ? match[1].toUpperCase() : "FILE";
}

function messageText(msg) {
  if (!msg) return "";
  if (msg.errorMessage) return `❌ ${msg.errorMessage}`;
  const c = msg.content;
  if (typeof c === "string") return c;
  if (c === undefined || c === null || (Array.isArray(c) && c.length === 0)) {
    if (msg.stopReason && !["endTurn", "stop", "toolUse"].includes(msg.stopReason)) return `[${msg.stopReason}]`;
    return "";
  }
  if (Array.isArray(c)) {
    return c
      .map((p) => {
        if (p == null) return "";
        if (p.type === "text") return p.text ?? "";
        if (p.type === "thinking") return `[thinking] ${p.thinking ?? ""}`.slice(0, 500);
        if (p.type === "toolCall") return `🛠 ${p.name}(${JSON.stringify(p.arguments ?? {})})`;
        if (p.type === "toolResult") return `[result] ${JSON.stringify(p.content ?? p).slice(0, 500)}`;
        // 图片不在正文里出占位字样：附件缩略图由 renderAttachmentList 单独画，
        // 否则只贴一张图的消息会显示成「[image]」。
        if (p.type === "image") return "";
        return `[${p.type}]`;
      })
      .join("\n")
      .trim();
  }
  return String(c);
}

function appendInlineMarkdown(parent, source) {
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\*[^*]+\*|_([^_]+)_|\[[^\]]+\]\([^)]+\))/g;
  let cursor = 0;
  for (const match of source.matchAll(pattern)) {
    parent.appendChild(document.createTextNode(source.slice(cursor, match.index)));
    const token = match[0];
    if (token.startsWith("`")) parent.appendChild(el("code", "", token.slice(1, -1)));
    else if (token.startsWith("**") || token.startsWith("__")) parent.appendChild(el("strong", "", token.slice(2, -2)));
    else if (token.startsWith("[") && token.includes("](")) {
      const parts = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      const link = el("a", "", parts?.[1] ?? token);
      const href = parts?.[2] ?? "";
      if (/^https?:\/\//i.test(href)) {
        link.href = href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
      parent.appendChild(link);
    } else parent.appendChild(el("em", "", token.slice(1, -1)));
    cursor = (match.index ?? 0) + token.length;
  }
  parent.appendChild(document.createTextNode(source.slice(cursor)));
}

/** 构建 Markdown DOM（不包含缓存逻辑）。 */
function buildMarkdownBlock(text) {
  const root = el("div", "markdown-body");
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index += 1; continue; }
    if (line.startsWith("```")) {
      const language = line.slice(3).trim();
      const code = [];
      index += 1;
      while (index < lines.length && !lines[index].startsWith("```")) code.push(lines[index++]);
      if (index < lines.length) index += 1;
      const pre = el("pre", "");
      const codeNode = el("code", language ? `language-${language}` : "", code.join("\n"));
      pre.appendChild(codeNode); root.appendChild(pre); continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const node = document.createElement(`h${heading[1].length}`);
      appendInlineMarkdown(node, heading[2]); root.appendChild(node); index += 1; continue;
    }
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) { root.appendChild(document.createElement("hr")); index += 1; continue; }
    if (line.includes("|") && index + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[index + 1])) {
      const rows = [];
      const splitRow = (value) => value.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
      rows.push(splitRow(line)); index += 2;
      while (index < lines.length && lines[index].includes("|") && lines[index].trim()) rows.push(splitRow(lines[index++]));
      const table = document.createElement("table");
      rows.forEach((cells, rowIndex) => {
        const tr = document.createElement("tr");
        cells.forEach((cell) => { const node = document.createElement(rowIndex === 0 ? "th" : "td"); appendInlineMarkdown(node, cell); tr.appendChild(node); });
        (rowIndex === 0 ? table.createTHead() : table.tBodies[0] ?? table.createTBody()).appendChild(tr);
      });
      root.appendChild(table); continue;
    }
    const listMatch = /^\s*([-*+] |\d+\. )(.+)$/.exec(line);
    if (listMatch) {
      const ordered = /\d/.test(listMatch[1][0]);
      const list = document.createElement(ordered ? "ol" : "ul");
      while (index < lines.length) {
        const item = /^\s*([-*+] |\d+\. )(.+)$/.exec(lines[index]);
        if (!item || /\d/.test(item[1][0]) !== ordered) break;
        const li = document.createElement("li"); appendInlineMarkdown(li, item[2]); list.appendChild(li); index += 1;
      }
      root.appendChild(list); continue;
    }
    if (line.startsWith(">")) {
      const quote = [];
      while (index < lines.length && lines[index].startsWith(">")) quote.push(lines[index++].replace(/^>\s?/, ""));
      const node = document.createElement("blockquote"); appendInlineMarkdown(node, quote.join("\n")); root.appendChild(node); continue;
    }
    const paragraph = [line]; index += 1;
    while (index < lines.length && lines[index].trim() && !/^(#{1,6})\s|^```|^\s*([-*+] |\d+\. )|^>/.test(lines[index])) paragraph.push(lines[index++]);
    const node = document.createElement("p"); appendInlineMarkdown(node, paragraph.join("\n")); root.appendChild(node);
  }
  return root;
}

/**
 * Markdown 渲染带缓存（P1-2）。
 * 相同文本的段落反复出现（Agent 重述、模板回复），重复解析纯浪费 CPU。
 * 缓存存的是 DOM 模板，每次用 cloneNode 复制，避免调用方改动影响缓存。
 */
function markdownBlock(text) {
  const key = String(text ?? "");
  const cached = markdownCache.get(key);
  if (cached !== undefined) {
    // LRU：命中后移到队尾。
    markdownCache.delete(key);
    markdownCache.set(key, cached);
    return cached.cloneNode(true);
  }
  const root = buildMarkdownBlock(key);
  // 超长文本不入缓存，避免单条消息把内存吃满。
  if (key.length <= MARKDOWN_CACHE_MAX_CHARS) {
    markdownCache.set(key, root);
    while (markdownCache.size > MARKDOWN_CACHE_MAX_ENTRIES) {
      const oldest = markdownCache.keys().next().value;
      if (oldest === undefined) break;
      markdownCache.delete(oldest);
    }
  }
  return root.cloneNode(true);
}

function messageRoleLabel(msg, entry) {
  if (msg.role === "toolResult") return `工具结果${msg.toolName ? ` · ${msg.toolName}` : ""}`;
  if (msg.role === "assistant") {
    const call = Array.isArray(msg.content) && msg.content.find((part) => part?.type === "toolCall");
    if (call) return `工具调用 · ${call.name}`;
    const thinking = Array.isArray(msg.content) && msg.content.some((part) => part?.type === "thinking");
    return thinking ? "思考与阶段回复" : "阶段回复";
  }
  if (msg.role === "user" && String(entry.kind).startsWith("pibox.")) return "Agent 回传";
  // 带附件的用户消息用自定义 kind，界面上别把内部标识露出来
  if (msg.role === "user" && String(entry.kind).startsWith("app.")) return "你";
  return entry.kind;
}

function isFinalAssistant(msg) {
  return msg.role === "assistant" && ["stop", "endTurn"].includes(msg.stopReason) && assistantText(msg).trim();
}

function assistantText(msg) {
  if (typeof msg?.content === "string") return msg.content;
  if (!Array.isArray(msg?.content)) return messageText(msg);
  return msg.content.filter((part) => part?.type === "text").map((part) => part.text ?? "").join("\n");
}

// ─── 本轮耗时 / 步骤耗时 / 估算 token 速率（票 #273，父 spec #270） ────────
// 全部是纯前端计算：会话详情是 500ms 轮询快照，没有 token 级流，速率只能按
// 「两次快照间流式文本的估算 token 增量 / 时间差」推算，界面上一律标注估算；
// 没有数据时不显示（不显示 0 / NaN）。

/** 消息时间戳 → 毫秒数；缺失或不可解析返回 null（调用方据此不显示耗时）。 */
function timestampMs(value) {
  if (value === undefined || value === null) return null;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : null;
}

/**
 * 本轮耗时（毫秒）：本轮起点（第一条有时间戳的消息）到最后一个步骤结束
 * （最后一条有时间戳的消息）的时间差。无时间戳或无法推导 → null（不显示）。
 */
function turnElapsedMs(turn) {
  const msgs = [...(turn?.users ?? []), ...(turn?.items ?? []).map((item) => item?.msg)];
  let start = null;
  let end = null;
  for (const msg of msgs) {
    const t = timestampMs(msg?.timestamp);
    if (t === null) continue;
    if (start === null) start = t;
    end = t;
  }
  if (start === null || end === null || end < start) return null;
  return end - start;
}

/** 本轮耗时格式化（同 pi-web formatTurnDuration）：14s / 3m 5s / 1h 2m 5s；无法推导返回 ""。 */
function formatTurnDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/** 步骤耗时显示下限（同 pi-web TOOL_DURATION_MIN_MS）：低于它不显示。 */
const TOOL_DURATION_MIN_MS = 100;

/** 步骤耗时格式化（同 pi-web formatToolDuration 口径）：1.3s / 2m 5s；无数据或低于下限返回 ""。 */
function formatToolDuration(ms) {
  if (!Number.isFinite(ms) || ms < TOOL_DURATION_MIN_MS) return "";
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`; // 理论不可达（<100ms 已被下限拦掉），保底格式。
}

/**
 * 本轮工具调用数（票 #273 AC-1）：从步骤类型统计。一次工具调用通常产生
 * 两个步骤——带 toolCall part 的 assistant 步骤与对应的 toolResult 步骤——
 * 这里按「调用」口径去重：toolCall part 数与 toolResult 数取较大值，
 * 未回结果的调用与没有对应调用的结果都各算一次。
 */
function countProcessToolCalls(items) {
  let callParts = 0;
  let results = 0;
  for (const item of items ?? []) {
    const msg = item?.msg ?? item;
    if (msg?.role === "toolResult") {
      results += 1;
      continue;
    }
    if (msg?.role === "assistant" && Array.isArray(msg.content)) {
      callParts += msg.content.filter((part) => part?.type === "toolCall").length;
    }
  }
  return Math.max(callParts, results);
}

/** 估算 token 速率两次快照的最小时间差（毫秒）：低于它数值抖动太大，不显示。 */
const TOKEN_RATE_MIN_INTERVAL_MS = 300;

/**
 * 估算文本 token 数（票 #273 AC-4 的估算口径）：
 * CJK（含假名 / 兼容表意文字 / 全角）~1 token/字，其余 ~4 chars/token。
 */
function estimateTokenCount(text) {
  if (!text) return 0;
  const str = String(text);
  let cjk = 0;
  for (const ch of str) {
    if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch)) cjk += 1;
  }
  return cjk + Math.ceil((str.length - cjk) / 4);
}

/** 本轮流式文本：本轮所有 assistant 消息的文本 part 拼接（随轮询逐帧增长）。 */
function currentTurnStreamText(turn) {
  const parts = [];
  for (const item of turn?.items ?? []) {
    if (item?.msg?.role === "assistant") {
      const t = assistantText(item.msg);
      if (t) parts.push(t);
    }
  }
  return parts.join("\n");
}

/**
 * 采样一次估算 token 速率（票 #273 AC-4/AC-5）。每个会话保留上一帧快照
 * { tokens, ts }；速率 = 估算 token 增量 / 两次快照时间差（t/s）。
 * 返回 null（→ 不显示）的情形：会话不在运行、首帧还没有基线、两次快照
 * 间隔过短（< TOKEN_RATE_MIN_INTERVAL_MS）、文本没有增长。
 * 会话不再运行时清掉上一帧，避免新一轮拿陈旧基线算出假速率。
 */
const tokenRateSamples = new Map();
function sampleTokenRate(convKey, active, text, now = Date.now()) {
  const key = String(convKey);
  if (!active) {
    tokenRateSamples.delete(key);
    return null;
  }
  const tokens = estimateTokenCount(text);
  const prev = tokenRateSamples.get(key);
  tokenRateSamples.set(key, { tokens, ts: now });
  if (!prev) return null; // 首帧还没有基线。
  const dt = now - prev.ts;
  if (dt < TOKEN_RATE_MIN_INTERVAL_MS) return null;
  const dTokens = tokens - prev.tokens;
  if (dTokens <= 0) return null; // 文本没有增长。
  return dTokens / (dt / 1000);
}

/**
 * 运行中回复区的估算 token 速率徽章（票 #273 AC-4/AC-5）：每次渲染会话
 * 正文时采样一次；算不出速率（首帧 / 间隔过短 / 无增长 / 会话已结束）就把
 * 徽章摘掉。title 里注明这是估算值及其口径。
 */
function updateStreamingTokenRate(convKey, conv, body, detail) {
  const active = isActiveConversationStatus(conv?.status);
  let rate = null;
  if (active) {
    const turns = conversationTurns(detail?.entries ?? []);
    rate = sampleTokenRate(convKey, true, currentTurnStreamText(turns.at(-1)));
  } else {
    sampleTokenRate(convKey, false, "");
  }
  // 旧徽章先摘掉：速率变化 / 不再显示时以本次采样为准。
  for (const node of body.querySelectorAll?.(".agent-token-rate") ?? []) node.remove();
  if (rate === null) return;
  const title = body.querySelector?.(".agent-response-running .agent-response-title");
  if (!title) return;
  const badge = el("span", "agent-token-rate", `${rate.toFixed(1)} t/s`);
  badge.title = "估算 token 速率：本轮流式文本估算 token 增量 ÷ 两次轮询快照的时间差（CJK ~1 token/字，其余 ~4 chars/token）";
  title.appendChild(badge);
}

function conversationTurns(entries) {
  const turns = [];
  let current = null;
  for (const entry of entries) {
    const messages = entry.model ?? [];
    const userMessages = messages.filter((msg) => msg.role === "user");
    const synthetic = userMessages.length > 0 && userMessages.every((msg) => /^\[Agent .+ 回复\]/.test(messageText(msg).trim()));
    if (userMessages.length > 0 && !synthetic) {
      // 附件元信息只存在 entry.data 里（库里不存 base64），渲染缩略图靠它。
      current = {
        users: userMessages,
        items: [],
        entryId: String(entry.id),
        conversationId: String(entry.conversationId ?? ""),
        attachments: Array.isArray(entry.data?.attachments) ? entry.data.attachments : [],
      };
      turns.push(current);
    }
    if (!current) {
      current = { users: [], items: [], entryId: String(entry.id) };
      turns.push(current);
    }
    for (const msg of messages) {
      if (userMessages.includes(msg) && !synthetic) continue;
      if (msg.role === "system" || !messageText(msg).trim()) continue;
      current.items.push({ entry, msg });
    }
  }
  return turns;
}

/**
 * 计算 turn 的身份与内容指纹，用于增量渲染时判断是否可以复用已有 DOM。
 * key  : 该 turn 首个 entry 的 id（entry 是 append-only，id 不变即前缀不变）。
 * count: 条目数（条目被增删时立刻失配）。
 * sig : 内容指纹（消息条数 + 每条消息长度 + stopReason）。
 */
function turnIdentity(turn) {
  let sig = `${turn.users.length}/${turn.items.length}/${turn.attachments?.length ?? 0}`;
  for (const msg of turn.users) sig += `|u${messageText(msg).length}`;
  for (const { entry, msg } of turn.items) {
    sig += `|${entry.id}:${msg.role}:${messageText(msg).length}:${msg.stopReason ?? ""}`;
  }
  return { key: turn.entryId ?? "", count: turn.items.length, sig };
}

/** 会话记录里的附件：图片显示缩略图（点击放大），其他显示文件名 + 大小。 */
function renderAttachmentList(attachments, conversationId) {
  const box = el("div", "msg-attach-list");
  for (const item of attachments) {
    if (!item?.path) continue;
    const href = `/api/attachments/preview?conversationId=${encodeURIComponent(conversationId)}&path=${encodeURIComponent(item.path)}`;
    if (item.inline && item.mimeType) {
      const link = el("a", "msg-attach-image");
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener";
      link.title = `${item.name}（${formatBytes(item.size)}）`;
      const img = document.createElement("img");
      img.src = href;
      img.alt = item.name ?? "图片";
      img.loading = "lazy";
      link.appendChild(img);
      box.appendChild(link);
      continue;
    }
    const link = el("a", "msg-attach-file");
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener";
    link.title = item.path;
    link.append(el("span", "msg-attach-ext", fileExtLabel(item.name)), el("span", "msg-attach-name", item.name ?? ""), el("span", "msg-attach-size", formatBytes(item.size)));
    box.appendChild(link);
  }
  return box;
}

/**
 * 处理过程框的贴底滚动。
 * 步骤多时步骤列表自己带高度上限与内滚（见 style.css 的 .agent-process-list），
 * 默认跟随最新步骤贴底；用户一旦手动上翻（dataset.stick = "0"）就不再打扰，
 * 翻回底部后自动恢复跟随。
 */
const PROCESS_STICK_SLACK = 24;

function processListStuck(list) {
  return list.scrollHeight - list.scrollTop - list.clientHeight <= PROCESS_STICK_SLACK;
}

function stickProcessList(list) {
  if (list.dataset.stick === "0") return;
  list.scrollTop = list.scrollHeight;
}

/**
 * 展开某个步骤时把它滚进列表可视区（#171 / 父 spec #170）。
 * 高度上限与内滚都自持在步骤列表自己身上，所以这里只调 list.scrollTop，
 * 不用 scrollIntoView（那会连带滚外层会话正文）。
 * 程序滚动期间用 dataset.stickScroll 标记，scroll 处理器不会因此关掉跟随模式
 * （跟随只在用户手动上翻时关）。
 */
function revealStepInList(list, step) {
  if (!list || !step || typeof list.getBoundingClientRect !== "function") return;
  const listRect = list.getBoundingClientRect();
  const stepRect = step.getBoundingClientRect();
  let delta = 0;
  if (stepRect.top < listRect.top) delta = stepRect.top - listRect.top;
  else if (stepRect.bottom > listRect.bottom) delta = stepRect.bottom - listRect.bottom;
  if (delta === 0) return;
  const before = list.scrollTop;
  list.dataset.stickScroll = "1";
  list.scrollTop = before + delta;
  // 滚程不够、实际没动：不会有 scroll 事件，标记就地清掉避免吞掉下一次用户滚动。
  if (list.scrollTop === before) delete list.dataset.stickScroll;
}

/** 在指定子树里把所有该贴底的处理过程列表拉到底（节点需已挂进 DOM）。 */
function stickProcessLists(root) {
  if (!root) return;
  for (const list of root.querySelectorAll(".agent-process-list")) stickProcessList(list);
}

function firstProcessList(nodes) {
  for (const node of nodes ?? []) {
    const list = node.querySelector?.(".agent-process-list");
    if (list) return list;
  }
  return null;
}

/**
 * 处理过程框与步骤的展开状态记忆（issue #272 / 老问题 #173）。
 * 运行中会话每 500ms 轮询一次，最后一个 turn 的内容指纹变化时节点会被整段重建，
 * DOM 引用带不走「用户点开了哪些框/步骤」——用稳定键记在模块级 Map 里：
 * - 框：会话 id + 该轮首个 entry id；
 * - 步骤：会话 id + 该轮首个 entry id + 步骤所属 entry id + 步骤序号
 *   （entry 是 append-only、id 不变，序号由同一轮的内容确定性地推出）。
 * 只记录用户的 toggle 动作（默认展开不入库），因此该轮结束后默认展开的过程框
 * 仍按原行为折叠，用户手动开合过的框/步骤则在重建（含切走再切回）后保持。
 */
const PROCESS_OPEN_MEMORY_MAX = 400;
const processOpenMemory = new Map();

function rememberProcessOpen(key, open) {
  // LRU：先删再设，把键挪到插入序末尾——否则反复命中的键会停留在
  // 首次插入的位置，封顶淘汰时反而最先被挤掉（评审 finding F-3）。
  processOpenMemory.delete(key);
  processOpenMemory.set(key, Boolean(open));
  // 简单封顶防无限增长：淘汰插入序最前（最近最少使用）的键。
  while (processOpenMemory.size > PROCESS_OPEN_MEMORY_MAX) {
    const oldest = processOpenMemory.keys().next().value;
    if (oldest === undefined) break;
    processOpenMemory.delete(oldest);
  }
}

/** 读展开记忆（渲染恢复用）；命中的键同样做 LRU 刷新，避免常被用的键被先淘汰。 */
function readProcessOpen(key) {
  const value = processOpenMemory.get(key);
  if (value !== undefined) {
    processOpenMemory.delete(key);
    processOpenMemory.set(key, value);
  }
  return value;
}

/**
 * 浏览器里对 details.open 的脚本赋值会派发 toggle 事件（异步任务排队，
 * 事件触发时节点上的监听已挂好）。渲染期程序恢复出的 open 先打
 * `restoring` 标记，由 toggle 处理器消费一次并跳过——否则程序恢复会被
 * 误记为用户意图（默认展开的框在轮次结束后不再折叠，finding F-1），
 * 步骤还会被程序性滚定位从底部拽回旧步骤（finding F-2）。
 */
function markRestoringToggle(node, open) {
  if (open) node.dataset.restoring = "1";
}

/** 消费 restoring 标记：本次 toggle 是程序恢复触发的（跳过记忆与滚动处理）。 */
function consumeRestoringToggle(node) {
  if (node.dataset.restoring === "1") { delete node.dataset.restoring; return true; }
  return false;
}

function processFrameKey(convKey, turn) {
  return `frame|${convKey}|${turn?.entryId ?? ""}`;
}

function processStepKey(convKey, turn, entry, index) {
  return `step|${convKey}|${turn?.entryId ?? ""}|${entry?.id ?? ""}|${index}`;
}

/**
 * 「跟随最新步骤」按钮的显隐同步（#272）：仅当用户上翻离开底部
 * （dataset.stick = "0"）时显示；点击回到底部并恢复跟随后隐藏，
 * 用户手动滚回底部时由 scroll 监听同步隐藏。
 */
function syncProcessFollowButton(list) {
  const btn = list?.parentNode?.querySelectorAll?.(".agent-process-follow")?.[0];
  if (btn) btn.hidden = list.dataset.stick !== "0";
}

function renderConversationTurn(turn, convKey = "") {
  const fragment = document.createDocumentFragment();
  let attachmentsDrawn = false;
  for (const msg of turn.users) {
    const wrap = el("div", "conversation-user-wrap");
    const bubble = el("div", "conversation-user");
    bubble.appendChild(markdownBlock(messageText(msg)));
    // 附件挂在第一条用户消息下面（一个 entry 只有一份 data）
    if (!attachmentsDrawn && turn.attachments?.length > 0) {
      bubble.appendChild(renderAttachmentList(turn.attachments, turn.conversationId));
      attachmentsDrawn = true;
    }
    wrap.appendChild(bubble);
    const timestamp = formatMessageTime(msg.timestamp);
    if (timestamp) wrap.appendChild(el("div", "conversation-message-time conversation-message-time-user", timestamp));
    fragment.appendChild(wrap);
  }
  if (turn.items.length === 0) return fragment;
  let finalIndex = -1;
  turn.items.forEach(({ msg }, index) => { if (isFinalAssistant(msg)) finalIndex = index; });
  const processItems = turn.items.flatMap((item, index) => {
    if (index !== finalIndex) return [item];
    const thinking = Array.isArray(item.msg.content) ? item.msg.content.filter((part) => part?.type === "thinking") : [];
    return thinking.length > 0 ? [{ entry: item.entry, msg: { ...item.msg, content: thinking, stopReason: "toolUse" } }] : [];
  });
  const responseWrap = el("div", "agent-response-wrap");
  const group = el("section", `agent-response${finalIndex < 0 ? " agent-response-running" : ""}`);
  const groupTitle = el("div", "agent-response-title", finalIndex < 0 ? "Agent 正在处理…" : "Agent 回复");
  group.appendChild(groupTitle);
  if (processItems.length > 0) {
    const process = el("details", "agent-process");
    // 展开状态记忆（#272）：用户手动开合过的框在节点重建后保持；
    // 未记录过（默认展开）时仍按「运行中展开、结束后折叠」的原行为。
    const frameKey = processFrameKey(convKey, turn);
    const rememberedFrame = readProcessOpen(frameKey);
    process.open = rememberedFrame === undefined ? finalIndex < 0 : rememberedFrame;
    // 脚本赋值 open 会异步触发 toggle：打 restoring 标记，处理器跳过这一次（F-1）。
    markRestoringToggle(process, process.open);
    // 摘要行统计（#273 AC-1/AC-2）：步骤数 · 工具调用数 · 本轮耗时；
    // 耗时无法从消息时间戳推导时不显示（不显示 0 / NaN）。
    const summaryParts = [
      `处理过程 · ${processItems.length} 个步骤`,
      `${countProcessToolCalls(processItems)} 次工具调用`,
    ];
    const turnDuration = formatTurnDuration(turnElapsedMs(turn));
    if (turnDuration) summaryParts.push(turnDuration);
    const summary = el("summary", "agent-process-summary", summaryParts.join(" · "));
    process.appendChild(summary);
    const list = el("div", "agent-process-list");
    // 默认贴底；用户手动上翻后本轮刷新不再把他拽回底部。
    // 程序滚动（展开步骤定位）不算用户上翻，不关跟随模式（#171）。
    list.dataset.stick = "1";
    list.addEventListener("scroll", () => {
      if (list.dataset.stickScroll === "1") { delete list.dataset.stickScroll; return; }
      list.dataset.stick = processListStuck(list) ? "1" : "0";
      syncProcessFollowButton(list);
    }, { passive: true });
    // 步骤耗时（#273 AC-3）：每步耗时 = 本步时间戳 - 上一步时间戳
    // （首步以本轮起点为基线）；无时间戳或低于 100ms 下限的不显示。
    let prevStepTs = timestampMs(turn.users[0]?.timestamp)
      ?? timestampMs(processItems[0]?.msg?.timestamp);
    processItems.forEach(({ entry, msg }, index) => {
      const step = el("details", `agent-step agent-step-${msg.role}`);
      // 步骤展开状态记忆（#272）：重建后用户点开过的步骤不再自己合上。
      const stepKey = processStepKey(convKey, turn, entry, index);
      step.open = readProcessOpen(stepKey) === true;
      // 脚本赋值 open 会异步触发 toggle：打 restoring 标记，处理器跳过这一次（F-2）。
      markRestoringToggle(step, step.open);
      const stepTs = timestampMs(msg.timestamp);
      const stepMs = stepTs !== null && prevStepTs !== null ? stepTs - prevStepTs : null;
      if (stepTs !== null) prevStepTs = stepTs;
      const stepDuration = formatToolDuration(stepMs);
      const stepLabel = messageRoleLabel(msg, entry);
      step.appendChild(el("summary", "agent-step-summary", stepDuration ? `${stepLabel} · ${stepDuration}` : stepLabel));
      const content = el("div", "agent-step-content");
      content.appendChild(markdownBlock(messageText(msg)));
      step.appendChild(content); list.appendChild(step);
      // 展开时把该步骤滚进列表可视区；只滚列表自身，不带动外层页面（#171）。
      // 同时把开合状态记进稳定键（#272），供重建后的节点恢复。
      step.addEventListener("toggle", () => {
        if (consumeRestoringToggle(step)) return; // 程序恢复：不记忆、不滚定位（F-2）。
        rememberProcessOpen(stepKey, step.open);
        if (step.open) revealStepInList(list, step);
      });
    });
    process.appendChild(list);
    // 「跟随最新步骤」按钮（#272）：默认隐藏，仅当用户上翻离开底部时出现；
    // 点击回到底部并恢复自动跟随。
    const follow = el("button", "agent-process-follow", "跟随最新步骤 ↓");
    follow.type = "button";
    follow.hidden = true;
    follow.addEventListener("click", () => {
      list.dataset.stick = "1";
      delete list.dataset.stickScroll;
      list.scrollTop = list.scrollHeight;
      syncProcessFollowButton(list);
    });
    process.appendChild(follow);
    // 折叠着的时候量不到高度；展开时补一次贴底；开合状态记进稳定键（#272）。
    process.addEventListener("toggle", () => {
      if (consumeRestoringToggle(process)) return; // 程序恢复：不记为用户意图（F-1）。
      rememberProcessOpen(frameKey, process.open);
      if (process.open) stickProcessList(list);
    });
    group.appendChild(process);
  }
  if (finalIndex >= 0) {
    const final = el("div", "agent-final");
    final.appendChild(markdownBlock(assistantText(turn.items[finalIndex].msg)));
    group.appendChild(final);
  }
  responseWrap.appendChild(group);
  const latestMessage = finalIndex >= 0 ? turn.items[finalIndex].msg : turn.items.at(-1)?.msg;
  const timestamp = formatMessageTime(latestMessage?.timestamp);
  if (timestamp) responseWrap.appendChild(el("div", "conversation-message-time conversation-message-time-agent", timestamp));
  fragment.appendChild(responseWrap);
  return fragment;
}

/** 正文顶部的「加载更早一批」入口（ADR 0006：向更早翻页的前端调用点）。 */
function renderOlderEntryButton(convKey, hasOlder) {
  const wrap = el("div", "conversation-older");
  if (!hasOlder) {
    wrap.appendChild(el("span", "conversation-older-done", "已经是最早的记录了"));
    return wrap;
  }
  const btn = el("button", "conversation-older-btn", "加载更早的会话记录");
  btn.type = "button";
  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = "正在加载更早的记录…";
    try {
      await loadOlderIntoView(convKey);
    } catch (error) {
      btn.disabled = false;
      btn.textContent = `加载失败：${error.message}（点击重试）`;
    }
  };
  wrap.appendChild(btn);
  return wrap;
}

/**
 * 加载更早一批并保持滚动位置（票 #55）。
 * - 滚动到正文顶部（AC-4）与点「加载更早」按钮共用这一个入口；
 * - 同一会话同时只发一次请求（重复滚动 / 连点不会重复加载）；
 * - 加载完只做「前插」增量渲染（不整段重建），滚动位置由前插时的补偿维持；
 * - 前插后滚到顶部的锚点会变，所以同时记住上次加载时间做冷却，避免一直触发。
 */
const CONVERSATION_TOP_SLACK = 48; // 离顶多少像素内算「滚到顶」
const CONVERSATION_OLDER_COOLDOWN_MS = 400;
const conversationOlderLoading = new Set();
const conversationOlderLoadedAt = new Map();

async function loadOlderIntoView(convKey) {
  const detail = conversationDetailCache.get(convKey);
  if (!detail?.hasOlder || !detail.olderCursor) return false;
  if (conversationOlderLoading.has(convKey)) return false;
  conversationOlderLoading.add(convKey);
  try {
    await loadOlderConversationDetail(convKey);
  } finally {
    conversationOlderLoading.delete(convKey);
    conversationOlderLoadedAt.set(convKey, Date.now());
  }
  if (selected?.type !== "conversation" || String(selected.id) !== convKey) return true;
  const next = conversationDetailCache.get(convKey);
  if (!next) return true;
  // 只做增量前插（renderConversationBody 的对齐路径），不调 renderView 整段重建：
  // 重建会把滚动位置打回原位。新到的更早轮次进 pending，空闲时段分片前插。
  renderConversationBody(convKey, next);
  return true;
}

/** 正文滚动到顶部时自动加载更早一批（AC-4）。每次新建正文节点时挂一次。 */
function attachOlderScrollLoader(body, convKey) {
  body.addEventListener("scroll", () => {
    if (body.scrollTop > CONVERSATION_TOP_SLACK) return;
    if (selected?.type !== "conversation" || String(selected.id) !== convKey) return;
    const detail = conversationDetailCache.get(convKey);
    if (!detail?.hasOlder || !detail.olderCursor) return;
    if (conversationOlderLoading.has(convKey)) return;
    // 刚加载过（刚前插完）时滚到顶部是补偿后的正常状态，不再连着触发。
    if (Date.now() - (conversationOlderLoadedAt.get(convKey) ?? 0) < CONVERSATION_OLDER_COOLDOWN_MS) return;
    loadOlderIntoView(convKey).catch(() => {});
  }, { passive: true });
}

/** 把「加载更早」入口同步到正文顶部（每次渲染都对齐，加载完自动消失）。 */
function mountOlderEntryButton(body, convKey, hasOlder) {
  const existing = body.querySelector(":scope > .conversation-older");
  const next = renderOlderEntryButton(convKey, hasOlder);
  if (existing) existing.replaceWith(next);
  else body.insertBefore(next, body.firstChild);
}

// ── 会话正文渲染：首帧只画最后一个对话轮次，其余在空闲时段分片前插（票 #55）─────
// - 首帧：只渲染最后一个对话轮次 → 立刻可交互（AC-1/AC-2）；
// - 分片：更早的轮次进 pending，空闲时段（requestIdleCallback / setTimeout）一小片一小片
//   前插到已有内容之前，每片之间让出主线程 → 不出现 > 50ms 的长任务（AC-3）；
// - 前插：之前插入多少高度，就把 scrollTop 补回多少（视觉不跳动，AC-4）；
// - 增量：运行状态跃迁仍是「替换最后一个 turn 的节点 + 追加新 turn」，不整段重建（AC-5）。

/** 空闲分片的时间预算（毫秒）：一片里最多干这么久就停下来等下一片。 */
const BACKFILL_SLICE_BUDGET_MS = 6;
/** requestIdleCallback 的兜底超时：一直没空闲也必须在这之前插一片。 */
const BACKFILL_IDLE_TIMEOUT_MS = 200;
/** 让路静默期（毫秒）：用户滚动 / 输入 / 点击后这么久没有新操作才继续回填（票 #165 AC-1）。 */
const BACKFILL_YIELD_QUIET_MS = 120;
/** 按需回填下限（轮次数）：用户不向上滚动时，最多回填到这么多轮就停，等向上滚动再继续（票 #165 AC-3）。 */
const BACKFILL_ONDEMAND_MIN_TURNS = 24;
/**
 * 回填让路的运行时状态（每个页面运行时一份）：
 * at=最近一次用户操作时间（初始 -∞，等价于「从未交互，不用让路」）；
 * autoScroll=回填补偿滚动即将触发的 scroll 事件标记（不算用户操作）；
 * lastScrollTop=最近一次用户滚动的正文 scrollTop（判断是否向上滚）；
 * watched=文档级让路监听是否已挂载。
 */
const BACKFILL_INTERACTION = { at: Number.NEGATIVE_INFINITY, autoScroll: false, lastScrollTop: null, watched: false };

/** 浏览器 performance 标记（不存在就静默跳过：老浏览器 / 单测环境）。 */
function conversationPerfMark(name) {
  if (typeof performance === "undefined" || typeof performance.mark !== "function") return;
  try {
    performance.mark(name);
  } catch {
    /* 标记失败不影响渲染 */
  }
}
function conversationPerfMeasure(name, startMark, endMark) {
  if (typeof performance === "undefined" || typeof performance.measure !== "function") return;
  try {
    performance.measure(name, startMark, endMark);
  } catch {
    /* 起点/终点标记缺失时忽略 */
  }
}

/** 当前时间（毫秒）：优先 performance.now，没有就 Date.now。 */
function conversationNow() {
  if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now();
  return Date.now();
}

/** 正文里「已渲染内容」的起点（跳过顶部的「加载更早」入口）。 */
function conversationTurnAnchor(body) {
  const older = body.querySelector(":scope > .conversation-older");
  const anchor = older ? older.nextSibling : body.firstChild;
  return anchor ?? null;
}

/** 把一个 turn 渲染成节点，前插到已渲染内容之前（或追加到末尾），并登记进缓存。 */
function insertConversationTurn(entry, turn, { prepend = false } = {}) {
  const id = turnIdentity(turn);
  const node = renderConversationTurn(turn, entry.body?.dataset?.convId ?? "");
  // 必须在 appendChild 之前取 childNodes：fragment 被追加后就被清空了。
  const nodes = [...node.childNodes];
  const anchor = prepend ? conversationTurnAnchor(entry.body) : null;
  const record = { key: id.key, count: id.count, sig: id.sig, nodes };
  if (anchor) {
    for (const one of nodes) entry.body.insertBefore(one, anchor);
    entry.turns.unshift(record);
  } else {
    entry.body.appendChild(node);
    entry.turns.push(record);
  }
  return record;
}

/**
 * 定位已渲染轮次在最新 turns 里的位置（对齐），返回 { lastIdx, matched }：
 * - lastIdx：已渲染的最后一个轮次在 turns 里的下标（靠它的 entry id 唯一匹配）；
 * - matched：从末尾数、key 也对得上的已渲染轮次个数（其余前缀视为陈旧，要重画）；
 * 找不到（结构变了 / 入口被替换，或还没渲染过任何轮次）返回 null → 调用方整段重建。
 *
 * 已渲染的轮次始终是 turns 的一个连续片段：它前面是还没插的更早轮次（pending），
 * 后面是追加的新轮次；翻到更早一页后首个轮次还可能被并入更早的一轮（matched 变小）。
 */
function locateRenderedTurns(turns, cached) {
  if (cached.length === 0) return null;
  const lastKey = String(cached[cached.length - 1].key);
  let lastIdx = -1;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (String(turns[i].entryId) === lastKey) { lastIdx = i; break; }
  }
  if (lastIdx < 0) return null;
  let matched = 1;
  while (matched < cached.length && lastIdx - matched >= 0) {
    const cachedIdx = cached.length - 1 - matched;
    const turnIdx = lastIdx - matched;
    if (String(cached[cachedIdx].key) !== String(turns[turnIdx].entryId)) break;
    // 条目数变化只允许出现在最后一个 turn（entry 是 append-only，已完成的历史 turn 不会变）。
    if (cached[cachedIdx].count !== turns[turnIdx].items.length) break;
    matched += 1;
  }
  return { lastIdx, matched };
}

/** 新建正文节点（首帧）：dataset、顶部「加载更早」入口、滚动加载监听。 */
function prepareConversationBody(convKey, detail) {
  const body = el("div", "view-body");
  body.dataset.convId = convKey;
  mountOlderEntryButton(body, convKey, Boolean(detail.hasOlder));
  attachOlderScrollLoader(body, convKey);
  return body;
}

/** 首帧：只渲染最后一个对话轮次；更早的轮次进 pending，等空闲分片前插（AC-1）。 */
function startConversationBody(entry, turns) {
  entry.turns = [];
  if (turns.length > 0) insertConversationTurn(entry, turns[turns.length - 1]);
  entry.pending = turns.slice(0, Math.max(0, turns.length - 1));
  entry.backfillScheduled = false;
  entry.backfillHalted = false;
  entry.backfillStopAt = BACKFILL_ONDEMAND_MIN_TURNS;
}

/** 把 pending 里最靠近已渲染内容的那一轮前插进来（不含布局读取）。
 * 高度测量与 scrollTop 补偿由分片调度合并做（每片一次，票 #165 AC-2）。 */
function insertPendingTurn(entry) {
  const turn = entry.pending.pop();
  if (!turn) return false;
  insertConversationTurn(entry, turn, { prepend: true });
  return true;
}

/**
 * 挂载文档级「用户操作」监听（票 #165 AC-1）：滚动 / 点击 / 输入都算操作，
 * 回填分片在操作后的静默期内暂停。向上滚动还会恢复「按需暂停」的回填（AC-3）。
 * 测试垫片 / 老浏览器没有 addEventListener 时静默跳过（不让路，也不影响功能）。
 */
function installBackfillYieldMonitor() {
  if (BACKFILL_INTERACTION.watched) return;
  if (typeof document?.addEventListener !== "function") return;
  BACKFILL_INTERACTION.watched = true;
  const mark = () => { BACKFILL_INTERACTION.at = conversationNow(); };
  for (const type of ["pointerdown", "keydown", "input"]) {
    document.addEventListener(type, mark, { capture: true, passive: true });
  }
  document.addEventListener("scroll", (event) => {
    // 回填前插的 scrollTop 补偿也会触发 scroll 事件：消费掉这个标记，不算用户操作。
    if (BACKFILL_INTERACTION.autoScroll) { BACKFILL_INTERACTION.autoScroll = false; return; }
    mark();
    const top = event?.target?.scrollTop;
    // 向上滚动（scrollTop 变小；第一次事件方向未知，按「有意看更早内容」处理）→ 恢复按需回填。
    const upward = typeof top === "number"
      && (BACKFILL_INTERACTION.lastScrollTop === null || top < BACKFILL_INTERACTION.lastScrollTop);
    if (typeof top === "number") BACKFILL_INTERACTION.lastScrollTop = top;
    if (upward) resumeHaltedBackfill();
  }, { capture: true, passive: true });
}

/** 解除「按需暂停」（票 #165 AC-3）：用户向上滚动后继续回填，并放宽一次停止线。 */
function resumeHaltedBackfill() {
  for (const [key, entry] of conversationRenderCache) {
    if (!entry.backfillHalted) continue;
    entry.backfillHalted = false;
    entry.backfillStopAt += BACKFILL_ONDEMAND_MIN_TURNS;
    scheduleConversationBackfill(key);
  }
}

/**
 * 空闲时段分片前插（AC-1/AC-3，票 #165 让路）：
 * - 每片最多干 BACKFILL_SLICE_BUDGET_MS，剩的留给下一片；
 * - 用户刚滚动 / 输入 / 点击过：这一片不插，静默期过了再继续（AC-1）；
 * - 一片里只在插入前 / 插入后各读一次布局（合并成一次测量对），
 *   插入后的那次读取是本片唯一的强制回流（AC-2，#165）；
 * - 用户不向上滚动时，回填到 BACKFILL_ONDEMAND_MIN_TURNS 轮就按需暂停，
 *   向上滚动后继续（AC-3，#165）。
 * 每片都重新读缓存：切换会话 / 重建正文后，旧的那份 pending 就不再继续插了。
 */
function scheduleConversationBackfill(convKey) {
  const cache = conversationRenderCache.get(convKey);
  if (!cache || !cache.pending?.length || cache.backfillScheduled) return;
  cache.backfillScheduled = true;
  installBackfillYieldMonitor();
  const run = (deadline) => {
    const entry = conversationRenderCache.get(convKey);
    if (!entry || entry !== cache) return; // 已被替换 / 回收
    if (entry.backfillScheduled !== true) return; // 让路等待期间被新调度接管，本链让位
    if (entry.body.dataset.convId !== convKey) return;
    if (!entry.pending?.length || entry.backfillHalted) { entry.backfillScheduled = false; return; }
    // 用户刚操作过：让路。保持已排程标记，静默期过后从同一个回调重试，不产生第二条链。
    const waitMs = BACKFILL_YIELD_QUIET_MS - (conversationNow() - BACKFILL_INTERACTION.at);
    if (waitMs > 0) {
      if (typeof setTimeout === "function") setTimeout(() => run(undefined), waitMs);
      return;
    }
    entry.backfillScheduled = false;
    const startedAt = conversationNow();
    conversationPerfMark("conversation-backfill:chunk-start");
    const body = entry.body;
    const mounted = body.parentElement !== null;
    // 合并布局测量①：插入前读一次（此时布局是干净的，不产生强制回流）。
    const topBefore = mounted ? body.scrollTop : 0;
    const heightBefore = mounted ? body.scrollHeight : 0;
    let inserted = 0;
    while (entry.pending.length > 0) {
      if (inserted > 0) {
        const remaining = typeof deadline?.timeRemaining === "function"
          ? Math.min(deadline.timeRemaining(), BACKFILL_SLICE_BUDGET_MS - (conversationNow() - startedAt))
          : BACKFILL_SLICE_BUDGET_MS - (conversationNow() - startedAt);
        if (remaining <= 0) break;
        // 用户操作中：本片立即让路，剩下的留给下一片（AC-1，#165）。
        if (conversationNow() - BACKFILL_INTERACTION.at < BACKFILL_YIELD_QUIET_MS) break;
        // 按需（AC-3，#165）：已回填到停止线就停，等用户向上滚动再继续。
        if (entry.turns.length >= entry.backfillStopAt) break;
      }
      if (!insertPendingTurn(entry)) break;
      inserted += 1;
    }
    if (inserted > 0 && mounted) {
      // 合并布局测量②：插入后只读这一次 —— 本片由回填引起的唯一一次强制回流（AC-2，#165）。
      const grown = body.scrollHeight - heightBefore;
      if (grown > 0) {
        // 前插把内容整体往下推：把 scrollTop 补回同样多的像素，视线停在原处（AC-4）。
        BACKFILL_INTERACTION.autoScroll = true; // 这次补偿滚动触发的 scroll 事件不算用户操作
        body.scrollTop = topBefore + grown;
      }
    }
    conversationPerfMark("conversation-backfill:chunk-end");
    conversationPerfMeasure("conversation-backfill:chunk", "conversation-backfill:chunk-start", "conversation-backfill:chunk-end");
    if (entry.pending.length > 0) {
      if (entry.turns.length >= entry.backfillStopAt) {
        entry.backfillHalted = true; // 按需暂停：不再排片，等用户向上滚动恢复（AC-3）
      } else {
        scheduleConversationBackfill(convKey);
      }
    }
  };
  if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: BACKFILL_IDLE_TIMEOUT_MS });
  else setTimeout(() => run(undefined), 0);
}

/**
 * 构建/增量更新会话正文（P0-3）。
 * 返回 { body, rebuilt }：rebuilt=true 表示整体重建，需要恢复滚动位置；
 * rebuilt=false 表示在已有 DOM 上做了增量 patch，滚动位置天然保持。
 */
function renderConversationBody(convKey, detail) {
  const turns = conversationTurns(detail.entries ?? []);
  const view = document.getElementById("view");
  const mounted = view.querySelector(".view-body");
  const cache = conversationRenderCache.get(convKey);
  conversationPerfMark("conversation-render:start");

  // 首次渲染 / 切换会话：整体重建（首帧只画最后一个轮次，其余分片前插）。
  if (!cache || mounted !== cache.body || mounted.dataset.convId !== convKey) {
    const body = prepareConversationBody(convKey, detail);
    const entry = { body, turns: [], pending: [], backfillScheduled: false, backfillHalted: false, backfillStopAt: BACKFILL_ONDEMAND_MIN_TURNS };
    startConversationBody(entry, turns);
    conversationRenderCache.set(convKey, entry);
    pruneConversationRenderCache(convKey);
    conversationPerfMark("conversation-render:first-frame");
    conversationPerfMeasure("conversation-render:first-frame", "conversation-render:start", "conversation-render:first-frame");
    if (entry.pending.length > 0) scheduleConversationBackfill(convKey);
    return { body, rebuilt: true };
  }

  const { body, turns: cached } = cache;
  // 对齐：已渲染的轮次是 turns 的一个连续片段（前面可能还有没插完的更早轮次，后面可能追加了新轮次）。
  const anchor = locateRenderedTurns(turns, cached);
  if (!anchor) {
    // 结构变了（入口被替换 / 减少）：复用同一个 body 节点整段重建（节点还挂在视图里），
    // 首帧同样只画最后一个轮次。
    body.replaceChildren();
    startConversationBody(cache, turns);
    mountOlderEntryButton(body, convKey, Boolean(detail.hasOlder));
    conversationPerfMark("conversation-render:first-frame");
    conversationPerfMeasure("conversation-render:first-frame", "conversation-render:start", "conversation-render:first-frame");
    if (cache.pending.length > 0) scheduleConversationBackfill(convKey);
    return { body, rebuilt: true };
  }
  const { lastIdx, matched } = anchor;

  // 已渲染片段之前的轮次都是「更早的」→ 进 pending，由空闲分片前插。
  // 前插的锚点变了（翻到更早一页 / 首个轮次被并入更早的一轮）时，前缀会自然变长。
  cache.pending = lastIdx - matched + 1 > 0 ? turns.slice(0, lastIdx - matched + 1) : [];

  // 对齐不上的已渲染前缀（例如翻页后首个轮次并入了它的更早一轮）：把它的节点摘掉，
  // 交给 pending 用新的轮次结构重画；已对齐的那段（matched 个）保留不动。
  if (matched < cached.length) {
    const stale = cached.slice(0, cached.length - matched);
    for (const record of stale) for (const node of record.nodes) node.remove();
    cached.splice(0, cached.length - matched);
  }

  // entry 是 append-only，已完成的 turn 不会变，只有最后一个 turn 仍在写入，
  // 因此只需比对最后一个已缓存 turn 的内容指纹。
  const cachedLast = cached.length - 1;
  if (cachedLast >= 0) {
    const lastTurn = turns[lastIdx];
    const id = turnIdentity(lastTurn);
    if (cached[cachedLast].sig !== id.sig) {
      // 一个 turn 可能产出多个兄弟节点（用户气泡 + 回复区），
      // replaceChild 不能直接传 DocumentFragment，否则会错位。
      const oldNodes = cached[cachedLast].nodes;
      // 替换节点会丢掉「用户是否手动上翻」的状态，先记下来再迁移过去。
      const stickState = firstProcessList(oldNodes)?.dataset.stick;
      // convKey 传进渲染（#272）：展开状态按「会话 id + entry id + 步骤序号」记忆，
      // 重建后的节点从 processOpenMemory 恢复开合状态。
      const fragment = renderConversationTurn(lastTurn, convKey);
      const newNodes = [...fragment.childNodes];
      const parent = oldNodes[0]?.parentNode;
      if (parent) {
        const anchor = oldNodes[0];
        for (const node of newNodes) parent.insertBefore(node, anchor);
        for (const node of oldNodes) node.remove();
      }
      const newList = firstProcessList(newNodes);
      if (newList && stickState === "0") newList.dataset.stick = "0";
      // 按钮显隐跟迁移后的 stick 状态对齐（#272）。
      syncProcessFollowButton(newList);
      cached[cachedLast].nodes = newNodes;
      cached[cachedLast].sig = id.sig;
    }
  }
  // 追加新增的 turn（已渲染片段的末尾之后都是新的）。
  for (let i = lastIdx + 1; i < turns.length; i += 1) {
    insertConversationTurn(cache, turns[i]);
  }
  mountOlderEntryButton(body, convKey, Boolean(detail.hasOlder));
  if (cache.pending.length > 0) scheduleConversationBackfill(convKey);
  return { body, rebuilt: false };
}

/** 会话渲染缓存只保留最近打开的若干个会话，避免长时间使用后内存无限增长。 */
function pruneConversationRenderCache(currentKey) {
  const limit = 12;
  if (conversationRenderCache.size <= limit) return;
  for (const [key, value] of [...conversationRenderCache]) {
    if (conversationRenderCache.size <= limit) break;
    if (key === currentKey) continue;
    if (value.body.parentElement) continue; // 仍在视图里，不能回收
    conversationRenderCache.delete(key);
  }
}

/** 票 #176：标题栏「查看提示词」小按钮——所有会话（助理主会话 / 定时任务 / 派生子 Agent / 手动）
 *  都显示，点击打开只读提示词弹窗（全程只读，不触发生成）。 */
function createPromptViewButton(conv) {
  const btn = el("button", "view-context-compact view-prompt-btn", "查看提示词");
  btn.type = "button";
  btn.title = "查看该会话当前生效的提示词";
  btn.onclick = () => openPromptModal(conv);
  return btn;
}

/** 票 #176：提示词弹窗文本区域内容——提示词全文（按模型实际收到的顺序拼接），
 *  后接分隔行与当前生效工具清单（每工具一行：名称 + 描述首行）；
 *  尚无请求时展示降级文案并附会话创建时快照的角色提示词（AC-7）。 */
function derivePromptAreaText(data) {
  const blocks = [];
  const prompt = String(data?.prompt ?? "");
  if (prompt.length > 0) {
    blocks.push(prompt);
  } else {
    blocks.push("本会话尚未产生请求，没有生效中的提示词");
    const instructions = String(data?.instructions ?? "").trim();
    if (instructions) blocks.push(instructions);
  }
  const tools = Array.isArray(data?.tools) ? data.tools : [];
  if (tools.length > 0) {
    const lines = ["── 当前生效的工具 ──"];
    for (const tool of tools) {
      const name = String(tool?.name ?? "");
      const firstLine = String(tool?.description ?? "").split("\n")[0].trim();
      lines.push(firstLine ? `${name} — ${firstLine}` : name);
    }
    blocks.push(lines.join("\n"));
  }
  return blocks.join("\n\n");
}

/** 票 #176：提示词查看弹窗——只读文本区域 + 复制按钮；关闭按钮 / 点遮罩 / Esc 均可关闭。
 *  接口失败或会话不存在都只在弹窗内提示，不打断会话页其它部分（AC-8/AC-9）。 */
async function openPromptModal(conv) {
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal prompt-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.tabIndex = -1;
  modal.appendChild(el("h3", "", `查看提示词 · 会话 #${conv.id}`));

  const source = el("div", "muted prompt-source", "加载中…");
  const area = document.createElement("textarea");
  area.className = "prompt-area";
  area.readOnly = true;
  area.rows = 16;
  area.value = "加载中…";
  const status = el("div", "muted prompt-status", "");
  modal.append(source, area, status);

  const actions = el("div", "form-actions");
  const copyBtn = el("button", "btn-secondary", "复制");
  copyBtn.type = "button";
  const closeBtn = el("button", "btn-primary", "关闭");
  closeBtn.type = "button";
  actions.append(copyBtn, closeBtn);
  modal.appendChild(actions);

  const onKeydown = (event) => {
    if (event.key !== "Escape") return;
    close();
  };
  const close = () => {
    overlay.remove();
    document.removeEventListener("keydown", onKeydown);
  };
  copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(area.value);
      status.textContent = "已复制";
    } catch (error) {
      status.textContent = `复制失败：${error.message}`;
    }
  };
  closeBtn.onclick = close;
  overlay.onclick = (event) => { if (event.target === overlay) close(); };
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  document.addEventListener("keydown", onKeydown);

  try {
    const res = await fetch(`/api/prompt?id=${encodeURIComponent(conv.id)}`);
    const data = await res.json().catch(() => ({}));
    if (res.status === 404) {
      source.textContent = `来源：会话 #${conv.id}`;
      area.value = "会话不存在";
    } else if (!res.ok) {
      source.textContent = `来源：会话 #${conv.id}`;
      area.value = `提示词读取失败：${data.error || res.status}`;
    } else {
      source.textContent = `来源：会话 #${conv.id} 最近一次实际发送 · 模型 ${data.model ?? "未知"}`;
      area.value = derivePromptAreaText(data);
    }
  } catch (error) {
    source.textContent = `来源：会话 #${conv.id}`;
    area.value = `提示词读取失败：${error.message}`;
  }
}

function renderConversation(view) {
  // 票 #167：兜底查历史缓存（选中的历史会话不在快照瘦身窗口内）。
  const conv = findConversationById(selected.id);
  if (!conv) {
    // 会话已被删除：清掉对应的渲染/详情缓存，避免陈旧数据占内存。
    const key = String(selected.id);
    conversationRenderCache.delete(key);
    detailRefreshState.delete(key);
    view.textContent = "（会话已不存在）";
    return;
  }
  const isAgentView = conv.actorType === "agent";
  const displayTitle = conversationDisplayTitle(conv);
  const convIcon = actorIcon(conv.project, conv.actorType, conv.actorName);
  const title = isAgentView
    ? `${convIcon} Agent · ${displayTitle}（#${conv.id}）`
    : `${convIcon} ${displayTitle}（#${conv.id}）`;
  const sub = `${conv.project} · ${sessionSourceLabel(conv)}`;
  // 输入框若已挂在视图里，新内容插到它前面，避免 append 移动节点导致失焦。
  const cachedComposer = composerCache.get(String(conv.id));
  const anchor = cachedComposer && cachedComposer.form.parentElement === view ? cachedComposer.form : null;
  // 正文节点已经挂在视图里时，标题要插到正文之前，保持 head → body → composer 的顺序。
  const mountedBody = view.querySelector(".view-body");
  const mount = (node) => {
    if (mountedBody && mountedBody.parentElement === view) return view.insertBefore(node, mountedBody);
    if (anchor) return view.insertBefore(node, anchor);
    return view.appendChild(node);
  };
  const head = el("div", "view-head");
  const titleSpan = el("span", "view-title", title);
  const renameBtn = el("button", "view-rename", "✎");
  renameBtn.type = "button";
  renameBtn.title = "重命名会话";
  renameBtn.onclick = () => renameConversation(conv);
  titleSpan.appendChild(renameBtn);
  head.appendChild(titleSpan);
  head.appendChild(el("span", "view-sub", sub));
  head.appendChild(renderContextBar(conv));
  head.appendChild(createPromptViewButton(conv));
  const stopBtn = el("button", "btn-danger view-stop", "终止会话");
  stopBtn.type = "button";
  stopBtn.title = "终止当前会话正在进行的任务";
  stopBtn.disabled = !conversationBusy(conv);
  stopBtn.onclick = async () => {
    stopBtn.disabled = true;
    try {
      const res = await fetch("/api/abort", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: conv.id }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        alert(data.error || "终止失败");
        stopBtn.disabled = false;
      }
      // 成功后保持禁用，SSE 会按新状态重渲染并刷新按钮。
    } catch (error) {
      alert(error.message);
      stopBtn.disabled = false;
    }
  };
  head.appendChild(stopBtn);
  mount(head);

  const detail = conversationDetailCache.get(String(conv.id));
  if (!detail) {
    mount(el("div", "conversation-loading", "正在加载会话记录…"));
    loadConversationDetail(conv.id).then(() => {
      if (selected?.type === "conversation" && selected.id === conv.id) renderView();
    }).catch((error) => {
      if (selected?.type === "conversation" && selected.id === conv.id) {
        const loading = view.querySelector?.(".conversation-loading");
        if (loading) loading.textContent = `加载失败：${error.message}`;
      }
    });
    return;
  }

  const { body, rebuilt } = renderConversationBody(String(conv.id), detail);
  // 增量路径下 body 已经在视图里，不要再挂载（摘下再挂回会丢滚动位置）。
  if (body.parentElement !== view) mount(body);
  // 运行中回复区的估算 token 速率徽章（#273）：每次渲染重新采样，
  // 会话结束（不再运行）后徽章摘除。
  updateStreamingTokenRate(String(conv.id), conv, body, detail);
  // 用户已经往上翻时不要被后台推送拉回底部。
  if (rebuilt) body.scrollTop = viewScrollState.atBottom ? body.scrollHeight : viewScrollState.top;
  else if (viewScrollState.atBottom) body.scrollTop = body.scrollHeight;
  // 处理过程框自己贴底：新步骤要等节点挂进 DOM 才量得到高度，放到下一帧统一处理。
  requestAnimationFrame(() => stickProcessLists(body));

  const composer = getComposer(String(conv.id), conv);
  // 已经在视图里就保持原位（不重新 append），否则挂到末尾。
  if (composer.form.parentElement !== view) view.appendChild(composer.form);
}

// 输入框按会话复用同一个 DOM 节点：切换会话 / SSE 刷新都不重建，
// 因此焦点、光标位置、输入法组合状态都不会丢，草稿另行按会话缓存。
// 发送按钮在会话处理中会切换为「发送（排队）+ 引导（插话）」组合。
function getComposer(convKey, conv) {
  let composer = composerCache.get(convKey);
  if (!composer) {
    const form = document.createElement("form");
    form.className = "view-input";

    // 附件区：贴在输入框上方，一条消息的附件都在这儿，发送后清空。
    const attachBar = el("div", "attach-bar");
    attachBar.hidden = true;

    const row = el("div", "view-input-row");
    // 用 textarea 而不是 input：要能 Shift+Enter 换行，贴长文本也看得见。
    const input = document.createElement("textarea");
    input.rows = 1;
    input.autocomplete = "off";
    const attachBtn = el("button", "view-attach", "📎");
    attachBtn.type = "button";
    attachBtn.title = "添加图片或文件（也可以直接粘贴、拖进来）";
    const filePicker = document.createElement("input");
    filePicker.type = "file";
    filePicker.multiple = true;
    filePicker.hidden = true;
    const sendBtn = el("button", "", "发送");
    sendBtn.type = "submit";
    const steerBtn = el("button", "view-steer", "引导");
    steerBtn.type = "button";
    steerBtn.hidden = true;
    row.append(attachBtn, input, sendBtn, steerBtn);
    form.append(attachBar, row, filePicker);

    /** 这条消息还没发出去的附件：{path,name,size,isImage,mimeType,previewUrl} */
    let pending = [];

    const autoGrow = () => {
      input.style.height = "auto";
      input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
    };

    const updateButtons = () => {
      const busy = conversationBusy(composer.conv);
      const hasContent = input.value.trim().length > 0 || pending.length > 0;
      steerBtn.hidden = !(busy && hasContent);
      sendBtn.disabled = !hasContent || !state.hasKey;
      sendBtn.title = busy && hasContent ? "发送：当前回答结束后处理" : "发送";
      steerBtn.title = "引导：立即插话，让 Agent 据此调整当前回复";
      steerBtn.disabled = !hasContent;
    };

    const renderAttachBar = () => {
      attachBar.innerHTML = "";
      attachBar.hidden = pending.length === 0;
      for (const item of pending) {
        const chip = el("div", `attach-chip${item.uploading ? " uploading" : ""}`);
        if (item.isImage && item.previewUrl) {
          const thumb = el("img", "attach-thumb");
          thumb.src = item.previewUrl;
          thumb.alt = item.name;
          chip.appendChild(thumb);
        } else {
          chip.appendChild(el("span", "attach-ext", fileExtLabel(item.name)));
        }
        chip.appendChild(el("span", "attach-name", item.name));
        chip.appendChild(el("span", "attach-size", item.uploading ? `${item.progress ?? 0}%` : formatBytes(item.size)));
        const del = el("button", "attach-del", "×");
        del.type = "button";
        del.title = "移除";
        del.onclick = () => {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
          pending = pending.filter((other) => other !== item);
          // 已经从磁盘落盘的要删掉，否则 uploads 里会留孤儿
          if (item.path) {
            fetch("/api/attachments/delete", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ conversationId: convKey, path: item.path }),
            }).catch(() => {});
          }
          renderAttachBar();
          updateButtons();
        };
        chip.appendChild(del);
        attachBar.appendChild(chip);
      }
    };

    /** 上传一个附件：XHR 才有 progress（fetch 拿不到）。 */
    const uploadAttachment = (file) => new Promise((resolve, reject) => {
      const item = { name: file.name || "attachment", size: file.size, uploading: true, progress: 0 };
      pending.push(item);
      renderAttachBar();
      updateButtons();
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/attachments/upload?conversationId=${encodeURIComponent(convKey)}&name=${encodeURIComponent(file.name || "attachment")}`);
      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable) return;
        item.progress = Math.round((event.loaded / event.total) * 100);
        renderAttachBar();
      };
      xhr.onload = () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText); } catch { data = {}; }
        if (xhr.status !== 200) {
          pending = pending.filter((other) => other !== item);
          renderAttachBar();
          updateButtons();
          reject(new Error(data.error || `上传失败（${xhr.status}）`));
          return;
        }
        Object.assign(item, { uploading: false, path: data.path, size: data.size, isImage: data.isImage, mimeType: data.mimeType });
        // 图片给个本地预览：用 blob url，不走服务器（发送前文件还没被引用）
        if (data.isImage) item.previewUrl = URL.createObjectURL(file);
        renderAttachBar();
        updateButtons();
        resolve(item);
      };
      xhr.onerror = () => {
        pending = pending.filter((other) => other !== item);
        renderAttachBar();
        updateButtons();
        reject(new Error("上传失败：网络错误"));
      };
      xhr.send(file);
    });

    const addFiles = async (files) => {
      const list = Array.from(files ?? []);
      if (list.length === 0) return;
      const room = ATTACH_MAX_COUNT - pending.length;
      if (room <= 0) {
        alert(`一次最多 ${ATTACH_MAX_COUNT} 个附件`);
        return;
      }
      if (list.length > room) alert(`一次最多 ${ATTACH_MAX_COUNT} 个附件，多余的已忽略`);
      for (const file of list.slice(0, room)) {
        try {
          await uploadAttachment(file);
        } catch (error) {
          alert(error.message);
        }
      }
    };

    input.addEventListener("input", () => {
      draftCache.set(convKey, input.value);
      autoGrow();
      updateButtons();
    });

    // Enter 发送 / Shift+Enter 换行（输入法组合中不拦，否则中文选词会误发）
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey) return;
      if (event.isComposing) return;
      event.preventDefault();
      form.requestSubmit();
    });

    // 粘贴：图片走 clipboardData.files，纯文本仍然走默认粘贴
    input.addEventListener("paste", (event) => {
      const files = Array.from(event.clipboardData?.files ?? []);
      if (files.length === 0) return;
      event.preventDefault();
      addFiles(files);
    });

    // 拖拽：整个输入区都能接
    let dragDepth = 0;
    form.addEventListener("dragover", (event) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      form.classList.add("view-input-drop");
    });
    form.addEventListener("dragenter", (event) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      dragDepth += 1;
      form.classList.add("view-input-drop");
    });
    form.addEventListener("dragleave", () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) form.classList.remove("view-input-drop");
    });
    form.addEventListener("drop", (event) => {
      if (!event.dataTransfer?.files?.length) return;
      event.preventDefault();
      dragDepth = 0;
      form.classList.remove("view-input-drop");
      addFiles(event.dataTransfer.files);
    });

    attachBtn.onclick = () => filePicker.click();
    filePicker.onchange = () => {
      addFiles(filePicker.files);
      filePicker.value = "";
    };

    const clearPending = () => {
      for (const item of pending) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      pending = [];
      renderAttachBar();
    };

    const send = async (whenBusy) => {
      const content = input.value.trim();
      const attachments = pending.filter((item) => !item.uploading && item.path).map((item) => ({ path: item.path }));
      if (!content && attachments.length === 0) return;
      // 上传还没完就别发，否则附件会丢
      if (pending.some((item) => item.uploading)) {
        alert("附件还在上传，稍等一下");
        return;
      }
      const sentCount = attachments.length;
      const snapshotText = input.value;
      input.value = "";
      autoGrow();
      clearPending();
      draftCache.delete(convKey);
      updateButtons();
      try {
        const res = await fetch("/api/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: convKey, content, whenBusy, attachments }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || "发送失败");
        }
      } catch (error) {
        // 失败要把草稿还给用户，附件已经落盘（路径还在），所以重新挂回 chips
        draftCache.set(convKey, snapshotText);
        if (input.isConnected) { input.value = snapshotText; autoGrow(); }
        if (sentCount > 0) {
          pending = attachments.map((item) => ({ path: item.path, name: item.path.split("/").pop(), size: 0, isImage: false }));
          renderAttachBar();
        }
        updateButtons();
        alert(error.message);
      }
    };

    form.onsubmit = (ev) => { ev.preventDefault(); send("followUp"); };
    steerBtn.onclick = () => send("steer");

    composer = { form, input, attachBar, btn: sendBtn, steerBtn, updateButtons, pending: () => pending };
    composerCache.set(convKey, composer);
  }
  composer.conv = conv;
  composer.input.placeholder = conv.actorType === "agent"
    ? `和 Agent ${conv.agentPath || conv.actorName || ""} 对话…`
    : "和项目助理对话…";
  composer.input.disabled = !state.hasKey;
  composer.btn.disabled = !state.hasKey;
  composer.steerBtn.disabled = !state.hasKey;
  const draft = draftCache.get(convKey) ?? "";
  // 仅在内容不一致时写回，避免打断正在进行的输入法组合输入。
  if (composer.input.value !== draft) composer.input.value = draft;
  composer.updateButtons();
  return composer;
}

function formRow(label, control) {
  const row = el("div", "form-row");
  row.appendChild(el("label", "", label));
  row.appendChild(control);
  return row;
}

// ── 会话模式声明（票 #284 / AC-8）：Agent 编辑弹窗的五选一下拉 ────────────────
// 值是 Agent 定义 frontmatter 的 sessionMode；未指定 = 空串，保存时落 null。
// 与后端 SESSION_MODES（pi-boxd/src/agents.mjs）同一口径；强制声明带 `!` 后缀。
const SESSION_MODE_OPTIONS = [
  { value: "", label: "未指定" },
  { value: "new", label: "倾向新会话" },
  { value: "new!", label: "强制新会话" },
  { value: "reuse", label: "倾向复用" },
  { value: "reuse!", label: "强制复用" },
];

// ── 自动压缩配置表单（票 #114）───────────────────────────────────────────────
// Agent 配置弹窗与项目助理配置弹窗共用同一套字段：开关 + 三个百分比（默认 90/80/30）。
// 百分比区间的唯一口径：后端 COMPACTION_PERCENT_RANGE（1~99 的整数），保存端也再校验一次。
const COMPACTION_PERCENT_RANGE = { min: 1, max: 99 };
const COMPACTION_DEFAULTS = Object.freeze({ enabled: false, threshold: 90, backgroundStart: 80, keepRatio: 30 });

/** 把定义上的 compaction（可能只声明了一部分）补成表单值；未声明 = 默认 90/80/30（AC-1）。 */
function deriveCompactionForm(compaction) {
  const source = compaction && typeof compaction === "object" ? compaction : {};
  const pick = (key) => (Number.isInteger(source[key]) ? source[key] : COMPACTION_DEFAULTS[key]);
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : COMPACTION_DEFAULTS.enabled,
    threshold: pick("threshold"),
    backgroundStart: pick("backgroundStart"),
    keepRatio: pick("keepRatio"),
  };
}

/** 读表单里的百分比：空/非整数/越界（1~99）→ 返回错误提示，不默默回落。 */
function readCompactionPercent(raw, label) {
  const text = String(raw ?? "").trim();
  if (!/^[+-]?\d+$/.test(text)) return { error: `${label}必须是 ${COMPACTION_PERCENT_RANGE.min}~${COMPACTION_PERCENT_RANGE.max} 的整数（百分比）` };
  const value = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(value) || value < COMPACTION_PERCENT_RANGE.min || value > COMPACTION_PERCENT_RANGE.max) {
    return { error: `${label}必须是 ${COMPACTION_PERCENT_RANGE.min}~${COMPACTION_PERCENT_RANGE.max} 的整数（百分比）` };
  }
  return { value };
}

/** 自动压缩配置模块：返回容器与读值函数。表单里三个输入框允许留空（→ 用默认值）。 */
function appendCompactionSection(container, { compaction, readOnly = false } = {}) {
  const initial = deriveCompactionForm(compaction);
  const section = el("section", "agent-editor-section compaction-section");
  section.appendChild(el("div", "agent-editor-section-title", "🗜 自动压缩"));
  section.appendChild(el("div", "muted agent-editor-section-desc", "上下文占到窗口的百分比时由后台/请求边界自动压缩（durable 的阈值压缩）。未开启时只能用会话页顶部的手动「压缩上下文」。"));

  const enabledWrap = el("label", "checkbox-item");
  const enabledInput = document.createElement("input");
  enabledInput.type = "checkbox";
  enabledInput.checked = initial.enabled;
  enabledInput.disabled = readOnly;
  enabledWrap.append(enabledInput, el("span", "", "开启自动压缩"));
  container.appendChild(section);
  section.appendChild(enabledWrap);

  const field = (label, value, placeholder) => {
    const input = document.createElement("input");
    input.type = "number";
    input.min = String(COMPACTION_PERCENT_RANGE.min);
    input.max = String(COMPACTION_PERCENT_RANGE.max);
    input.step = "1";
    input.value = String(value);
    input.placeholder = placeholder;
    input.disabled = readOnly;
    input.className = "compaction-percent-input";
    section.appendChild(formRow(label, input));
    return input;
  };
  const thresholdInput = field("压缩阈值（%）", initial.threshold, "默认 90");
  const backgroundInput = field("后台压缩起点（%）", initial.backgroundStart, "默认 80");
  const keepInput = field("压缩保留比例（%）", initial.keepRatio, "默认 30");
  section.appendChild(el("div", "muted", "保留比例 = 摘要后原样保留的最近上下文占窗口的百分比；起点 ≥ 阈值时不启用后台压缩（只在请求边界阻塞压缩）。"));

  /** 读出 { compaction } 或 { error }。留空的百分比按默认值提交（不写空值让后端报错）。 */
  function collect() {
    const read = (input, label, fallback) => {
      if (String(input.value ?? "").trim() === "") return { value: fallback };
      return readCompactionPercent(input.value, label);
    };
    const t = read(thresholdInput, "压缩阈值", COMPACTION_DEFAULTS.threshold);
    if (t.error) return { error: t.error };
    const b = read(backgroundInput, "后台压缩起点", COMPACTION_DEFAULTS.backgroundStart);
    if (b.error) return { error: b.error };
    const k = read(keepInput, "压缩保留比例", COMPACTION_DEFAULTS.keepRatio);
    if (k.error) return { error: k.error };
    return { compaction: { enabled: enabledInput.checked, threshold: t.value, backgroundStart: b.value, keepRatio: k.value } };
  }
  return { section, collect, initial };
}

/**
 * 项目助理编辑器：与Agent 编辑器同一套两栏弹窗（左侧模块导航 + 右侧内容）。
 * 模块：基本信息 / 工具 / Skills / MCP / Agent / 报告组 / 提示词。
 */
async function openAssistantEditor(proj) {
  const asst = state.assistantByProject?.[proj] ?? { agents: [], instructions: "", model: null };
  // 票 #158：元项目助理与业务项目同一套编辑流程（工具强制项由后端按 project=meta 锁定）。
  // 票 #130 AC-2：MCP 配置只在本流程顶部取一次，启用判定与 MCP 模块共用同一份结果。
  const mcpServers = await fetchMcpConfig();

  const modelSelect = document.createElement("select");
  populateAgentModelSelect(modelSelect, asst.model ?? "");

  // 显式模型：文件里没有 tools 就是零工具（不再默认全选），迁移脚本会把老配置补全。
  const toolCatalogData = await fetchToolCatalog("assistant", proj);
  const selectedTools = new Set(asst.tools ?? []);
  // fetchMcpConfig() 返回「服务器名 → 配置」对象（票 #130），这里按对象枚举而不是当数组 filter。
  const enabledMcpNames = new Set(Object.entries(mcpServers).filter(([, config]) => config.enabled !== false).map(([name]) => name));
  const selectedMcps = new Set((asst.mcps ?? []).filter((name) => enabledMcpNames.has(name)));
  const skillLibrary = (await fetchSkillLibrary(proj)).skills ?? [];
  const selectedSkills = new Set(asst.skills ?? []);
  const linkage = skillReadLinkage(selectedSkills, selectedTools);
  linkage.sync(); // 已有 skill 引用时，把 read 补进将要提交的工具集，与界面展示保持一致
  const selectedGlobals = new Set(asst.agents ?? []);
  // 报告组绑定：助理也能写报告（对应 assistant.md 的 reports 字段）。
  const selectedReports = new Set(asst.reports ?? []);

  const promptEditor = createPromptEditor({
    value: asst.instructions || `你是项目「${proj}」的助理。理解用户意图，必要时将任务派发给合适的直属 Agent，并汇总结果。`,
  });
  const instructions = promptEditor.textarea;
  // toolsGroup / mcpPicker 由各模块的 render 回调填充；Skills 模块依赖 toolsGroup.refresh()，
  // 因此模块顺序必须保持 工具 → Skills。
  let toolsGroup = null;
  let mcpPicker = null;
  let compactionForm = null;
  let nameInput = null; // 票 #180：助理名字输入（save 时走只改名入口）
  const sections = [
    {
      id: "basic",
      label: "⚙ 基本信息",
      render(container) {
        // 票 #180 AC-4/AC-9：名称从只读固定字段改为可编辑输入；留空 = 回落默认名
        //（业务「助理」/元项目「元项目助理」）。元项目助理同样可编辑（禁写特例已解禁）。
        nameInput = document.createElement("input");
        nameInput.type = "text";
        nameInput.className = "cfg-agent-name-input";
        nameInput.value = asst.name ?? "";
        nameInput.maxLength = 32;
        nameInput.placeholder = "留空 = 默认名";
        container.appendChild(formRow("名称", nameInput));
        container.appendChild(formRow("存放位置", el("div", "fixed-field", `项目专属（${proj}，不可移动或删除）`)));
        container.appendChild(formRow("模型", modelSelect));
        container.appendChild(el("div", "muted", "只支持 provider/modelId 精确指定；不指定则跟随全局默认模型。"));
        // 票 #114 AC-1：自动压缩开关 + 三个百分比（默认 90/80/30）。
        compactionForm = appendCompactionSection(container, { compaction: asst.compaction });
      },
    },
    {
      id: "tools",
      label: "🧰 工具",
      render(container) {
        toolsGroup = appendToolGroups(container, { catalog: toolCatalogData, selected: selectedTools });
      },
    },
    {
      id: "skills",
      label: "📚 Skills",
      render(container) {
        appendAgentCheckboxGroup(container, {
          title: "Skills",
          description: "从全局技能库启用；勾选后自动附带 read（Skill 正文由模型读取）。未勾选则不注入任何 skill。",
          choices: skillChoicesFor(skillLibrary, asst.skills ?? []),
          selectedValues: selectedSkills,
          onChange: () => { linkage.sync(); toolsGroup.refresh(); },
        });
      },
    },
    {
      id: "mcp",
      label: "🔌 MCP",
      render(container) {
        mcpPicker = appendMcpPicker(container, {
          catalog: toolCatalogData.mcp ?? [],
          status: toolCatalogData.mcpStatus ?? [],
          selectedServers: selectedMcps,
          selectedTools: new Set(asst.mcpTools ?? []),
          isEnabled: (name) => enabledMcpNames.has(name),
        });
      },
    },
    {
      id: "direct",
      label: "👥 直属 Agent",
      async render(container) {
        // 直属 Agent 的入口在角色自己的配置页里（票 #35）：项目根层 Agent 恒定启用。
        await appendDirectAgentsSection(container, {
          project: proj,
          level: "assistant",
          selectedGlobals,
        });
      },
    },
    {
      id: "reports",
      label: "📄 报告组",
      render(container) {
        // 报告组列表要拉接口，render 不阻塞：内容稍后自己补进容器。
        appendReportBindingGroup(container, { project: proj, selectedValues: selectedReports });
      },
    },
    {
      id: "prompt",
      label: "💬 提示词",
      render(container) {
        container.classList.add("agent-prompt-tab");
        container.appendChild(el("div", "muted agent-editor-section-desc", "角色提示词（instructions）会写进助理定义文件，作为该角色的系统提示。"));
        container.appendChild(promptEditor.wrapper);
        container.appendChild(promptEditor.count);
      },
    },
  ];

  const shell = openSectionedModal({
    title: `编辑项目助理 · ${proj}`,
    sections,
  });
  const { foot, close } = shell;

  const status = el("div", "form-status", "");
  const cancel = el("button", "btn-secondary", "取消");
  cancel.type = "button";
  cancel.onclick = close;
  const save = el("button", "btn-primary", "保存");
  save.type = "button";
  foot.appendChild(status);
  foot.appendChild(cancel);
  foot.appendChild(save);
  save.onclick = async () => {
    const prompt = instructions.value.trim();
    if (!prompt) {
      status.className = "form-status err";
      status.textContent = "❌ 提示词不能为空";
      return;
    }
    save.disabled = true;
    // 票 #114 AC-1：自动压缩开关 + 三个百分比随表单一起提交（走 /api/assistant）。
    const compactionPicked = compactionForm ? compactionForm.collect() : { compaction: undefined };
    if (compactionPicked.error) {
      save.disabled = false;
      status.className = "form-status err";
      status.textContent = `❌ ${compactionPicked.error}`;
      return;
    }
    const res = await fetch("/api/assistant", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project: proj,
        model: modelSelect.value || null,
        tools: [...selectedTools],
        ...(() => { const picked = mcpPicker.collect(); return { mcps: picked.mcps, mcpTools: picked.mcpTools }; })(),
        skills: [...selectedSkills],
        agents: [...selectedGlobals],
        reports: [...selectedReports],
        compaction: compactionPicked.compaction,
        instructions: prompt,
      }),
    });
    if (!res.ok) {
      save.disabled = false;
      status.className = "form-status err";
      status.textContent = `❌ ${(await res.json()).error || "保存失败"}`;
      return;
    }
    // 票 #180 AC-6：改名走「只改名字」的独立入口，不随整份保存链路写回
    //（不把旧快照里的模型/工具/提示词重复写一遍）。
    const nextName = nameInput.value.trim();
    if (nextName !== (asst.name ?? "").trim()) {
      const renameRes = await fetch("/api/assistant/rename", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project: proj, name: nextName }),
      });
      if (!renameRes.ok) {
        save.disabled = false;
        status.className = "form-status err";
        status.textContent = `❌ ${(await renameRes.json()).error || "改名失败"}`;
        return;
      }
    }
    close();
    await refresh();
  };
}

async function populateAgentModelSelect(select, selectedValue) {
  select.innerHTML = "";
  const loading = document.createElement("option");
  loading.textContent = "正在加载模型…";
  loading.value = selectedValue || "";
  select.appendChild(loading);
  select.disabled = true;
  try {
    const settings = await (await fetch("/api/settings")).json();
    const sources = settings.sources ?? [];
    const catalogById = Object.fromEntries((settings.catalog ?? []).map((p) => [p.id, p]));
    select.innerHTML = "";
    const inherit = document.createElement("option");
    inherit.value = "";
    const fallbackLabel = settings.currentModel
      ? `${settings.currentModel.provider}/${settings.currentModel.modelId}`
      : "（未配置）";
    inherit.textContent = `跟随全局模型（${fallbackLabel}）`;
    select.appendChild(inherit);
    if (sources.length === 0) {
      const empty = document.createElement("option");
      empty.value = "";
      empty.textContent = "（尚未配置任何提供商，请先在 ⚙ 设置 → 模型中配置）";
      empty.disabled = true;
      select.appendChild(empty);
    }
    for (const source of sources) {
      // 展示成「来源 › 模型」；同名来源额外带 id，避免分不清。
      const label = source.name || catalogById[source.id]?.name || source.id;
      const ids = source.builtin
        ? (source.enabledModels ?? [])
        : (source.models ?? []).map((m) => m.id);
      const shown = source.builtin ? label : `${label} (${source.id})`;
      for (const modelId of ids) {
        const option = document.createElement("option");
        option.value = `${source.id}/${modelId}`;
        option.textContent = `${shown} › ${modelId}`;
        select.appendChild(option);
      }
    }
    // 保留当前已保存但可能不再在列表里的值（例如厂商被删或模型被移出）
    if (selectedValue && ![...select.options].some((o) => o.value === selectedValue)) {
      const keep = document.createElement("option");
      keep.value = selectedValue;
      keep.textContent = selectedValue;
      select.appendChild(keep);
    }
    select.value = selectedValue || "";
  } catch {
    loading.textContent = selectedValue || "模型列表加载失败";
  } finally {
    select.disabled = false;
  }
}

// ─── 交互 ───────────────────────────────────────────────────────────────────
document.getElementById("new-project").onclick = async () => {
  const name = prompt("项目名称（字母 / 数字 / - / _）：");
  if (!name) return;
  const res = await fetch("/api/projects", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  const data = await res.json();
  if (!res.ok) {
    alert(data.error || "创建失败");
    return;
  }
  expandedProjects.add(name);
  saveExpandedProjects();
  // Agent 永远展开，无需 agents-${name} 标记。
  selected = { type: "conversation", project: name, id: String(data.conversationId) };
  setMobilePanel("view");
  refresh();
};

for (const button of document.querySelectorAll("[data-mobile-panel]")) {
  button.onclick = () => setMobilePanel(button.dataset.mobilePanel);
}
setMobilePanel(activeMobilePanel);

// 文件浏览：行内 ⬆ 选文件 → 传到那一层；选择器只有一个，靠 pendingUploadDir 记目标
const fileUploadInput = document.getElementById("file-upload-input");
if (fileUploadInput) {
  fileUploadInput.onchange = async () => {
    const target = pendingUploadDir;
    const files = [...fileUploadInput.files];
    fileUploadInput.value = "";
    pendingUploadDir = null;
    if (!target || files.length === 0) return;
    if (fileBrowser !== target.fb) return;
    await uploadFiles(files, target.dir);
  };
}

// 文件模式的兜底：拖到空白处不要让浏览器直接打开文件
const sessionListEl = document.getElementById("session-list");
if (sessionListEl) {
  const swallow = (event) => {
    if (!document.body.classList.contains("mode-files")) return;
    if (isFileDrag(event)) event.preventDefault();
  };
  sessionListEl.addEventListener("dragover", swallow);
  sessionListEl.addEventListener("drop", swallow);
}
const fileRefreshBtn = document.getElementById("file-refresh-btn");
if (fileRefreshBtn) {
  fileRefreshBtn.onclick = () => {
    if (!fileBrowser) return;
    if (fileBrowser.selected) openFilePreview(fileBrowser, fileBrowser.selected);
    else loadFileDir(fileBrowser.currentDir ?? "", { force: true });
  };
}

// ─── 设置弹窗（模型）──────────────────────────────────────────────────────────
// 概念只有两层：来源（provider）与模型（model）。
// 左侧是来源树（来源 → 模型），右侧是详情；「默认模型」是全局唯一入口。
let cfgSources = [];         // 已配置的来源
let cfgCatalog = [];         // 全部内置来源（用于「添加来源」）
let cfgApis = [];            // 自建来源支持的协议
let cfgCurrentSource = "";   // 当前选中的来源 id
let cfgExpanded = new Set(); // 展开的来源 id
let cfgSourceModels = [];    // 当前来源的模型定义 [{id,name,reasoning,input,contextWindow,maxTokens}]
let cfgEnabledModels = [];   // 当前来源启用的模型 id
let cfgModelsCatalog = [];   // 目录缓存（与来源相关，切换时清空）
let cfgEditingModel = "";    // 正在编辑能力的模型 id
let cfgNewSource = null;     // 新建中的来源草稿 {id,name,baseUrl,api,builtin}
let cfgModelLimits = {};     // 票 #210：当前来源的并发上限输入（模型 id → 输入框原值；空 = 不限）

function sourceById(id) {
  return cfgSources.find((s) => s.id === id) ?? null;
}
function sourceDisplayName(source) {
  if (!source) return "";
  if (source.name) return source.name;
  return cfgCatalog.find((p) => p.id === source.id)?.name ?? source.id;
}
/** 该来源可见的模型 id：内置来源看白名单，自建来源看模型定义。 */
function sourceModelIds(source) {
  if (!source) return [];
  if (source.builtin) return source.enabledModels ?? [];
  return (source.models ?? []).map((m) => m.id);
}
function sourceModelDefs(source) {
  if (!source) return [];
  if (source.builtin) {
    return (source.enabledModels ?? []).map((id) => ({ id, builtin: true }));
  }
  return (source.models ?? []).map((m) => ({ ...m, builtin: false }));
}
function isDefaultSource(id) {
  return cfgSettings?.defaultModel?.provider === id;
}

/**
 * 票 #210：某模型的「占用 / 上限 / 排队」展示文本。
 * 未配上限 → 「不限」（AC-4：与显式设大数字的差别只在数字，未配就是不限口径）。
 */
function modelLimitStatsText(sourceId, modelId) {
  const key = `${sourceId}/${modelId}`;
  const limit = cfgSettings?.modelLimits?.[key]?.maxConcurrency;
  if (!limit) return "不限";
  const stats = cfgSettings?.gateStats?.[key] ?? { holders: 0, queued: 0 };
  return `占用 ${stats.holders} / 上限 ${limit} / 排队 ${stats.queued}`;
}

/** 某模型的并发上限输入行（AC-1：只接受正整数，留空 = 不限）。 */
function modelLimitRow(sourceId, modelId) {
  const row = el("div", "cfg-model-limit-row");
  row.appendChild(el("label", "muted", "并发上限"));
  const input = el("input", "cfg-model-limit-input");
  input.type = "text";
  input.inputMode = "numeric";
  input.placeholder = "不限";
  input.value = cfgModelLimits[modelId] ?? "";
  input.oninput = () => { cfgModelLimits[modelId] = input.value; };
  row.appendChild(input);
  row.appendChild(el("span", "cfg-model-limit-stats muted", modelLimitStatsText(sourceId, modelId)));
  return row;
}

/**
 * 票 #210 F-1：从已存配置（GET /api/settings 响应的 modelLimits）回填上限输入。
 * 没有这一步：已配上限的输入框显示空，且保存无关字段时会把已存上限静默抹掉。
 * 返回 `{ 模型ID: 字符串值 }`；未配置的模型为空（= 不限）。
 */
function initModelLimits(source) {
  const out = {};
  if (!source) return out;
  for (const id of sourceModelIds(source)) {
    const limit = cfgSettings?.modelLimits?.[`${source.id}/${id}`]?.maxConcurrency;
    if (limit) out[id] = String(limit);
  }
  return out;
}

/**
 * 收集当前来源各模型的并发上限输入：
 * - 留空 → 不写（不限）；正整数字符串 → 写入；其它非法输入 → 返回错误文本
 *   （AC-1：界面上拒绝，不允许把坏值存进配置）。
 */
function collectModelLimits(modelIds) {
  const limits = {};
  for (const id of modelIds ?? []) {
    const raw = String(cfgModelLimits[id] ?? "").trim();
    if (raw === "") continue;
    if (!/^[1-9][0-9]*$/.test(raw)) {
      return { error: `模型 ${id} 的并发上限只能是正整数，或留空（不限）` };
    }
    limits[id] = raw;
  }
  return { limits };
}

/** 左侧来源树：来源为父节点，模型为子节点。 */
function renderSourceTree() {
  const nav = document.getElementById("provider-tabs");
  nav.innerHTML = "";
  for (const source of cfgSources) {
    const row = el("div", "source-row");
    const btn = el("button", "provider-tab" + (source.id === cfgCurrentSource ? " active" : ""));
    btn.type = "button";
    btn.appendChild(el("span", "provider-tab-name", sourceDisplayName(source)));
    if (source.hasKey) btn.appendChild(el("span", "provider-tab-badge", "✓"));
    if (isDefaultSource(source.id)) btn.appendChild(el("span", "provider-tab-badge default", "★"));
    if (!source.builtin) btn.appendChild(el("span", "provider-tab-badge", "自建"));
    btn.onclick = () => selectSource(source.id);
    row.appendChild(btn);
    nav.appendChild(row);

    if (!cfgExpanded.has(source.id)) continue;
    for (const m of sourceModelDefs(source)) {
      const mrow = el("div", "source-row model");
      const mbtn = el("button", "provider-tab model" + (m.id === cfgEditingModel ? " active" : ""));
      mbtn.type = "button";
      mbtn.appendChild(el("span", "provider-tab-name", m.id));
      if (m.reasoning) mbtn.appendChild(el("span", "provider-tab-badge", "推理"));
      if ((m.input ?? []).includes("image")) mbtn.appendChild(el("span", "provider-tab-badge", "图片"));
      mbtn.onclick = () => {
        selectSource(source.id);
        // 自建来源：点模型节点直接展开该模型的能力编辑。
        if (!source.builtin) {
          cfgEditingModel = m.id;
          renderSourceTree();
          renderSourceModels();
        }
      };
      mrow.appendChild(mbtn);
      nav.appendChild(mrow);
    }
  }
  if (cfgSources.length === 0) {
    nav.appendChild(el("div", "muted", "还没有配置任何提供商"));
  }
}

/** 票 #269：某模型是否为当前全局默认模型（条目勾选态判定，AC-2）。
 * 纯函数：settings 由调用方传入，便于静态断言测试逐字切出验证。 */
function isDefaultModel(settings, sourceId, modelId) {
  const cur = settings?.defaultModel ?? null;
  return !!cur && cur.provider === sourceId && cur.modelId === modelId;
}

/** 票 #269 AC-2/AC-3/AC-4：模型条目上的「设为默认」勾选控件。
 * - 勾选态 = 该模型是全局默认模型（以 GET /api/settings 的 defaultModel 为准）；
 * - 点击已勾选条目不取消（默认模型必须唯一存在，AC-3）；
 * - 勾选其它模型 → POST /api/settings/default 成功后按服务端状态整体重绘，
 *   其他提供商的勾选自动取消（全局唯一，AC-2/AC-4）。 */
function defaultModelCheck(sourceId, modelId) {
  const box = el("input");
  box.type = "checkbox";
  box.className = "cfg-model-default-check";
  box.checked = isDefaultModel(cfgSettings, sourceId, modelId);
  box.dataset.provider = sourceId;
  box.dataset.modelId = modelId;
  box.title = box.checked ? "当前默认模型（不可取消；勾选其它模型可切换）" : "设为默认模型";
  box.setAttribute("aria-label", `设为默认模型：${sourceId}/${modelId}`);
  box.onclick = async (ev) => {
    // AC-3：已勾选时点击不取消；未勾选时也不让浏览器先翻转状态，
    // 成功后统一由服务端状态重绘（失败则保持原勾选态）。
    ev.preventDefault();
    if (isDefaultModel(cfgSettings, sourceId, modelId)) return;
    const r = await fetch("/api/settings/default", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: sourceId, modelId }),
    });
    const data = await r.json();
    if (!r.ok) {
      alert(data.error || "设置默认模型失败");
      return;
    }
    await reloadModelSettings(cfgCurrentSource);
    refresh();
  };
  return box;
}

/** 未配置 retry 时的默认额外重试次数（与 src/retry-backoff.mjs 的
 *  DEFAULT_MAX_RETRIES 同值；界面只读展示用，后端是唯一事实源）。 */
const SOURCE_MAX_RETRIES_DEFAULT = 8;

/** 解析来源表单的重试次数输入（票 #206 AC-4）：
 *  合法（0~100 的整数，0 = 不重试）返回 { value }；
 *  非法（负数/非整数/超上限/空）返回 { error }，由界面展示，不静默吞掉。 */
function parseSourceRetryInput(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return { error: "重试次数不能为空（默认 8；0 = 不重试）" };
  const n = Number(text);
  if (!Number.isInteger(n) || n < 0 || n > 100) {
    return { error: "重试次数需为 0~100 的整数（0 = 不重试）" };
  }
  return { value: n };
}

/** 右侧：来源详情表单。 */
function renderSourceForm() {
  const form = document.getElementById("source-form");
  const empty = document.getElementById("provider-empty");
  const source = sourceById(cfgCurrentSource);
  const draft = cfgNewSource;
  if (!source && !draft) {
    form.classList.add("hidden");
    empty.classList.remove("hidden");
    return;
  }
  form.classList.remove("hidden");
  empty.classList.add("hidden");

  const builtin = draft ? !!draft.builtin : !!source.builtin;
  const idInput = document.getElementById("source-id");
  idInput.value = draft ? (draft.id ?? "") : source.id;
  idInput.readOnly = !!source; // 已存在的来源：ID 不允许改
  document.getElementById("source-form-title").textContent = draft
    ? "添加提供商"
    : (source.name || sourceDisplayName(source));
  document.getElementById("source-form-kind").textContent = builtin
    ? "内置提供商 · 模型目录来自官方，勾选后可用"
    : "自建提供商 · 模型与能力由你定义";
  document.getElementById("source-name").value = draft ? (draft.name ?? "") : (source.name ?? "");
  document.getElementById("source-baseurl").value = draft
    ? (draft.baseUrl ?? "")
    : (source.baseUrl || cfgCatalog.find((p) => p.id === source?.id)?.defaultBaseUrl || "");
  document.getElementById("source-api-row").classList.toggle("hidden", builtin);
  document.getElementById("source-api").value = draft ? (draft.api ?? "openai-completions") : (source.api ?? "openai-completions");

  // 票 #206 AC-1：重试次数回填当前值（未配置时显示默认 8）。
  const currentRetry = draft ? draft.retry?.maxRetries : source.retry?.maxRetries;
  document.getElementById("source-retry").value = String(currentRetry ?? SOURCE_MAX_RETRIES_DEFAULT);

  const key = document.getElementById("source-key");
  const hasKey = !!(draft ? draft.hasKey : source.hasKey);
  key.dataset.hasStoredKey = hasKey ? "true" : "false";
  key.dataset.masked = hasKey ? "true" : "false";
  key.value = hasKey ? MASKED_API_KEY : "";
  key.placeholder = hasKey ? "已保存；输入新值可替换" : (builtin ? "填入你的 API Key" : "可选：本地服务通常不需要");
  const keyHint = document.getElementById("source-key-hint");
  const envName = draft ? null : source.keyFromEnv;
  if (envName) {
    keyHint.classList.remove("hidden");
    keyHint.textContent = `当前使用环境变量 ${envName}`;
  } else {
    keyHint.classList.add("hidden");
  }

  // 内置来源：模型来自官方目录，只能勾选；自建来源：手填模型定义。
  document.getElementById("source-model-add-row").classList.toggle("hidden", builtin);
  document.getElementById("source-catalog-row").classList.toggle("hidden", !builtin);
  document.getElementById("source-delete").classList.toggle("hidden", !source);
  document.getElementById("source-status").textContent = "";
  renderSourceModels();
}

/** 模型区：内置来源是「勾选目录」，自建来源是「模型定义 + 能力」。 */
function renderSourceModels() {
  const box = document.getElementById("source-models-list");
  box.innerHTML = "";
  const source = sourceById(cfgCurrentSource);
  const builtin = source ? !!source.builtin : !!(cfgNewSource?.builtin);

  if (builtin) {
    if (cfgEnabledModels.length === 0) {
      box.appendChild(el("div", "muted", "（还没有勾选模型；从下方目录添加）"));
    }
    const wrap = el("div", "cfg-chips-wrap");
    // 票 #269 AC-5：内置来源的已启用模型也能通过条目勾选设为默认
    //（仅对已保存的来源；未保存的新建草稿没有服务端模型，不提供勾选）。
    cfgEnabledModels.forEach((id) => {
      const chip = el("span", "cfg-chip");
      if (source) chip.appendChild(defaultModelCheck(source.id, id));
      chip.appendChild(el("span", "", id));
      const rm = el("button", "cfg-chip-remove", "×");
      rm.type = "button";
      rm.title = "移除";
      rm.onclick = () => {
        cfgEnabledModels = cfgEnabledModels.filter((m) => m !== id);
        renderSourceModels();
        fillModelCatalog();
      };
      chip.appendChild(rm);
      wrap.appendChild(chip);
    });
    box.appendChild(wrap);
    // 票 #210：内置来源的每个已勾选模型也有一行并发上限（AC-3：内置来源同样可配）。
    const limitSourceId = source?.id ?? cfgNewSource?.id ?? "";
    for (const id of cfgEnabledModels) box.appendChild(modelLimitRow(limitSourceId, id));
    return;
  }

  if (cfgSourceModels.length === 0) {
    box.appendChild(el("div", "muted", "（还没有模型；在下方添加模型 ID）"));
  }
  for (const m of cfgSourceModels) {
    const item = el("div", "cfg-model-item");
    const head = el("div", "cfg-model-head");
    head.appendChild(el("span", "cfg-model-id", m.id));
    const tags = el("span", "cfg-model-tags");
    if (m.reasoning) tags.appendChild(el("span", "provider-tab-badge", "推理"));
    if ((m.input ?? []).includes("image")) tags.appendChild(el("span", "provider-tab-badge", "图片"));
    tags.appendChild(el("span", "muted", `${m.contextWindow ?? 128000} / ${m.maxTokens ?? 16384}`));
    head.appendChild(tags);
    // 票 #267 AC-4：操作入口收进独立容器，与 ID/徽标不挤在一层；
    // 默认勾选控件的预留槽位（控件本体由默认模型票提供，这里只占位）。
    const actions = el("div", "cfg-model-actions");
    // 票 #269：#267 预留的槽位里放入默认勾选控件本体（AC-2/AC-5）；
    // 未保存的新建草稿没有服务端模型，只留空槽位。
    const defaultSlot = el("span", "cfg-model-default-slot");
    if (source) defaultSlot.appendChild(defaultModelCheck(source.id, m.id));
    actions.appendChild(defaultSlot);
    const edit = el("button", "cfg-chip-remove", "⚙");
    edit.type = "button";
    edit.title = "编辑能力";
    edit.onclick = () => {
      cfgEditingModel = cfgEditingModel === m.id ? "" : m.id;
      renderSourceTree();
      renderSourceModels();
    };
    const rm = el("button", "cfg-chip-remove", "×");
    rm.type = "button";
    rm.title = "移除";
    rm.onclick = () => {
      cfgSourceModels = cfgSourceModels.filter((x) => x.id !== m.id);
      if (cfgEditingModel === m.id) cfgEditingModel = "";
      renderSourceModels();
    };
    actions.appendChild(edit);
    actions.appendChild(rm);
    head.appendChild(actions);
    item.appendChild(head);
    // 票 #210：每个模型一行并发上限（AC-1）+ 占用/上限/排队展示（AC-2）。
    item.appendChild(modelLimitRow(source.id, m.id));
    if (cfgEditingModel === m.id) item.appendChild(modelCapabilityEditor(m));
    box.appendChild(item);
  }
}

/** 模型能力编辑（推理 / 图片 / 上下文 / 输出上限）——能力是模型级的。 */
function modelCapabilityEditor(model) {
  const wrap = el("div", "cfg-model-detail");
  const reasoning = el("input");
  reasoning.type = "checkbox";
  reasoning.checked = !!model.reasoning;
  const rLabel = el("label", "cfg-inline");
  rLabel.appendChild(reasoning);
  rLabel.appendChild(document.createTextNode(" 推理模型（思考块）"));
  wrap.appendChild(rLabel);

  const vision = el("input");
  vision.type = "checkbox";
  vision.checked = (model.input ?? ["text"]).includes("image");
  const vLabel = el("label", "cfg-inline");
  vLabel.appendChild(vision);
  vLabel.appendChild(document.createTextNode(" 支持图片输入"));
  wrap.appendChild(vLabel);

  const ctx = el("input");
  ctx.type = "number";
  ctx.min = "1024";
  ctx.step = "1024";
  ctx.placeholder = "上下文窗口";
  ctx.value = model.contextWindow ?? "";
  ctx.className = "cfg-num";
  const max = el("input");
  max.type = "number";
  max.min = "256";
  max.step = "256";
  max.placeholder = "最大输出";
  max.value = model.maxTokens ?? "";
  max.className = "cfg-num";
  const nums = el("div", "cfg-inline");
  nums.style.gap = "8px";
  nums.style.flexWrap = "wrap";
  nums.appendChild(el("span", "muted", "上下文 / 输出"));
  nums.appendChild(ctx);
  nums.appendChild(max);
  wrap.appendChild(nums);

  const apply = () => {
    const input = vision.checked ? ["text", "image"] : ["text"];
    const patch = {
      id: model.id,
      name: model.name ?? "",
      reasoning: reasoning.checked,
      input,
      contextWindow: ctx.value || undefined,
      maxTokens: max.value || undefined,
    };
    cfgSourceModels = cfgSourceModels.map((m) => (m.id === model.id ? { ...m, ...patch } : m));
    renderSourceModels();
  };
  reasoning.onchange = apply;
  vision.onchange = apply;
  ctx.onchange = apply;
  max.onchange = apply;
  return wrap;
}

/** 目录下拉：过滤掉已选模型。 */
function fillModelCatalog() {
  const sel = document.getElementById("cfg-model-select");
  sel.innerHTML = "";
  const chosen = new Set(cfgEnabledModels.concat(cfgSourceModels.map((m) => m.id)));
  for (const m of cfgModelsCatalog) {
    if (chosen.has(m)) continue;
    const o = document.createElement("option");
    o.value = m;
    o.textContent = m;
    sel.appendChild(o);
  }
}

/** 添加一个模型：内置来源 → 加入白名单；自建来源 → 加入模型定义。 */
function addModel(modelId) {
  const id = (modelId || "").trim();
  if (!id) return;
  const source = sourceById(cfgCurrentSource);
  const builtin = source ? !!source.builtin : !!(cfgNewSource?.builtin);
  if (builtin) {
    if (!cfgEnabledModels.includes(id)) cfgEnabledModels.push(id);
  } else if (!cfgSourceModels.some((m) => m.id === id)) {
    cfgSourceModels.push({
      id,
      name: "",
      reasoning: false,
      input: ["text"],
      contextWindow: 128000,
      maxTokens: 16384,
    });
  }
  renderSourceModels();
  fillModelCatalog();
}

/** 选中一个来源：填表单 + 展开它的模型。 */
function selectSource(id) {
  cfgCurrentSource = id;
  cfgNewSource = null;
  cfgExpanded.add(id);
  cfgEditingModel = "";
  const source = sourceById(id);
  cfgEnabledModels = source ? [...sourceModelIds(source)] : [];
  cfgSourceModels = source && !source.builtin ? (source.models ?? []).map((m) => ({ ...m })) : [];
  // 票 #210 F-1：上限输入从已存配置回填（不回填会把已存上限在下次保存时抹掉）。
  cfgModelLimits = initModelLimits(source);
  cfgModelsCatalog = [];
  renderSourceTree();
  renderSourceForm();
  fillModelCatalog();
}

/** 保存当前来源。 */
function sourceFormPayload() {
  const source = sourceById(cfgCurrentSource);
  const draft = cfgNewSource;
  const keyInput = document.getElementById("source-key");
  const builtin = draft ? !!draft.builtin : !!source.builtin;
  const payload = {
    id: (draft ? draft.id : source.id) ?? "",
    name: document.getElementById("source-name").value,
    baseUrl: document.getElementById("source-baseurl").value,
    apiKey: keyInput.dataset.masked === "true" ? undefined : (keyInput.value || undefined),
  };
  if (!builtin) {
    payload.api = document.getElementById("source-api").value;
    payload.models = cfgSourceModels.map((m) => ({
      id: m.id,
      name: m.name ?? "",
      reasoning: !!m.reasoning,
      input: m.input ?? ["text"],
      contextWindow: m.contextWindow || undefined,
      maxTokens: m.maxTokens || undefined,
    }));
    payload.enabledModels = cfgEnabledModels;
  } else {
    payload.enabledModels = cfgEnabledModels;
  }
  // 默认模型只由模型条目上的「设为默认」勾选设置（票 #269），
  // 保存表单不隐式改变默认模型（AC-6）。
  payload.setDefault = false;
  payload.defaultModelId = undefined;
  // 票 #210：并发上限按「该来源可见的模型」收集；非法输入在保存时被拒绝（AC-1）。
  const visibleIds = builtin ? cfgEnabledModels : cfgSourceModels.map((m) => m.id);
  const collected = collectModelLimits(visibleIds);
  payload.modelLimits = collected.limits ?? {};
  payload.modelLimitsError = collected.error ?? null;
  // 票 #206：重试次数——0 是合法值（不重试），必须原样提交；
  // 非法输入不发起保存，由界面展示错误（AC-4）。
  const retry = parseSourceRetryInput(document.getElementById("source-retry").value);
  payload.retryError = retry.error ?? null;
  if (retry.value !== undefined) payload.retry = { maxRetries: retry.value };
  return payload;
}

/** 「＋ 添加」面板：内置来源（从目录选）+ 自建来源（手填）。 */
function renderAddSourcePanel() {
  const panel = document.getElementById("add-provider-panel");
  panel.innerHTML = "";
  const configured = new Set(cfgSources.map((s) => s.id));
  const candidates = cfgCatalog.filter((p) => !configured.has(p.id));
  panel.appendChild(el("div", "provider-add-title", "内置提供商"));
  if (candidates.length === 0) {
    panel.appendChild(el("div", "muted", "全部内置提供商都已添加"));
  }
  for (const p of candidates) {
    const b = el("button", "provider-add-item", p.name);
    b.type = "button";
    b.onclick = async () => {
      const r = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: p.id, enabledModels: [] }),
      });
      const data = await r.json();
      if (!r.ok) {
        alert(data.error || "添加失败");
        return;
      }
      panel.classList.add("hidden");
      await reloadModelSettings(p.id);
    };
    panel.appendChild(b);
  }

  panel.appendChild(el("div", "provider-add-title", "自建提供商"));
  const idInput = el("input");
  idInput.type = "text";
  idInput.placeholder = "提供商 ID，如 local-qwen";
  idInput.className = "provider-add-input";
  const nameInput = el("input");
  nameInput.type = "text";
  nameInput.placeholder = "显示名称（可选）";
  nameInput.className = "provider-add-input";
  const urlInput = el("input");
  urlInput.type = "text";
  urlInput.placeholder = "Base URL，如 http://192.168.1.10:8000/v1";
  urlInput.className = "provider-add-input";
  const modelInput = el("input");
  modelInput.type = "text";
  modelInput.placeholder = "模型 ID（逗号分隔，如 qwen3-35b-a3b）";
  modelInput.className = "provider-add-input";
  const apiSel = document.createElement("select");
  apiSel.className = "provider-add-input";
  for (const api of cfgApis) {
    const o = document.createElement("option");
    o.value = api;
    o.textContent = api === "openai-completions" ? "OpenAI 兼容" : "Anthropic 兼容";
    apiSel.appendChild(o);
  }
  panel.appendChild(idInput);
  panel.appendChild(nameInput);
  panel.appendChild(urlInput);
  panel.appendChild(apiSel);
  panel.appendChild(modelInput);
  const create = el("button", "provider-add-item", "创建自建提供商");
  create.type = "button";
  create.onclick = async () => {
    const id = idInput.value.trim();
    if (!id) {
      alert("请填写提供商 ID（小写字母开头）");
      return;
    }
    const modelIds = modelInput.value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    if (modelIds.length === 0) {
      alert("请至少填写一个模型 ID");
      return;
    }
    const r = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id,
        name: nameInput.value.trim(),
        baseUrl: urlInput.value.trim(),
        api: apiSel.value,
        models: modelIds.map((mid) => ({ id: mid })),
      }),
    });
    const data = await r.json();
    if (!r.ok) {
      alert(data.error || "创建失败");
      return;
    }
    panel.classList.add("hidden");
    await reloadModelSettings(id);
  };
  panel.appendChild(create);
}

/** 重新拉取模型设置数据（保存/删除后调用）。 */
async function reloadModelSettings(selectId) {
  cfgSettings = await (await fetch("/api/settings")).json();
  cfgSources = cfgSettings.sources ?? [];
  cfgCatalog = cfgSettings.catalog ?? [];
  cfgApis = cfgSettings.apis ?? [];
  if (selectId) cfgCurrentSource = selectId;
  if (!cfgSources.some((s) => s.id === cfgCurrentSource)) {
    cfgCurrentSource = cfgSettings.defaultModel?.provider ?? cfgSources[0]?.id ?? "";
  }
  renderSourceTree();
  if (cfgCurrentSource) selectSource(cfgCurrentSource);
  else {
    document.getElementById("source-form").classList.add("hidden");
    document.getElementById("provider-empty").classList.remove("hidden");
  }
}

async function openSettings() {
  await openSettingsModal("models");
}
function closeSettings() {
  document.getElementById("settings-modal").classList.add("hidden");
}
document.getElementById("open-settings").onclick = openSettings;
document.getElementById("close-settings").onclick = closeSettings;
document.getElementById("settings-modal").onclick = (ev) => {
  if (ev.target.id === "settings-modal") closeSettings();
};

// ─── 顶栏活跃 Agent 条的渲染与弹窗开关（票 #95 AC-1/AC-5/AC-6/AC-7） ────────────────
/** 当前视口下头像条的派生选项：移动端 760px 断点下限制可见头像数（AC-6）。 */
function activeAgentStripOptions() {
  const isMobile = typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia(ACTIVE_STRIP_MOBILE_MEDIA).matches;
  return isMobile ? { maxVisible: ACTIVE_STRIP_MOBILE_MAX_VISIBLE } : {};
}

/** 重绘顶栏活跃 Agent 条：无活跃 Agent 时容器不占位（AC-1）；
 * 内容没变（签名一致）时不动 DOM，避免 SSE 高频推送下反复重建。 */
function renderActiveAgentStrip() {
  const strip = document.getElementById("active-agent-strip");
  if (!strip) return;
  const derived = deriveActiveAgentStrip(state, activeAgentStripOptions());
  if (derived.items.length === 0 && derived.overflowCount === 0) {
    strip.classList.add("hidden");
    strip.dataset.signature = "";
    while (strip.firstChild) strip.removeChild(strip.firstChild);
    return;
  }
  strip.classList.remove("hidden");
  const signature = derived.items
    .map((item) => `${item.project}/${item.agentPath}:${item.icon}:${item.count}`).join("|")
    + `#${derived.overflowCount}`;
  if (strip.dataset.signature === signature) return;
  strip.dataset.signature = signature;
  while (strip.firstChild) strip.removeChild(strip.firstChild);
  for (const item of derived.items) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "active-agent-avatar";
    btn.dataset.project = item.project;
    btn.dataset.agentPath = item.agentPath;
    // 角标数字写进 data-count / title，=1 时也能被读出（AC-3）。
    btn.dataset.count = String(item.count);
    btn.title = `${item.project} · ${item.name}：${item.count} 个活跃会话`;
    btn.setAttribute("aria-label", btn.title);
    btn.appendChild(document.createTextNode(item.icon));
    const badge = document.createElement("span");
    badge.className = "active-agent-badge";
    badge.textContent = String(item.count);
    btn.appendChild(badge);
    btn.onclick = () => openActiveSessionsModal(item);
    strip.appendChild(btn);
  }
  if (derived.overflowCount > 0) {
    const more = document.createElement("button");
    more.type = "button";
    more.className = "active-agent-more";
    more.textContent = `＋${derived.overflowCount}`;
    more.title = `还有 ${derived.overflowCount} 个活跃 Agent 未展示，点击查看`;
    more.onclick = () => openActiveSessionsModal(null);
    strip.appendChild(more);
  }
}

// ─── 活跃会话弹窗（票 #96 / #277）：唯一运行视图 —— 分区 + 树（含助理）+ 活跃行 + 跳转 ──
function openActiveSessionsModal(focus) {
  const modal = document.getElementById("active-sessions-modal");
  if (!modal) return;
  const body = document.getElementById("active-sessions-body");
  if (body) {
    body.dataset.focusProject = focus?.project ?? "";
    body.dataset.focusAgentPath = focus?.agentPath ?? "";
    body.dataset.signature = ""; // 打开时强制重建，并定位到 focus 项目
  }
  modal.classList.remove("hidden");
  startActiveSessionsTicker(); // 票 #277：1s ticker 从已删除的模型运行弹窗挂到这里
  renderActiveSessionsModal();
}

// 弹窗开着时每 1s 重算一次排队已等待时长（不依赖 SSE 推送节奏）；
// 内容签名没变时 renderActiveSessionsModal 不动 DOM。
let activeSessionsTicker = null;
function startActiveSessionsTicker() {
  if (activeSessionsTicker) return;
  activeSessionsTicker = setInterval(() => renderActiveSessionsModal(), 1000);
}
function stopActiveSessionsTicker() {
  if (!activeSessionsTicker) return;
  clearInterval(activeSessionsTicker);
  activeSessionsTicker = null;
}

/** 弹窗打开期间随 SSE 快照实时更新（AC-5）：内容签名没变不动 DOM；
 * 重建时保持滚动位置（打开时定位 focus 项目，之后恢复原位），不被高频推送冲掉。 */
function renderActiveSessionsModal() {
  const modal = document.getElementById("active-sessions-modal");
  if (!modal || modal.classList.contains("hidden")) return;
  const body = document.getElementById("active-sessions-body");
  const scroll = body?.parentElement; // .modal-body 是滚动容器
  if (!body || !scroll) return;
  const derived = deriveActiveSessionsModal(state);
  // 签名含排队已等待时长（now 派生）：排队行跳动时每秒重建一次，
  // 其余情况内容没变就不动 DOM（AC-7）。
  const signature = JSON.stringify(derived);
  if (body.dataset.signature === signature) return;
  const prevScroll = scroll.scrollTop;
  body.dataset.signature = signature;
  while (body.firstChild) body.removeChild(body.firstChild);
  if (derived.empty) {
    // AC-1 空态：整窗没有任何活跃会话。
    body.className = "active-sessions-placeholder";
    body.textContent = "当前没有正在运行的会话";
    scroll.scrollTop = 0;
    return;
  }
  body.className = "";
  for (const section of derived.sections) {
    const sectionEl = el("div", "active-sessions-section");
    sectionEl.dataset.project = section.project;
    const head = el("div", "active-sessions-project");
    head.appendChild(el("span", "active-sessions-project-icon", iconOf("project", section.project)));
    head.appendChild(el("span", "active-sessions-project-name", section.project || "未知项目"));
    sectionEl.appendChild(head);
    for (const node of section.nodes) {
      const nodeEl = el("div", `active-agent-node${node.skeleton ? " active-agent-node-skeleton" : ""}`);
      nodeEl.style.paddingLeft = `${(node.depth - 1) * 16}px`;
      nodeEl.appendChild(el("span", "active-agent-node-icon", node.icon));
      nodeEl.appendChild(el("span", "active-agent-node-name", node.name));
      if (node.path) nodeEl.appendChild(el("span", "active-agent-node-path", node.path)); // 助理节点无 path
      // 状态只挂在有活跃行的节点上；骨架节点由 CSS 区分。
      if (!node.skeleton) {
        nodeEl.appendChild(el("span", `active-agent-node-status status-${node.status}`, activeSessionRowStatusLabel(node.status)));
      }
      sectionEl.appendChild(nodeEl);
      for (const row of node.rows) {
        const rowEl = el("button",
          `active-session-row active-session-row-${row.kind}`
          + `${row.runType ? ` active-session-row-${row.runType}` : ""}`
          + `${row.orphan ? " active-session-row-orphan" : ""}`);
        rowEl.type = "button";
        rowEl.style.paddingLeft = `${(node.depth - 1) * 16 + 22}px`; // 跟着节点缩进挂在节点下
        rowEl.title = row.id != null ? `跳转到会话 #${row.id}` : "对应会话不在当前快照里，无法跳转";
        if (row.id != null) rowEl.appendChild(el("span", "active-session-row-id", `#${row.id}`));
        rowEl.appendChild(el("span", "active-session-row-title", row.title));
        if (row.typeLabel) rowEl.appendChild(el("span", "active-session-row-tag", row.typeLabel)); // 类型标签（AC-3）
        // 排队行：位置 + 已等待时长（AC-5；时长由 1s ticker 现算）。
        if (row.position != null) rowEl.appendChild(el("span", "active-session-row-position", `位置 ${row.position}`));
        if (row.waitedLabel) rowEl.appendChild(el("span", "active-session-row-waited", `已等待 ${row.waitedLabel}`));
        rowEl.appendChild(el("span", `active-session-row-status status-${row.status}`, activeSessionRowStatusLabel(row.status)));
        // AC-7：点任意行（会话运行/排队/压缩/定时任务）同一条跳转路径 ——
        // 切 selected、必要时切移动端面板、关弹窗并重绘会话视图。
        rowEl.onclick = () => jumpToActiveSessionRow(row.id, section.project);
        sectionEl.appendChild(rowEl);
      }
    }
    body.appendChild(sectionEl);
  }
  // 滚动位置（AC-5）：打开时定位到 focus 项目，之后的更新只恢复原位。
  const focusProject = body.dataset.focusProject;
  if (focusProject) {
    const target = [...body.querySelectorAll(".active-sessions-section")]
      .find((node) => node.dataset.project === focusProject);
    if (target) {
      scroll.scrollTop += target.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    } else {
      scroll.scrollTop = 0;
    }
    body.dataset.focusProject = ""; // 定位只生效一次，后续 SSE 更新保持原位
  } else {
    scroll.scrollTop = prevScroll;
  }
}

function closeActiveSessionsModal() {
  document.getElementById("active-sessions-modal")?.classList.add("hidden");
  stopActiveSessionsTicker();
}

/** 活跃会话弹窗任意行 → 跳转到对应会话（票 #277 AC-7：会话运行/排队/压缩/
 *  定时任务行同一条跳转路径；对应会话已不在快照里的兜底行无处可跳，不报错）。 */
function jumpToActiveSessionRow(conversationId, project) {
  if (conversationId == null) return;
  const conv = (state?.conversations ?? []).find((c) => String(c.id) === String(conversationId));
  if (!conv) return;
  expandedProjects.add(conv.project ?? project ?? "");
  selected = { type: "conversation", project: conv.project ?? project ?? "", id: String(conversationId) };
  setMobilePanel("view");
  closeActiveSessionsModal();
  render();
}
document.getElementById("close-active-sessions").onclick = closeActiveSessionsModal;
document.getElementById("active-sessions-modal").onclick = (ev) => {
  if (ev.target.id === "active-sessions-modal") closeActiveSessionsModal();
};
// 移动端断点来回切换时重算可见头像数（＋N 折叠）。
if (typeof window !== "undefined") {
  window.addEventListener("resize", () => renderActiveAgentStrip());
}


// ─── 系统设置弹窗（两栏：左侧导航 + 右侧内容） ────────────────────────────────────────
let settingsLoadedTabs = new Set();

async function openSettingsModal(tab) {
  document.getElementById("settings-modal").classList.remove("hidden");
  await switchSettingsTab(tab);
  // 模型 Tab：拉取来源树数据（来源 + 模型 + 默认模型）
  await reloadModelSettings();
}
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && !document.getElementById("settings-modal").classList.contains("hidden")) closeSettings();
  if (ev.key === "Escape") closeActiveSessionsModal();
});

async function switchSettingsTab(tab) {
  for (const btn of document.querySelectorAll(".drawer-nav-item")) {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  }
  for (const id of ["tab-models", "tab-agents", "tab-skills", "tab-mcp", "tab-cleanup", "tab-system"]) {
    document.getElementById(id).classList.toggle("hidden", id !== `tab-${tab}`);
  }
  if (tab === "models") return;
  const panel = document.getElementById(`tab-${tab}`);
  if (!settingsLoadedTabs.has(tab)) {
    settingsLoadedTabs.add(tab);
    if (tab === "agents") await renderDrawerAgents(panel);
    if (tab === "skills") await renderDrawerSkills(panel);
    if (tab === "mcp") await renderDrawerMcp(panel);
    if (tab === "cleanup") await renderDrawerCleanup(panel);
    if (tab === "system") await renderDrawerSystem(panel);
  }
}
for (const btn of document.querySelectorAll(".drawer-nav-item")) {
  btn.addEventListener("click", () => switchSettingsTab(btn.dataset.tab));
}

// ─── 两栏弹窗（复用系统设置的骨架：左侧模块导航 + 右侧内容） ─────────────────
/**
 * 打开一个「左侧模块导航 + 右侧内容」的弹窗，DOM 结构与系统设置完全一致
 * （modal-content modal-settings → modal-head + modal-settings-body → drawer-nav + drawer-content）。
 * sections: [{ id, label, render(container) }]，render 可以是异步的（内容稍后补进容器）。
 * 返回 { overlay, modal, foot, show, close }：foot 用来放取消 / 保存等常驻操作按钮。
 */
function openSectionedModal({ title, sections }) {
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "modal-content modal-settings sectioned-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.tabIndex = -1;

  const head = el("div", "modal-head");
  head.appendChild(el("h2", "", title));
  const closeBtn = el("button", "close-btn", "×");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "关闭");
  head.appendChild(closeBtn);
  modal.appendChild(head);

  const body = el("div", "modal-body modal-settings-body");
  const nav = el("nav", "drawer-nav");
  const content = el("section", "drawer-content");
  const tabs = new Map();
  for (const section of sections) {
    const item = el("button", "drawer-nav-item", section.label);
    item.type = "button";
    item.dataset.section = section.id;
    nav.appendChild(item);
    const tab = el("div", "drawer-tab");
    tabs.set(section.id, tab);
    content.appendChild(tab);
  }
  body.append(nav, content);
  modal.appendChild(body);

  const foot = el("div", "sectioned-modal-foot");
  modal.appendChild(foot);

  const close = () => overlay.remove();
  closeBtn.onclick = close;
  overlay.onclick = (event) => { if (event.target === overlay) close(); };
  // Esc 关闭当前弹窗：监听放在 modal 上并阻止冒泡，避免连带关掉底层的系统设置。
  modal.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    close();
  });
  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  function show(id) {
    for (const [key, tab] of tabs) tab.classList.toggle("hidden", key !== id);
    for (const item of nav.querySelectorAll(".drawer-nav-item")) {
      item.classList.toggle("active", item.dataset.section === id);
    }
  }
  for (const item of nav.querySelectorAll(".drawer-nav-item")) {
    item.onclick = () => show(item.dataset.section);
  }
  for (const section of sections) {
    const tab = tabs.get(section.id);
    const fail = (error) => tab.appendChild(el("div", "form-status err", `❌ ${error.message}`));
    try {
      const result = section.render(tab);
      // render 允许是异步的（如报告组要拉接口）：失败原因显示在模块里，不静默吞掉。
      if (result && typeof result.then === "function") result.catch(fail);
    } catch (error) {
      fail(error);
    }
  }
  show(sections[0]?.id);
  modal.focus();
  return { overlay, modal, foot, show, close };
}

/**
 * 提示词编辑区：透明 textarea 叠在 hljs 高亮层上，做 Markdown 源码的「边写边着色」。
 *
 * 为什么不引新依赖：项目里已经内置 highlight.js 11.12（自带 markdown 语言），
 * vendor/hljs 的 github-dark 主题也已经带了 hljs-section / hljs-strong / hljs-bullet
 * 这些 Markdown token 的配色。缺的只是 overlay 这层胶水。
 *
 * 三个必须对齐的点（否则中文换行处高亮会整体错位）：
 *   1. textarea 与底层 pre 用同一条 font 简写 + 同 padding + 同样的换行规则；
 *   2. 两边都 scrollbar-gutter: stable，滚动条占位一致；
 *   3. 高亮时给文本补一个尾部 \n —— 否则 textarea 最后一行不换行，底层少一行高度。
 */
function createPromptEditor({ value }) {
  const textarea = document.createElement("textarea");
  textarea.className = "agent-prompt-textarea";
  textarea.spellcheck = false;   // 透明文字上不画波浪线
  textarea.value = value ?? "";

  const count = el("div", "muted agent-prompt-count");
  const updateCount = () => { count.textContent = `${textarea.value.length} 字`; };

  const wrapper = el("div", "prompt-editor");
  const hljs = window.hljs;
  if (!hljs) {
    // hljs 没加载出来时退回普通 textarea：文字必须看得见，不能留个透明的黑洞。
    wrapper.classList.add("prompt-editor-plain");
    textarea.addEventListener("input", updateCount);
    updateCount();
    wrapper.appendChild(textarea);
    return { wrapper, count, textarea };
  }

  const pre = el("pre", "prompt-highlight");
  pre.setAttribute("aria-hidden", "true");
  const code = el("code", "");
  pre.appendChild(code);
  wrapper.append(pre, textarea);

  const paint = () => {
    try {
      code.innerHTML = hljs.highlight(`${textarea.value}\n`, { language: "markdown", ignoreIllegals: true }).value;
    } catch {
      // 未闭合的语法等极端输入不该让编辑区变白板：退回纯文本。
      code.textContent = textarea.value;
    }
    pre.scrollTop = textarea.scrollTop;
  };
  textarea.addEventListener("input", () => { paint(); updateCount(); });
  textarea.addEventListener("scroll", () => { pre.scrollTop = textarea.scrollTop; });
  paint();
  updateCount();
  return { wrapper, count, textarea };
}

// ── 元项目 Agents Tab ──
// 票 #158：全局 Agent 库已废除（spec #153），这里是元项目直属 Agent 的管理入口；
// 元项目助理本身在左栏元项目的助理 ⚙ 里编辑。
async function renderDrawerAgents(panel) {
  panel.innerHTML = `<div class="drawer-loading">加载中…</div>`;
  // 票 #188 AC-4：状态请求先判状态码，非 2xx 不把响应体当状态。
  const stateRes = await fetch("/api/state").then((r) => (r.ok ? r.json() : {}));
  const metaAgents = stateRes.metaAgents ?? [];
  const metaName = stateRes.metaProject ?? "meta";
  const rerender = () => renderDrawerAgents(panel);
  panel.innerHTML = "";
  const head = el("div", "drawer-section-head");
  const titleBox = el("div");
  titleBox.appendChild(el("h3", "", "🔧 元项目 Agents"));
  titleBox.appendChild(el("div", "muted", `属于元项目「${metaName}」，业务项目助理看不到这里的直属 Agent；助理本身在左栏元项目助理的 ⚙ 里编辑。`));
  head.appendChild(titleBox);
  const add = el("button", "btn-secondary", "＋ 新建元项目 Agent");
  add.type = "button";
  add.onclick = () => openAgentEditor({ scope: "meta", onSaved: rerender });
  head.appendChild(add);
  panel.appendChild(head);
  if (metaAgents.length === 0) {
    panel.appendChild(el("div", "muted drawer-empty", "（还没有元项目 Agent）"));
    return;
  }
  const metaByPath = new Map(metaAgents.map((agent) => [agent.path, agent]));
  const renderedMeta = new Set();
  const renderMetaAgent = (agent, depth) => {
    renderedMeta.add(agent.path);
    const row = el("div", "drawer-row");
    const left = el("div", "drawer-row-main");
    if (depth > 1) left.style.paddingLeft = `${(depth - 1) * 16}px`;
    const rowTitle = el("div", "drawer-row-title");
    rowTitle.appendChild(iconButton(agent.icon || DEFAULT_ICONS.agent, "元项目 Agent · 点击修改图标", () => {
      openIconPicker({
        title: `元项目 Agent 图标 · ${agent.name}`,
        current: agent.icon ?? null,
        onPick: async (icon) => {
          await saveEntityIcon({ kind: "agent", project: metaName, name: agent.path, scope: "meta", icon });
          await rerender();
        },
      });
    }, "agent-avatar agent-avatar-meta entity-icon-avatar"));
    rowTitle.appendChild(el("span", "", agent.path ?? agent.name));
    if (agent.locked) rowTitle.appendChild(el("span", "tree-tag", "🔒锁"));
    left.appendChild(rowTitle);
    left.appendChild(el("div", "muted drawer-row-desc", agent.instructions || "（无描述）"));
    row.appendChild(left);
    const actions = el("div", "drawer-row-actions");
    const edit = el("button", "tree-settings", "✎");
    edit.type = "button";
    edit.title = `编辑元项目 Agent ${agent.path ?? agent.name}`;
    edit.onclick = () => openAgentEditor({ scope: "meta", project: metaName, existing: agent, onSaved: rerender });
    actions.appendChild(edit);
    const del = el("button", "tree-settings drawer-danger", "🗑");
    del.type = "button";
    del.disabled = Boolean(agent.locked);
    del.title = agent.locked ? "已锁定（locked=true），不可删除" : `删除元项目 Agent ${agent.path ?? agent.name}`;
    del.onclick = async () => {
      if (!confirm(`确认删除元项目 Agent「${agent.path ?? agent.name}」？`)) return;
      const result = await deleteAgentWithSubtreeConfirm({ project: metaName, name: agent.name, path: agent.path, scope: "meta" });
      if (result.error) return alert(result.error);
      if (result.cancelled) return;
      await refresh();
      await rerender();
    };
    actions.appendChild(del);
    row.appendChild(actions);
    panel.appendChild(row);
    for (const childPath of agent.children ?? []) {
      const child = metaByPath.get(childPath);
      if (child) renderMetaAgent(child, depth + 1);
    }
  };
  for (const agent of metaAgents.filter((item) => item.parentPath === null)) renderMetaAgent(agent, 1);
  for (const agent of metaAgents.filter((item) => !renderedMeta.has(item.path))) {
    renderMetaAgent(agent, Math.max(1, String(agent.path ?? "").split("/").length));
  }
}

/** 报告组多选（助理编辑器与 agent 编辑器共用）。拉不到组列表时给出引导文案，不阻塞编辑。 */
async function appendReportBindingGroup(container, { project, selectedValues }) {
  let groups = [];
  try {
    const res = await fetch(`/api/reports/groups?${new URLSearchParams({ project })}`);
    if (res.ok) groups = (await res.json()).groups ?? [];
  } catch {
    /* 报告接口故障不该挡住角色编辑 */
  }
  appendAgentCheckboxGroup(container, {
    title: "报告组",
    description: groups.length
      ? "勾选它可以写入的报告组。绑定后才有 report_publish / report_list / report_read / report_delete 工具；不勾选则不能写报告。可见性只能由人在左栏「报告」里调整。"
      : "当前项目还没有报告组。先在左栏「报告」分组右侧 ＋ 新建一个，再回来勾选。",
    choices: groups.map((group) => ({ value: group.slug, label: group.name, note: group.slug })),
    selectedValues,
  });
}

function appendAgentCheckboxGroup(container, {
  title,
  description,
  choices,
  selectedValues,
  disabledWhen = () => false,
  checkedWhen = (choice) => selectedValues.has(choice.value),
  onChange = () => {},
}) {
  const section = el("section", "agent-editor-section");
  section.appendChild(el("div", "agent-editor-section-title", title));
  section.appendChild(el("div", "muted agent-editor-section-desc", description));
  const grid = el("div", "agent-option-grid");
  if (choices.length === 0) grid.appendChild(el("div", "muted", "（暂无可选项）"));
  const items = [];
  for (const choice of choices) {
    const label = el("label", "agent-option");
    if (choice.note) label.title = choice.note;
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = choice.value;
    checkbox.onchange = () => {
      if (checkbox.checked) selectedValues.add(choice.value);
      else selectedValues.delete(choice.value);
      onChange(choice);
      refresh();
    };
    label.appendChild(checkbox);
    const text = el("span", "agent-option-text", choice.label);
    label.appendChild(text);
    if (choice.note) label.appendChild(el("span", "agent-option-note", choice.note));
    grid.appendChild(label);
    items.push({ choice, label, checkbox });
  }
  // disabledWhen / checkedWhen 都是纯函数，统一在这里应用，便于联动（如启用 skill 后锁住 read）。
  function refresh() {
    for (const { choice, label, checkbox } of items) {
      const disabled = disabledWhen(choice);
      checkbox.disabled = disabled;
      checkbox.checked = checkedWhen(choice);
      label.classList.toggle("agent-option-disabled", disabled);
    }
  }
  refresh();
  section.appendChild(grid);
  container.appendChild(section);
  return { refresh };
}

/** 拉取工具目录：分组 + 可用性 + 锁定原因。role=assistant|agent 决定 subagent 是否可勾。
 *  同时带回 MCP 的连接状态（mcpStatus），供弹窗显示“配了却没连上”的服务。 */
/** 删除 Agent（带子树确认）。
 *  第一次请求不带 recursive：无后代时与改造前一致直接删除；
 *  有后代时后端只返回影响面清单（不改文件），界面展示完整子树并要求确认，
 *  确认后再带 recursive:true 递归删除。 */
async function deleteAgentWithSubtreeConfirm({ project, name, path = null, scope }) {
  const post = async (recursive) => {
    const response = await fetch("/api/agents/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project,
        name,
        path: path ?? null,
        scope,
        ...(recursive ? { recursive: true } : {}),
      }),
    });
    const data = await response.json().catch(() => ({}));
    return { response, data };
  };
  const first = await post(false);
  if (!first.response.ok) return { error: first.data.error || "删除失败" };
  if (first.data.needsConfirm) {
    const affected = first.data.affected ?? [];
    const lines = affected.map((item) => `- ${item.path}`).join("\n");
    if (!confirm(`删除「${path ?? name}」会一并删除以下 ${affected.length} 个 Agent：\n${lines}\n\n确认继续？`)) {
      return { cancelled: true };
    }
    const second = await post(true);
    if (!second.response.ok) return { error: second.data.error || "删除失败" };
  }
  return { ok: true };
}

async function fetchToolCatalog(role = "agent", project = null, agentPath = null) {
  try {
    const params = new URLSearchParams({ role });
    // 项目维度决定哪些工具是平台强制项（元项目助理的 read/write/edit/bash）。
    if (project) params.set("project", project);
    // 派发工具按「有无直属 Agent」判定：带 path 时后端会查它的直属 Agent。
    if (agentPath) params.set("path", agentPath);
    const res = await fetch(`/api/tool-catalog?${params.toString()}`);
    if (!res.ok) return { role, groups: [], mcp: [], mcpStatus: [] };
    return await res.json();
  } catch {
    return { role, groups: [], mcp: [], mcpStatus: [] };
  }
}

/** 工具分组面板：内置 / 系统 / 报告 / 高级各成一组。
 *  不可用项置灰并显示原因，锁定项显示 🔒（例如助理的 subagent）。 */
function appendToolGroups(container, { catalog, selected, onChange = () => {} }) {
  const section = el("section", "agent-editor-section");
  section.appendChild(el("div", "agent-editor-section-title", "工具"));
  section.appendChild(el("div", "muted agent-editor-section-desc",
    "勾选即启用，没勾就是没有（不会自动继承）。灰掉的是当前角色不可用项。"));
  const items = [];
  for (const group of catalog.groups ?? []) {
    const block = el("div", "tool-group");
    block.appendChild(el("div", "tool-group-title", group.name));
    const grid = el("div", "agent-option-grid");
    for (const tool of group.tools ?? []) {
      const label = el("label", "agent-option");
      if (tool.reason) label.title = tool.reason;
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.value = tool.name;
      // locked = 平台强制项（后端每次都会补回），不可取消勾选。
      checkbox.disabled = tool.available === false || tool.locked === true;
      checkbox.checked = selected.has(tool.name) || tool.locked === true;
      // 强制项也计入提交集：它必然生效，提交与否不影响后端结果。
      if (tool.locked === true) selected.add(tool.name);
      checkbox.onchange = () => {
        if (checkbox.checked) selected.add(tool.name);
        else selected.delete(tool.name);
        onChange();
      };
      label.appendChild(checkbox);
      label.appendChild(el("span", "agent-option-text", tool.label ?? tool.name));
      if (tool.locked) label.appendChild(el("span", "agent-option-note", "🔒 必需"));
      else if (tool.available === false) label.appendChild(el("span", "agent-option-note", tool.reason ?? "不可用"));
      if (tool.available === false) label.classList.add("agent-option-disabled");
      grid.appendChild(label);
      items.push({ tool, checkbox, label });
    }
    block.appendChild(grid);
    section.appendChild(block);
  }
  if (!(catalog.groups ?? []).length) section.appendChild(el("div", "muted", "（工具目录为空）"));
  container.appendChild(section);
  return {
    refresh() {
      for (const { tool, checkbox } of items) {
        checkbox.checked = selected.has(tool.name) || tool.locked === true;
        checkbox.disabled = tool.available === false || tool.locked === true;
      }
    },
  };
}

/** MCP 面板：每个 server 一行「整组」开关 + 子工具。
 *  整组勾 → 落盘 mcps，不收窄；只勾部分 → 落盘 mcps + mcpTools（该 server 收窄）。
 *  收集规则与服务端一致：mcpTools 里出现的 server 按勾选收窄，没出现的给全部。
 *
 *  catalog = 已连接的 server 及其工具；status = 全部配置过的 server 及其连接状态。
 *  两者的差集（配了但没连上）也会列出来，但置灰不可选 —— 让人看得见「为什么没工具」，
 *  而不是只看到 productdb 一个，怀疑自己是不是配错了。 */
function appendMcpPicker(container, { catalog, status = [], selectedServers, selectedTools, isEnabled }) {
  const section = el("section", "agent-editor-section");
  section.appendChild(el("div", "agent-editor-section-title", "MCP 工具"));
  section.appendChild(el("div", "muted agent-editor-section-desc",
    "勾「整组」= 该服务全部工具；只勾部分工具则按勾选收窄。未连接或已停用的服务不可选。"));
  const state = new Map();
  const rows = [];

  const catalogByServer = new Map((catalog ?? []).map((entry) => [entry.server, entry]));
  const statusByServer = new Map((status ?? []).map((entry) => [entry.server, entry]));
  const servers = [...new Set([...(status ?? []).map((entry) => entry.server), ...(catalog ?? []).map((entry) => entry.server)])];

  for (const server of servers) {
    const entry = catalogByServer.get(server);
    const tools = entry?.tools ?? [];
    const allNames = tools.map((t) => t.name);
    const info = statusByServer.get(server);
    // 没有 status（后端版本旧）时按目录判断：列出来就当它连上了。
    const connected = info ? info.connected === true : !!entry;
    const enabled = isEnabled(server);
    const selected = selectedServers.has(server);
    const picked = new Set(allNames.filter((name) => selectedTools?.has(name)));
    // 从文件推导：启用了、连上了且没收窄 → 整组
    const all = connected && selected && picked.size === 0;
    state.set(server, {
      all,
      connected,
      picked: all ? new Set(allNames) : picked,
    });

    const row = el("div", "tool-group");
    const head = el("label", "agent-option tool-group-head");
    const groupBox = document.createElement("input");
    groupBox.type = "checkbox";
    groupBox.disabled = !connected || !enabled;
    head.appendChild(groupBox);
    const reason = !connected
      ? (info?.error || (enabled ? "未连接" : "已停用"))
      : null;
    head.appendChild(el("span", "agent-option-text", connected ? `${server}（整组）` : `${server}（不可选）`));
    head.appendChild(el("span", "agent-option-note", connected ? `${allNames.length} 个工具` : reason));
    if (!connected) {
      head.title = `连接失败：${reason}`;
      row.classList.add("tool-group-offline");
    }
    row.appendChild(head);

    const grid = el("div", "agent-option-grid tool-group-children");
    const childBoxes = [];
    for (const tool of tools) {
      const label = el("label", "agent-option");
      label.title = tool.name;
      const box = document.createElement("input");
      box.type = "checkbox";
      box.disabled = !connected || !enabled;
      label.appendChild(box);
      label.appendChild(el("span", "agent-option-text", tool.label ?? tool.name));
      grid.appendChild(label);
      childBoxes.push({ name: tool.name, box, label });
    }
    row.appendChild(grid);
    section.appendChild(row);
    rows.push({ server, groupBox, childBoxes, allNames, connected });
  }

  function sync() {
    for (const row of rows) {
      const st = state.get(row.server);
      // 未连接的 server 不可选：配了也没工具，给了只会让模型去调一个不存在的东西。
      const disabled = !st.connected || !isEnabled(row.server);
      row.groupBox.disabled = disabled;
      row.groupBox.checked = st.all;
      // 部分勾选显示半选态
      row.groupBox.indeterminate = !st.all && st.picked.size > 0;
      for (const child of row.childBoxes) {
        child.box.disabled = disabled;
        child.box.checked = st.picked.has(child.name);
      }
    }
  }

  for (const row of rows) {
    const st = state.get(row.server);
    row.groupBox.onchange = () => {
      if (row.groupBox.checked) {
        st.all = true;
        st.picked = new Set(row.allNames);
      } else {
        st.all = false;
        st.picked = new Set();
      }
      sync();
    };
    for (const child of row.childBoxes) {
      child.box.onchange = () => {
        st.all = false;
        if (child.box.checked) st.picked.add(child.name);
        else st.picked.delete(child.name);
        // 全部勾上时回到「整组」，避免落盘出多余的 mcpTools 列表
        if (st.picked.size === row.allNames.length) st.all = true;
        sync();
      };
    }
  }

  sync();
  if (!rows.length) section.appendChild(el("div", "muted", "（还没有配置任何 MCP 服务）"));
  container.appendChild(section);

  return {
    collect() {
      const mcps = [];
      const mcpTools = [];
      for (const [server, st] of state) {
        // 未连接 / 已停用：只保留原有引用，不新增、不收窄。
        // 外部服务晚起或临时掉线时，不该因为打开一次编辑器就把配置丢了。
        if (!st.connected) {
          if (selectedServers.has(server)) mcps.push(server);
          continue;
        }
        if (st.all) {
          mcps.push(server);
          continue;
        }
        if (st.picked.size === 0) continue;
        mcps.push(server);
        mcpTools.push(...st.picked);
      }
      // 目录里完全没有的 server（例如配置被删）：原样保留，避免打开编辑器点保存就丢掉配置。
      for (const name of selectedServers) {
        if (!state.has(name)) mcps.push(name);
      }
      return { mcps, mcpTools };
    },
  };
}

/** 拉取技能库（项目参数决定是否包含项目私有 skill）。 */
async function fetchSkillLibrary(project) {
  const url = project ? `/api/skills?project=${encodeURIComponent(project)}` : "/api/skills";
  try {
    const response = await fetch(url);
    if (!response.ok) return { skills: [] };
    return await response.json();
  } catch {
    return { skills: [] };
  }
}

/** 把技能库 + 当前角色已有引用整理成勾选项（失效引用也要列出来，否则用户无法取消）。 */
function skillChoicesFor(library, referenced) {
  const known = new Set(library.map((skill) => skill.name));
  const missing = (referenced ?? []).filter((name) => !known.has(name));
  return [
    ...missing.map((name) => ({ value: name, label: `${name}（已不存在）`, note: "请取消勾选，或重新上传同名 skill" })),
    ...library.map((skill) => ({
      value: skill.name,
      label: skill.enabled ? skill.name : `${skill.name}（已全局停用）`,
      note: skill.error ? `⚠ ${skill.error}` : (skill.description || "（无描述）"),
      config: skill,
    })),
  ];
}

/**
 * 「直属 Agent」列表：助理与 Agent 的配置弹窗共用同一套行交互（票 #35）。
 *
 * level = "assistant"：助理的直属层 —— 项目根层 Agent（恒定启用，可编辑 / 删除）
 *                       + 上级失效的孤儿 Agent（仍可从这里删除，避免界面死角）。
 *                       票 #158：全局 Agent 库已废除，不再有勾选启用分支。
 * level = "agent"    ：某个 Agent 的直属层 —— 只列它的直属 Agent 一层。
 *
 * 删除只从这里发起（上级列表）；角色自己的配置弹窗底部不再有删除按钮。
 * 返回 { reload }：子弹窗保存或删除后，父弹窗据此重新拉数据刷新本列表。
 */
async function appendDirectAgentsSection(container, {
  project,
  level,
  parentPath = null,
  selectedGlobals = null,
  readOnly = false,
}) {
  const section = el("section", "agent-editor-section direct-agents-section");
  section.appendChild(el("div", "agent-editor-section-title", "直属 Agent"));
  const desc = el("div", "muted agent-editor-section-desc", "");
  section.appendChild(desc);
  const list = el("div", "direct-agents-list");
  section.appendChild(list);
  container.appendChild(section);

  const byName = (a, b) => a.name.localeCompare(b.name);

  /** 项目 / 元项目 Agent 行的统一组装：tag、摘要、编辑 / 删除。 */
  const projectAgentRow = (agent, reload) => directAgentRow({
    agent,
    tag: agent.scope === "meta" ? "元项目" : "项目",
    meta: [
      agent.model,
      (agent.reports ?? []).length ? `报告组 ${agent.reports.join("、")}` : null,
      agent.locked ? "已锁定" : null,
      agent.parentMissing ? "上级失效" : null,
    ],
    readOnly,
    onEdit: readOnly ? null : () => openAgentEditor({
      scope: agent.scope === "meta" ? "meta" : "project",
      project,
      existing: agent,
      onSaved: async () => { await reload(); },
    }),
    onDelete: readOnly ? null : async () => {
      const result = await deleteAgentWithSubtreeConfirm({
        project, name: agent.name, path: agent.path, scope: agent.scope ?? "project",
      });
      if (result.error) { alert(result.error); return; }
      if (result.cancelled) return;
      await refresh();
      await reload();
    },
  });

  const addButton = (label, title, onOpen) => {
    const add = el("button", "btn-secondary direct-agents-add", label);
    add.type = "button";
    add.title = title;
    add.onclick = onOpen;
    return add;
  };

  const reload = async () => {
    list.replaceChildren();
    // 票 #158：元项目与业务项目同一套管理入口；后端按 scope 落库，元项目固定 scope=meta。
    const rowScope = project === state?.metaProject ? "meta" : "project";
    if (level === "assistant") {
      desc.textContent = "直属 Agent 恒定启用，保存即生效。";
      let projectNodes = [];
      try {
        const res = await fetch(`/api/agents/catalog?project=${encodeURIComponent(project)}`);
        if (res.ok) projectNodes = (await res.json()).project ?? [];
      } catch {
        /* 目录拉不到时保持空列表 */
      }
      const projectRoots = projectNodes.filter((agent) => agent.parentPath === null).sort(byName);
      const orphans = projectNodes.filter((agent) => agent.parentMissing).sort(byName);

      if (!readOnly) {
        list.appendChild(addButton("＋ 新建直属 Agent", "在项目根层新建直属 Agent", () => openAgentEditor({
          scope: rowScope,
          project,
          parentPath: null,
          onSaved: async () => { await reload(); },
        })));
      }

      for (const agent of projectRoots) list.appendChild(projectAgentRow(agent, reload));

      if (orphans.length > 0) {
        list.appendChild(el("div", "muted direct-agents-orphan-title", "上级失效的 Agent（上级定义不在，可在这里删除）"));
        for (const agent of orphans) list.appendChild(projectAgentRow(agent, reload));
      }

      if (projectRoots.length === 0 && orphans.length === 0) {
        list.appendChild(el("div", "muted", "（还没有直属 Agent）"));
      }
      return;
    }

    // level === "agent"：只列它的直属 Agent 一层。
    desc.textContent = "这里只列这个 Agent 的直属 Agent；更深一层在各自的配置弹窗里管理。";
    let tree = agentsCache?.[project];
    if (!Array.isArray(tree)) {
      try {
        const res = await fetch(`/api/agents?project=${encodeURIComponent(project)}`);
        tree = res.ok ? ((await res.json()).agents ?? []) : [];
      } catch {
        tree = [];
      }
    }
    const children = tree
      .filter((agent) => agent.parentPath === parentPath)
      .sort(byName);

    if (!readOnly) {
      list.appendChild(addButton("＋ 新建直属 Agent", "在这个 Agent 下面新建直属 Agent", () => openAgentEditor({
        scope: rowScope,
        project,
        parentPath,
        onSaved: async () => { await reload(); },
      })));
    }

    for (const agent of children) list.appendChild(projectAgentRow(agent, reload));

    if (children.length === 0) {
      list.appendChild(el("div", "muted", "这个 Agent 现在没有直属 Agent，因此不会装配 subagent 派发工具。"));
    }
  };

  await reload();
  return { reload };
}

/** 直属 Agent 列表的一行：图标 + 名称 + 来源标签 + 摘要 + 操作。 */
function directAgentRow({ agent, tag, meta, readOnly, onEdit, onDelete, checkbox = null }) {
  const row = el("div", "direct-agent-row");
  if (checkbox) {
    const label = el("label", "direct-agent-enable");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = checkbox.checked;
    box.onchange = () => checkbox.onChange(box.checked);
    label.appendChild(box);
    label.appendChild(el("span", "", "启用"));
    row.appendChild(label);
  }
  row.appendChild(el("span", "direct-agent-icon", agent.icon || DEFAULT_ICONS.agent));
  const info = el("div", "direct-agent-info");
  info.appendChild(el("div", "direct-agent-name", agent.name));
  const parts = Array.isArray(meta) ? meta.filter(Boolean) : (meta ? [meta] : []);
  if (parts.length) info.appendChild(el("div", "direct-agent-meta", parts.join(" · ")));
  row.appendChild(info);
  row.appendChild(el("span", "direct-agent-tag", tag));
  if (onEdit) {
    const edit = el("button", "btn-secondary direct-agent-btn", "编辑");
    edit.type = "button";
    edit.onclick = onEdit;
    row.appendChild(edit);
  }
  if (onDelete) {
    const remove = el("button", "btn-secondary direct-agent-btn drawer-danger", "删除");
    remove.type = "button";
    remove.disabled = Boolean(agent.locked);
    remove.title = agent.locked ? "已锁定（locked=true），不可删除" : "删除这个直属 Agent（会连带它的后代）";
    remove.onclick = onDelete;
    row.appendChild(remove);
  }
  if (readOnly && !checkbox && !onEdit && !onDelete) {
    row.appendChild(el("span", "direct-agent-meta", "只读"));
  }
  return row;
}

/** 启用了 skill 就必须有 read：返回联动函数，供 tools / skills 两个分组共用。 */
function skillReadLinkage(selectedSkills, selectedTools) {
  const forced = () => selectedSkills.size > 0;
  return {
    toolDisabled: (choice) => choice.required === true || (choice.value === "read" && forced()),
    toolChecked: (choice) => choice.required === true || (choice.value === "read" && forced()) || selectedTools.has(choice.value),
    sync: () => { if (forced()) selectedTools.add("read"); },
  };
}

/**
 * Agent 编辑器：两栏弹窗（左侧模块导航 + 右侧内容），骨架复用系统设置。
 * 模块：基本信息 / 工具 / Skills / MCP / 报告组 / 提示词。
 * 提示词单独占一个模块并铺满右侧，编辑长提示词时不用在小弹窗里挤。
 * 票 #158：scope=meta（元项目 Agent）与业务项目走同一编辑器，后端固定落元项目。
 */
async function openAgentEditor({ scope, project = null, existing = null, parentPath = null, onSaved = null }) {
  if (existing?.locked) {
    alert("该 Agent 已锁定（locked=true），不可编辑。可通过 tools:[] 软停用。");
    return;
  }
  const isNew = !existing;
  const isMeta = scope === "meta";
  // 元项目 Agent 的定义不依赖调用方传项目名：统一落到当前元项目。
  if (isMeta && !project) project = state?.metaProject ?? null;
  const isProject = scope === "project" || isMeta;
  const kind = isMeta ? "元项目 Agent" : "项目 Agent";
  // 票 #130 AC-2：MCP 配置只在本流程顶部取一次，启用判定与 MCP 模块共用同一份结果。
  const mcpServers = await fetchMcpConfig();

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.placeholder = "Agent 名（支持中文、字母、数字、-、_）";
  nameInput.value = existing?.name ?? "";
  const modelSelect = document.createElement("select");
  populateAgentModelSelect(modelSelect, existing?.model ?? "");

  // 会话模式声明（票 #284 AC-8）：五选一下拉；未指定 = 空串 → 保存时落 null。
  const sessionModeSelect = document.createElement("select");
  for (const option of SESSION_MODE_OPTIONS) {
    const opt = document.createElement("option");
    opt.value = option.value;
    opt.textContent = option.label;
    sessionModeSelect.appendChild(opt);
  }
  sessionModeSelect.value = existing?.sessionMode ?? "";

  // 上级：只读展示（票 #35）。
  // 本期不支持在界面里移动 Agent —— 上级由入口决定，保存时不改变上级。
  // 新建时上级 = 入口所在上级；编辑时上级 = 该 Agent 现有的上级。
  const currentParent = isProject ? (existing ? (existing.parentPath ?? "") : (parentPath ?? "")) : "";
  // 上级定义失效（定义文件被移走）：不允许保存，避免把异常状态静默固化。
  const parentMissing = Boolean(existing?.parentMissing);


  // 显式模型：已有 agent 按文件显示（缺 tools = 零工具）；新建默认给 4 个内置工具。
  // 派发工具由后端按「有无直属 Agent」自动装配（票 #8），所以这里角色固定传 agent。
  const editorRole = "agent";
  const toolCatalogData = await fetchToolCatalog(editorRole, project, existing?.path ?? null);
  const selectedTools = new Set(existing ? (existing.tools ?? []) : ["read", "write", "edit", "bash"]);
  // fetchMcpConfig() 返回「服务器名 → 配置」对象（票 #130），这里按对象枚举而不是当数组 filter。
  const enabledMcpNames = new Set(Object.entries(mcpServers).filter(([, config]) => config.enabled !== false).map(([name]) => name));
  const selectedMcps = new Set((existing?.mcps ?? []).filter((name) => enabledMcpNames.has(name)));
  const skillLibrary = (await fetchSkillLibrary(project)).skills ?? [];
  const selectedSkills = new Set(existing?.skills ?? []);
  const linkage = skillReadLinkage(selectedSkills, selectedTools);
  linkage.sync(); // 已有 skill 引用时，把 read 补进将要提交的工具集，与界面展示保持一致
  // 报告组绑定：勾选后 agent 才拿到 report_* 工具（对应 frontmatter 的 reports）。
  const selectedReports = new Set(existing?.reports ?? []);

  const promptEditor = createPromptEditor({
    value: existing?.instructions || `你是一个专注、可靠的${kind}。请根据收到的任务完成工作，并返回简洁、准确的结果。`,
  });
  const instructions = promptEditor.textarea;

  // toolsGroup / mcpPicker 由各模块的 render 回调填充；Skills 模块依赖 toolsGroup.refresh()，
  // 因此模块顺序必须保持 工具 → Skills。
  let toolsGroup = null;
  let mcpPicker = null;
  let compactionForm = null;
  const sections = [
    {
      id: "basic",
      label: "⚙ 基本信息",
      render(container) {
        container.appendChild(formRow("名称", nameInput));
        if (isProject) {
          // 上级只读：新建时由入口决定，编辑时沿用现有上级；本期界面不提供移动。
          const parentWrap = el("div", "agent-parent-wrap");
          parentWrap.appendChild(el("div", "fixed-field", currentParent || "项目助理（根层）"));
          if (parentMissing) {
            parentWrap.appendChild(el("div", "muted agent-parent-hint", "⚠ 上级定义已失效（上级定义不在了）。请先恢复上级定义后再保存。"));
          } else {
            parentWrap.appendChild(el("div", "muted", "上级由创建入口决定；本期不支持在界面里移动 Agent。"));
          }
          container.appendChild(formRow("上级", parentWrap));
        }
        container.appendChild(formRow("存放位置", el(
          "div",
          "fixed-field",
          `${isMeta ? "元项目" : "项目"}专属（${project}${currentParent ? `，上级 ${currentParent}` : "，直属助理"}）`,
        )));
        container.appendChild(formRow("模型", modelSelect));
        container.appendChild(el("div", "muted", "只支持 provider/modelId 精确指定；不指定则跟随全局默认模型。"));
        // 票 #284（AC-8）：会话模式声明——派发给这个 Agent 时该用新会话还是旧会话。
        container.appendChild(formRow("会话模式", sessionModeSelect));
        container.appendChild(el("div", "muted", "派发时必须显式声明 session；强制声明（带 !）与调用冲突会报错，倾向声明冲突放行。"));
        // 票 #114 AC-1：自动压缩开关 + 三个百分比（默认 90/80/30）。
        compactionForm = appendCompactionSection(container, { compaction: existing?.compaction });
      },
    },
    {
      id: "tools",
      label: "🧰 工具",
      render(container) {
        toolsGroup = appendToolGroups(container, { catalog: toolCatalogData, selected: selectedTools });
      },
    },
    {
      id: "skills",
      label: "📚 Skills",
      render(container) {
        appendAgentCheckboxGroup(container, {
          title: "Skills",
          description: "从全局技能库启用；勾选后自动附带 read（Skill 正文由模型读取）。未勾选则不注入任何 skill。",
          choices: skillChoicesFor(skillLibrary, existing?.skills ?? []),
          selectedValues: selectedSkills,
          onChange: () => { linkage.sync(); toolsGroup.refresh(); },
        });
      },
    },
    {
      id: "mcp",
      label: "🔌 MCP",
      render(container) {
        mcpPicker = appendMcpPicker(container, {
          catalog: toolCatalogData.mcp ?? [],
          status: toolCatalogData.mcpStatus ?? [],
          selectedServers: selectedMcps,
          selectedTools: new Set(existing?.mcpTools ?? []),
          isEnabled: (name) => enabledMcpNames.has(name),
        });
      },
    },
  ];
  if (isProject) {
    // 直属 Agent 模块：只列这个 Agent 的直属 Agent 一层（票 #35）。
    // 新建中的 Agent 还没有路径，落盘后再在这里管理下一层。
    if (existing?.path) {
      sections.push({
        id: "direct",
        label: "👥 直属 Agent",
        async render(container) {
          await appendDirectAgentsSection(container, {
            project,
            level: "agent",
            parentPath: existing.path,
          });
        },
      });
    }
    sections.push({
      id: "reports",
      label: "📄 报告组",
      render(container) {
        // 报告组列表要拉接口，render 不阻塞：内容稍后自己补进容器。
        appendReportBindingGroup(container, { project, selectedValues: selectedReports });
      },
    });
  }
  sections.push({
    id: "prompt",
    label: "💬 提示词",
    render(container) {
      container.classList.add("agent-prompt-tab");
      container.appendChild(el("div", "muted agent-editor-section-desc", "角色提示词（instructions）会写进 Agent 定义文件，作为该角色的系统提示。"));
      container.appendChild(promptEditor.wrapper);
      container.appendChild(promptEditor.count);
    },
  });

  const shell = openSectionedModal({
    title: isNew ? `新建${kind}` : `编辑${kind} · ${existing.name}`,
    sections,
  });
  const { foot, close } = shell;

  const status = el("div", "form-status");
  const cancel = el("button", "btn-secondary", "取消");
  cancel.type = "button";
  cancel.onclick = close;
  const save = el("button", "btn-primary", "保存");
  save.type = "button";
  if (parentMissing) {
    // 上级定义失效：保存会把异常状态固化，界面直接禁用并说明原因。
    save.disabled = true;
    save.title = "上级定义已失效：请先恢复上级定义";
  }
  // 删除入口只保留在上级的「直属 Agent」列表里（谁管谁，删除也由上级发起）。
  foot.appendChild(status);
  foot.appendChild(cancel);
  foot.appendChild(save);
  nameInput.focus();
  save.onclick = async () => {
    const name = nameInput.value.trim();
    const prompt = instructions.value.trim();
    if (!name) {
      status.className = "form-status err";
      status.textContent = "❌ 需要名称";
      return;
    }
    if (!prompt) {
      status.className = "form-status err";
      status.textContent = "❌ 提示词不能为空";
      return;
    }
    save.disabled = true;
    // 票 #114 AC-1：自动压缩开关 + 三个百分比随表单一起提交（走 /api/agents）。
    const compactionPicked = compactionForm ? compactionForm.collect() : { compaction: undefined };
    if (compactionPicked.error) {
      save.disabled = false;
      status.className = "form-status err";
      status.textContent = `❌ ${compactionPicked.error}`;
      return;
    }
    // 身份是路径：上级为空 → 根层（助理的直属 Agent）；否则落到上级对应的子目录。
    // 上级只读（currentParent），保存不会改变上级。
    const agentPath = currentParent ? `${currentParent}/${name}` : name;
    const response = await fetch("/api/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project,
        name,
        oldName: existing?.name,
        oldPath: existing?.path ?? null,
        path: agentPath,
        scope,
        model: modelSelect.value || null,
        tools: [...selectedTools],
        ...(() => { const picked = mcpPicker.collect(); return { mcps: picked.mcps, mcpTools: picked.mcpTools }; })(),
        skills: [...selectedSkills],
        reports: [...selectedReports],
        // 票 #284（AC-8）：未指定 = null（保存路径清空该声明）。
        sessionMode: sessionModeSelect.value || null,
        compaction: compactionPicked.compaction,
        instructions: prompt,
      }),
    });
    save.disabled = false;
    if (!response.ok) {
      status.className = "form-status err";
      status.textContent = `❌ ${(await response.json()).error || "保存失败"}`;
      return;
    }
    close();
    await refresh();
    if (onSaved) await onSaved();
  };
}

// ── Skills Tab ──
// 技能库全局共享（文件只有一份）；角色在各自的配置页里勾选启用哪几个。
const SKILL_SOURCE_LABEL = { builtin: "内置", user: "用户", project: "项目" };

async function renderDrawerSkills(panel) {
  panel.innerHTML = `<div class="drawer-loading">加载中…</div>`;
  const render = async () => {
    const data = await fetchSkillLibrary();
    const skills = data.skills ?? [];
    panel.innerHTML = "";
    const head = el("div", "drawer-section-head");
    head.appendChild(el("h3", "", "📚 Skills"));
    head.appendChild(el("div", "muted", `${skills.length} 个（启停是全局开关）`));
    panel.appendChild(head);
    const bar = el("div", "drawer-row-actions");
    const upload = el("button", "btn-primary", "＋ 上传 Skill");
    upload.type = "button";
    upload.onclick = () => openSkillUpload(() => render());
    bar.appendChild(upload);
    panel.appendChild(bar);
    panel.appendChild(el("div", "muted drawer-hint", "启用哪个 Skill 由各 Agent / 助理在自己的配置页里决定；这里的开关是整个库的全局闸门，关掉后任何角色都无法使用。"));
    if (data.dirs) {
      panel.appendChild(el("div", "muted drawer-hint", `用户库：${data.dirs.user}`));
    }
    if (skills.length === 0) {
      panel.appendChild(el("div", "drawer-empty muted", "技能库为空，点上方按钮上传 SKILL.md"));
      return;
    }
    for (const s of skills) {
      const row = el("div", "drawer-row");
      const left = el("div", "drawer-row-main");
      const title = el("div", "drawer-row-title");
      title.appendChild(el("span", "", s.name));
      const tag = el("span", `tree-tag drawer-tag-${s.source}`);
      tag.textContent = SKILL_SOURCE_LABEL[s.source] ?? s.source;
      title.appendChild(tag);
      if (!s.enabled) title.appendChild(el("span", "tree-tag drawer-danger", "已停用"));
      left.appendChild(title);
      const desc = el("div", "muted drawer-row-desc");
      desc.textContent = s.error ? `⚠ ${s.error}` : (s.description || "（无描述）");
      if (s.error) desc.classList.add("drawer-danger");
      left.appendChild(desc);
      const meta = el("div", "muted drawer-row-desc");
      const parts = [];
      if (s.bytes) parts.push(`${(s.bytes / 1024).toFixed(1)}KB`);
      if (s.updatedAt) parts.push(`更新于 ${s.updatedAt.slice(0, 10)}`);
      if (s.usedBy?.length) parts.push(`被 ${s.usedBy.map((item) => item.name).join("、")} 使用`);
      else parts.push("暂无角色使用");
      meta.textContent = parts.join(" · ");
      left.appendChild(meta);
      row.appendChild(left);

      const actions = el("div", "drawer-row-actions");
      const toggle = document.createElement("input");
      toggle.type = "checkbox";
      toggle.title = "全局启用/停用";
      toggle.checked = s.enabled;
      toggle.onchange = async () => {
        const response = await fetch("/api/skills/toggle", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: s.name, enabled: toggle.checked }),
        });
        if (!response.ok) alert((await response.json()).error || "操作失败");
        await render();
      };
      actions.appendChild(toggle);
      if (s.source === "user") {
        const remove = el("button", "btn-danger mcp-test-button", "删除");
        remove.type = "button";
        remove.onclick = async () => {
          const used = s.usedBy?.length ? `\n\n以下角色还在引用它：\n${s.usedBy.map((item) => `· ${item.name}`).join("\n")}` : "";
          if (!confirm(`确认从技能库删除 “${s.name}”？${used}`)) return;
          const response = await fetch("/api/skills/delete", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: s.name }),
          });
          if (!response.ok) alert((await response.json()).error || "删除失败");
          await render();
        };
        actions.appendChild(remove);
      }
      row.appendChild(actions);
      panel.appendChild(row);
    }
  };
  await render();
}

/** 上传 SKILL.md（可选附带整目录的 scripts / references）。 */
function openSkillUpload(onDone) {
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal agent-editor-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.appendChild(el("h3", "", "上传 Skill"));

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.placeholder = "pdf-tools（小写字母、数字、连字符）";
  modal.appendChild(formRow("名称", nameInput));

  const picker = document.createElement("input");
  picker.type = "file";
  picker.accept = ".md";
  modal.appendChild(formRow("选择文件", picker));

  modal.appendChild(el("div", "form-label", "SKILL.md 内容（含 frontmatter）"));
  const content = document.createElement("textarea");
  content.className = "cfg-textarea";
  content.rows = 12;
  content.placeholder = "---\nname: pdf-tools\ndescription: 从 PDF 提取文本与表格。读取、转换或检查 PDF 时使用。\n---\n\n# PDF tools\n……";
  modal.appendChild(content);

  const dirPicker = document.createElement("input");
  dirPicker.type = "file";
  dirPicker.multiple = true;
  dirPicker.setAttribute("webkitdirectory", "");
  modal.appendChild(formRow("附带目录", dirPicker));
  const dirHint = el("div", "muted drawer-row-desc", "可选：选中 skill 目录整个上传 scripts/、references/ 等附属文件（仅支持文本文件；SKILL.md 以左侧内容为准）。");
  modal.appendChild(dirHint);

  const overwriteRow = el("label", "agent-option");
  const overwrite = document.createElement("input");
  overwrite.type = "checkbox";
  overwriteRow.appendChild(overwrite);
  overwriteRow.appendChild(el("span", "agent-option-text", "同名用户 Skill 已存在时覆盖"));
  modal.appendChild(overwriteRow);

  const status = el("div", "form-status", "");
  modal.appendChild(status);
  const actions = el("div", "form-actions");
  const cancel = el("button", "btn-secondary", "取消");
  cancel.type = "button";
  const submit = el("button", "btn-primary", "上传");
  submit.type = "button";
  actions.appendChild(cancel);
  actions.appendChild(submit);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  cancel.onclick = close;
  overlay.onclick = (event) => { if (event.target === overlay) close(); };

  // 选了 SKILL.md 就填进 textarea；frontmatter 的 name 自动回填到名称框。
  picker.onchange = async () => {
    const file = picker.files?.[0];
    if (!file) return;
    content.value = await file.text();
    autoFillName();
  };
  const autoFillName = () => {
    if (nameInput.value.trim()) return;
    const declared = content.value.match(/^---\r?\n[\s\S]*?^name:\s*([^\n]+)/m);
    if (declared) nameInput.value = declared[1].trim();
  };
  content.onblur = autoFillName;

  let attached = [];
  dirPicker.onchange = async () => {
    const files = [...(dirPicker.files ?? [])];
    attached = [];
    let skippedSkillMd = 0;
    for (const file of files) {
      // webkitRelativePath 形如 pdf-tools/scripts/a.sh → 去掉顶层目录名
      const relative = (file.webkitRelativePath || file.name).split("/").slice(1).join("/") || file.name;
      const base = relative.split("/").pop();
      if (base === "SKILL.md") {
        // 目录里可能包含多个 skill；第一个充当正文，其余忽略（避免把别人的 SKILL.md 当附属文件上传）。
        if (!content.value.trim()) content.value = await file.text();
        else skippedSkillMd += 1;
        autoFillName();
        continue;
      }
      attached.push({ path: relative, content: await file.text() });
    }
    const notes = [];
    if (attached.length) notes.push(`将一并上传 ${attached.length} 个附属文件：${attached.map((file) => file.path).join("、")}`);
    if (skippedSkillMd) notes.push(`忽略 ${skippedSkillMd} 个额外的 SKILL.md`);
    dirHint.textContent = notes.length ? notes.join("；") : "未选择附属文件。";
  };

  submit.onclick = async () => {
    status.className = "form-status";
    status.textContent = "上传中…";
    submit.disabled = true;
    const response = await fetch("/api/skills/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: nameInput.value.trim() || undefined,
        content: content.value,
        files: attached,
        overwrite: overwrite.checked,
      }),
    });
    submit.disabled = false;
    if (!response.ok) {
      status.className = "form-status err";
      status.textContent = `❌ ${(await response.json()).error || "上传失败"}`;
      return;
    }
    close();
    if (onDone) await onDone();
  };
}


/** 取 MCP 配置（服务器名 → 配置）：GET /api/mcp，失败按「没有配置」兜底。
 *  票 #130 AC-2：编辑器流程里只调用一次，别处复用它的返回值，不再各自 fetch。 */
async function fetchMcpConfig() {
  try {
    const response = await fetch("/api/mcp");
    if (!response.ok) return {};
    const data = await response.json();
    return data.mcpServers ?? {};
  } catch {
    return {};
  }
}

/** 面板要的两份数据：MCP 配置 + 连接状态。
 *  票 #130 AC-1：两个请求不互相依赖，用 Promise.all 一次并行发出，拿到结果再去渲染
 *  （原来先 await /api/mcp 再发 /api/mcp/status，白白串行等两次往返）。 */
async function fetchMcpPanelData() {
  const [cfg, status] = await Promise.all([
    fetch("/api/mcp").then((response) => response.json()),
    fetch("/api/mcp/status").then((response) => response.json()),
  ]);
  return { servers: Object.entries(cfg.mcpServers ?? {}), statusCatalog: status.servers ?? [] };
}

// ── MCP Tab ──
async function renderDrawerMcp(panel) {
  panel.innerHTML = `<div class="drawer-loading">加载中…</div>`;
  const render = async () => {
    const { servers, statusCatalog } = await fetchMcpPanelData();
    // 连接状态：没连上的 server 在列表里直接标出来（之前只写日志，界面上看不到）。
    const statusByServer = new Map(statusCatalog.map((entry) => [entry.server, entry]));
    panel.innerHTML = "";
    const head = el("div", "drawer-section-head");
    head.appendChild(el("h3", "", "🔌 MCP Servers"));
    const addBtn = el("button", "btn-secondary", "＋ 新增");
    addBtn.onclick = () => openMcpForm(null, render);
    head.appendChild(addBtn);
    const retryBtn = el("button", "btn-secondary", "↻ 重连失败项");
    retryBtn.title = "重新连接未连上的 MCP 服务（后台每分钟也会自动重试一次）";
    retryBtn.onclick = async () => {
      retryBtn.disabled = true;
      retryBtn.textContent = "重连中…";
      try {
        const res = await fetch("/api/mcp/retry", { method: "POST" });
        const data = await res.json();
        if (!data.ok) {
          alert(`重连失败：${data.error || "未知错误"}`);
        } else if (data.recovered?.length) {
          alert(`已重连：${data.recovered.join("、")}`);
        } else {
          alert("没有可重连的服务（失败的服务仍未恢复，请看下方错误原因）");
        }
      } catch (error) {
        alert(`重连失败：${error.message}`);
      }
      retryBtn.disabled = false;
      retryBtn.textContent = "↻ 重连失败项";
      await render();
    };
    head.appendChild(retryBtn);
    panel.appendChild(head);
    if (servers.length === 0) {
      panel.appendChild(el("div", "muted drawer-empty", "（还没有配置 MCP server）"));
      return;
    }
    for (const [name, config] of servers) {
      const row = el("div", "drawer-row");
      const left = el("div", "drawer-row-main");
      const title = el("div", "drawer-row-title");
      const type = config.url ? "http" : (config.command ? "stdio" : "?");
      title.textContent = `${name}  ·  ${type}${config.enabled === false ? " · 已禁用" : ""}`;
      left.appendChild(title);
      const desc = el("div", "muted drawer-row-desc");
      desc.textContent = config.description || (type === "stdio" ? config.command : config.url) || "（无描述）";
      left.appendChild(desc);
      // 连接状态：已连接 / 未连接（带原因）/ 已停用
      const stateLine = el("div", "mcp-state-line");
      if (config.enabled === false) {
        stateLine.className = "mcp-state-line muted";
        stateLine.textContent = "⏸ 已停用";
      } else if (statusByServer.get(name)?.connected) {
        const info = statusByServer.get(name);
        stateLine.className = "mcp-state-line ok";
        stateLine.textContent = `✅ 已连接 · ${info.tools?.length ?? 0} 个工具`;
      } else {
        const info = statusByServer.get(name);
        stateLine.className = "mcp-state-line err";
        stateLine.textContent = `❌ 未连接：${info?.error || "原因未知"}`;
        stateLine.title = info?.error || "";
      }
      left.appendChild(stateLine);
      row.appendChild(left);
      const acts = el("div", "drawer-row-actions");
      const toggle = document.createElement("input");
      toggle.type = "checkbox";
      toggle.checked = config.enabled !== false;
      toggle.title = "启停";
      toggle.onchange = async () => {
        await fetch("/api/mcp", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, config: { ...config, enabled: toggle.checked } }),
        });
        settingsLoadedTabs.delete("mcp"); render();
      };
      acts.appendChild(toggle);
      const edit = el("button", "tree-settings", "✎");
      edit.title = "编辑";
      edit.onclick = () => openMcpForm({ name, config }, render);
      acts.appendChild(edit);
      const test = el("button", "btn-secondary mcp-test-button", "测试连接");
      test.type = "button";
      test.title = `测试 ${name} 并列出工具`;
      acts.appendChild(test);
      const del = el("button", "tree-settings drawer-danger", "🗑");
      del.title = "删除";
      del.onclick = async () => {
        if (!confirm(`确认删除 MCP server "${name}"？`)) return;
        await fetch("/api/mcp", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, delete: true }),
        });
        settingsLoadedTabs.delete("mcp"); render();
      };
      acts.appendChild(del);
      row.appendChild(acts);
      panel.appendChild(row);
      const testResult = el("div", "mcp-test-result hidden");
      panel.appendChild(testResult);
      test.onclick = async () => {
        test.disabled = true;
        test.textContent = "测试中…";
        testResult.className = "mcp-test-result testing";
        testResult.textContent = "正在连接 MCP 并获取工具列表…";
        try {
          const response = await fetch("/api/mcp/test", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name }),
          });
          const data = await response.json();
          testResult.innerHTML = "";
          if (!response.ok || !data.ok) {
            testResult.className = "mcp-test-result error";
            testResult.appendChild(el("div", "mcp-test-title", `❌ MCP 不可用：${data.error || "连接失败"}`));
            return;
          }
          testResult.className = "mcp-test-result success";
          testResult.appendChild(el("div", "mcp-test-title", `✅ MCP 可用 · ${data.tools.length} 个工具`));
          if (data.tools.length === 0) {
            testResult.appendChild(el("div", "muted", "该 MCP 没有声明可调用工具。"));
          } else {
            const list = el("div", "mcp-tool-list");
            for (const tool of data.tools) {
              const item = el("div", "mcp-tool-item");
              item.appendChild(el("code", "mcp-tool-name", tool.name));
              if (tool.description) item.appendChild(el("span", "mcp-tool-description", tool.description));
              list.appendChild(item);
            }
            testResult.appendChild(list);
          }
        } catch (error) {
          testResult.className = "mcp-test-result error";
          testResult.textContent = `❌ 测试失败：${error.message}`;
        } finally {
          test.disabled = false;
          test.textContent = "测试连接";
        }
      };
    }
  };
  await render();
}

function openMcpForm(existing, onSaved) {
  const isNew = !existing;
  const initName = existing?.name ?? "";
  const initCfg = existing?.config ?? { command: "", args: [], env: {}, enabled: true, exposure: "codemode" };
  const overlay = el("div", "drawer-submodal-backdrop");
  const form = el("div", "drawer-submodal");
  form.innerHTML = `
    <h3>${isNew ? "新增" : "编辑"} MCP server</h3>
    <div class="form-row"><label>name</label><input id="mcf-name" type="text" value="${initName}" ${isNew ? "" : "disabled"} placeholder="字母 / 数字 / _ / -"></div>
    <div class="form-row"><label>type</label>
      <select id="mcf-type">
        <option value="stdio" ${!initCfg.url ? "selected" : ""}>stdio</option>
        <option value="http" ${initCfg.url ? "selected" : ""}>http</option>
      </select>
    </div>
    <div id="mcf-stdio">
      <div class="form-row"><label>command</label><input id="mcf-cmd" type="text" value="${initCfg.command ?? ""}" placeholder="例如 npx -y @modelcontextprotocol/server-filesystem"></div>
      <div class="form-row form-row-stack"><label>args</label><textarea id="mcf-args" rows="2" placeholder="每行一个参数">${(initCfg.args ?? []).join("\n")}</textarea></div>
      <div class="form-row form-row-stack"><label>env (K=V 每行一组)</label><textarea id="mcf-env" rows="3" placeholder="API_KEY=xxx\nLOG_LEVEL=info">${Object.entries(initCfg.env ?? {}).map(([k,v]) => `${k}=${v}`).join("\n")}</textarea></div>
    </div>
    <div id="mcf-http" class="hidden">
      <div class="form-row"><label>url</label><input id="mcf-url" type="text" value="${initCfg.url ?? ""}" placeholder="https://..."></div>
      <div class="form-row form-row-stack"><label>headers (K=V 每行一组)</label><textarea id="mcf-headers" rows="3" placeholder="Authorization=Bearer xxx\nX-Custom=value">${Object.entries(initCfg.headers ?? {}).map(([k,v]) => `${k}=${v}`).join("\n")}</textarea></div>
    </div>
    <div class="form-row form-row-stack"><label>description</label><textarea id="mcf-desc" rows="2" placeholder="一句话说明这个 server 的作用">${initCfg.description ?? ""}</textarea></div>
    <div class="form-row"><label>exposure</label>
      <select id="mcf-exposure">
        <option value="codemode" ${initCfg.exposure === "codemode" || !initCfg.exposure ? "selected" : ""}>codemode</option>
        <option value="deferred" ${initCfg.exposure === "deferred" ? "selected" : ""}>deferred</option>
        <option value="direct" ${initCfg.exposure === "direct" ? "selected" : ""}>direct</option>
        <option value="hidden" ${initCfg.exposure === "hidden" ? "selected" : ""}>hidden</option>
      </select>
    </div>
    <div class="form-row"><label>timeout (秒)</label><input id="mcf-timeout" type="number" value="${initCfg.timeout ?? ""}" placeholder="默认 60"></div>
    <div class="form-row"><label>enabled</label><input id="mcf-enabled" type="checkbox" ${initCfg.enabled !== false ? "checked" : ""}></div>
    <div id="mcf-status" class="form-status"></div>
    <div class="form-actions">
      <button id="mcf-cancel" class="btn-secondary" type="button">取消</button>
      <button id="mcf-save" class="btn-primary" type="button">保存</button>
    </div>
  `;
  overlay.appendChild(form);
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  form.querySelector("#mcf-cancel").onclick = close;
  overlay.onclick = (ev) => { if (ev.target === overlay) close(); };
  const typeSel = form.querySelector("#mcf-type");
  const sync = () => {
    form.querySelector("#mcf-stdio").classList.toggle("hidden", typeSel.value !== "stdio");
    form.querySelector("#mcf-http").classList.toggle("hidden", typeSel.value !== "http");
  };
  typeSel.onchange = sync; sync();
  const parseKV = (s) => {
    const out = {};
    for (const line of (s ?? "").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const i = trimmed.indexOf("=");
      if (i > 0) out[trimmed.slice(0, i).trim()] = trimmed.slice(i + 1);
    }
    return out;
  };
  form.querySelector("#mcf-save").onclick = async () => {
    const status = form.querySelector("#mcf-status");
    status.className = "form-status"; status.textContent = "保存中…";
    const name = form.querySelector("#mcf-name").value.trim();
    const type = typeSel.value;
    const cfg = {
      enabled: form.querySelector("#mcf-enabled").checked,
      description: form.querySelector("#mcf-desc").value || undefined,
      exposure: form.querySelector("#mcf-exposure").value,
      timeout: Number(form.querySelector("#mcf-timeout").value) || undefined,
    };
    if (type === "stdio") {
      cfg.command = form.querySelector("#mcf-cmd").value.trim();
      const args = form.querySelector("#mcf-args").value
        .split("\n").map((s) => s.trim()).filter(Boolean);
      if (args.length) cfg.args = args;
      const env = parseKV(form.querySelector("#mcf-env").value);
      if (Object.keys(env).length) cfg.env = env;
    } else {
      cfg.url = form.querySelector("#mcf-url").value.trim();
      const headers = parseKV(form.querySelector("#mcf-headers").value);
      if (Object.keys(headers).length) cfg.headers = headers;
    }
    const r = await fetch("/api/mcp", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, config: cfg }),
    });
    const data = await r.json();
    if (!r.ok) { status.className = "form-status err"; status.textContent = `❌ ${data.error || "保存失败"}`; return; }
    close();
    settingsLoadedTabs.delete("mcp"); await onSaved();
  };
}

// ── 数据清理 Tab ──
function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 100 || index === 0 ? Math.round(size) : size.toFixed(1)} ${units[index]}`;
}

function cleanupStepLabel(step) {
  return (
    {
      "stopping-scheduler": "停止定时任务调度",
      "aborting-tasks": "中断运行中的任务",
      "closing-harness": "关闭后台 Harness",
      "cleaning-database": "清理并压缩数据库",
      "cleaning-destroyed-projects": "清理已删项目数据",
      "cleaning-orphan-conversations": "清理孤儿会话",
      "starting-harness": "重新启动 Harness",
    }[step] ?? step
  );
}

async function renderDrawerCleanup(panel, flash) {
  panel.innerHTML = `<div class="drawer-loading">加载中…</div>`;
  let status;
  try {
    status = await (await fetch("/api/cleanup/status")).json();
  } catch (error) {
    panel.innerHTML = `<div class="drawer-section">读取失败：${error.message}</div>`;
    return;
  }
  const { config, database, logs, maintenance } = status;
  panel.innerHTML = "";
  if (flash) panel.appendChild(el("div", "cleanup-flash", flash));

  // ① 占用概览
  const sec1 = el("div", "drawer-section");
  sec1.appendChild(el("h3", "", "📊 占用概览"));
  const table = el("table", "kv-table");
  const rows = [
    ["数据库文件", formatBytes(database.sqlite)],
    ["WAL / SHM", formatBytes(database.wal + database.shm)],
    ["数据库合计", formatBytes(database.total)],
    ["运行日志", `${formatBytes(logs.total)}（${logs.files} 个文件）`],
  ];
  for (const [k, v] of rows) {
    const tr = el("tr");
    tr.appendChild(el("td", "k", k));
    tr.appendChild(el("td", "v", v));
    table.appendChild(tr);
  }
  sec1.appendChild(table);
  sec1.appendChild(el("div", "muted", "运行中的数据主要在 WAL 里，服务正常关闭时会合并进主库；「清理并压缩」后才会真正缩小文件。"));
  const refresh = el("button", "btn-secondary", "刷新");
  refresh.onclick = () => renderDrawerCleanup(panel);
  sec1.appendChild(refresh);
  if (maintenance) {
    sec1.appendChild(el("div", "cleanup-busy", `维护进行中：${cleanupStepLabel(maintenance.step)}…`));
  }
  panel.appendChild(sec1);

  const save = async (patch, hint) => {
    const response = await fetch("/api/cleanup/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    const result = await response.json();
    if (!response.ok) {
      alert(`保存失败：${result.error || "未知错误"}`);
      return;
    }
    if (hint) hint(result.config);
  };

  // ② 日志文件清理
  const sec2 = el("div", "drawer-section");
  sec2.appendChild(el("h3", "", "🗂 日志文件清理"));
  const logDays = document.createElement("input");
  logDays.type = "number";
  logDays.min = "0";
  logDays.max = "365";
  logDays.value = String(config.logs.retentionDays);
  logDays.onchange = () => save({ logs: { retentionDays: Number(logDays.value) } });
  sec2.appendChild(formRow("默认保留天数", logDays));
  sec2.appendChild(el("div", "muted", "0 = 不自动删除。单个定时任务可在任务里单独设置保留天数，优先生效。"));

  const maxMb = document.createElement("input");
  maxMb.type = "number";
  maxMb.min = "1";
  maxMb.max = "1024";
  maxMb.value = String(Math.round(config.logs.maxRunBytes / 1024 / 1024));
  maxMb.onchange = () => save({ logs: { maxRunBytes: Number(maxMb.value) * 1024 * 1024 } });
  sec2.appendChild(formRow("单次输出上限", maxMb));
  sec2.appendChild(el("div", "muted", "单位 MB。命令输出超过该值后截断，避免单个任务撑爆磁盘。"));

  const autoPrune = document.createElement("input");
  autoPrune.type = "checkbox";
  autoPrune.checked = config.logs.autoPrune !== false;
  autoPrune.onchange = () => save({ logs: { autoPrune: autoPrune.checked } });
  const autoPruneWrap = el("label", "checkbox-item");
  autoPruneWrap.append(autoPrune, el("span", "", "按规则自动清理日志（每 6 小时检查一次，不中断服务）"));
  sec2.appendChild(autoPruneWrap);

  const pruneBtn = el("button", "btn-secondary", "立即清理日志");
  const logResult = el("div", "form-status");
  pruneBtn.onclick = async () => {
    pruneBtn.disabled = true;
    logResult.className = "form-status";
    logResult.textContent = "正在清理…";
    const response = await fetch("/api/cleanup/logs", { method: "POST" });
    const result = await response.json();
    pruneBtn.disabled = false;
    if (!response.ok) {
      logResult.className = "form-status err";
      logResult.textContent = `❌ ${result.error || "清理失败"}`;
      return;
    }
    await renderDrawerCleanup(
      panel,
      `✅ 日志清理完成：删除 ${result.result.removedFiles} 个文件，释放 ${formatBytes(result.result.freedBytes)}`,
    );
  };
  sec2.append(pruneBtn, logResult);
  panel.appendChild(sec2);

  // ③ 数据库清理
  const sec3 = el("div", "drawer-section");
  sec3.appendChild(el("h3", "", "🗄 数据库清理"));
  const dbDays = document.createElement("input");
  dbDays.type = "number";
  dbDays.min = "0";
  dbDays.max = "3650";
  dbDays.value = String(config.database.retentionDays);
  dbDays.onchange = () => save({ database: { retentionDays: Number(dbDays.value) } });
  sec3.appendChild(formRow("保留天数", dbDays));
  sec3.appendChild(el("div", "muted", "删除早于该天数的已结束任务，以及它们拥有的独立会话（日志里的一次运行一个会话）。0 = 不删除。"));

  const vacuum = document.createElement("input");
  vacuum.type = "checkbox";
  vacuum.checked = config.database.vacuum !== false;
  vacuum.onchange = () => save({ database: { vacuum: vacuum.checked } });
  const vacuumWrap = el("label", "checkbox-item");
  vacuumWrap.append(vacuum, el("span", "", "清理后压缩数据库（VACUUM，需要约等于库大小的临时磁盘空间）"));
  sec3.appendChild(vacuumWrap);

  const autoClean = document.createElement("input");
  autoClean.type = "checkbox";
  autoClean.checked = config.database.autoClean !== false;
  autoClean.onchange = () => save({ database: { autoClean: autoClean.checked } });
  const autoCleanWrap = el("label", "checkbox-item");
  autoCleanWrap.append(autoClean, el("span", "", "每天自动清理（仅在确认没有任务运行时执行）"));
  sec3.appendChild(autoCleanWrap);

  const autoAt = document.createElement("input");
  autoAt.type = "time";
  autoAt.value = config.database.autoCleanAt;
  autoAt.onchange = () => save({ database: { autoCleanAt: autoAt.value } });
  sec3.appendChild(formRow("自动清理时间", autoAt));

  const compactBtn = el("button", "btn-primary", "立即清理并压缩");
  const dbResult = el("div", "form-status");
  compactBtn.onclick = async () => {
    if (!confirm("执行期间会短暂停止后台任务（运行中的命令与模型生成会被中断），并在清理后自动恢复。继续？")) return;
    compactBtn.disabled = true;
    dbResult.className = "form-status";
    dbResult.textContent = "正在清理：停止调度 → 中断任务 → 关闭 Harness → 清理压缩 → 重启…";
    try {
      const response = await fetch("/api/cleanup/database", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ retentionDays: Number(dbDays.value), vacuum: vacuum.checked }),
      });
      const result = await response.json();
      if (!response.ok) {
        dbResult.className = "form-status err";
        dbResult.textContent = `❌ ${result.error || "清理失败"}`;
        return;
      }
      const r = result.result ?? {};
      await renderDrawerCleanup(
        panel,
        `✅ 数据库清理完成（${result.durationMs} ms）：删除任务 ${r.tasks ?? 0}、会话 ${r.conversations ?? 0}、` +
          `消息 ${r.entries ?? 0}、提交 ${r.submissions ?? 0}、文档 ${r.documents ?? 0}；` +
          `${formatBytes(r.sizeBefore)} → ${formatBytes(r.sizeAfter)}` +
          (r.error ? `（${r.error}）` : ""),
      );
    } catch (error) {
      dbResult.className = "form-status err";
      dbResult.textContent = `❌ ${error.message}`;
    } finally {
      compactBtn.disabled = false;
    }
  };
  sec3.append(compactBtn, dbResult);
  panel.appendChild(sec3);

  // ④ 孤儿会话清理（票 #42）：人工确认触发，删除走维护窗口；系统不做启动自动对账删库。
  const secOrphan = el("div", "drawer-section");
  secOrphan.appendChild(el("h3", "", "🧹 孤儿会话清理"));
  secOrphan.appendChild(el("div", "muted", "孤儿会话：会话元数据中的项目名指向已不存在项目的会话。勾选并二次确认后才会物理删除（不可恢复），删除期间服务短暂不可用、结束后自动恢复。系统不会在启动时自动对账删库。"));
  const orphanList = el("div", "orphan-list");
  orphanList.appendChild(el("div", "muted", "正在加载…"));
  secOrphan.appendChild(orphanList);
  const orphanBtn = el("button", "btn-danger", "清理选中的孤儿会话");
  orphanBtn.disabled = true;
  const orphanResult = el("div", "form-status");
  secOrphan.append(orphanBtn, orphanResult);
  panel.appendChild(secOrphan);

  const loadOrphans = async () => {
    let data;
    try {
      const response = await fetch("/api/cleanup/orphans");
      data = await response.json();
      if (!response.ok) throw new Error(data.error || "加载失败");
    } catch (error) {
      if (!orphanList.isConnected) return;
      orphanList.replaceChildren(el("div", "form-status err", `❌ ${error.message}`));
      return;
    }
    if (!orphanList.isConnected) return;
    const groups = data.orphans ?? [];
    if (groups.length === 0) {
      orphanList.replaceChildren(el("div", "muted", "没有孤儿会话。"));
      orphanBtn.disabled = true;
      return;
    }
    orphanBtn.disabled = false;
    orphanList.replaceChildren();
    const boxes = [];
    for (const group of groups) {
      const box = document.createElement("input");
      box.type = "checkbox";
      box.value = group.conversationIds.join(",");
      boxes.push(box);
      const row = el("label", "checkbox-item");
      row.append(box, el("span", "", `${group.project}：${group.conversations} 个会话 · ${group.entries} 条历史 · ${formatBytes(group.bytes)}`));
      orphanList.appendChild(row);
    }
    orphanBtn.onclick = async () => {
      const selected = boxes.filter((box) => box.checked).flatMap((box) => box.value.split(",").map(Number));
      orphanResult.className = "form-status";
      if (selected.length === 0) {
        orphanResult.textContent = "请先勾选至少一个孤儿会话。";
        return;
      }
      // 二次确认（AC-2）：未确认不删除任何数据。
      if (!confirm(`将物理删除 ${selected.length} 个孤儿会话（不可恢复、无回收站）。删除走维护窗口，期间服务短暂不可用。继续？`)) return;
      orphanBtn.disabled = true;
      orphanResult.textContent = "正在清理：停调度 → 中止任务 → 离线删除 → 重启…";
      try {
        const response = await fetch("/api/cleanup/orphans", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversationIds: selected }),
        });
        const result = await response.json();
        if (!response.ok) {
          orphanResult.className = "form-status err";
          const rejected = (result.rejected ?? []).map((item) => `会话 #${item.conversationId}（${item.reason}）`).join("、");
          orphanResult.textContent = `❌ ${result.error || "清理失败"}${rejected ? `；已拒绝：${rejected}` : ""}`;
          orphanBtn.disabled = false;
          return;
        }
        const r = result.result ?? {};
        await renderDrawerCleanup(
          panel,
          `✅ 孤儿会话清理完成（${result.durationMs} ms）：删除会话 ${r.conversations ?? 0}、历史条目 ${r.entries ?? 0}、文档 ${r.documents ?? 0}、任务 ${r.tasks ?? 0}` +
            ((result.rejected ?? []).length ? `；已拒绝 ${(result.rejected).length} 个（仍有未结束任务）` : ""),
        );
      } catch (error) {
        orphanResult.className = "form-status err";
        orphanResult.textContent = `❌ ${error.message}`;
        orphanBtn.disabled = false;
      }
    };
  };
  loadOrphans().catch((error) => {
    orphanList.replaceChildren(el("div", "form-status err", `❌ ${error.message}`));
  });

  // ⑤ 运行记录保留
  const sec4 = el("div", "drawer-section");
  sec4.appendChild(el("h3", "", "📜 运行记录"));
  const maxRuns = document.createElement("input");
  maxRuns.type = "number";
  maxRuns.min = "20";
  maxRuns.max = "5000";
  maxRuns.value = String(config.runs.maxEntries);
  maxRuns.onchange = () => save({ runs: { maxEntries: Number(maxRuns.value) } });
  sec4.appendChild(formRow("运行记录条数", maxRuns));
  sec4.appendChild(el("div", "muted", "每个定时任务在 schedules.json 里保留的最近运行记录数量。"));
  panel.appendChild(sec4);

  // ⑥ 上次执行
  const sec5 = el("div", "drawer-section");
  sec5.appendChild(el("h3", "", "🕒 上次执行"));
  const lastLogs = config.lastRuns?.logs;
  const lastDb = config.lastRuns?.database;
  sec5.appendChild(
    el(
      "div",
      "muted",
      lastLogs
        ? `日志：${formatDateTime(lastLogs.at)} 删除 ${lastLogs.removedFiles} 个文件，释放 ${formatBytes(lastLogs.freedBytes)}`
        : "日志：尚未执行",
    ),
  );
  sec5.appendChild(
    el(
      "div",
      "muted",
      lastDb
        ? `数据库：${formatDateTime(lastDb.at)} 删除任务 ${lastDb.tasks ?? 0} / 会话 ${lastDb.conversations ?? 0}，${formatBytes(lastDb.sizeBefore)} → ${formatBytes(lastDb.sizeAfter)}${lastDb.error ? `（${lastDb.error}）` : ""}`
        : "数据库：尚未执行",
    ),
  );
  panel.appendChild(sec5);
}

// ── 系统 Tab ──
async function renderDrawerSystem(panel) {
  const sys = await (await fetch("/api/system")).json();
  const prefs = await (await fetch("/api/prefs")).json();
  panel.innerHTML = "";
  // 容器信息
  const sec1 = el("div", "drawer-section");
  sec1.appendChild(el("h3", "", "📦 容器"));
  const info = el("table", "kv-table");
  for (const [k, v] of Object.entries(sys.container)) {
    const tr = el("tr");
    tr.appendChild(el("td", "k", k));
    tr.appendChild(el("td", "v", String(v)));
    info.appendChild(tr);
  }
  sec1.appendChild(info);
  panel.appendChild(sec1);
  // 路径
  const sec2 = el("div", "drawer-section");
  sec2.appendChild(el("h3", "", "📁 路径"));
  const paths = el("table", "kv-table");
  for (const [k, v] of Object.entries(sys.paths)) {
    const tr = el("tr");
    tr.appendChild(el("td", "k", k));
    tr.appendChild(el("td", "v", v));
    paths.appendChild(tr);
  }
  sec2.appendChild(paths);
  panel.appendChild(sec2);
  // 凭据总览
  const sec3 = el("div", "drawer-section");
  sec3.appendChild(el("h3", "", "🔐 凭据总览"));
  for (const p of sys.providers) {
    const row = el("div", "kv-row");
    row.appendChild(el("span", "", `${p.label} (${p.id})`));
    const tag = el("span", p.configured ? "tag tag-ok" : "tag tag-warn");
    tag.textContent = p.configured ? "已配置" : "未配置";
    row.appendChild(tag);
    sec3.appendChild(row);
  }
  panel.appendChild(sec3);
  // 偏好
  const sec4 = el("div", "drawer-section");
  sec4.appendChild(el("h3", "", "🎨 偏好"));
  const densityRow = el("div", "form-row");
  densityRow.appendChild(el("label", "", "密度"));
  const densitySel = document.createElement("select");
  for (const v of ["comfortable", "compact"]) {
    const o = document.createElement("option");
    o.value = v; o.textContent = v === "comfortable" ? "舒适" : "紧凑";
    if (v === prefs.density) o.selected = true;
    densitySel.appendChild(o);
  }
  densitySel.onchange = async () => {
    await fetch("/api/prefs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ density: densitySel.value }) });
    document.body.classList.toggle("density-compact", densitySel.value === "compact");
  };
  densityRow.appendChild(densitySel);
  sec4.appendChild(densityRow);
  const themeRow = el("div", "form-row");
  themeRow.appendChild(el("label", "", "主题"));
  const themeSel = document.createElement("select");
  for (const v of ["dark", "light"]) {
    const o = document.createElement("option");
    o.value = v; o.textContent = v === "dark" ? "深色" : "浅色";
    if (v === prefs.theme) o.selected = true;
    themeSel.appendChild(o);
  }
  themeSel.onchange = async () => {
    await fetch("/api/prefs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ theme: themeSel.value }) });
    document.body.classList.toggle("theme-light", themeSel.value === "light");
  };
  themeRow.appendChild(themeSel);
  sec4.appendChild(themeRow);

  // agent 回复后的提醒
  const notifyRow = el("div", "form-row");
  notifyRow.appendChild(el("label", "", "完成提醒"));
  const notifySel = document.createElement("select");
  for (const [v, text] of [["off", "关闭"], ["hidden", "页面在后台时"], ["always", "总是"]]) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = text;
    if (v === (prefs.browserNotify ?? "hidden")) o.selected = true;
    notifySel.appendChild(o);
  }
  notifySel.onchange = async () => {
    if (notifySel.value === "off") {
      appPrefs = { ...appPrefs, browserNotify: "off" };
      await savePrefsPatch({ browserNotify: "off" });
      notifyHint.textContent = "已关闭。";
      notifyHint.className = "muted";
      return;
    }
    // 打开开关就是用户手势，正好用来申请权限
    const result = await requestNotifyPermission();
    if (!result.ok) {
      notifySel.value = "off";
      appPrefs = { ...appPrefs, browserNotify: "off" };
      await savePrefsPatch({ browserNotify: "off" });
      notifyHint.textContent = `⚠️ 无法开启：${result.reason}`;
      notifyHint.className = "muted warn";
      return;
    }
    appPrefs = { ...appPrefs, browserNotify: notifySel.value };
    await savePrefsPatch({ browserNotify: notifySel.value });
    notifyHint.textContent = notifySel.value === "hidden"
      ? "页面切到后台时提醒（系统通知不可用的环境，靠标签页标题上的未读计数）。"
      : "每次跑完都提醒（系统通知不可用的环境，靠标签页标题上的未读计数）。";
    notifyHint.className = "muted";
  };
  notifyRow.appendChild(notifySel);
  sec4.appendChild(notifyRow);

  const notifyHint = el("div", "muted",
    typeof Notification === "undefined" || !window.isSecureContext
      ? "当前环境不支持系统通知（需要 HTTPS 或 localhost），会用标签页标题的未读计数提醒。"
      : "Agent 回复完成后弹系统通知；系统通知不可用时用标签页标题的未读计数。");
  if (typeof Notification !== "undefined" && Notification.permission === "denied") {
    notifyHint.textContent = "浏览器已拒绝本站通知权限，需要到站点设置里手动允许后才能开启。";
  }
  sec4.appendChild(notifyHint);

  // 大图处理：边长阈值 + 重叠率。比例正常（宽高比 ≤ 1.85）的图直接缩放到边长阈值；
  // 长条图（> 1.85）先切成正方形块再缩放。
  const tileEdgeRow = el("div", "form-row");
  tileEdgeRow.appendChild(el("label", "", "图片边长"));
  const tileEdgeInput = document.createElement("input");
  tileEdgeInput.type = "number";
  tileEdgeInput.min = "128";
  tileEdgeInput.max = "8192";
  tileEdgeInput.step = "1";
  tileEdgeInput.value = String(prefs.imageTiles?.tileEdge ?? 1568);
  tileEdgeInput.title =
    "图片进上下文时缩放后的长边（像素）。1568 是 Anthropic 协议的服务端长边上限，交付后再也不会被缩。";
  tileEdgeRow.appendChild(tileEdgeInput);
  sec4.appendChild(tileEdgeRow);

  const overlapRow = el("div", "form-row");
  overlapRow.appendChild(el("label", "", "切块重叠"));
  const overlapInput = document.createElement("input");
  overlapInput.type = "number";
  overlapInput.min = "0";
  overlapInput.max = "50";
  overlapInput.step = "1";
  overlapInput.value = String(Math.round((prefs.imageTiles?.overlapRatio ?? 0.15) * 100));
  overlapInput.title = "长条图切成方块时，相邻块之间的重叠比例（%）。";
  overlapRow.appendChild(overlapInput);
  sec4.appendChild(overlapRow);

  const tileHint = el("div", "muted", "");
  const renderTileHint = () => {
    const tiles = prefs.imageTiles ?? {};
    tileHint.textContent = `缩放到长边 ${tiles.tileEdge ?? 1568}px；宽高比 > 1.85 的长条图会切成正方形块，相邻块重叠 ${Math.round((tiles.overlapRatio ?? 0.15) * 100)}%。下次读图生效。`;
  };
  renderTileHint();
  const saveTilePrefs = async () => {
    const edge = Number(tileEdgeInput.value);
    const overlap = Number(overlapInput.value) / 100;
    if (!Number.isFinite(edge) || !Number.isFinite(overlap)) return;
    const saved = await savePrefsPatch({
      imageTiles: { tileEdge: Math.round(edge), overlapRatio: Math.round(overlap * 1000) / 1000 },
    });
    prefs.imageTiles = saved.imageTiles;
    tileEdgeInput.value = String(saved.imageTiles.tileEdge);
    overlapInput.value = String(Math.round(saved.imageTiles.overlapRatio * 100));
    renderTileHint();
  };
  tileEdgeInput.onchange = saveTilePrefs;
  overlapInput.onchange = saveTilePrefs;
  sec4.appendChild(tileHint);
  panel.appendChild(sec4);

  // 品牌：浏览器标签页标题 + 图标（品牌名 h1 不可修改）
  const sec5 = el("div", "drawer-section");
  sec5.appendChild(el("h3", "", "🏷 品牌"));
  sec5.appendChild(el("div", "muted", "只影响浏览器标签页的标题与图标；页面左上角品牌名固定为 pi-box。"));

  const titleRow = el("div", "form-row");
  titleRow.appendChild(el("label", "", "页面标题"));
  const titleInput = document.createElement("input");
  titleInput.type = "text";
  titleInput.maxLength = 120;
  titleInput.placeholder = DEFAULT_APP_TITLE;
  titleInput.value = prefs.appTitle ?? "";
  titleRow.appendChild(titleInput);
  sec5.appendChild(titleRow);

  const iconRow = el("div", "form-row");
  iconRow.appendChild(el("label", "", "图标"));
  const iconBox = el("div", "brand-icon");
  const preview = document.createElement("img");
  preview.className = "brand-icon-preview";
  preview.alt = "图标预览";
  iconBox.appendChild(preview);

  const iconSel = document.createElement("select");
  for (const [value, label] of APP_ICON_MODES) {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    iconSel.appendChild(o);
  }
  iconBox.appendChild(iconSel);

  const emojiInput = document.createElement("input");
  emojiInput.type = "text";
  emojiInput.className = "brand-emoji";
  emojiInput.maxLength = 8;
  emojiInput.placeholder = "🚀";
  iconBox.appendChild(emojiInput);

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.className = "brand-file";
  fileInput.accept = ".png,.jpg,.jpeg,.webp,.svg,.ico,image/png,image/jpeg,image/webp,image/svg+xml,image/x-icon";
  iconBox.appendChild(fileInput);
  iconRow.appendChild(iconBox);
  sec5.appendChild(iconRow);

  // 待保存的图标草稿：{ kind: "emoji", emoji } | { kind: "upload", dataUrl, href } | null
  let iconDraft = null;
  const currentIcon = () => prefs.appIcon ?? { type: "default" };

  function renderIconPreview() {
    let icon = currentIcon();
    if (iconSel.value === "emoji") icon = { type: "emoji", emoji: emojiInput.value.trim() };
    else if (iconSel.value === "upload") icon = iconDraft?.kind === "upload" ? { type: "upload", version: 0 } : currentIcon();
    preview.src = iconDraft?.kind === "upload" && iconSel.value === "upload" ? iconDraft.href : appIconHref(icon);
  }
  function syncIconMode() {
    const mode = iconSel.value;
    emojiInput.classList.toggle("hidden", mode !== "emoji");
    fileInput.classList.toggle("hidden", mode !== "upload");
    if (mode === "emoji" && !emojiInput.value) {
      emojiInput.value = currentIcon().type === "emoji" ? currentIcon().emoji : "";
    }
    if (mode === "upload" && currentIcon().type === "upload") iconDraft = null;
    renderIconPreview();
  }

  iconSel.value = ["default", "emoji", "upload"].includes(currentIcon().type) ? currentIcon().type : "default";
  iconSel.onchange = syncIconMode;
  emojiInput.oninput = renderIconPreview;
  fileInput.onchange = () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    if (file.size > 512 * 1024) {
      status.className = "form-status err";
      status.textContent = "❌ 图标不能超过 512KB";
      fileInput.value = "";
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      iconDraft = { kind: "upload", dataUrl: String(reader.result), href: String(reader.result) };
      renderIconPreview();
      status.className = "form-status";
      status.textContent = `已选择 ${file.name}，点「保存」后生效`;
    };
    reader.readAsDataURL(file);
  };

  const brandActions = el("div", "form-actions");
  const status = el("div", "form-status");
  brandActions.appendChild(status);
  const resetIcon = el("button", "btn-secondary", "恢复默认图标");
  resetIcon.type = "button";
  resetIcon.onclick = async () => {
    try {
      const r = await fetch("/api/branding/icon", { method: "DELETE" });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || "恢复失败");
      prefs.appIcon = data.appIcon;
      iconDraft = null;
      fileInput.value = "";
      iconSel.value = "default";
      syncIconMode();
      applyBranding(prefs);
      status.className = "form-status ok";
      status.textContent = "✅ 已恢复默认图标";
    } catch (error) {
      status.className = "form-status err";
      status.textContent = `❌ ${error.message}`;
    }
  };
  brandActions.appendChild(resetIcon);
  const saveBrand = el("button", "", "保存");
  saveBrand.type = "button";
  saveBrand.onclick = async () => {
    status.className = "form-status";
    status.textContent = "保存中…";
    try {
      let appIcon = currentIcon();
      const mode = iconSel.value;
      if (mode === "upload") {
        if (iconDraft?.kind === "upload") {
          const r = await fetch("/api/branding/icon", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ dataUrl: iconDraft.dataUrl }),
          });
          const data = await r.json();
          if (!r.ok) throw new Error(data.error || "图标上传失败");
          appIcon = data.appIcon;
        } else if (appIcon.type !== "upload") {
          throw new Error("请先选择图标文件");
        }
      } else if (mode === "emoji") {
        const emoji = emojiInput.value.trim();
        if (!emoji) throw new Error("请填写 Emoji");
        appIcon = { type: "emoji", emoji };
      } else {
        if (appIcon.type === "upload") await fetch("/api/branding/icon", { method: "DELETE" });
        appIcon = { type: "default" };
      }
      const saved = await savePrefsPatch({ appTitle: titleInput.value.trim(), appIcon });
      prefs.appTitle = saved.appTitle;
      prefs.appIcon = saved.appIcon;
      iconDraft = null;
      syncIconMode();
      applyBranding(prefs);
      status.className = "form-status ok";
      status.textContent = "✅ 已保存";
    } catch (error) {
      status.className = "form-status err";
      status.textContent = `❌ ${error.message}`;
    }
  };
  brandActions.appendChild(saveBrand);
  sec5.appendChild(brandActions);
  panel.appendChild(sec5);

  syncIconMode();
  // 应用偏好（标题 / 图标 / 主题 / 密度）
  applyBranding(prefs);
}
const sourceKeyInput = document.getElementById("source-key");
sourceKeyInput.onfocus = () => {
  if (sourceKeyInput.dataset.masked === "true") {
    sourceKeyInput.value = "";
    sourceKeyInput.dataset.masked = "false";
  }
};
sourceKeyInput.onblur = () => {
  if (!sourceKeyInput.value && sourceKeyInput.dataset.hasStoredKey === "true") {
    sourceKeyInput.dataset.masked = "true";
    sourceKeyInput.value = MASKED_API_KEY;
  }
};
sourceKeyInput.oninput = () => {
  sourceKeyInput.dataset.masked = "false";
};

/** 拉取来源的模型目录（内置来源取 SDK 目录；自建来源返回已定义模型）。 */
async function fetchModelCatalog() {
  const status = document.getElementById("source-status");
  status.className = "form-status";
  status.textContent = "正在获取模型目录…";
  const r = await fetch("/api/models", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: cfgCurrentSource }),
  });
  const data = await r.json();
  if (!r.ok) {
    status.className = "form-status err";
    status.textContent = `❌ ${data.error || "获取失败"}`;
    return false;
  }
  cfgModelsCatalog = data.models ?? [];
  fillModelCatalog();
  status.className = "form-status ok";
  status.textContent = `✅ 目录包含 ${cfgModelsCatalog.length} 个模型`;
  return true;
}
document.getElementById("source-model-add-btn").onclick = () => addModel(document.getElementById("source-model-add").value);
document.getElementById("source-model-add").onkeydown = (ev) => {
  if (ev.key === "Enter") { ev.preventDefault(); addModel(ev.target.value); }
};
document.getElementById("cfg-model-pick").onclick = () => {
  const sel = document.getElementById("cfg-model-select");
  addModel(sel.value);
};
document.getElementById("fetch-models").onclick = fetchModelCatalog;

// 「＋ 添加」：内置来源从目录选，自建来源手填
document.getElementById("add-source").onclick = () => {
  const panel = document.getElementById("add-provider-panel");
  renderAddSourcePanel();
  panel.classList.toggle("hidden");
};

// 测试连接
document.getElementById("source-test").onclick = async () => {
  const status = document.getElementById("source-status");
  status.className = "form-status";
  status.textContent = "正在发起真实模型请求…";
  const payload = sourceFormPayload();
  const modelId = payload.models?.[0]?.id ?? payload.enabledModels?.[0];
  const r = await fetch("/api/settings/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: payload.id, modelId, ...payload }),
  });
  const data = await r.json();
  status.className = `form-status ${r.ok ? "ok" : "err"}`;
  status.textContent = r.ok
    ? `✅ 连接成功 · ${data.provider}/${data.modelId} · ${data.latencyMs}ms`
    : `❌ ${data.error || "连接失败"}`;
};

// 删除来源
document.getElementById("source-delete").onclick = async () => {
  const id = cfgCurrentSource;
  if (!id) return;
  const source = sourceById(id);
  if (!confirm(`删除提供商「${sourceDisplayName(source)}」？引用了它的 Agent 会回到「未配置」状态。`)) return;
  const r = await fetch("/api/settings/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: id }),
  });
  const data = await r.json();
  if (!r.ok) {
    alert(data.error || "删除失败");
    return;
  }
  await reloadModelSettings();
  refresh();
};

// 保存来源
document.getElementById("source-save").onclick = async () => {
  const status = document.getElementById("source-status");
  status.className = "form-status";
  status.textContent = "保存中…";
  const payload = sourceFormPayload();
  if (!payload.id) {
    status.className = "form-status err";
    status.textContent = "❌ 请填写提供商 ID";
    return;
  }
  // 票 #210 AC-1：非法并发上限在界面上拒绝，不发起保存（不允许写入坏值）。
  if (payload.modelLimitsError) {
    status.className = "form-status err";
    status.textContent = `❌ ${payload.modelLimitsError}`;
    return;
  }
  // 票 #206 AC-4：非法重试次数在界面上拒绝；后端 400 文案由下方通用分支展示。
  if (payload.retryError) {
    status.className = "form-status err";
    status.textContent = `❌ ${payload.retryError}`;
    return;
  }
  const isBuiltin = !!(cfgSources.find((s) => s.id === payload.id)?.builtin
    ?? cfgCatalog.find((p) => p.id === payload.id));
  if (!isBuiltin && !(payload.models ?? []).length) {
    status.className = "form-status err";
    status.textContent = "❌ 至少添加一个模型";
    return;
  }
  const r = await fetch("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await r.json();
  if (!r.ok) {
    status.className = "form-status err";
    status.textContent = `❌ ${data.error || "保存失败"}`;
    return;
  }
  await reloadModelSettings(payload.id);
  // 重绘会清空状态区，所以保存结果放在重绘之后写。
  const done = document.getElementById("source-status");
  done.className = "form-status ok";
  done.textContent = "✅ 已保存";
  refresh();
};

// ─── SSE ────────────────────────────────────────────────────────────────────
/**
 * 按需重拉选中会话的详情（P0-2）。
 * 之前每条 SSE 都会 force 重拉完整会话（400 轮 ≈ 299KB），即使内容毫无变化。
 * 现在：状态发生跃迁（空闲 ↔ 运行中）时立即拉；运行中按 DETAIL_POLL_ACTIVE_MS
 * 节流；空闲会话不做任何轮询（内容不会变）。
 */
function maybeRefreshConversationDetail(conv) {
  const key = String(conv.id);
  // 详情还没加载过：交给 renderConversation 的首次加载分支处理。
  if (!conversationDetailCache.has(key)) return;
  const record = detailRefreshState.get(key) ?? { lastFetch: 0, status: conv.status };
  const active = isActiveConversationStatus(conv.status);
  const wasActive = isActiveConversationStatus(record.status);
  const now = Date.now();
  // 状态跃迁：会话刚开始干活或刚干完活，内容一定变了，立即拉。
  if (active !== wasActive) {
    refreshConversationDetail(conv, now);
    return;
  }
  if (!active) return; // 空闲会话内容不变，不做无效轮询。
  if (now - record.lastFetch < DETAIL_POLL_ACTIVE_MS) return;
  refreshConversationDetail(conv, now);
}

function refreshConversationDetail(conv, now) {
  const key = String(conv.id);
  detailRefreshState.set(key, { lastFetch: now, status: conv.status });
  // 上下文占用跟着一起刷：运行中 token 会涨，用户要能看到它涨到哪儿了。
  loadContextSummary(key, { force: true }).then(() => {
    if (selected?.type === "conversation" && String(selected.id) === key) renderView();
  }).catch(() => {});
  loadConversationDetail(conv.id, { force: true }).then(() => {
    if (selected?.type === "conversation" && String(selected.id) === key) renderView();
  }).catch(() => {});
}

/**
 * 把快照差异应用到界面（P0-1）。
 * 只重建真正受影响的部分：项目树 / 会话列表 / 会话头部。
 */
function applySnapshotDiff(prev, diff) {
  // 文件 / 报告视图的第二、第四栏由文件浏览器、报告面板接管：#session-list 与 #task-graph
  // 里放的是文件树和文件预览。不能继续走下面的会话列表重绘，
  // 否则 agent 一跑起来 SSE 每隔几秒推一次，正在看的文件就被顶掉了。
  if (selected?.type === "files" || selected?.type === "reports") {
    if (diff.status) renderStatus();
    if (diff.projects || diff.agents || diff.assistants) renderTree();
    if (diff.conversations.size > 0 || diff.conversationList || diff.agents) renderActiveAgentStrip();
    renderActiveSessionsModal(); // 票 #96/#277：SSE 驱动弹窗实时更新
    if (diff.projects || diff.conversationList) refreshReportCachesIfStale();
    if (selected.type === "files") {
      ensureFileBrowser(selected.project);
      renderFilePanels();
    } else {
      renderReportsPanels();
    }
    return;
  }
  if (diff.status) renderStatus();
  if (diff.projects || diff.agents || diff.assistants) renderTree();
  if (diff.conversations.size > 0 || diff.conversationList || diff.agents) renderActiveAgentStrip();
  renderActiveSessionsModal(); // 票 #96/#277：SSE 驱动弹窗实时更新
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

// ── 快照动静分离（票 #57）──
// /api/state 返回完整快照（带 staticVersions）；SSE 推送只含 dynamic 增量与发生变化的
// 静态块（{ dynamic, static: { 块名: { version, data } } }）。未变化的静态块保留本地副本，
// 重连时用 sv= 查询参数回报已持有版本，服务端只补发缺的部分。

// 本端已持有的静态块版本（{ 块名: 版本 }），来自 /api/state 或历次 SSE 合并。
let heldStaticVersions = {};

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

// 增量推送能力（票 #164，spec #162）：连接时在 URL 上回报 delta=版本号，
// 服务端只对带此参数的连接推差量帧 { delta, conv, fields, removedFields, static? }；
// 服务端仍可能发全量帧（首推 / 差量不划算 / 基线超限），两种格式都要会合。
const SSE_DELTA_VERSION = 2;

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
 *  静态块的 data 字段名与快照字段名一致（agentsByProject / metaAgents / …），直接并入；
 *  未变化的块不动，本地副本保留。 */
function mergeSnapshotPayload(prev, payload, held) {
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
function rememberStaticVersions(snapshot) {
  const versions = snapshot && typeof snapshot === "object" ? snapshot.staticVersions : null;
  heldStaticVersions = versions && typeof versions === "object" ? { ...versions } : {};
  return snapshot;
}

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
    .then((next) => {
      if (!next || !Array.isArray(next.conversations)) return;
      const merged = preserveSnapshotUnderMaintenance(state, next);
      if (!merged) return;
      rememberStaticVersions(merged);
      // 票 #167：重建连接时重拉快照，历史会话缓存一并作废，
      // 下次 renderSessions 会按当前 actor 重新补拉（及时反映外部删除）。
      convHistoryCache.clear();
      const prev = state;
      const diff = diffSnapshot(prev, merged);
      state = merged;
      agentsCache = state.agentsByProject ?? {};
      schedulesCache = state.schedulesByProject ?? {};
      applySnapshotDiff(prev, diff);
    })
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
    restartSse("创建连接失败");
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
      fullSnapshotFallback("重连后未收到任何数据帧");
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
      restartSse("收到无法解析的数据");
      return;
    }
    // 增量通道恢复工作：清除「连续失败内全量兜底至多一次」的上限（票 #168 AC-4）。
    sseFullFallbackDone = false;
    const prev = state;
    // 动静分离推送：合并到本地完整快照（未变化的静态块保留本地副本）；
    // 旧版全量快照原样透传。
    const merged = mergeSnapshotPayload(prev, next, heldStaticVersions);
    heldStaticVersions = merged.held;
    // 票 #188 AC-1：维护标记快照的空占位不覆盖本地已有数据。
    next = preserveSnapshotUnderMaintenance(prev, merged.state);
    const diff = diffSnapshot(prev, next);
    state = next;
    agentsCache = state.agentsByProject ?? {};
    schedulesCache = state.schedulesByProject ?? {};
    const unread = trackUnreadConversations(state.conversations);
    if (unread.changed) diff.agents = true;
    for (const conv of unread.finished) notifyConversationFinished(conv);
    applySnapshotDiff(prev, diff);
    updateSseIndicator("ok");
  };
  es.onerror = () => {
    // readyState === CLOSED 表示浏览器已经放弃这条连接，不会自己再来
    if (es.readyState === EventSource.CLOSED) restartSse("连接已关闭");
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
      restartSse("连接已关闭");
      return;
    }
    if (Date.now() - sseLastRxAt > SSE_SILENCE_MS) {
      restartSse("超过 25 秒未收到心跳或数据");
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
function startEventStream() {
  sseStarted = true;
  connectSse();
  startSseWatchdog();
  startDetailPoller();
  // 回到前台、网络恢复时主动检查一次：手机切回来最容易是假死状态。
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    if (!sseSource || sseSource.readyState === EventSource.CLOSED || Date.now() - sseLastRxAt > SSE_SILENCE_MS) {
      sseRetry = 0;
      restartSse("页面重新可见");
    }
  });
  window.addEventListener("online", () => {
    sseRetry = 0;
    restartSse("网络恢复");
  });
  return () => closeSse();
}

// 启动时先拉一次偏好，应用标题 / 图标 / 主题 / 密度（失败则保持默认外观）
async function initPrefs() {
  try {
    applyBranding(await (await fetch("/api/prefs")).json());
  } catch {
    // 偏好读取失败不影响主流程
  }
}

// 主界面的启动入口在文件末尾：报告阅读页会接管整个页面，不启动 SSE/refresh。

// ═══ 报告阅读页（内侧 /reports 与公开 /r/<slug>） ═══════════════════════════
// 独立于四栁主界面的全屏阅读视图：顶部 bar + 正文 + 右下角导航 FAB。
// 公开模式下只请求 /r/<slug>/data（免认证），完全不碰 /api/*。
// html 报告放在 sandbox iframe 里（无 allow-same-origin），与站点彻底隔离。

function parseReportRoute() {
  const path = location.pathname;
  const params = new URLSearchParams(location.search);
  if (path === "/reports" || path.startsWith("/reports/")) {
    return {
      mode: "internal",
      project: params.get("project"),
      group: params.get("group"),
      stamp: params.get("stamp"),
    };
  }
  const matched = /^\/r\/([0-9a-f]{16,64})(?:\/(\d{8}-\d{6}(?:-\d+)?))?\/?$/.exec(path);
  if (matched) return { mode: "public", publicSlug: matched[1], stamp: matched[2] ?? null };
  return null;
}

/** 把 Date/ISO 时间格式化成 11-12 14:00 这种阅读友好的形式。 */
function reportTime(value, withYear = false) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  const head = withYear ? `${date.getFullYear()}-` : "";
  return `${head}${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

async function fetchReportPayload(route, stamp) {
  if (route.mode === "public") {
    const base = `/r/${route.publicSlug}${stamp ? `/${stamp}` : ""}`;
    const res = await fetch(`${base}/data`, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(res.status === 404 ? "报告不存在，或这份报告的公开链接已被撤销" : `加载失败（HTTP ${res.status}）`);
    return res.json();
  }
  const query = new URLSearchParams({ project: route.project ?? "", group: route.group ?? "" });
  if (stamp) query.set("stamp", stamp);
  const res = await fetch(`/api/reports/item?${query}`, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    throw new Error(detail.error ?? `加载失败（HTTP ${res.status}）`);
  }
  return res.json();
}

function bootReportView(route) {
  document.body.classList.add("mode-report-view");
  document.body.innerHTML = "";

  const shell = el("div", "rp-shell");
  const top = el("div", "rp-top");
  const wrap = el("div", "rp-wrap");
  const doc = el("div", "rp-doc");
  wrap.appendChild(doc);
  const pop = el("div", "rp-pop");
  const fab = el("button", "rp-fab");
  fab.type = "button";
  fab.title = "切换报告（← →）";
  fab.textContent = "⇅";
  shell.append(top, wrap, pop, fab);
  document.body.appendChild(shell);

  let payload = null;
  let pickerOpen = false;
  const prefetch = new Map();

  const currentStamp = () => payload?.report?.stamp ?? null;

  const closePicker = () => {
    pickerOpen = false;
    pop.classList.remove("on");
  };
  const openPicker = () => {
    pickerOpen = true;
    pop.classList.add("on");
    // 32 份报告时当前项可能在列表中部：打开就滚到它，否则等于没列表。
    requestAnimationFrame(() => {
      const current = pop.querySelector(".rp-li.cur");
      if (current) current.scrollIntoView({ block: "center" });
    });
  };

  /** 切换报告：当前标签内换内容（不新开标签），URL 跟着改，滚动回顶部。 */
  async function show(stamp) {
    if (!stamp || stamp === currentStamp()) return;
    closePicker();
    doc.classList.add("rp-loading");
    try {
      const next = await fetchReportPayload(route, stamp);
      payload = next;
      renderReport();
      syncUrl(stamp);
      wrap.scrollTop = 0;
    } catch (error) {
      renderError(error.message);
    } finally {
      doc.classList.remove("rp-loading");
    }
  }

  function syncUrl(stamp) {
    if (route.mode === "public") {
      const next = `/r/${route.publicSlug}/${stamp}`;
      if (location.pathname !== next) history.replaceState(null, "", next);
      return;
    }
    const query = new URLSearchParams({ project: route.project ?? "", group: route.group ?? "", stamp });
    history.replaceState(null, "", `/reports?${query}`);
  }

  function renderError(message) {
    doc.innerHTML = "";
    const box = el("div", "rp-error");
    box.append(el("div", "rp-error-title", "打不开这份报告"), el("div", "rp-error-body", message));
    doc.appendChild(box);
    top.innerHTML = "";
    const back = el("a", "rp-back", "← 返回");
    back.href = "/";
    top.appendChild(back);
    pop.innerHTML = "";
    fab.hidden = true;
  }

  function renderReport() {
    const { group, report, nav } = payload;
    // ── 顶部 bar ──
    top.innerHTML = "";
    if (route.mode !== "public") {
      const back = el("a", "rp-back", "← 返回");
      back.href = "/";
      back.title = "回到 pi-box";
      top.appendChild(back);
    }
    const crumb = el("span", "rp-crumb");
    crumb.appendChild(el("b", "", group.name));
    crumb.appendChild(document.createTextNode(` · ${reportTime(report.createdAt, true)}`));
    top.appendChild(crumb);
    const metaBits = [report.agent || "未知来源", report.title].filter(Boolean);
    top.appendChild(el("span", "rp-meta", metaBits.join(" · ")));

    const right = el("div", "rp-right");
    if (group.visibility === "public") {
      right.appendChild(el("span", "rp-tag rp-tag-public", "🌐 公开"));
    } else {
      right.appendChild(el("span", "rp-tag", "🔒 私有"));
    }
    if (route.mode !== "public") {
      const act = el("button", "rp-btn", group.visibility === "public" ? "取消公开" : "设为公开");
      act.type = "button";
      act.onclick = () => toggleVisibility(group);
      right.appendChild(act);
    }
    const raw = el("a", "rp-btn", "⬇ 原始");
    raw.href = route.mode === "public"
      ? `/r/${route.publicSlug}/${report.stamp}/content`
      : `/api/reports/content?${new URLSearchParams({ project: route.project ?? "", group: group.slug, stamp: report.stamp })}`;
    raw.download = `${group.slug}-${report.stamp}.${report.format}`;
    right.appendChild(raw);
    top.appendChild(right);

    // ── 正文 ──
    doc.innerHTML = "";
    if (report.format === "html") {
      // sandbox 里没有 allow-same-origin：报告脚本拿不到 cookie / API。
      const frame = document.createElement("iframe");
      frame.className = "rp-html";
      frame.setAttribute("sandbox", "allow-scripts");
      frame.setAttribute("referrerpolicy", "no-referrer");
      frame.srcdoc = report.content;
      doc.appendChild(frame);
      wrap.classList.add("rp-wrap-html");
      // HTML 报告要撑满（自带布局），此时右下角 FAB 会挡住表格末列，降低存在感
      document.body.classList.add("rp-html-mode");
    } else {
      wrap.classList.remove("rp-wrap-html");
      document.body.classList.remove("rp-html-mode");
      doc.appendChild(markdownBlock(report.content));
    }

    // ── 右下角 FAB + 面板 ──
    const total = nav.total;
    fab.hidden = total <= 1;
    fab.innerHTML = "";
    fab.appendChild(document.createTextNode("⇅"));
    if (total > 1) fab.appendChild(el("span", "cnt", `${nav.index}/${total}`));
    fab.onclick = (event) => {
      event.stopPropagation();
      if (pickerOpen) closePicker();
      else openPicker();
    };

    pop.innerHTML = "";
    const head = el("div", "rp-pop-head");
    head.append(
      el("div", "rp-pop-title", group.name),
      el("div", "rp-pop-sub", `共 ${total} 份 · 当前第 ${nav.index} 份`),
    );
    pop.appendChild(head);

    const row = el("div", "rp-navrow");
    const navButton = (item, label, arrow) => {
      const button = el("button", "");
      button.type = "button";
      button.disabled = !item;
      button.append(
        el("span", "", `${arrow} ${label}`),
        el("small", "", item ? reportTime(item.createdAt, true) : "没有了"),
      );
      if (item) button.onclick = () => show(item.stamp);
      return button;
    };
    row.append(navButton(nav.newer, "更新", "↑"), navButton(nav.older, "更早", "↓"));
    pop.appendChild(row);

    // 面板里的完整列表（需要完整的报告清单，用当前 payload 的邻居不够，所以按需拉一次）
    const list = el("div", "rp-list");
    list.id = "rp-list";
    pop.appendChild(list);
    loadReportList(list, group, report.stamp);

    // 预取相邻两份：翻页时零等待
    prefetchNeighbors(nav);
  }

  function prefetchNeighbors(nav) {
    for (const item of [nav.older, nav.newer]) {
      if (!item || prefetch.has(item.stamp)) continue;
      prefetch.set(item.stamp, fetchReportPayload(route, item.stamp).catch(() => null));
    }
  }

  async function loadReportList(container, group, activeStamp) {
    container.innerHTML = "";
    try {
      let items;
      if (route.mode === "public") {
        // 公开页只有组信息+最新一份，完整列表要额外拉一次（同一组的最新 payload 自带 nav.total）
        const res = await fetch(`/r/${route.publicSlug}/list`, { headers: { Accept: "application/json" } });
        if (!res.ok) throw new Error("列表加载失败");
        items = (await res.json()).reports;
      } else {
        const query = new URLSearchParams({ project: route.project ?? "", group: group.slug });
        const res = await fetch(`/api/reports/items?${query}`, { headers: { Accept: "application/json" } });
        if (!res.ok) throw new Error("列表加载失败");
        items = (await res.json()).reports;
      }
      container.innerHTML = "";
      for (const item of items) {
        const line = el("div", `rp-li${item.stamp === activeStamp ? " cur" : ""}`);
        line.append(
          el("span", "dot", ""),
          el("span", "", reportTime(item.createdAt, true)),
          el("span", "d", item.format === "html" ? "HTML" : "MD"),
        );
        line.onclick = () => show(item.stamp);
        container.appendChild(line);
      }
    } catch {
      container.innerHTML = "";
      container.appendChild(el("div", "rp-li", "列表加载失败"));
    }
  }

  async function toggleVisibility(group) {
    if (route.mode === "public") return;
    const target = group.visibility === "public" ? "private" : "public";
    if (target === "public") {
      // 转公开前必须先看敏感扫描结果：内网 IP / 凭据一旦公开就收不回来。
      let report;
      try {
        const res = await fetch(`/api/reports/sensitive?${new URLSearchParams({ project: route.project ?? "", group: group.slug })}`);
        report = await res.json();
        if (!res.ok) throw new Error(report.error ?? "扫描失败");
      } catch (error) {
        alert(`无法完成敏感信息扫描：${error.message}`);
        return;
      }
      const lines = report.items.length
        ? report.items.map((item) => `· ${item.kind} × ${item.count}（例如 ${item.sample}）`).join("\n")
        : "没有扫描到内网 IP、凭据或私钥。";
      const ok = confirm(
        `把报告组「${group.name}」设为公开？\n\n` +
          `任何拿到链接的人都能查看（无需登录），并且后续新发布的报告会自动公开。\n\n` +
          `敏感信息扫描：\n${lines}\n\n确认这些内容可以对外公开？`,
      );
      if (!ok) return;
    }
    try {
      const res = await fetch("/api/reports/visibility", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project: route.project, group: group.slug, visibility: target }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "操作失败");
      payload.group = { ...payload.group, visibility: data.group.visibility, publicSlug: data.group.publicSlug };
      renderReport();
      if (target === "public" && data.group.publicSlug) {
        alert(`已公开。链接：\n${location.origin}/r/${data.group.publicSlug}`);
      }
    } catch (error) {
      alert(`操作失败：${error.message}`);
    }
  }

  // 点面板外部关闭
  document.addEventListener("click", (event) => {
    if (!pickerOpen) return;
    if (pop.contains(event.target) || fab.contains(event.target)) return;
    closePicker();
  });
  // 快捷键：← → 切报告，Esc 关面板 / 返回
  document.addEventListener("keydown", (event) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
    if (event.key === "Escape") {
      if (pickerOpen) closePicker();
      else if (route.mode !== "public") location.href = "/";
      return;
    }
    if (!payload) return;
    if (event.key === "ArrowLeft" && payload.nav.older) {
      event.preventDefault();
      show(payload.nav.older.stamp);
    } else if (event.key === "ArrowRight" && payload.nav.newer) {
      event.preventDefault();
      show(payload.nav.newer.stamp);
    }
  });

  doc.innerHTML = "";
  doc.appendChild(el("div", "rp-loading-text", "加载中…"));

  fetchReportPayload(route, route.stamp)
    .then((data) => {
      payload = data;
      renderReport();
      if (!route.stamp) syncUrl(data.report.stamp);
      document.title = `${data.group.name} · ${data.report.title} · pi-box`;
    })
    .catch((error) => renderError(error.message));
}

// ─── 报告组：左栏树的数据加载与设置面板 ──────────────────────────────────

function reportViewUrl(project, group, stamp) {
  const query = new URLSearchParams({ project, group });
  if (stamp) query.set("stamp", stamp);
  return `/reports?${query}`;
}

const reportGroupPending = new Set();
const reportItemsPending = new Set();

/** 拉某个项目的报告组列表。失败也写缓存（空列表），避免每帧都重试。 */
async function loadReportGroups(project) {
  if (reportGroupPending.has(project)) return;
  reportGroupPending.add(project);
  try {
    const res = await fetch(`/api/reports/groups?${new URLSearchParams({ project })}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? "加载失败");
    reportGroupsCache[project] = { at: Date.now(), groups: data.groups ?? [] };
  } catch {
    reportGroupsCache[project] = { at: Date.now(), groups: [] };
  } finally {
    reportGroupPending.delete(project);
    reportPanelsDirty = true;
    render();
  }
}

/** 拉某个报告组内的报告清单。 */
async function loadReportItems(project, group) {
  const key = `${project}/${group}`;
  if (reportItemsPending.has(key)) return;
  reportItemsPending.add(key);
  try {
    const res = await fetch(`/api/reports/items?${new URLSearchParams({ project, group })}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? "加载失败");
    reportItemsCache[key] = { at: Date.now(), reports: data.reports ?? [] };
  } catch {
    reportItemsCache[key] = { at: Date.now(), reports: [] };
  } finally {
    reportItemsPending.delete(key);
    reportPanelsDirty = true;
    render();
  }
}

/** 报告数据不进快照，所以靠 TTL 自己刷新（agent 刚发完报告时能很快看到）。 */
function refreshReportCachesIfStale() {
  const now = Date.now();
  for (const project of state?.projects ?? []) {
    const entry = reportGroupsCache[project];
    if (!entry) continue;
    if (now - entry.at > REPORT_CACHE_TTL) {
      reportPanelsDirty = true;
      loadReportGroups(project);
    }
  }
  for (const key of expandedReportGroups) {
    const entry = reportItemsCache[key];
    if (!entry) continue;
    if (now - entry.at > REPORT_CACHE_TTL) {
      const [project, group] = key.split("/");
      loadReportItems(project, group);
    }
  }
}

function invalidateReportCaches(project) {
  if (project) delete reportGroupsCache[project];
  for (const key of Object.keys(reportItemsCache)) {
    if (!project || key.startsWith(`${project}/`)) delete reportItemsCache[key];
  }
  reportPanelsDirty = true;
}

/**
 * 报告组设置面板（新建 / 编辑两种形态）。
 * 可见性切换是唯一需要二次确认的操作：转公开前先跑敏感扫描并逐项展示。
 */
function openReportGroupEditor({ project, group = null }) {
  const isCreate = !group;
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal report-group-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.appendChild(el("h3", "", isCreate ? `新建报告组 · ${project}` : `报告组设置 · ${group.name}`));

  const status = el("div", "form-status");

  // 名称
  const nameRow = el("div", "form-row");
  nameRow.appendChild(el("label", "", "名称"));
  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.maxLength = 120;
  nameInput.value = group?.name ?? "";
  nameInput.placeholder = "例如：每日资产审计";
  nameRow.appendChild(nameInput);
  modal.appendChild(nameRow);

  // slug（只在创建时可填；创建后它是目录名和 URL 段，不可改）
  let slugInput = null;
  if (isCreate) {
    const slugRow = el("div", "form-row");
    slugRow.appendChild(el("label", "", "slug"));
    slugInput = document.createElement("input");
    slugInput.type = "text";
    slugInput.maxLength = 41;
    slugInput.placeholder = "daily-audit（小写字母/数字/短横线，留空则从名称推导）";
    slugRow.appendChild(slugInput);
    modal.appendChild(slugRow);
  } else {
    const slugRow = el("div", "form-row");
    slugRow.appendChild(el("label", "", "slug"));
    slugRow.appendChild(el("div", "report-slug-readonly", group.slug));
    modal.appendChild(slugRow);
  }

  // 保留期
  const retentionRow = el("div", "form-row");
  retentionRow.appendChild(el("label", "", "保留期（天）"));
  const retentionInput = document.createElement("input");
  retentionInput.type = "number";
  retentionInput.min = "1";
  retentionInput.max = "365";
  retentionInput.value = String(group?.retentionDays ?? 30);
  retentionRow.appendChild(retentionInput);
  modal.appendChild(retentionRow);
  modal.appendChild(el("div", "form-hint", "超过保留期的历史报告会被自动清理；每组最新一份永不删。"));

  // 可见性（仅编辑时）
  if (!isCreate) {
    const visRow = el("div", "report-visibility-row");
    const visLabel = el("div", "report-visibility-state");
    visLabel.textContent = group.visibility === "public" ? "🌐 公开（任何拿到链接的人都能看）" : "🔒 私有（需要登录 pi-box）";
    visRow.appendChild(visLabel);
    const toggle = el("button", "btn-secondary", group.visibility === "public" ? "取消公开" : "设为公开");
    toggle.type = "button";
    toggle.onclick = async () => {
      const target = group.visibility === "public" ? "private" : "public";
      if (target === "public") {
        status.textContent = "正在扫描敏感信息…";
        status.className = "form-status";
        let scan;
        try {
          const res = await fetch(`/api/reports/sensitive?${new URLSearchParams({ project, group: group.slug })}`);
          scan = await res.json();
          if (!res.ok) throw new Error(scan.error ?? "扫描失败");
        } catch (error) {
          status.textContent = `扫描失败：${error.message}`;
          status.className = "form-status error";
          return;
        }
        const lines = scan.items.length
          ? scan.items.map((item) => `· ${item.kind} × ${item.count}（例如 ${item.sample}）`).join("\n")
          : "没有扫描到内网 IP、凭据或私钥。";
        const ok = confirm(
          `把「${group.name}」设为公开？\n\n` +
            "任何拿到链接的人都能查看，无需登录；后续新发布的报告会自动公开。\n\n" +
            `敏感信息扫描：\n${lines}\n\n确认这些内容可以对外公开？`,
        );
        if (!ok) {
          status.textContent = "";
          return;
        }
      }
      try {
        const res = await fetch("/api/reports/visibility", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ project, group: group.slug, visibility: target }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? "操作失败");
        invalidateReportCaches(project);
        overlay.remove();
        render();
        if (target === "public" && data.group.publicSlug) {
          alert(`已公开。链接：\n${location.origin}/r/${data.group.publicSlug}`);
        }
      } catch (error) {
        status.textContent = error.message;
        status.className = "form-status error";
      }
    };
    visRow.appendChild(toggle);
    modal.appendChild(visRow);
    if (group.visibility === "public" && group.publicSlug) {
      const linkRow = el("div", "report-public-link");
      const link = el("code", "", `${location.origin}/r/${group.publicSlug}`);
      const copy = el("button", "btn-secondary", "复制");
      copy.type = "button";
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(`${location.origin}/r/${group.publicSlug}`);
          copy.textContent = "已复制";
          setTimeout(() => (copy.textContent = "复制"), 1200);
        } catch {
          copy.textContent = "复制失败";
        }
      };
      linkRow.append(link, copy);
      modal.appendChild(linkRow);
    }
  }

  modal.appendChild(status);

  const actions = el("div", "form-actions");
  const cancel = el("button", "btn-secondary", "取消");
  cancel.type = "button";
  cancel.onclick = () => overlay.remove();

  const submit = el("button", "", isCreate ? "创建" : "保存");
  submit.type = "button";
  submit.onclick = async () => {
    const name = nameInput.value.trim();
    if (!name) {
      status.textContent = "名称不能为空";
      status.className = "form-status error";
      return;
    }
    submit.disabled = true;
    status.textContent = "保存中…";
    status.className = "form-status";
    try {
      if (isCreate) {
        const payload = { project, name, retentionDays: Number(retentionInput.value) };
        const slug = slugInput?.value.trim();
        if (slug) payload.slug = slug;
        const res = await fetch("/api/reports/groups", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? "创建失败");
        expandedReportGroups.add(`${project}/${data.group.slug}`);
      } else {
        const res = await fetch(`/api/reports/group?${new URLSearchParams({ project, group: group.slug })}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, retentionDays: Number(retentionInput.value) }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? "保存失败");
      }
      invalidateReportCaches(project);
      overlay.remove();
      render();
    } catch (error) {
      status.textContent = error.message;
      status.className = "form-status error";
      submit.disabled = false;
    }
  };
  actions.append(cancel, submit);

  if (!isCreate) {
    const remove = el("button", "btn-secondary report-danger", "删除报告组");
    remove.type = "button";
    remove.onclick = async () => {
      const ok = confirm(`删除报告组「${group.name}」及其全部 ${group.reportCount} 份报告？此操作不可恢复。`);
      if (!ok) return;
      try {
        const res = await fetch(`/api/reports/group?${new URLSearchParams({ project, group: group.slug })}`, { method: "DELETE" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? "删除失败");
        invalidateReportCaches(project);
        expandedReportGroups.delete(`${project}/${group.slug}`);
        overlay.remove();
        render();
      } catch (error) {
        status.textContent = error.message;
        status.className = "form-status error";
      }
    };
    // 危险操作放最左，和「保存」隔开，避免误点
    actions.insertBefore(remove, actions.firstChild);
  }

  modal.appendChild(actions);
  overlay.appendChild(modal);
  overlay.onclick = (event) => {
    if (event.target === overlay) overlay.remove();
  };
  document.body.appendChild(overlay);
  nameInput.focus();
}

// ─── 项目/会话栏收起为竖窄条（#144 / spec #142） ─────────────────────────
// 收起宽度在 style.css 里通过覆盖第 1/2 槽变量（--col-tree/--col-sessions）实现，
// 省下的宽度自动被第 3 槽（--col-view，对话栏，1fr）吃掉（AC-3）。
// 收起状态带版本号 key 写入 localStorage，刷新后保持（AC-5）。
// 移动端（≤760px 断点）不渲染折叠按钮与竖窄条，单栏 tab 行为不变（AC-6）。
const COLLAPSED_PANELS_STORAGE_KEY = "pi-box.collapsed-panels.v1";
const COLLAPSE_PANELS = [
  { id: "tree", name: "项目栏" },
  { id: "sessions", name: "会话栏" },
];
const COLLAPSE_MOBILE_MEDIA = "(max-width: 760px)";

function loadCollapsedPanels() {
  const defaults = Object.fromEntries(COLLAPSE_PANELS.map(({ id }) => [id, false]));
  try {
    const saved = JSON.parse(localStorage.getItem(COLLAPSED_PANELS_STORAGE_KEY) || "{}");
    for (const { id } of COLLAPSE_PANELS) defaults[id] = Boolean(saved?.[id]);
    return defaults;
  } catch {
    return defaults;
  }
}

let collapsedPanels = loadCollapsedPanels();

function saveCollapsedPanels() {
  try {
    localStorage.setItem(COLLAPSED_PANELS_STORAGE_KEY, JSON.stringify(collapsedPanels));
  } catch {
    /* 隐私模式下 localStorage 可能不可写，忽略 */
  }
}

function isCollapseMobile() {
  return typeof window.matchMedia === "function"
    && window.matchMedia(COLLAPSE_MOBILE_MEDIA).matches;
}

function collapseButtonFor(id) {
  return document.querySelector(`.panel-collapse-btn[data-collapse-target="${id}"]`);
}

function collapseStripFor(id) {
  return document.querySelector(`.panel-collapse-strip[data-collapse-target="${id}"]`);
}

/** 把收起状态映射到 body class；移动端强制不带 class，避免影响单栏 tab。 */
function applyCollapsedPanels() {
  const mobile = isCollapseMobile();
  for (const { id } of COLLAPSE_PANELS) {
    document.body.classList.toggle(`${id}-collapsed`, !mobile && collapsedPanels[id]);
  }
}

function setPanelCollapsed(id, collapsed) {
  if (!COLLAPSE_PANELS.some(({ id: known }) => known === id)) return;
  collapsedPanels[id] = collapsed;
  saveCollapsedPanels();
  applyCollapsedPanels();
}

/** 竖窄条标题跟随面板 h2（会话/文件/报告模式下标题会变）。 */
function syncCollapseStripLabels() {
  for (const { id } of COLLAPSE_PANELS) {
    const heading = document.querySelector(`#panel-${id} .panel-head h2`);
    const label = collapseStripFor(id)?.querySelector(".panel-collapse-strip-label");
    if (heading && label) label.textContent = heading.textContent;
  }
}

/** 按视口创建（或移除）折叠按钮与竖窄条：移动端不渲染（AC-6）。 */
function renderCollapseControls() {
  const mobile = isCollapseMobile();
  for (const { id, name } of COLLAPSE_PANELS) {
    const actions = document.querySelector(`#panel-${id} .panel-head-actions`);
    if (!actions) continue;
    let button = collapseButtonFor(id);
    let strip = collapseStripFor(id);
    if (mobile) {
      button?.remove();
      strip?.remove();
      continue;
    }
    if (!button) {
      button = el("button", "panel-collapse-btn", "‹");
      button.type = "button";
      button.dataset.collapseTarget = id;
      button.title = `收起${name}`;
      button.setAttribute("aria-label", button.title);
      button.addEventListener("click", () => setPanelCollapsed(id, true));
      actions.appendChild(button);
    }
    if (!strip) {
      const section = document.getElementById(`panel-${id}`);
      if (!section) continue;
      strip = el("button", "panel-collapse-strip");
      strip.type = "button";
      strip.dataset.collapseTarget = id;
      strip.title = `展开${name}`;
      strip.setAttribute("aria-label", strip.title);
      strip.appendChild(el("span", "panel-collapse-strip-label", ""));
      strip.appendChild(el("span", "panel-collapse-strip-arrow", "›"));
      // 点竖窄条任意处即展开还原（AC-2）。
      strip.addEventListener("click", () => setPanelCollapsed(id, false));
      section.appendChild(strip);
    }
  }
  syncCollapseStripLabels();
}

function initPanelCollapse() {
  renderCollapseControls();
  applyCollapsedPanels();
  // h2 标题在模式切换时被改写，同步竖窄条文字。
  if (typeof MutationObserver === "function") {
    const observer = new MutationObserver(syncCollapseStripLabels);
    for (const { id } of COLLAPSE_PANELS) {
      const heading = document.querySelector(`#panel-${id} .panel-head h2`);
      if (heading) observer.observe(heading, { childList: true, characterData: true, subtree: true });
    }
  }
  // 跨越 760px 断点时重新渲染控件并同步 class（AC-6）。
  if (typeof window.matchMedia === "function") {
    const mq = window.matchMedia(COLLAPSE_MOBILE_MEDIA);
    const onChange = () => { renderCollapseControls(); applyCollapsedPanels(); };
    if (typeof mq.addEventListener === "function") mq.addEventListener("change", onChange);
    else if (typeof mq.addListener === "function") mq.addListener(onChange);
  }
}

initPanelCollapse();

const REPORT_ROUTE = parseReportRoute();
if (REPORT_ROUTE) {
  bootReportView(REPORT_ROUTE);
} else {
  startEventStream();
  initPrefs();
  initColumnResizers(); // #145：恢复记忆栏宽 + 挂拖拽把手（报告全屏页不挂）
  refresh();
}
