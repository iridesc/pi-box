
import { wireAboutModal } from "./js/about-modal.js";
import { applyBranding } from "./js/branding.js";
import { applyLocale, setLocale, subscribe as onLocaleChange } from "./js/i18n.js";
import { initColumnResizers } from "./js/column-resize.js";
import { conversationBusy } from "./js/conversation-actions.js";
import { startFileAutoRefresh } from "./js/files.js";
import { ATTACH_MAX_COUNT, addOptimisticSend, dropOptimisticSend, fileExtLabel } from "./js/conversation-body.js";
import { formatBytes } from "./js/format-bytes.js";
import { claimModal, releaseModal } from "./js/modal-guard.js";
import { ensureConversationTree } from "./js/conversation-tree.js";
import { helpTip } from "./js/help-tip.js";

import { COLLAPSE_PANELS, collapseStripFor, initPanelCollapse } from "./js/panel-collapse.js";
import { buildScheduleSection } from "./js/project-form.js";
import { refresh, render, renderStatus } from "./js/render-pipeline.js";
import { bootReportView, parseReportRoute } from "./js/reports.js";

import { actorConvCacheKey, actorConversationList, bucketSessions, convSnapshotIncomplete, ensureConvHistory, findConversationById, renderSessionItemsInto, sessionBucketNodes, sessionBucketOpen, sessionItemNodes } from "./js/session-list.js";

import { agentsCache, el, state } from "./js/snapshot.js";
import { refreshConversationDetail, startEventStream } from "./js/sse.js";
import { steerQueueCache, syncSteerQueue } from "./js/steer-queue.js";
import { actorIcon, iconOf, openIconPicker, saveEntityIcon } from "./js/tree.js";
import { unreadConversations } from "./js/unread.js";
import { toggleSwitch, setToggleSwitchChecked } from "./js/toggle-switch.js";
import { renderView } from "./js/views.js";
import { t } from "./js/i18n.js";
import "./js/add-source-panel.js"; // provider 表单接线（副作用导入，#515：#482 拆分漏接线）
import "./js/app-wiring.js"; // 模块级交互接线（副作用导入）
import "./js/ui-dialog.js"; // 统一反馈弹窗封装（副作用导入；票 #748：替换调用点在 #750/#751/#752）
export { refresh, render, renderStatus } from "./js/render-pipeline.js";

// pi-boxd 前端：项目/角色 → 会话 → 对话
// 票 #327：入口模块。全局可变状态（selected / appPrefs / 展开记忆等）与主界面渲染住这里；
// 快照/增量渲染、项目树、文件浏览、会话正文、设置弹窗、SSE、报告组已拆到 js/ 下职责文件；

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
 * 票 #709 AC-3：选中会话必然把左栏该项目展开到 Agent 层——展开动作收敛在
 * 本入口统一强制，所有选中路径（条目点击/通知/弹窗/历史跳转/刷新恢复）
 * 不再各自散写。
 */
