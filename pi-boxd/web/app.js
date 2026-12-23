// pi-boxd 前端：项目/角色 → 会话 → 对话
// 票 #327：入口模块。全局可变状态（selected / appPrefs / 展开记忆等）与主界面渲染住这里；
// 快照与增量渲染、项目树、文件浏览、会话正文、设置弹窗、SSE、报告组已拆到 js/ 下各职责文件。
import { addOptimisticSend, ATTACH_MAX_COUNT, conversationDetailCache, conversationRenderCache, dropOptimisticSend, fileExtLabel, loadConversationDetail, messageText, optimisticSends, renderConversationBody, stickProcessLists, updateStreamingTokenRate } from "./js/conversation-body.js";
import { ensureFileBrowser, fileBrowser, filePanelOpen, isFileDrag, loadFileDir, openFilePreview, pendingUploadDir, renderFilePanels, setFilesChrome, uploadFiles } from "./js/files.js";
import { bootReportView, parseReportRoute, renderReportsPanels, reportPanelOpen, setReportsChrome } from "./js/reports.js";
import { maintenanceStepLabel, formatBytes, openSectionedModal } from "./js/settings.js";
import { adoptSnapshot, agentsCache, el, isActiveConversationStatus, preserveSnapshotUnderMaintenance, rememberStaticVersions, schedulesCache, state } from "./js/snapshot.js";
import { noteConversationDetailLoaded, refreshConversationDetail, startEventStream } from "./js/sse.js";
import { DEFAULT_ICONS, actorIcon, iconOf, renderTree } from "./js/tree.js";
import { claimModal, releaseModal } from "./js/modal-guard.js";

// selected = { type: "conversation"|"assistant"|"agent", project, id?, name? }
export let selected = null;

/** selected 的写入口（票 #327 拆分）：tree / files / reports 模块经此更新选中项。 */
export function setSelected(next) {
  selected = next;
}

/**
 * 「点开一个会话」的唯一前端入口（票 #317 AC-3）：会话列表条目点击、
 * 活跃会话弹窗跳转、桌面通知点击都走这里，保证三个入口行为一致。
 * 设置 selected 并重绘之后强制拉一次该会话的增量详情（AC-1/AC-2：
 * 已有详情缓存时按 after 游标只取已知之后的新增，没有缓存时取尾部一批
 * 首载——两条路都不是整段历史全量，ADR 0006 接口形态不变）；同时重置
 * 状态机基线并清掉 stale（AC-4：选中 stale 会话必拉并清除；重复点同一条
 * 会话时，在途请求由 conversationDetailRequests 合并去重，不堆积）。
 * 这次拉取只由「用户选中」动作触发，不给空闲会话引入后台轮询（AC-5）。
 */
function selectConversation(project, conversation) {
  // 会话对象以最新快照/历史缓存为准：通知里捕获的 conv 可能已经陈旧。
  const conv = findConversationById(conversation.id) ?? conversation;
  selected = { type: "conversation", project: conv.project ?? project, id: String(conv.id) };
  setMobilePanel("view");
  render();
  refreshConversationDetail(conv, Date.now());
}

const EXPANDED_PROJECTS_STORAGE_KEY = "pi-box.expanded-projects.v1";

function loadExpandedProjects() {
  try {
    const saved = JSON.parse(localStorage.getItem(EXPANDED_PROJECTS_STORAGE_KEY) || "[]");
    return new Set(Array.isArray(saved) ? saved.filter((name) => typeof name === "string") : []);
  } catch {
    return new Set();
  }
}

export function saveExpandedProjects() {
  try {
    localStorage.setItem(EXPANDED_PROJECTS_STORAGE_KEY, JSON.stringify([...expandedProjects]));
  } catch {
    // localStorage 可能被浏览器策略禁用；此时仍保留当前页面内的展开状态。
  }
}

export let expandedProjects = loadExpandedProjects();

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
const previousConvStatus = new Map();

/** 「面向人类」判定（票 #152 AC-1/AC-5，纯函数）：唯一判据是 humanIntervened——
 *  覆盖语义（票 #149 引入字段，#152 改为「最后一次写入者是不是人类」）：
 *  人类发消息覆盖写 true，非人类写入（定时任务 persistent 复用、派发/回流）
 *  覆盖写 false。不再看 source；老会话缺该字段时后端读取侧按 false 下发
 *  （?? false）→ 视为不需通知。 */
function isHumanFacingConversation(conversation) {
  return conversation?.humanIntervened === true;
}

/** 状态 → 会话行状态点形态映射（票 #150 AC-2/AC-3，纯函数）。
 *  返回 { kind, label }：kind ∈ "running"（绿闪）/ "error"（红静）/ "unread"（蓝静）；
 *  返回 null 表示不渲染状态点元素（空闲且无待读、未知状态、排队等额度）。 */
export function conversationStatusDotPresentation(conversation, { unread = false } = {}) {
  const status = conversation?.status ?? "idle";
  if (status === "running" || status === "waiting-tool") {
    return { kind: "running", label: "运行中" };
  }
  // 票 #381 AC-3：watchdog 判定工具卡死的会话用错误色点，与「模型慢」区分开。
  if (status === "stuck") {
    return { kind: "error", label: "工具卡死（超时异常，已自动处置）" };
  }
  if (status === "error") {
    return { kind: "error", label: "上次运行出错" };
  }
  if (unread && isHumanFacingConversation(conversation)) {
    return { kind: "unread", label: "有新结果未查看，点开对应会话后消失" };
  }
  return null;
}

/** actor 行（助理 / agent）状态 → 会话行状态点形态（票 #329，纯函数）。
 *  复用票 #150 的三色映射；unreadIds 是未读会话 id 集合，trackUnreadConversations
 *  已把集合收窄到「面向人类」的会话，所以这里命中即满足 AC 的「面向人类且未读」。
 *  返回 { kind, label } 或 null（null 表示不渲染圆点元素）。 */
