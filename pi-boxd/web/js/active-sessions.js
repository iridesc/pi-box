import { assistantDisplayNameFor, conversationDisplayTitle, expandedProjects, selectConversation } from "../app.js";
import { appendTreeGuides, treeRowPadding } from "./files.js";
import { conversationTreeForest, ensureConversationTree } from "./conversation-tree.js";
import { el, isActiveConversationStatus, state } from "./snapshot.js";
import { DEFAULT_ICONS, iconOf } from "./tree.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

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

// ─── 活跃会话弹窗：会话树同源森林 → 弹窗结构（根=项目分区头，节点=会话）──
// 票 #558 AC-1：树的骨架（父子关系 / 活跃判定 / status・statusDetail）从
// /api/conversation-tree 的森林派生（#556 共享模块）；statusSince / model
// 是树上没有的展示增强字段，按 id 从快照会话摘要 join
// （只影响气泡文案，不参与状态判定）。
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

/** 纯函数（票 #558 AC-1，沿用票 #340 AC-2 / AC-8 的输出形态）：
 *  会话树同源森林 → 活跃会话弹窗的会话树结构。
 *  输入 trees（/api/conversation-tree 的森林，服务端已保证无环：
 *  成环折成根）与 SSE 快照 { conversations, agentsByProject,
 *  assistantByProject }（后者只消费图标与 statusSince/model 增强字段）；输出：
 * - sections：每棵含活跃节点的树一段（按项目分区，项目名排序），
 *   { project, nodes }；项目分区头（项目图标 + 项目名）即树根（AC-1，渲染层负责）；
 * - 节点 = 会话：{ id, title, name, icon, depth, skeleton, status, statusDetail,
 *   statusSince, sinceLabel, model, guides }。status / statusDetail 取树节点
 *   （与左栏两棵树、会话列表同源）；不活跃祖先以骨架节点入树（skeleton=true）；
 *   同级按会话 id 排序，根层 depth 从 1 起；
 * - guides（票 #371 竖向层级引导线）：长度 depth-1 的平铺数组，
 *   下标 i ↔ 深度 i+1 的祖先，值 "live" / "skeleton"；
 * - empty：一整窗没有活跃会话才为空态（空态文案由渲染层沿用）。
 * now 只影响状态持续时长 sinceLabel 的现算值（1s ticker 驱动）。 */