export function selectConversation(project, conversation) {
  // 会话对象以最新快照/历史缓存为准：通知里捕获的 conv 可能已经陈旧。
  const conv = findConversationById(conversation.id) ?? conversation;
  const targetProject = conv.project ?? project;
  expandedProjects.add(targetProject);
  saveExpandedProjects();
  selected = { type: "conversation", project: targetProject, id: String(conv.id) };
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

/** expandedProjects 的写入口（票 #482 拆分后 render-pipeline 经此更新；ESM 导入绑定不可重赋值）。 */
export function setExpandedProjects(next) {
  expandedProjects = next;
}

export function saveExpandedProjects() {
  try {
    localStorage.setItem(EXPANDED_PROJECTS_STORAGE_KEY, JSON.stringify([...expandedProjects]));
  } catch {
    // localStorage 可能被浏览器策略禁用；此时仍保留当前页面内的展开状态。
  }
}

export let expandedProjects = loadExpandedProjects();

 // 上限 = 视口宽度 40%（AC-2）

// 报告组不在快照里（快照要瘦）：按需拉取 + 短 TTL 缓存。
// 结构：project -> { at, groups }； `${project}/${group}` -> { at, reports }
export let reportGroupsCache = {};
export let reportItemsCache = {};
export const REPORT_CACHE_TTL = 15_000;
// 展开的报告组（key = `${project}/${slug}`），只存内存，不需要跨刷新持久化。
export let expandedReportGroups = new Set();
 // project -> 最近运行记录

export const composerCache = new Map(); // conversation id -> { form, input, btn }
export const draftCache = new Map(); // conversation id -> 未发送的输入文本
 // 当前视图的滚动位置

// ── 增量渲染基础设施 ────────────────────────────────────────────────────────
// SSE 每 300ms 推送一次快照，变更才推。此前每条消息都会把四栏全量重建，
// 长会话下单个 renderView 就要 200ms+，主线程被占满导致滚动/输入掉帧。
// 以下缓存让 SSE 刷新只做「差异 patch」，不再推倒重建。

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
export let activeMobilePanel = "tree";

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

// 初始面板应用（#482：交互接线拆到 app-wiring 后，初始态在这里应用）。
setMobilePanel(activeMobilePanel);

/** 票 #180：助理当前生效的名字——快照 assistantByProject[project].name，
 * 缺省回落「助理」。typeof 守卫：单测会把本函数切片到无 state 的最小求值环境。 */
export function assistantDisplayNameFor(project) {
  const root = typeof state !== "undefined" ? state : null;
  const name = root?.assistantByProject?.[project]?.name;
  return typeof name === "string" && name.trim() ? name.trim() : t("common.assistant");
}

/** 会话显示名（重命名前的默认值）。票 #180：助理会话默认标题用助理当前名字。 */
export function conversationDisplayTitle(conversation) {
  return conversation.title
    || (conversation.actorType === "assistant" ? t("app.nameConversations", { name: assistantDisplayNameFor(conversation.project) }) : conversation.actorName)
    || t("app.conversationId", { id: conversation.id });
}

/** 票 #180 AC-5：定时任务角色下拉里的助理项标签——自定义名 + 「项目助理」身份提示。 */
export function scheduleAssistantRoleLabel(project) {
  return t("app.nameAssistant", { name: assistantDisplayNameFor(project) });
}

/** 竖窄条标题跟随面板 h2（会话/文件/报告模式下标题会变）。
 *  session-context-head 回归测试钉住该选择器在 app.js（主界面渲染），故留在这里。 */
export function syncCollapseStripLabels() {
  for (const { id } of COLLAPSE_PANELS) {
    const heading = document.querySelector(`#panel-${id} .panel-head h2`);
    const label = collapseStripFor(id)?.querySelector(".panel-collapse-strip-label");
    if (heading && label) label.textContent = heading.textContent;
  }
}

export function actorFromSelection() {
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

/** 当前选中的是否是嵌套 Agent（深度 > 1）：仅用于身份标注，不再限制建会话（票 #708）。 */
export function isNestedActor(actor) {
  if (!actor || actor.actorType !== "agent") return false;
  if (Number(actor.agentDepth ?? 0) > 1) return true;
  const identity = actor.agentPath ?? actor.actorName;
  const node = (agentsCache?.[actor.project] ?? []).find((item) => (item.path ?? item.name) === identity);
  return Number(node?.depth ?? 1) > 1;
}

/** 新建会话按钮禁用态与 title 的唯一入口（票 #567 返工 F-1/AC-4：禁用时必带解释原因的
 *  title；renderSessions / app-wiring / reports.js 共用，不再各自散写）。
 *  票 #708：嵌套 Agent 也可建会话，只剩「未选中角色」一种禁用态。 */
export function syncNewConversationButton() {
  const createButton = document.getElementById("new-conversation");
  const actor = actorFromSelection();
  createButton.disabled = !actor;
  createButton.title = !actor
    ? t("app.selectAnAssistantOrAgentFirst")
    : t("app.newStandaloneConversationForWho", { who: actor.actorType === "assistant" ? assistantDisplayNameFor(actor.project) : ` Agent ${actor.actorName}` });
}

 // conversationId -> /api/context 的响应

 // 正在等压缩落地的会话 id

export function renderSessions() {
  // 票 #558：会话行状态点吃会话树同源索引；数据陈旧时后台拉取，
  // 拉到新数据后重绘（TTL 门控，不会成环）。
  void ensureConversationTree().then((refreshed) => { if (refreshed) renderSessions(); });
  const body = document.getElementById("session-list");
  const actor = actorFromSelection();
  syncNewConversationButton();
  if (!actor) {
    // 票 #264：未选中 actor → 身份条隐藏（不删节点）；列表仍显示空提示。
    const contextBar = document.getElementById("session-context");
    if (contextBar) contextBar.hidden = true;
    body.replaceChildren(el("div", "session-empty", t("app.pickAnAssistantOrAgentIn")));
    sessionItemNodes.clear();
    sessionBucketNodes.clear();
    return;
  }
  // 票 #709：身份条仅移动端可见（CSS 默认隐藏，≤760px 显示），内容只 patch
  // 极简一行（图标 + 角色名）；桌面端身份由左栏展开高亮承载，不在此呈现。
  const contextBar = document.getElementById("session-context");
  if (contextBar) {
    contextBar.hidden = false;
    contextBar.replaceChildren(
      el("strong", "", `${actorIcon(actor.project, actor.actorType, actor.actorName)} ${actor.actorType === "assistant" ? assistantDisplayNameFor(actor.project) : actor.actorName}`),
    );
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
    body.replaceChildren(el("div", "session-empty", actor.actorType === "agent" ? t("app.thisAgentHasNoConversationsYet") : t("app.noConversationsYet")));
    sessionItemNodes.clear();
    sessionBucketNodes.clear();
    return;
  }
  // 非空分支：先清掉全部不属于会话视图的子节点，再增量渲染会话条目（票 #495 AC-1/AC-5）。
  // 判据：会话视图只允许 session-item / session-history-group 两类子节点。
  // 只清 session-empty 不够——从文件/报告视图切回时，上一视图留下的
  // item-meta-panel（file-meta-panel / report-meta-panel）没有 data-conv-id，
  // renderSessionItemsInto 的清理循环不会回收它们，会残留在第二栏。
  for (const child of [...body.children]) {
    const classes = String(child.className ?? "").split(/\s+/);
    if (classes.includes("session-item") || classes.includes("session-history-group")) continue;
    child.remove();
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
    const summaryText = t("app.labelCountConversations", { label: drawer.label, count: items.length });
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

// 全部是纯前端计算：会话详情是 500ms 轮询快照，没有 token 级流，速率只能按
// 「两次快照间流式文本的估算 token 增量 / 时间差」推算，界面上一律标注估算；
// 没有数据时不显示（不显示 0 / NaN）。

// - 首帧：只渲染最后一个对话轮次 → 立刻可交互（AC-1/AC-2）；
// - 分片：更早的轮次进 pending，空闲时段（requestIdleCallback / setTimeout）一小片一小片
//   前插到已有内容之前，每片之间让出主线程 → 不出现 > 50ms 的长任务（AC-3）；
// - 前插：之前插入多少高度，就把 scrollTop 补回多少（视觉不跳动，AC-4）；
// - 增量：运行状态跃迁仍是「替换最后一个 turn 的节点 + 追加新 turn」，不整段重建（AC-5）。

// ─── 票 #314：悬浮引导队列（贴输入区上沿，非 modal、不遮输入区） ───────────
// 引导（steer）发出后不再消失：待结算的引导以悬浮条目叠在输入区上方，
// 内容来自服务端只读接口 /api/steering-queue（刷新页面 / SSE 重推后仍一致）；
// 某条 placed 时播放「插入会话流」动画后从队列消失；撤回的文本回填输入框继续编辑。

// 输入框按会话复用同一个 DOM 节点：切换会话 / SSE 刷新都不重建，
// 因此焦点、光标位置、输入法组合状态都不会丢，草稿另行按会话缓存。
// 发送按钮在会话处理中会切换为「发送（排队）+ 引导（插话）」组合。
export function getComposer(convKey, conv) {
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
    attachBtn.title = t("app.addAnImageOrFileYou");
    const filePicker = document.createElement("input");
    filePicker.type = "file";
    filePicker.multiple = true;
    filePicker.hidden = true;
    const sendBtn = el("button", "", t("app.send"));
    sendBtn.type = "submit";
    const steerBtn = el("button", "view-steer", t("common.steer"));
    steerBtn.type = "button";
    steerBtn.hidden = true;
    row.append(attachBtn, input, sendBtn, steerBtn);
    // 票 #751 AC-2：输入区上方就地 notice 条（沿用 fb.notice 范式，错误样式），
    // 收口原来的附件超限 / 仍在上传 / 上传失败 / 发送失败弹窗，不阻塞发送流程。
    const notice = el("div", "composer-notice");
    notice.hidden = true;
    let noticeTimer = null;
    const showNotice = (message) => {
      notice.textContent = message;
      notice.hidden = false;
      if (noticeTimer) clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => { notice.hidden = true; }, 4000);
    };
    form.append(notice, attachBar, row, filePicker);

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
      // 票 #626 AC-3：执行中主按钮变「后续」（仍发 followUp），空闲时为「发送」。
      sendBtn.textContent = busy ? t("common.later") : t("app.send");
      sendBtn.title = busy ? t("app.laterHandleItAfterThisTurn") : t("app.send");
      steerBtn.title = t("app.steerInterjectNowSoTheAgent");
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
        del.title = t("common.remove");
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
          reject(new Error(data.error || t("app.uploadFailedHttpStatus", { status: xhr.status })));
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
        reject(new Error(t("app.uploadFailedNetworkError")));
      };
      xhr.send(file);
    });

    const addFiles = async (files) => {
      const list = Array.from(files ?? []);
      if (list.length === 0) return;
      const room = ATTACH_MAX_COUNT - pending.length;
      if (room <= 0) {
        showNotice(t("app.atMostMaxAttachmentsAtA", { max: ATTACH_MAX_COUNT }));
        return;
      }
      if (list.length > room) showNotice(t("app.atMostMaxAttachmentsAtA2", { max: ATTACH_MAX_COUNT }));
      for (const file of list.slice(0, room)) {
        try {
          await uploadAttachment(file);
        } catch (error) {
          showNotice(error.message);
        }
      }
    };

    input.addEventListener("input", () => {
      draftCache.set(convKey, input.value);
      autoGrow();
      updateButtons();
    });

    // Enter 发送 / Shift+Enter 换行（输入法组合中不拦，否则中文选词会误发）
    // 票 #626 AC-1/AC-2：执行中回车默认发「引导」（whenBusy:"steer"）；空闲时仍走普通发送。
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey) return;
      if (event.isComposing) return;
      event.preventDefault();
      if (conversationBusy(composer.conv)) send("steer");
      else form.requestSubmit();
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
      const busy = conversationBusy(composer.conv);
      // 票 #626 AC-4：执行中的 followUp 与 steer 一样走服务端队列通道（不插乐观条目）。
      const queued = whenBusy === "steer" || (whenBusy === "followUp" && busy);
      const content = input.value.trim();
      const attachments = pending.filter((item) => !item.uploading && item.path).map((item) => ({ path: item.path, name: item.name, size: item.size, isImage: item.isImage, mimeType: item.mimeType }));
      if (!content && attachments.length === 0) return;
      // 上传还没完就别发，否则附件会丢
      if (pending.some((item) => item.uploading)) {
        showNotice(t("app.attachmentsAreStillUploadingHoldOn"));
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
        // 队列通道（steer / 执行中的 followUp）不在本票范围（不插乐观条目，#626 AC-4）。
        if (!queued) {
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
          throw new Error(data.error || t("app.sendFailed"));
        }
        // 票 #314/#626：队列条目（steer / 执行中的 followUp）进服务端双队列，
        // 立即强刷悬浮队列（内容以服务端只读接口为准）。
        if (queued) {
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
        showNotice(error.message);
      }
    };

    form.onsubmit = (ev) => { ev.preventDefault(); send("followUp"); };
    steerBtn.onclick = () => send("steer");

    composer = { form, input, attachBar, btn: sendBtn, steerBtn, updateButtons, pending: () => pending };
    composerCache.set(convKey, composer);
  }
  composer.conv = conv;
  composer.input.placeholder = conv.actorType === "agent"
    ? t("app.chatWithAgentName", { name: conv.agentPath || conv.actorName || "" })
    : t("app.chatWithTheProjectAssistant");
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