export function actorStatusDotPresentation(actorState, unreadIds) {
  if (!actorState) return null;
  const convIds = (actorState.conversationIds ?? (actorState.conversationId ? [actorState.conversationId] : [])).map(String);
  const unread = convIds.some((id) => unreadIds.has(id));
  // 有待读时构造一个面向人类的会话实体（humanIntervened=true，票 #152 唯一判据），
  // 让映射走蓝静分支；在动 / 出错分支不看该标记。
  const conversation = unread ? { status: actorState.status, humanIntervened: true } : { status: actorState.status };
  return conversationStatusDotPresentation(conversation, { unread });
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
let expandedProjectSchedules = new Set();

// 报告组不在快照里（快照要瘦）：按需拉取 + 短 TTL 缓存。
// 结构：project -> { at, groups }； `${project}/${group}` -> { at, reports }
export let reportGroupsCache = {};
export let reportItemsCache = {};
export const REPORT_CACHE_TTL = 15_000;
// 展开的报告组（key = `${project}/${slug}`），只存内存，不需要跨刷新持久化。
export let expandedReportGroups = new Set();
let scheduleRunsCache = {}; // project -> 最近运行记录

const composerCache = new Map(); // conversation id -> { form, input, btn }
const draftCache = new Map(); // conversation id -> 未发送的输入文本
let viewScrollState = { top: 0, atBottom: true }; // 当前视图的滚动位置
let lastViewKey = "";

// ── 增量渲染基础设施 ────────────────────────────────────────────────────────
// SSE 每 300ms 推送一次快照，变更才推。此前每条消息都会把四栏全量重建，
// 长会话下单个 renderView 就要 200ms+，主线程被占满导致滚动/输入掉帧。
// 以下缓存让 SSE 刷新只做「差异 patch」，不再推倒重建。

// 会话列表节点缓存：conversation id -> { node, dot, titleText, meta, conv }
// 会话状态点/标题变化时只改文本与 class，不重建节点。
const sessionItemNodes = new Map();
// 会话分组节点缓存：分组 key -> details 节点（折叠分组复用）。
const sessionBucketNodes = new Map();
// 抽屉展开/折叠的用户手动选择：分组 key -> 是否展开（票 #160）。
// 列表重渲染时优先沿用这里的用户选择，不再每次强制重置；仅内存态，不跨页面刷新记忆。
const sessionBucketOpen = new Map();
// 会话详情拉取节流状态：conversation id -> { lastFetch, status, stale }。
// status 是「已知状态」基线（详情首载/刷新后才写入，票 #316）；
// stale = 详情可能过期（基线建立后发生过运行态↔空闲态跃迁）。
export const detailRefreshState = new Map();

// 详情重拉节流窗口（毫秒）。运行中的会话需要跟上流式输出，空闲会话只做兜底。
export const DETAIL_POLL_ACTIVE_MS = 500;
const DETAIL_POLL_IDLE_MS = 2000;

export let cfgSettings = { version: 4, defaultModel: null, currentModel: null, sources: [], catalog: [], apis: [] };
/** 更新全局设置快照（供拆分出的 js/settings.js 调用；ESM 导入绑定本身不可重新赋值）。 */
export function setCfgSettings(next) {
  cfgSettings = next;
}
export const MASKED_API_KEY = "********";
const MOBILE_PANELS = new Set(["tree", "sessions", "view", "tasks"]);
let activeMobilePanel = "tree";

export function setMobilePanel(panel) {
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


// ─── 品牌（浏览器标签页标题 / 图标） ────────────────────────────────────────
export const DEFAULT_APP_TITLE = "pi-box · 多 Agent 平台";
export const APP_ICON_MODES = [
  ["default", "默认图标"],
  ["emoji", "Emoji"],
  ["upload", "上传图片"],
];

function escapeXml(value) {
  return String(value).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);
}

/** 由图标偏好算出 <link rel="icon"> 的 href。 */
export function appIconHref(icon) {
  if (icon?.type === "emoji" && icon.emoji) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><text x="32" y="52" font-size="52" text-anchor="middle">${escapeXml(icon.emoji)}</text></svg>`;
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }
  if (icon?.type === "upload") return `/api/branding/icon?v=${icon.version ?? Date.now()}`;
  return "/favicon.svg";
}

/** 应用标题 / 图标 / 主题 / 密度（页面初次加载与保存后都走这里）。 */
export function applyBranding(prefs) {
  if (prefs && typeof prefs === "object") appPrefs = { ...appPrefs, ...prefs };
  updateTitleBadge();
  const link = document.getElementById("app-favicon");
  if (link) link.href = appIconHref(prefs?.appIcon);
  if (prefs?.density) document.body.classList.toggle("density-compact", prefs.density === "compact");
  if (prefs?.theme) document.body.classList.toggle("theme-light", prefs.theme === "light");
}

export async function savePrefsPatch(patch) {
  const r = await fetch("/api/prefs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || "保存失败");
  return r.json();
}

/** 会话是否正在处理中（有正在运行、等待工具、排队中等额度或工具卡死处置中的任务）。 */
function conversationBusy(conversation) {
  return ["running", "waiting-tool", "queued", "stuck"].includes(conversation?.status);
}

/** 票 #180：助理当前生效的名字——快照 assistantByProject[project].name，
 * 缺省回落「助理」。typeof 守卫：单测会把本函数切片到无 state 的最小求值环境。 */
export function assistantDisplayNameFor(project) {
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
  // 票 #314：悬浮引导队列的缓存与已渲染条目一并清掉，不给已删会话留浮层。
  steerQueueCache.delete(key);
  steerRendered.delete(key);
  // 票 #474：已删会话不留乐观发送占位。
  optimisticSends.delete(key);
  // 票 #167：历史会话缓存里可能还持有已删会话的陈旧条目，立即摘除。
  dropConversationFromHistoryCaches(key);
  if (selected?.type === "conversation" && String(selected.id) === key) selected = null;
  if (unreadConversations.delete(key)) saveUnread();
  updateTitleBadge();
}

/** agent 状态 → 中文提示词（用于圆点 tooltip / flash hint）。 */
export function agentStatusLabel(status) {
  return {
    idle: "空闲",
    running: "运行中",
    "waiting-tool": "等待工具结果",
    // 票 #211 AC-5：排队中等额度是独立一档，与 running / waiting-tool / idle 区分开。
    queued: "排队中等额度",
    // 票 #381 AC-3：watchdog 判定工具卡死是独立一档。
    stuck: "工具卡死（超时异常）",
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



export async function refresh() {
  const res = await fetch("/api/state");
  // 票 #188 AC-4：先判 HTTP 状态码。非 2xx 的响应体（错误文案 / 503 维护提示）
  // 不是状态，不得覆盖本地已有状态；保持现状等下一次推送。
  if (!res.ok) return;
  const incoming = preserveSnapshotUnderMaintenance(state, await res.json());
  if (!incoming) return;
  adoptSnapshot(rememberStaticVersions(incoming));
  // 清掉已经删除或重命名的旧项目记录，避免本地状态无限累积。
  const existingProjects = new Set(state?.projects ?? []);
  const restoredProjects = new Set([...expandedProjects].filter((name) => existingProjects.has(name)));
  if (restoredProjects.size !== expandedProjects.size) {
    expandedProjects = restoredProjects;
    saveExpandedProjects();
  }
  render();
}

export function render() {
  // 正在看的会话算已读；清除后本轮 renderTree 就会把未读点去掉。
  if (selected?.type === "conversation" && selected.id
    && unreadConversations.delete(String(selected.id))) {
    saveUnread();
    updateTitleBadge();
  }
  // 票 #444：文件 / 报告面板不再靠 selected.type 门禁（内联展开的树根本身就是入口），
  // 看“面板是否开着”的状态函数（树未收起 + 选中项在当前项目）。
  const filesMode = filePanelOpen();
  const reportsMode = !filesMode && reportPanelOpen();
  setFilesChrome(filesMode);
  setReportsChrome(reportsMode);
  renderStatus();
  renderActiveAgentStrip();
  renderActiveSessionsModal(); // 票 #96/#277：弹窗开着时随全量重绘同步更新
  renderTree();
  if (filesMode) {
    // 文件模式（票 #444）：文件树已内联到左栏（renderTree 内画）；这里只由
    // renderFilePanels 管第二栏元信息 + 第四栏预览。SSE 周期刷新不重绘整树，
    // 避免丢滚动位置和图片重载。ensureFileBrowser 幂等（fileBrowser 已为该项目的实例）。
    ensureFileBrowser(fileBrowser.project);
    renderFilePanels();
    return;
  }
  if (reportsMode) {
    // 报告模式（票 #444）：报告树在左栏内联（renderTree 内画）；第二栏是选中项元信息、第三栏是引导/统计。
    renderReportsPanels();
    return;
  }
  renderSessions();
  renderView();
}

export function renderStatus() {
  // 票 #188 AC-2：只有明确拿到 hasKey === false 才禁用新建项目按钮。
  // 维护态兜底快照 / 加载中 hasKey 可能是 undefined，不能把「不知道」当成「没配」。
  const noKey = state?.hasKey === false;
  document.getElementById("new-project").disabled = noKey;
  renderMaintenanceBanner();
}

/** 维护横幅（票 #188 AC-1/AC-3）：按快照里的 maintenance 标记显隐，步骤文案与清理抽屉共用
 *  maintenanceStepLabel。标记消失（维护结束）后下一次快照渲染时横幅自动移除。 */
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
  const step = m.step ? maintenanceStepLabel(m.step) : "准备中";
  const recovering = m.recovering ? "，故障恢复中" : "";
  banner.textContent = `🔧 维护中（${step}）：界面显示的是最近一次可用数据${recovering}，维护结束后自动恢复。`;
  banner.classList.remove("hidden");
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
 * 判据：只收 actorType === "agent" 且 status ∈ {running, waiting-tool, queued, stuck} 的会话；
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

// ─── 活跃会话弹窗：快照 → 会话树（根=项目分区头，节点=会话）（票 #96 / #277 / #340）──
/** 会话状态 → 弹窗状态描述（票 #340 AC-7，纯函数）。waiting-tool 按后端
 *  statusDetail 细分两档：waiting-subagent →「等待子会话」，否则「等待工具结果」；
 *  queued / running 沿用既有中文文案。「待启动」档（pending）已删（票 #338）。 */
function activeSessionStatusLabel(status, statusDetail = null) {
  if (status === "waiting-tool" && statusDetail === "waiting-subagent") return "等待子会话";
  return {
    running: "运行中",
    "waiting-tool": "等待工具结果",
    queued: "排队中",
    // 票 #381 AC-3：watchdog 判定工具卡死。
    stuck: "工具卡死",
  }[status] ?? status;
}

/** 状态持续时长的紧凑格式（毫秒 → 「37s」/「4m 05s」/「1h 02m」）。票 #211 引入；
 *  票 #340 起用于气泡里的状态持续时长（1s ticker 用 statusSince 现算）。 */
function formatWaitedMs(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** 纯函数（票 #340 AC-2 / AC-8）：SSE 快照 → 活跃会话弹窗的会话树结构。
 * 输入 { conversations, agentsByProject, assistantByProject }（快照契约不动，
 * 只消费 #338 起下发的 model / statusSince / statusDetail）；输出：
 * - sections：每个有活跃会话的项目一段（按项目名排序），{ project, nodes }；
 *   项目分区头（项目图标 + 项目名）即树根（AC-1，渲染层负责）；
 * - 节点 = 会话：{ id, title, name, icon, depth, skeleton, status, statusDetail,
 *   statusSince, sinceLabel, model, guides }。父子关系取会话的 parentConversationId；
 *   只画活跃会话（判据 isActiveConversationStatus，含 queued）及其祖先链；
 *   祖先不在活跃集合时以骨架节点入树（skeleton=true）；找不到父按根层处理，
 *   不丢节点；同级按会话 id 排序，根层 depth 从 1 起。
 * - guides（票 #371 竖向层级引导线）：长度 depth-1 的平铺数组，下标 i ↔ 深度 i+1
 *   的祖先，值 "live" / "skeleton"。渲染层按「祖先深度*16px」画该祖先的子树段竖线：
 *   兄弟线连成一段（含中间嵌套行），子树结束即断开，骨架祖先的段淡化（AC-2/AC-3）。
 * - empty：一整窗没有活跃会话才为空态（空态文案由渲染层沿用）。
 * now 只影响状态持续时长 sinceLabel 的现算值（1s ticker 驱动）。 */
function deriveActiveSessionsModal(snapshot, now = Date.now()) {
  const conversations = Array.isArray(snapshot?.conversations) ? snapshot.conversations : [];
  const agentsByProject = snapshot?.agentsByProject ?? {};
  const assistantByProject = snapshot?.assistantByProject ?? {};

  const convById = new Map();
  for (const conv of conversations) {
    if (conv?.id != null) convById.set(String(conv.id), conv);
  }

  // 活跃集合与项目分区（AC-2）：只收活跃会话所在项目。
  const activeIds = new Set();
  const projectSet = new Set();
  for (const conv of conversations) {
    if (!isActiveConversationStatus(conv?.status)) continue;
    activeIds.add(String(conv.id));
    projectSet.add(conv.project ?? "");
  }

  const byId = (a, b) => (Number(a) || 0) - (Number(b) || 0);
  const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

  /** 节点显示名：agent 会话取 actorName / agentPath 末段（AC-3）；
   *  助理会话恒取当前助理名 assistantDisplayNameFor(project)，不读 actorName
   *  （#370 / ADR 0017：助理有且仅有一个名字）。 */
  const nodeName = (conv) => {
    if (conv.actorType === "assistant") return assistantDisplayNameFor(conv.project ?? "");
    return conv.actorName || conv.agentPath?.split("/").pop() || conv.agentPath || `会话 #${conv.id}`;
  };
  /** 节点头像 = agent 图标；助理会话取 assistantByProject 的图标 / 缺省助理图标。 */
  const nodeIcon = (conv) => {
    const project = conv.project ?? "";
    if (conv.actorType === "assistant") {
      return assistantByProject[project]?.icon || DEFAULT_ICONS.assistant;
    }
    const entries = Array.isArray(agentsByProject[project]) ? agentsByProject[project] : [];
    return entries.find((entry) => entry?.path && entry.path === conv.agentPath)?.icon
      || DEFAULT_ICONS.agent;
  };

  const nodesByKey = new Map(); // "project\0id" → 节点（共享祖先只建一份）
  const rootsByProject = new Map(); // project → 根层节点[]

  for (const conv of conversations) {
    if (!activeIds.has(String(conv.id))) continue;
    const project = conv.project ?? "";
    if (!rootsByProject.has(project)) rootsByProject.set(project, []);
    // 派生链 [自己, 直接父, …, 根]；找不到父（null / 不在快照）即止，按根层处理。
    const chain = [];
    const seen = new Set();
    let cursor = conv;
    while (cursor && !seen.has(String(cursor.id))) {
      seen.add(String(cursor.id));
      chain.push(cursor);
      const parentId = cursor.parentConversationId;
      cursor = parentId != null && parentId !== "" ? convById.get(String(parentId)) ?? null : null;
    }
    // 从根端向自己挂载；从根端往下找到第一个还没挂进树的祖先，
    // 从它开始挂（共享祖先只挂一份、不重复建）。
    const keyOf = (conv) => `${project}\u0000${String(conv.id)}`;
    let linkFrom = chain.length - 1;
    while (linkFrom >= 0 && nodesByKey.has(keyOf(chain[linkFrom]))) linkFrom -= 1;
    let attachTo = linkFrom + 1 < chain.length ? nodesByKey.get(keyOf(chain[linkFrom + 1])) : null;
    for (let i = linkFrom; i >= 0; i -= 1) {
      const conv = chain[i];
      const node = {
        id: conv.id,
        title: conversationDisplayTitle(conv),
        name: nodeName(conv),
        icon: nodeIcon(conv),
        status: conv.status ?? null,
        statusDetail: conv.statusDetail ?? null,
        statusSince: conv.statusSince ?? null,
        sinceLabel: conv.statusSince != null
          ? `已 ${formatWaitedMs(now - conv.statusSince)}`
          : null,
        model: conv.model ?? null,
        skeleton: !activeIds.has(String(conv.id)),
        children: [],
      };
      nodesByKey.set(keyOf(conv), node);
      if (attachTo) attachTo.children.push(node);
      else rootsByProject.get(project).push(node);
      attachTo = node;
    }
  }

  const sections = [];
  for (const project of [...projectSet].sort(byName)) {
    const nodes = [];
    // guides 按祖先链派生（票 #371）：每个祖先贡献一段竖线，骨架祖先的段取 "skeleton"。
    const walk = (node, depth, ancestors) => {
      node.depth = depth;
      node.guides = ancestors.map((anc) => (anc.skeleton ? "skeleton" : "live"));
      nodes.push(node);
      for (const child of [...node.children].sort((a, b) => byId(a.id, b.id))) {
        walk(child, depth + 1, [...ancestors, node]);
      }
    };
    for (const root of [...(rootsByProject.get(project) ?? [])].sort((a, b) => byId(a.id, b.id))) {
      walk(root, 1, []);
    }
    sections.push({ project, nodes: nodes.map(({ children: _children, ...node }) => node) });
  }
  return { sections, empty: sections.length === 0 };
}