function deriveActiveSessionsModal(trees, snapshot, now = Date.now()) {
  const rootList = Array.isArray(trees) ? trees : [];
  const agentsByProject = snapshot?.agentsByProject ?? {};
  const assistantByProject = snapshot?.assistantByProject ?? {};

  // statusSince / model 的 join 源（展示增强字段，不参与状态判定）。
  const convById = new Map();
  for (const conv of Array.isArray(snapshot?.conversations) ? snapshot.conversations : []) {
    if (conv?.id != null) convById.set(String(conv.id), conv);
  }

  const isActive = (node) => isActiveConversationStatus(node.status);
  // children 恒为数组（服务端 nodeOf 契约）。
  const subtreeHasActive = (node) => isActive(node)
    || node.children.some(subtreeHasActive);

  const byId = (a, b) => (Number(a) || 0) - (Number(b) || 0);
  const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

  /** 节点显示名：agent 会话取 actorName / agentPath 末段（AC-3）；
   *  助理会话恒取当前助理名 assistantDisplayNameFor(project)，不读 actorName
   *  （#370 / ADR 0017：助理有且仅有一个名字）。 */
  const nodeName = (node) => {
    if (node.actorType === "assistant") return assistantDisplayNameFor(node.project ?? "");
    return node.actorName || node.agentPath?.split("/").pop() || node.agentPath || `会话 #${node.id}`;
  };
  /** 节点头像 = agent 图标；助理会话取 assistantByProject 的图标 / 缺省助理图标。 */
  const nodeIcon = (node) => {
    const project = node.project ?? "";
    if (node.actorType === "assistant") {
      return assistantByProject[project]?.icon || DEFAULT_ICONS.assistant;
    }
    const entries = Array.isArray(agentsByProject[project]) ? agentsByProject[project] : [];
    return entries.find((entry) => entry?.path && entry.path === node.agentPath)?.icon
      || DEFAULT_ICONS.agent;
  };

  const sections = [];
  // 同一项目的多棵树合入同一分区（否则弹窗里会出现重复的项目分区头）；
  // 分区内根树按 id 排序后逐棵 DFS（与旧口径「同级按 id 排序」一致）。
  const treesByProject = new Map();
  for (const root of rootList) {
    // 整棵子树都没有活跃节点 → 不入弹窗（旧口径：只画活跃会话及其祖先链）。
    if (!subtreeHasActive(root)) continue;
    const project = root.project ?? "";
    if (!treesByProject.has(project)) treesByProject.set(project, []);
    treesByProject.get(project).push(root);
  }
  for (const project of [...treesByProject.keys()].sort(byName)) {
    const flat = [];
    const walk = (node, ancestors, depth) => {
      flat.push({ node, ancestors, depth, skeleton: !isActive(node) });
      // 只下探含活跃子孙的分支（旧口径：只画活跃会话及其祖先链，
      // idle 子孙不入弹窗）。
      for (const child of [...node.children].sort((a, b) => byId(a.id, b.id))) {
        if (subtreeHasActive(child)) walk(child, [...ancestors, node], depth + 1);
      }
    };
    for (const root of [...treesByProject.get(project)].sort((a, b) => byId(a.id, b.id))) {
      walk(root, [], 1);
    }
    sections.push({
      project,
      nodes: flat.map(({ node, ancestors, depth, skeleton }) => {
        const conv = convById.get(node.id);
        const statusSince = conv?.statusSince ?? null;
        return {
          id: node.id,
          title: conversationDisplayTitle({
            id: node.id, title: node.title,
            actorType: node.actorType, actorName: node.actorName, project: node.project,
          }),
          name: nodeName(node),
          icon: nodeIcon(node),
          status: node.status ?? null,
          statusDetail: node.statusDetail ?? null,
          statusSince,
          sinceLabel: statusSince != null
            ? `已 ${formatWaitedMs(now - statusSince)}`
            : null,
          model: conv?.model ?? null,
          skeleton,
          depth,
          // 骨架祖先的段淡化（票 #371）：祖先的骨架性 = 祖先不活跃。
          guides: ancestors.map((anc) => (isActive(anc) ? "live" : "skeleton")),
        };
      }),
    });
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
  // 票 #558：树数据陈旧时后台拉取，拉到新数据后重绘
  // （TTL 门控：重绘→ensure 在 TTL 内立即返回 false，不会成环）。
  void ensureConversationTree().then((refreshed) => { if (refreshed) renderActiveSessionsModal(); });
  const body = document.getElementById("active-sessions-body");
  const scroll = body?.parentElement; // .modal-body 是滚动容器
  if (!body || !scroll) return;
  const derived = deriveActiveSessionsModal(conversationTreeForest(), state);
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
    for (let p = 0; p < section.nodes.length; p += 1) {
      const node = section.nodes[p];
      const nodeEl = el("div", `active-agent-node${node.skeleton ? " active-agent-node-skeleton" : " active-agent-node-live"}`);
      // 票 #491 AC-1/AC-5：项目行是分区树根（depth 0），会话行缩进与引导线列位
      // 都走与左栏两棵树共用的 treeRowPadding / appendTreeGuides：竖线列位与缩进对齐，
      // 根会话行在项目分支列补竖段连回项目行，骨架祖先的段淡化。
      nodeEl.style.paddingLeft = `${treeRowPadding(node.depth)}px`;
      // 票 #500：节点序列已是 DFS 扁平序 —— 传下一行深度，
      // 子树末行 / 末位节点的竖段在横线处 └ 收口，不再通高成「卜」。
      const nextDepth = p + 1 < section.nodes.length ? section.nodes[p + 1].depth : null;
      appendTreeGuides(nodeEl, node.depth, node.guides, nextDepth);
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