// ── 快照动静分离（票 #57）──
// /api/state 返回完整快照（带 staticVersions）；SSE 推送只含 dynamic 增量与发生变化的
// 静态块（{ dynamic, static: { 块名: { version, data } } }）。未变化的静态块保留本地副本，
// 重连时用 sv= 查询参数回报已持有版本，服务端只补发缺的部分。

// 增量推送能力（票 #164，spec #162）：连接时在 URL 上回报 delta=版本号，
// 服务端只对带此参数的连接推差量帧 { delta, conv, fields, removedFields, static? }；
// 服务端仍可能发全量帧（首推 / 差量不划算 / 基线超限），两种格式都要会合。
export const SSE_DELTA_VERSION = 2;

// 启动时先拉一次偏好，应用标题 / 图标 / 主题 / 密度（失败则保持默认外观）；
// 并同步界面语言 prefs.uiLanguage（票 #732：服务端归一化保证 "en"/"zh"，缺省 English）。
async function initPrefs() {
  // locale 变更 → <html lang> + 重绘当前视图（票 #732 AC-4 链路；
  // 系统设置抽屉只负责 savePrefsPatch + setLocale，重绘统一由这里收敛）。
  onLocaleChange(() => { applyLocale(); renderView(); });
  try {
    const prefs = await (await fetch("/api/prefs")).json();
    applyBranding(prefs);
    setLocale(prefs.uiLanguage);
  } catch {
    // 偏好读取失败不影响主流程（语言保持默认 "en"）
  }
}