/** 弹窗内容签名（票 #107）：派生结构全量 JSON 序列化 + 气泡开关态。
 *  全量序列化让会话标题、节点 name/icon 天然进签名：会话重命名
 *  （renameConversation 只改 title，id/status 不变）必然改变签名并触发
 *  DOM 重建，弹窗不会停留在旧标题上。抽成独立纯函数是为单测留 seam：
 *  单测注入固定 now（派生里的时长由 now 现算）钉住「title/name/icon
 *  变化 → 签名变化、同快照 → 签名不变」的契约。 */
function activeSessionsModalSignature(derived, bubbleConvId) {
  return JSON.stringify({ derived, bubble: bubbleConvId });
}













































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

/** 标题前缀显示未读条数；没有未读就还原成偏好的标题。
 *  票 #424 AC-2：开关关闭时标题文本保留，只是不加数字前缀。
 *  导出给设置页（票 #424）：切换开关后立即重刷标题，不等下一次状态跃迁。 */
export function updateTitleBadge() {
  const base = appPrefs?.appTitle || DEFAULT_APP_TITLE;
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
  return "已回复，点开查看结果";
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

/** 点通知回到该会话：项目要展开，并走统一选中入口（票 #317 AC-3）。 */
function openConversationFromNotification(conv) {
  if (!conv?.project) return;
  expandedProjects.add(conv.project);
  selectConversation(conv.project, conv);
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

export async function loadContextSummary(id, { force = false } = {}) {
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





// ─── 会话列表按时间分桶（票 #160 / 父 spec #159；票 #363 基准改为最后活跃时间） ───
// 阈值为写死常量（spec 决策，本期不提供配置）：
// 默认区 = 待读 ∪ 活跃 ∪ 3 小时内活跃的普通会话；
// 抽屉 = 一天以内（3 小时～1 天）、一周以内（1 天～7 天）、更早（> 7 天或无合法时间）。
const SESSION_BUCKET_FRESH_MS = 3 * 3600 * 1000;
const SESSION_BUCKET_DAY_MS = 86400000;
const SESSION_BUCKET_WEEK_MS = 7 * 86400000;
// 抽屉自上而下顺序：一天以内 → 一周以内 → 更早。
const SESSION_DRAWER_DEFS = [
  ["withinDay", "一天以内"],
  ["withinWeek", "一周以内"],
  ["older", "更早"],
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
function bucketSessions(conversations, { now = Date.now(), isUnread } = {}) {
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
    drawers: SESSION_DRAWER_DEFS.map(([key, label]) => ({ key, label, items: groups[key].sort(byActivityDesc) })),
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
// actorKey -> { items: Map<id, conv>, done: boolean, fetchedAt: number }
export const convHistoryCache = new Map();
let convHistoryInflight = null;

// 新建会话的乐观并入（票 #384 AC-1/AC-2）：POST /api/role-conversations 已在服务端落库，
// 但 /api/state 走 staticFresh 重建要 1-2 秒，在途期间的旧快照/SSE 帧里没有新会话，
// renderSessions/renderConversation 会把刚选中的会话误报成「会话已不存在」。
// 创建成功后先并入占位会话，快照带出同 id 的真实会话时由 prunePendingConversations 移除。
// id -> 占位会话（只带渲染所需字段）。
export const pendingConversations = new Map();

/** 快照会话列表是否为不完整子集（票 #385 AC-3：消费 convCoverage）。
 *  服务端随瘦身列表下发 { total, included, rule }；included < total 时
 *  列表缺历史会话，客户端必须按 actor 补拉。convCoverage 缺失或字段非法
 *  视为完整（不补拉）：服务端契约保证瘦身列表必带该标记。 */
function convSnapshotIncomplete(snapshot) {
  const coverage = snapshot?.convCoverage;
  if (!coverage || typeof coverage !== "object") return false;
  return typeof coverage.included === "number"
    && typeof coverage.total === "number"
    && coverage.included < coverage.total;
}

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

/** 合并后的 actor 会话列表：历史缓存 ∪ 快照通道 ∪ 新建占位（同 id 快照字段优先）。 */
function actorConversationList(actor) {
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
function findConversationById(id) {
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
function trackPendingConversation(actor, id) {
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
function dropConversationFromHistoryCaches(id) {
  const key = String(id);
  for (const entry of convHistoryCache.values()) entry.items.delete(key);
  pendingConversations.delete(key);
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
    selectConversation(entry.conv.project, entry.conv);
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

export function renderSessions() {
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
    // 票 #264：未选中 actor → 身份条隐藏（不删节点）；列表仍显示空提示。
    const contextBar = document.getElementById("session-context");
    if (contextBar) contextBar.hidden = true;
    body.replaceChildren(el("div", "session-empty", "请在第一栏选择一个助理或 Agent，这里会显示它的全部会话。"));
    sessionItemNodes.clear();
    sessionBucketNodes.clear();
    return;
  }
  // 票 #264：身份条在 panel-head 里，只 patch 内容/显隐，不重建栏头。
  const contextBar = document.getElementById("session-context");
  if (contextBar) {
    contextBar.hidden = false;
    contextBar.replaceChildren(
      el("strong", "", `${actorIcon(actor.project, actor.actorType, actor.actorName)} ${actor.actorType === "assistant" ? assistantDisplayNameFor(actor.project) : actor.actorName}`),
      el("span", "", actor.project),
    );
    if (nestedActor) contextBar.appendChild(el("span", "muted", "嵌套 Agent 只能由上级派发，不能直接建会话"));
  }
  const conversations = actorConversationList(actor);
  // 票 #385 AC-3：消费 convCoverage——快照标记为不完整子集（included < total）
  // 时才异步补拉该 actor 的历史会话，拉到后重绘（#167 AC-2）；
  // TTL 内 done 缓存由 ensureConvHistory 复用，不重复打接口。
  if (convSnapshotIncomplete(state)) {
    void ensureConvHistory(actor).then((refreshed) => {
      if (!refreshed) return;
      const current = actorFromSelection();
      if (current && actorConvCacheKey(current) === actorConvCacheKey(actor)) renderSessions();
    });
  }
  if (conversations.length === 0) {
    // 票 #264 评审 F-1：切到零会话 actor 时旧会话行/抽屉不能残留——整体清空。
    body.replaceChildren(el("div", "session-empty", actor.actorType === "agent" ? "这个 Agent 还没有会话；助理首次派发任务后会自动创建。" : "暂无会话。"));
    sessionItemNodes.clear();
    sessionBucketNodes.clear();
    return;
  }
  // 非空分支：先移除残留的空态占位，再增量渲染会话条目。
  for (const child of [...body.children]) {
    if (child.className === "session-empty") child.remove();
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
    // 票 #384 AC-1/AC-2：乐观并入新会话 + 失效历史缓存后立即本地渲染——
    // 第二栏马上出现新条目、第三栏马上显示空对话区，不等待 /api/state（staticFresh 重建 1-2 秒）。
    trackPendingConversation(actor, result.conversationId);
    render();
    await refresh();
  } catch (error) {
    alert(error.message);
  } finally {
    button.textContent = oldText;
    button.disabled = !actorFromSelection();
  }
};

// ─── 第三栏：对话 / 配置视图 ────────────────────────────────────────────────
export function renderView() {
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
  // 必须遍历 childNodes 而不是 children：children 只含 Element，
  // 会漏掉 view.textContent = ... 写入的文本节点（#430 残留「选择一个会话」等）。
  for (const child of [...view.childNodes]) {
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

export function formatDateTime(value) {
  if (!value) return "—";
  try { return new Date(value).toLocaleString("zh-CN", { hour12: false }); } catch { return value; }
}

export function formatMessageTime(value) {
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

/** 票 #454 AC-1/AC-2：只改 enabled 的后端调用（不进编辑弹窗）。
 * 失败时抛中文错误，由调用方展示。 */
async function setScheduleEnabled(project, id, enabled) {
  const response = await fetch("/api/schedules/enabled", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ project, id, enabled }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "切换启用状态失败");
  return result;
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
    // 票 #454 AC-1：徽标本身即可点的启用/停用开关——不进编辑弹窗就能切换。
    const enabledNow = Boolean(schedule.enabled);
    const badge = el("button", enabledNow ? "schedule-badge enabled" : "schedule-badge", enabledNow ? "已启用" : "已停用");
    badge.type = "button";
    badge.title = enabledNow ? "点击停用" : "点击启用";
    badge.onclick = async () => {
      badge.disabled = true;
      try {
        await setScheduleEnabled(project, schedule.id, !enabledNow);
        await reloadSchedules(project);
        fillScheduleList(body, project, schedulesCache[project] ?? []);
      } catch (error) {
        badge.disabled = false;
        card.appendChild(el("div", "form-status err", `❌ ${error.message}`));
      }
    };
    title.appendChild(badge);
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
  // 票 #473（AC-1）：同一任务日志弹窗已打开时忽略重复点击；关闭后释放。
  const key = `schedule-log:${project}:${schedule.id}`;
  if (!claimModal(key)) return;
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
  const dismiss = () => { releaseModal(key); overlay.remove(); };
  close.onclick = dismiss;
  actions.append(reload, close);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  overlay.onclick = (event) => {
    if (event.target === overlay) dismiss();
  };
  document.body.appendChild(overlay);
  await load("");
}

function openScheduleEditor(project, existing = null) {
  // 票 #473（AC-1）：同一入口（同任务 / 新建）已打开时忽略重复点击。
  const key = `schedule-editor:${project}:${existing?.name ?? "new"}`;
  if (!claimModal(key)) return;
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
  // 所有关闭路径（取消 / 遮罩 / 删除或保存成功）统一走 dismiss，确保释放防重入口。
  const dismiss = () => { releaseModal(key); overlay.remove(); };
  if (existing) {
    const remove = el("button", "btn-danger", "删除");
    remove.onclick = async () => {
      if (!confirm(`确认删除定时任务“${existing.name}”？`)) return;
      const response = await fetch("/api/schedules/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project, id: existing.id }) });
      if (!response.ok) return status.textContent = `❌ ${(await response.json()).error}`;
      dismiss();
      selected = { type: "project", project };
      expandedProjectSchedules.add(project);
      await reloadSchedules(project);
      render();
    };
    actions.appendChild(remove);
  }
  const cancel = el("button", "btn-secondary", "取消");
  cancel.onclick = dismiss;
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
    dismiss();
    selected = { type: "project", project, scheduleId: result.schedule.id };
    expandedProjectSchedules.add(project);
    await reloadSchedules(project);
    render();
  };
  actions.append(cancel, save);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  overlay.onclick = (event) => { if (event.target === overlay) dismiss(); };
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

/** 项目设置弹窗：票 #475 改用 openSectionedModal 骨架，
 * 与助理 / Agent 设置弹窗同一套（modal-head + 左侧导航 + Esc/遮罩关闭）。 */
export function openProjectSettings(project) {
  // 票 #473（AC-1）：同一项目设置弹窗已打开时忽略重复点击。
  const key = `project-settings:${project}`;
  if (!claimModal(key)) return;
  let shell;
  let renamed = false;
  // 改名后整块重画，标题跟着更新：关掉当前弹窗再按新名字重开。
  // onClose 在改名路径不再 refresh，统一由保存流程（buildProjectNameForm）触发，
  // 与改造前行为一致。
  const onRenamed = async (newName) => {
    renamed = true;
    shell.close();
    openProjectSettings(newName);
  };
  // 项目已不存在时（与改造前 buildProjectSettings 的行为对齐）只展提示。
  const sections = state.projects.includes(project)
    ? [
        { id: "project", label: "⚙ 项目", render: (container) => buildProjectNameForm(container, project, { onRenamed }) },
        { id: "reports", label: "📄 报告功能", render: (container) => buildReportsToggle(container, project) },
        { id: "schedules", label: "⏰ 定时任务", render: (container) => buildScheduleSection(container, project) },
      ]
    : [
        { id: "project", label: "⚙ 项目", render: (container) => container.appendChild(el("div", "muted", "（项目已不存在）")) },
      ];
  shell = openSectionedModal({
    title: `${iconOf("project", project)} 项目设置 · ${project}`,
    sections,
    releaseKey: key,
    onClose: () => { if (!renamed) refresh(); },
  });
  const closeBtn = el("button", "btn-secondary", "关闭");
  closeBtn.type = "button";
  closeBtn.onclick = shell.close;
  shell.foot.appendChild(closeBtn);
}

/**
 * 第三栏的项目设置面板：单列堆叠（改名 / 报告开关 / 定时任务）。
 * 票 #475：内容拆成三个子块（buildProjectNameForm / buildReportsToggle /
 * buildScheduleSection），弹窗版按 section 分屏复用同一份子块；
 * 第三栏仍由本函数单列组合，DOM 输出与拆分前一致。
 */
function buildProjectSettings(container, oldName, { onRenamed } = {}) {
  if (!state.projects.includes(oldName)) {
    container.appendChild(el("div", "muted", "（项目已不存在）"));
    return;
  }
  const form = el("div", "view-form project-settings-form");
  buildProjectNameForm(form, oldName, { onRenamed });
  buildReportsToggle(form, oldName);
  buildScheduleSection(form, oldName);
  container.appendChild(form);
}

/** 项目名称表单 + 保存 / 删除按钮（票 #475 从 buildProjectSettings 拆出）。 */
function buildProjectNameForm(parent, oldName, { onRenamed } = {}) {
  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.value = oldName;
  nameInput.placeholder = "项目名（字母/数字/-/_）";
  parent.appendChild(formRow("项目名称", nameInput));
  parent.appendChild(el("div", "muted", "保存后会同时重命名工作区目录，并更新该项目所有会话的工作目录。"));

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
  parent.appendChild(bar);
}

/** 「启用报告功能」开关 + hint（票 #475 从 buildProjectSettings 拆出）。 */
function buildReportsToggle(parent, oldName) {
  // 票 #452：报告功能开关（默认关）。改动立即保存，左栏入口与报告 API 随之生效。
  const reportsToggle = document.createElement("input");
  reportsToggle.type = "checkbox";
  reportsToggle.checked = state?.projectReportsEnabled?.[oldName] === true;
  const reportsHint = el("span", "muted", "关闭时隐藏左栏「📊 报告」入口并停用报告接口；已有报告数据保留。");
  reportsToggle.onchange = async () => {
    reportsToggle.disabled = true;
    reportsHint.textContent = "正在保存…";
    try {
      const response = await fetch("/api/projects/reports-enabled", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project: oldName, reportsEnabled: reportsToggle.checked }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "保存失败");
      reportsHint.textContent = "已保存，左栏报告入口随之更新。";
      await refresh();
    } catch (error) {
      reportsToggle.checked = state?.projectReportsEnabled?.[oldName] === true;
      reportsHint.textContent = `❌ ${error.message}`;
    } finally {
      reportsToggle.disabled = false;
    }
  };
  parent.appendChild(formRow("启用报告功能", reportsToggle));
  parent.appendChild(reportsHint);
}

/** 定时任务 details 块：列表 + 新建入口 + 异步刷新（票 #475 从 buildProjectSettings 拆出）。 */
function buildScheduleSection(parent, oldName) {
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
  parent.appendChild(scheduleSection);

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
  // 票 #473（AC-1）：同一项目删除弹窗已打开时忽略重复点击。
  const key = `project-delete:${project}`;
  if (!claimModal(key)) return;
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
  // 所有关闭路径（取消 / 遮罩 / 删除成功）统一走 dismiss，确保释放防重入口。
  const dismiss = () => { releaseModal(key); overlay.remove(); };
  const cancel = el("button", "btn-secondary", "取消");
  cancel.onclick = dismiss;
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
    dismiss();
    expandedProjects.delete(project);
    saveExpandedProjects();
    selected = null;
    await refresh();
  };
  actions.append(cancel, confirmDelete);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  overlay.onclick = (event) => { if (event.target === overlay) dismiss(); };
  document.body.appendChild(overlay);
  input.focus();
}









// ─── 本轮耗时 / 步骤耗时 / 估算 token 速率（票 #273，父 spec #270） ────────
// 全部是纯前端计算：会话详情是 500ms 轮询快照，没有 token 级流，速率只能按
// 「两次快照间流式文本的估算 token 增量 / 时间差」推算，界面上一律标注估算；
// 没有数据时不显示（不显示 0 / NaN）。



































// ── 会话正文渲染：首帧只画最后一个对话轮次，其余在空闲时段分片前插（票 #55）─────
// - 首帧：只渲染最后一个对话轮次 → 立刻可交互（AC-1/AC-2）；
// - 分片：更早的轮次进 pending，空闲时段（requestIdleCallback / setTimeout）一小片一小片
//   前插到已有内容之前，每片之间让出主线程 → 不出现 > 50ms 的长任务（AC-3）；
// - 前插：之前插入多少高度，就把 scrollTop 补回多少（视觉不跳动，AC-4）；
// - 增量：运行状态跃迁仍是「替换最后一个 turn 的节点 + 追加新 turn」，不整段重建（AC-5）。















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
  // 票 #473（AC-1）：同一会话的提示词弹窗已打开时忽略重复点击。
  const key = `prompt-modal:${conv.id}`;
  if (!claimModal(key)) return;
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
    releaseModal(key);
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
      // 票 #316 AC-2：首载成功后建立「已知状态」基线，状态机从此可判 stale。
      // 取基线时用**此刻** state 里的最新 status（票 #316 findings F-2）：
      // 加载在途期间快照可能已前进，渲染时刻捕获的 conv.status 会短暂记错。
      // 快照里已无此会话（加载期间被删）：不建基线，按「未知」处理（AC-2）。
      const latest = (state?.conversations ?? []).find((c) => String(c.id) === String(conv.id));
      if (latest) noteConversationDetailLoaded(String(conv.id), latest.status);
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
  // 票 #314：悬浮引导队列贴着输入区上沿（插在 composer 表单之前，不遮住输入区）。
  syncSteerQueue(String(conv.id), view, composer.form).catch(() => {});
}

// ─── 票 #314：悬浮引导队列（贴输入区上沿，非 modal、不遮输入区） ───────────
// 引导（steer）发出后不再消失：待结算的引导以悬浮条目叠在输入区上方，
// 内容来自服务端只读接口 /api/steering-queue（刷新页面 / SSE 重推后仍一致）；
// 某条 placed 时播放「插入会话流」动画后从队列消失；撤回的文本回填输入框继续编辑。

/** 队列刷新节流：renderView 每个 SSE tick 都会跑，不节流会高频打只读接口。 */
const STEER_QUEUE_STALE_MS = 2500;

/** 插入动画时长（毫秒）：必须与 style.css 的 steer-insert keyframes 时长一致。 */
const STEER_PLACING_MS = 420;

/** convKey → { fetchedAt, queue }：最近一次成功拉到的服务端队列快照。 */
const steerQueueCache = new Map();

/** convKey → Map(submissionId → 悬浮条目节点)：当前渲染中的悬浮条目。 */
const steerRendered = new Map();

/** 正在播放插入动画的 submissionId（防重复播放 / 防被 diff 误摘）。 */
const steerAnimating = new Set();

/** 悬浮容器是单例：跟随选中会话移动，插在 composer 表单之前。 */
let steerBoxEl = null;

/** 悬浮容器当前展示的会话（切会话时据此清空旧队列，AC-6）。 */
let steerBoxConvKey = null;

function steerQueueBox() {
  if (!steerBoxEl) {
    steerBoxEl = el("div", "steer-queue");
    steerBoxEl.hidden = true;
  }
  return steerBoxEl;
}

/** AC-1/AC-4：队列行 → 视图模型。服务端只返回 queued / placed 两种状态。 */
function steerQueueRowView(row) {
  const status = row?.status === "placed" ? "placed" : "queued";
  return {
    submissionId: String(row?.submissionId ?? ""),
    text: String(row?.text ?? ""),
    status,
    /** AC-4：只有 queued 条目能撤回；placed 条目只播插入动画。 */
    canAbort: status === "queued",
  };
}

/** AC-4：撤回响应 → UI 动作（refill=回填输入框 / placed=播插入动画 / error=可见错误且条目保留）。 */
function steerAbortOutcome(response) {
  if (!response || response.ok !== true) {
    return { kind: "error", message: response?.error || "撤回失败：服务未返回成功" };
  }
  if (response.result === "aborted") return { kind: "refill" };
  if (response.result === "already_placed") return { kind: "placed" };
  if (response.result === "settled") return { kind: "error", message: "撤回失败：这条引导已被会话处理" };
  if (response.result === "not_found") return { kind: "error", message: "撤回失败：这条引导已不存在" };
  return { kind: "error", message: `撤回失败：未知状态 ${String(response.result)}` };
}

/** AC-4：撤回文本回填到输入框已有草稿之前；两者以换行分隔（绝不自动重发）。 */
function steerRefillText(current, text) {
  const cur = String(current ?? "");
  const value = String(text ?? "");
  return cur.trim() ? `${value}\n${cur}` : value;
}

/** AC-6：没有任何可见条目时整体隐藏（不占位；播动画中的条目仍算可见）。 */
function updateSteerBoxVisibility(box) {
  box.hidden = box.childNodes.length === 0;
}

/** 单个悬浮条目：「引导」标识 + 文本 + 撤回按钮（仅 queued）+ 错误提示（默认隐藏）。 */
function createSteerItemEl(convKey, view) {
  const item = el("div", "steer-item");
  item.dataset.steerId = view.submissionId;
  item.appendChild(el("span", "steer-item-badge", "引导"));
  item.appendChild(el("span", "steer-item-text", view.text));
  if (view.canAbort) {
    const abortBtn = el("button", "steer-item-abort", "撤回");
    abortBtn.type = "button";
    abortBtn.title = "撤回这条引导：文本回到输入框继续编辑";
    abortBtn.onclick = () => abortSteerItem(convKey, item, view.text);
    item.appendChild(abortBtn);
  }
  const errorEl = el("div", "steer-item-error");
  errorEl.hidden = true;
  item.appendChild(errorEl);
  return item;
}

/** AC-4：失败提示显示在悬浮条目内部（可见，且悬浮项不丢）。 */
function showSteerItemError(item, message) {
  const errorEl = item.querySelector?.(".steer-item-error");
  if (!errorEl) return;
  errorEl.textContent = message;
  errorEl.hidden = false;
}

/** AC-4：撤回一条悬浮引导。成功 → 条目消失、文本回填输入框；
 *  already_placed → 按 AC-3 播插入动画；失败 → 可见错误且悬浮项保留。 */
async function abortSteerItem(convKey, item, text) {
  const abortBtn = item.querySelector?.(".steer-item-abort");
  if (abortBtn) abortBtn.disabled = true;
  try {
    const res = await fetch("/api/steering-queue/abort", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: convKey, submissionId: item.dataset.steerId }),
    });
    const data = await res.json().catch(() => ({}));
    const outcome = steerAbortOutcome(
      res.ok ? data : { ...data, ok: false, error: data.error || `撤回失败（HTTP ${res.status}）` },
    );
    if (outcome.kind === "refill") {
      item.remove();
      // 服务端队列已变化：作废缓存，下次渲染强制重拉，避免悬浮项残留。
      steerQueueCache.delete(convKey);
      updateSteerBoxVisibility(steerQueueBox());
      const composer = composerCache.get(convKey);
      if (composer) {
        composer.input.value = steerRefillText(composer.input.value, text);
        // 走输入框自身的 input 监听：草稿缓存、自增长高、按钮门控一并跟上。
        composer.input.dispatchEvent?.(new Event("input"));
        composer.input.focus?.();
      }
    } else if (outcome.kind === "placed") {
      // 服务端队列已变化：作废缓存，防新鲜期内旧快照把已摘除条目
      // 重建回悬浮框并重播插入动画（与 refill 分支同一动机）。
      steerQueueCache.delete(convKey);
      startSteerPlacing(convKey, item);
    } else {
      if (abortBtn) abortBtn.disabled = false;
      showSteerItemError(item, outcome.message);
    }
  } catch (error) {
    if (abortBtn) abortBtn.disabled = false;
    showSteerItemError(item, error?.message ?? String(error));
  }
}

/** AC-3：播「插入会话流」过渡动画，结束后从悬浮队列摘除节点；
 *  同时强刷会话详情，让该条用户消息出现在会话流里。 */
function startSteerPlacing(convKey, item) {
  const id = item.dataset?.steerId;
  if (id && steerAnimating.has(id)) return;
  if (id) steerAnimating.add(id);
  item.classList.add("steer-item-placing");
  const abortBtn = item.querySelector?.(".steer-item-abort");
  if (abortBtn) abortBtn.disabled = true;
  const finish = () => {
    item.remove();
    if (id) steerAnimating.delete(id);
    steerRendered.get(convKey)?.delete(id);
    // 条目摘除后可能已无可见项：立即收起，不等下次同步（避免空框占位）。
    updateSteerBoxVisibility(steerQueueBox());
  };
  item.addEventListener?.("animationend", finish, { once: true });
  // 兜底：animationend 不触发（减少动态效果偏好 / 节点先被摘走）时也不残留浮层节点。
  setTimeout(finish, STEER_PLACING_MS + 150);
  refreshDetailAfterSteerPlaced(convKey);
}

/** AC-3：placed 后强刷会话详情（与 SSE 路径同一函数），用户消息进会话流。 */
function refreshDetailAfterSteerPlaced(convKey) {
  loadConversationDetail(convKey, { force: true }).then(() => {
    if (selected?.type === "conversation" && String(selected.id) === convKey) renderView();
  }).catch(() => {});
}

/** AC-2/AC-3/AC-6：按服务端队列 diff 渲染悬浮队列。
 *  - 新 queued 条目按发送顺序自上而下追加；
 *  - 已渲染的 queued 条目变为 placed → 播插入动画并从队列消失；
 *  - 不再出现在队列里（且未播动画）的悬浮条目直接摘除；
 *  - 没有任何可见条目时整体隐藏（AC-6，不占位）。 */
function renderSteerQueueBox(box, convKey, queue) {
  let items = steerRendered.get(convKey);
  if (!items) {
    items = new Map();
    steerRendered.set(convKey, items);
  }
  const seen = new Set();
  for (const row of Array.isArray(queue) ? queue : []) {
    const view = steerQueueRowView(row);
    if (!view.submissionId) continue;
    const existing = items.get(view.submissionId);
    if (!existing) {
      // 刷新页面后服务端仍列着的 placed 历史条目不再悬浮展示，只播实时 placed 的动画。
      if (view.status !== "queued") continue;
      seen.add(view.submissionId);
      const item = createSteerItemEl(convKey, view);
      items.set(view.submissionId, item);
      box.appendChild(item);
      continue;
    }
    if (view.status === "placed") {
      items.delete(view.submissionId);
      startSteerPlacing(convKey, existing);
      continue;
    }
    seen.add(view.submissionId);
    box.appendChild(existing); // appendChild 会移动已有节点：保持按发送顺序叠放
  }
  for (const [id, item] of [...items]) {
    if (!seen.has(id)) {
      item.remove();
      items.delete(id);
    }
  }
  // AC-6：空队列不占位（播动画中的条目仍在 childNodes 里，动画期间保持可见）。
  updateSteerBoxVisibility(box);
}

/** 拉取服务端队列并 diff 渲染。缓存新鲜（≤ STEER_QUEUE_STALE_MS）时不重复请求。 */
async function syncSteerQueue(convKey, view, anchor) {
  const box = steerQueueBox();
  if (steerBoxConvKey !== convKey) {
    steerBoxConvKey = convKey;
    box.innerHTML = ""; // AC-6：会话切换时悬浮队列跟随所选会话，清掉旧会话条目
  }
  if (anchor && anchor.parentElement === view) view.insertBefore(box, anchor);
  else if (box.parentElement !== view) view.appendChild(box);
  let record = steerQueueCache.get(convKey);
  if (!record || Date.now() - record.fetchedAt > STEER_QUEUE_STALE_MS) {
    try {
      const res = await fetch(`/api/steering-queue?conversationId=${encodeURIComponent(convKey)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `引导队列加载失败（HTTP ${res.status}）`);
      record = { fetchedAt: Date.now(), queue: Array.isArray(data.queue) ? data.queue : [] };
      steerQueueCache.set(convKey, record);
    } catch {
      // 拉取失败：保留已渲染的队列（旧比没有强）；从未渲染过则不显示。
    }
  }
  // fetch 期间可能已切换会话：旧会话的结果直接丢弃。
  if (steerBoxConvKey !== convKey) return;
  renderSteerQueueBox(box, convKey, record?.queue ?? []);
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
      const attachments = pending.filter((item) => !item.uploading && item.path).map((item) => ({ path: item.path, name: item.name, size: item.size, isImage: item.isImage, mimeType: item.mimeType }));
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
      let optimistic = null;
      try {
        // 票 #474：乐观插入用户气泡 + 「正在等待响应」占位，不等 SSE / 详情刷新；
        // steer 走服务端队列通道，不在本票范围（不插乐观条目）。
        if (whenBusy !== "steer") {
          optimistic = addOptimisticSend(convKey, {
            text: content,
            attachments: attachments.map((item) => ({ path: item.path, name: item.name, size: item.size, inline: item.isImage, mimeType: item.mimeType })),
          });
        }
        const res = await fetch("/api/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: convKey, content, whenBusy, attachments: attachments.map((item) => ({ path: item.path })) }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || "发送失败");
        }
        // 票 #314：引导进入服务端队列，立即强刷悬浮队列（内容以服务端只读接口为准）。
        if (whenBusy === "steer") {
          steerQueueCache.delete(convKey);
          if (form.parentElement) syncSteerQueue(convKey, form.parentElement, form).catch(() => {});
        }
      } catch (error) {
        // 票 #474 AC-3：失败先撤掉本次的乐观占位，再还草稿/附件。
        if (optimistic) dropOptimisticSend(convKey, optimistic);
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

export function formRow(label, control) {
  const row = el("div", "form-row");
  row.appendChild(el("label", "", label));
  row.appendChild(control);
  return row;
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
export function renderActiveAgentStrip() {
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

// ─── 活跃会话弹窗（票 #96 / #277 / #340）：会话树 + 状态圆点 + 气泡详情 ──
/** 当前打开气泡的会话 id（字符串归一）；再点同一节点、点空白或关弹窗时复位（票 #340 AC-6）。 */
let activeSessionsBubbleConvId = null;

function openActiveSessionsModal(focus) {
  const modal = document.getElementById("active-sessions-modal");
  if (!modal) return;
  // 票 #473（AC-1）：弹窗已打开时忽略重复点击。
  if (!modal.classList.contains("hidden")) return;
  const body = document.getElementById("active-sessions-body");
  if (body) {
    body.dataset.focusProject = focus?.project ?? "";
    body.dataset.focusAgentPath = focus?.agentPath ?? "";
    body.dataset.signature = ""; // 打开时强制重建，并定位到 focus 项目
  }
  activeSessionsBubbleConvId = null;
  modal.classList.remove("hidden");
  // 票 #340 AC-6：弹窗打开期间点空白处（含弹窗内空白）关闭气泡。
  // 节点点击已 stopPropagation，不会在弹出的同时被同一事件关掉。
  document.addEventListener("click", onActiveSessionsBlankClick);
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

/** 弹窗打开期间随 SSE 快照实时更新（AC-9）：内容签名（含状态持续时长与气泡
 * 开关态）没变不动 DOM；重建时保持滚动位置（打开时定位 focus 项目，之后恢复原位），
 * 不被高频推送冲掉。票 #340：节点 = 会话，非骨架节点点击弹气泡。 */
export function renderActiveSessionsModal() {
  const modal = document.getElementById("active-sessions-modal");
  if (!modal || modal.classList.contains("hidden")) return;
  const body = document.getElementById("active-sessions-body");
  const scroll = body?.parentElement; // .modal-body 是滚动容器
  if (!body || !scroll) return;
  const derived = deriveActiveSessionsModal(state);
  // 签名含状态持续时长（now 派生）：时长跳动时每秒重建一次，
  // 其余情况内容没变就不动 DOM（AC-9）。
  const signature = activeSessionsModalSignature(derived, activeSessionsBubbleConvId);
  if (body.dataset.signature === signature) return;
  const prevScroll = scroll.scrollTop;
  body.dataset.signature = signature;
  while (body.firstChild) body.removeChild(body.firstChild);
  if (derived.empty) {
    // 空态：整窗没有任何活跃会话（AC-1，沿用既有文案）。
    body.className = "active-sessions-placeholder";
    body.textContent = "当前没有正在运行的会话";
    scroll.scrollTop = 0;
    return;
  }
  body.className = "";
  let bubbleRendered = false;
  for (const section of derived.sections) {
    const sectionEl = el("div", "active-sessions-section");
    sectionEl.dataset.project = section.project;
    // 树根 = 项目（项目图标 + 项目名，AC-1）。
    const head = el("div", "active-sessions-project");
    head.appendChild(el("span", "active-sessions-project-icon", iconOf("project", section.project)));
    head.appendChild(el("span", "active-sessions-project-name", section.project || "未知项目"));
    sectionEl.appendChild(head);
    for (const node of section.nodes) {
      const nodeEl = el("div", `active-agent-node${node.skeleton ? " active-agent-node-skeleton" : " active-agent-node-live"}`);
      nodeEl.style.paddingLeft = `${(node.depth - 1) * 16}px`;
      // 竖向层级引导线（票 #371）：guides 每项画一条 1px 竖线，列位 = 祖先深度*16px，
      // 绝对定位不占布局、不动 paddingLeft（AC-4）。
      node.guides.forEach((guide, i) => {
        const line = el("span",
          `active-agent-guide${guide === "skeleton" ? " active-agent-guide-skeleton" : ""}`);
        line.style.left = `${(i + 1) * 16}px`;
        nodeEl.appendChild(line);
      });
      nodeEl.appendChild(el("span", "active-agent-node-icon", node.icon));
      nodeEl.appendChild(el("span", "active-agent-node-name", node.name));
      if (!node.skeleton) {
        // 状态圆点（AC-3）：4 档着色，不再显示路径文字与中文状态文字。
        const label = activeSessionStatusLabel(node.status, node.statusDetail);
        const dot = el("span", `active-session-dot active-session-dot-${node.status}`);
        dot.setAttribute("role", "img");
        dot.setAttribute("aria-label", label);
        dot.title = label;
        nodeEl.appendChild(dot);
        // AC-4：点非骨架节点弹气泡（再点同一节点收起）；stopPropagation
        // 防止触发「点空白处关闭」。
        nodeEl.onclick = (ev) => {
          ev.stopPropagation();
          activeSessionsBubbleConvId = String(activeSessionsBubbleConvId) === String(node.id)
            ? null
            : String(node.id);
          renderActiveSessionsModal();
        };
        if (String(activeSessionsBubbleConvId) === String(node.id)) {
          nodeEl.appendChild(buildActiveSessionBubble(node, section.project));
          bubbleRendered = true;
        }
      }
      // 骨架节点（AC-2）：只作结构占位，视觉弱化、不参与点击、不出气泡。
      sectionEl.appendChild(nodeEl);
    }
    body.appendChild(sectionEl);
  }
  // 气泡挂的会话已不活跃 / 不在快照里 → 复位，下次重建不再找它。
  if (activeSessionsBubbleConvId != null && !bubbleRendered) activeSessionsBubbleConvId = null;
  // 滚动位置（AC-9）：打开时定位到 focus 项目，之后的更新只恢复原位。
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

/** 气泡（票 #340 AC-4 / AC-5）：会话 id（可点跳转）+ 标题 + 状态描述 +
 *  状态持续时长 + 模型（缺省显示占位文案）。 */
function buildActiveSessionBubble(node, project) {
  const bubble = el("div", "active-session-bubble");
  const idBtn = el("button", "active-session-bubble-id", `#${node.id}`);
  idBtn.type = "button";
  idBtn.title = `跳转到会话 #${node.id}`;
  // AC-5：会话 id 走既有跳转路径（切 selected、必要时切移动端面板、关弹窗并重绘）。
  idBtn.onclick = (ev) => {
    ev.stopPropagation();
    jumpToActiveSessionRow(node.id, project);
  };
  bubble.appendChild(idBtn);
  bubble.appendChild(el("div", "active-session-bubble-title", node.title));
  bubble.appendChild(el("div", "active-session-bubble-row", activeSessionStatusLabel(node.status, node.statusDetail)));
  bubble.appendChild(el("div", "active-session-bubble-row", node.sinceLabel ?? "时长未知"));
  bubble.appendChild(el("div", "active-session-bubble-row", node.model || "未知模型"));
  return bubble;
}

/** 点空白处关闭气泡（票 #340 AC-6）：含弹窗内空白区域；点气泡内部不算空白。 */
function onActiveSessionsBlankClick(ev) {
  if (activeSessionsBubbleConvId == null) return;
  if (typeof ev.target?.closest === "function" && ev.target.closest(".active-session-bubble")) return;
  activeSessionsBubbleConvId = null;
  renderActiveSessionsModal();
}

export function closeActiveSessionsModal() {
  document.getElementById("active-sessions-modal")?.classList.add("hidden");
  document.removeEventListener("click", onActiveSessionsBlankClick);
  activeSessionsBubbleConvId = null;
  stopActiveSessionsTicker();
}

/** 活跃会话弹窗气泡里的会话 id → 跳转到对应会话（票 #340 AC-5，
 *  沿用票 #277 的既有跳转路径；会话已不在快照里的情况不报错）；
 *  选中走统一入口（票 #317 AC-3）。 */
function jumpToActiveSessionRow(conversationId, project) {
  if (conversationId == null) return;
  const conv = (state?.conversations ?? []).find((c) => String(c.id) === String(conversationId));
  if (!conv) return;
  expandedProjects.add(conv.project ?? project ?? "");
  closeActiveSessionsModal();
  selectConversation(conv.project ?? project ?? "", conv);
}
document.getElementById("close-active-sessions").onclick = closeActiveSessionsModal;
document.getElementById("active-sessions-modal").onclick = (ev) => {
  if (ev.target.id === "active-sessions-modal") closeActiveSessionsModal();
};
// 移动端断点来回切换时重算可见头像数（＋N 折叠）。
if (typeof window !== "undefined") {
  window.addEventListener("resize", () => renderActiveAgentStrip());
}










































// ── 快照动静分离（票 #57）──
// /api/state 返回完整快照（带 staticVersions）；SSE 推送只含 dynamic 增量与发生变化的
// 静态块（{ dynamic, static: { 块名: { version, data } } }）。未变化的静态块保留本地副本，
// 重连时用 sv= 查询参数回报已持有版本，服务端只补发缺的部分。



// 增量推送能力（票 #164，spec #162）：连接时在 URL 上回报 delta=版本号，
// 服务端只对带此参数的连接推差量帧 { delta, conv, fields, removedFields, static? }；
// 服务端仍可能发全量帧（首推 / 差量不划算 / 基线超限），两种格式都要会合。
export const SSE_DELTA_VERSION = 2;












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





// ─── 报告组：左栏树的数据加载与设置面板 ──────────────────────────────────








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