// 主界面的启动入口在文件末尾：报告阅读页会接管整个页面，不启动 SSE/refresh。

// ═══ 报告阅读页（内侧 /reports 与公开 /r/<slug>） ═══════════════════════════
// 独立于四栁主界面的全屏阅读视图：顶部 bar + 正文 + 右下角导航 FAB。
// 公开模式下只请求 /r/<slug>/data（免认证），完全不碰 /api/*。
// html 报告放在 sandbox iframe 里（无 allow-same-origin），与站点彻底隔离。

// ─── 报告组：左栏树的数据加载与设置面板 ──────────────────────────────────

initPanelCollapse();

const REPORT_ROUTE = parseReportRoute();
if (REPORT_ROUTE) {
  bootReportView(REPORT_ROUTE);
} else {
  startEventStream();
  startFileAutoRefresh(); // 票 #676：文件浏览独立的 5s 自动刷新定时器（不复用 SSE 看门狗）
  initPrefs();
  initColumnResizers(); // #145：恢复记忆栏宽 + 挂拖拽把手（报告全屏页不挂）
  wireAboutModal(); // 票 #542：页头 h1 点击 / Enter → 「关于」弹窗
  refresh();
}

/**
 * 第三栏的项目设置面板：单列堆叠（改名 / 报告开关 / 定时任务）。
 * 票 #475：内容拆成三个子块（buildProjectNameForm / buildReportsToggle /
 * buildScheduleSection），弹窗版按 section 分屏复用同一份子块；
 * 第三栏仍由本函数单列组合，DOM 输出与拆分前一致。
 */
export function buildProjectSettings(container, oldName, { onRenamed } = {}) {
  if (!state.projects.includes(oldName)) {
    container.appendChild(el("div", "muted", t("common.projectNoLongerExists")));
    return;
  }
  const form = el("div", "view-form project-settings-form");
  buildProjectNameForm(form, oldName, { onRenamed });
  buildReportsToggle(form, oldName);
  buildScheduleSection(form, oldName);
  container.appendChild(form);
}

/** 项目名称表单 + 保存 / 删除按钮（票 #475 从 buildProjectSettings 拆出）。 */
export function buildProjectNameForm(parent, oldName, { onRenamed } = {}) {
  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.value = oldName;
  nameInput.placeholder = t("app.projectNameLettersDigits");
  // #568：重命名副作用是静态长解释（> 20 字）——收进标签旁的帮助提示，不再平铺。
  const nameRow = formRow(t("app.projectName"), nameInput);
  nameRow.firstChild.appendChild(helpTip(t("app.savingAlsoRenamesTheWorkspaceDirectory")));
  parent.appendChild(nameRow);

  // 票 #737 AC-2：改项目图标入口从左栏项目行搬进本表单（与 Agent 编辑器同款交互）。
  // 元项目图标固定，不提供修改入口。
  if (oldName !== state.metaProject) {
    const iconPreview = el("span", "entity-icon", iconOf("project", oldName));
    const iconRowControl = el("div", "agent-icon-row", "");
    iconRowControl.appendChild(iconPreview);
    const changeIcon = el("button", "btn-secondary", t("common.changeIcon"));
    changeIcon.type = "button";
    changeIcon.onclick = () => {
      openIconPicker({
        title: t("app.projectIconName", { name: oldName }),
        current: state?.projectIcons?.[oldName] ?? null,
        onPick: async (icon) => {
          await saveEntityIcon({ kind: "project", project: oldName, icon });
          iconPreview.textContent = iconOf("project", oldName);
        },
      });
    };
    iconRowControl.appendChild(changeIcon);
    parent.appendChild(formRow(t("common.icon"), iconRowControl));
  }

  const status = el("div", "form-status", "");
  const save = el("button", "btn-primary", t("app.saveProjectName"));
  save.onclick = async () => {
    const newName = nameInput.value.trim();
    if (!newName) {
      status.className = "form-status err";
      status.textContent = t("app.projectNameCannotBeEmpty");
      return;
    }
    save.disabled = true;
    status.className = "form-status";
    status.textContent = t("app.renaming");
    const response = await fetch("/api/projects/rename", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ oldName, newName }),
    });
    const data = await response.json();
    save.disabled = false;
    if (!response.ok) {
      status.className = "form-status err";
      status.textContent = `❌ ${data.error || t("common.renameFailed")}`;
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
  const remove = el("button", "btn-danger", t("app.deleteProject"));
  remove.type = "button";
  remove.onclick = () => openProjectDeleteDialog(oldName);
  bar.appendChild(remove);
  bar.appendChild(status);
  parent.appendChild(bar);
}

/** 「启用报告功能」开关 + hint（票 #475 从 buildProjectSettings 拆出）。 */
export function buildReportsToggle(parent, oldName) {
  // 票 #452：报告功能开关（默认关）。改动立即保存，左栏入口与报告 API 随之生效。
  // 票 #565：checkbox 换成滑动开关（无控件文字，语义靠行标签 + aria-label/title）；
  // 端点与 payload 不变，失败回滚开关状态。
  const reportsToggle = toggleSwitch({
    checked: state?.projectReportsEnabled?.[oldName] === true,
    label: t("app.enableReports"),
    onChange: async (checked) => {
      reportsToggle.disabled = true;
      reportsHint.textContent = t("common.saving");
      try {
        const response = await fetch("/api/projects/reports-enabled", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ project: oldName, reportsEnabled: checked }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || t("common.saveFailed"));
        reportsHint.textContent = t("app.savedTheReportsEntryInThe");
        await refresh();
      } catch (error) {
        setToggleSwitchChecked(reportsToggle, state?.projectReportsEnabled?.[oldName] === true);
        reportsHint.textContent = `❌ ${error.message}`;
      } finally {
        reportsToggle.disabled = false;
      }
    },
  });
  // #568：静态长解释（> 20 字）收进开关标签旁的帮助提示；
  // reportsHint 只承载状态型文案（正在保存… / 已保存… / ❌ 错误），初始为空。
  const reportsHint = el("span", "muted", "");
  const reportsRow = formRow(t("app.enableReports"), reportsToggle);
  reportsRow.firstChild.appendChild(helpTip(t("app.whenOffHidesTheReportsEntry")));
  parent.appendChild(reportsRow);
  parent.appendChild(reportsHint);
}

export function openProjectDeleteDialog(project) {
  // 票 #473（AC-1）：同一项目删除弹窗已打开时忽略重复点击。
  const key = `project-delete:${project}`;
  if (!claimModal(key)) return;
  const overlay = el("div", "drawer-submodal-backdrop");
  const modal = el("div", "drawer-submodal project-delete-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.appendChild(el("h3", "", t("app.deleteProjectName", { name: project })));
  modal.appendChild(el("div", "delete-warning", t("app.deletingPhysicallyDestroysTheProjectDirector")));
  // 影响面预检（AC-6）：确认框展示将销毁的会话数 / 历史条目数 / 目录体积。
  const impact = el("div", "muted delete-impact", t("app.countingWhatWillBeAffected"));
  modal.appendChild(impact);
  fetch(`/api/projects/delete-impact?project=${encodeURIComponent(project)}`)
    .then(async (response) => {
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || t("app.preCheckFailed"));
      impact.textContent = t("app.willDestroyConversationsConversationsEntries", { conversations: data.conversations, entries: data.entries, size: formatBytes(data.dirBytes ?? 0) });
    })
    .catch((error) => { impact.textContent = t("app.impactCountFailedMessage", { message: error.message }); });
  modal.appendChild(el("div", "muted", t("app.typeTheProjectNameNameTo", { name: project })));
  const input = document.createElement("input");
  input.className = "confirm-name-input";
  input.placeholder = project;
  modal.appendChild(input);
  const status = el("div", "form-status");
  modal.appendChild(status);
  const actions = el("div", "form-actions");
  // 所有关闭路径（取消 / 遮罩 / 删除成功）统一走 dismiss，确保释放防重入口。
  const dismiss = () => { releaseModal(key); overlay.remove(); };
  const cancel = el("button", "btn-secondary", t("common.cancel"));
  cancel.onclick = dismiss;
  const confirmDelete = el("button", "btn-danger", t("app.confirmProjectDeletion"));
  confirmDelete.disabled = true;
  input.oninput = () => { confirmDelete.disabled = input.value !== project; };
  confirmDelete.onclick = async () => {
    confirmDelete.disabled = true;
    status.textContent = t("app.deleting");
    const response = await fetch("/api/projects/delete", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: project, confirmation: input.value }),
    });
    const result = await response.json();
    if (!response.ok) {
      status.className = "form-status err";
      status.textContent = `❌ ${result.error || t("common.deleteFailed")}`;
      confirmDelete.disabled = false;
      return;
    }
    dismiss();
    expandedProjects.delete(project);
    saveExpandedProjects();
    setSelected(null);
    await refresh();
  };
  actions.append(cancel, confirmDelete);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  overlay.onclick = (event) => { if (event.target === overlay) dismiss(); };
  document.body.appendChild(overlay);
  input.focus();
}
