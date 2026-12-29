import { assistantDisplayNameFor, conversationDisplayTitle, expandedProjects, selectConversation } from "../app.js";
import { appendTreeGuides, treeRowPadding } from "./files.js";
import { conversationTreeForest, ensureConversationTree } from "./conversation-tree.js";
import { deriveProxyRouteList, deriveProxyRoutesStrip, ensureProxyRoutes, proxyRoutesList } from "./proxy-routes.js";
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

// 票 #659：头像条与 header 两侧内容（h1 / ⚙ 设置按钮）的最小间距，
// 参与两侧预留量计算（deriveActiveStripSideReserve）。
const ACTIVE_STRIP_SIDE_SLACK_PX = 8;

// 票 #705：「头像条 | 竖线 | 信箱」组合的间距与竖线宽度（间距与
// layoutProxyRoutesStrip 的贴条间距同值；竖线 1px 见 .awaiting-inbox-divider）。
const AWAITING_STRIP_GAP_PX = 10;
const AWAITING_STRIP_DIVIDER_PX = 1;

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
 *  statusDetail 细分：waiting-subagent →「等待子会话」（票 #339），
 *  waiting-human →「等待人工」（票 #649，后端只在 waiting-tool 时下发该值）；
 *  否则「等待工具结果」；queued / running 沿用既有中文文案。
 *  「待启动」档（pending）已删（票 #338）。 */
function activeSessionStatusLabel(status, statusDetail = null) {
  if (status === "waiting-tool") {
    if (statusDetail === "waiting-subagent") return "等待子会话";
    if (statusDetail === "waiting-human") return "等待人工";
  }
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

/** 纯函数（票 #558 AC-1；票 #629 AC-1/AC-2 起按项目挂多棵独立树）：
 *  会话树同源森林 → 活跃会话弹窗的会话树结构。
 *  输入 trees（/api/conversation-tree 的森林，服务端已保证无环：
 *  成环折成根）与 SSE 快照 { conversations, agentsByProject,
 *  assistantByProject }（后者只消费图标与 statusSince/model 增强字段）；输出：
 * - sections：按项目分区（项目名排序），每分区下挂该项目的**多棵独立树**：
 *   { project, trees: [{ root, nodes }] }；root = 该树根会话的节点输出，
 *   nodes = 该树内的 DFS 扁平序（含根本身）；项目分区头（项目图标 + 项目名）
 *   仍是最外层（渲染层负责）；
 * - **assistant 节点一律自成树根**（票 #629 AC-2）：actorType === "assistant"
 *   的节点即使 parentConversationId 指向另一个 assistant 会话，也提为独立树
 *   的根（不再出现「助理 → 助理」跨树挂接）；它的子孙照旧挂在它下面；
 * - 节点 = 会话：{ id, title, name, icon, depth, skeleton, status, statusDetail,
 *   statusSince, sinceLabel, model, guides }。status / statusDetail 取树节点
 *   （与左栏两棵树、会话列表同源）；不活跃祖先以骨架节点入树（skeleton=true）；
 *   同级按会话 id 排序，每棵树内 depth 从 1 起；
 * - guides（票 #371 竖向层级引导线）：长度 depth-1 的平铺数组，
 *   下标 i ↔ 深度 i+1 的祖先，值 "live" / "skeleton"（只在树内收口）；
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

  // 票 #629 AC-2：assistant 节点一律提为独立树的根（即使 parent 是另一个
  // assistant 会话）。提根后它的子孙照旧挂在它下面；原树 DFS 时跳过这些
  // 被提根的 children，避免重复出现。assistant 的子孙里还可能有 assistant，
  // 所以递归必须继续下行（森林无环、节点不共享，每个节点只被访问一次）。
  const promoted = new Set();
  const modalRoots = [...rootList];
  const promoteAssistants = (node) => {
    for (const child of node.children) {
      if (child.actorType === "assistant") {
        promoted.add(child);
        modalRoots.push(child);
      }
      promoteAssistants(child);
    }
  };
  for (const root of rootList) promoteAssistants(root);

  const toNodeOutput = (node, ancestors, depth, skeleton) => {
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
      // 骨架祖先的段淡化（票 #371）：祖先的骨架性 = 祖先不活跃；
      // 票 #629：ancestors 只在树内收集，引导线不跨树。
      guides: ancestors.map((anc) => (isActive(anc) ? "live" : "skeleton")),
    };
  };

  const sections = [];
  // 同一项目的多棵树合入同一分区（否则弹窗里会出现重复的项目分区头）；
  // 分区内树按根会话 id 升序（票 #629 AC-4，确定性），每棵树内独立 DFS。
  const treesByProject = new Map();
  for (const root of modalRoots) {
    // 整棵子树都没有活跃节点 → 不入弹窗（旧口径：只画活跃会话及其祖先链）。
    if (!subtreeHasActive(root)) continue;
    const project = root.project ?? "";
    if (!treesByProject.has(project)) treesByProject.set(project, []);
    treesByProject.get(project).push(root);
  }
  for (const project of [...treesByProject.keys()].sort(byName)) {
    const treeList = [];
    for (const root of [...treesByProject.get(project)].sort((a, b) => byId(a.id, b.id))) {
      const flat = [];
      const walk = (node, ancestors, depth) => {
        flat.push({ node, ancestors, depth, skeleton: !isActive(node) });
        // 只下探含活跃子孙的分支（旧口径：只画活跃会话及其祖先链，
        // idle 子孙不入弹窗）；被提根的 assistant 子节点属于它自己的树。
        for (const child of [...node.children].sort((a, b) => byId(a.id, b.id))) {
          if (promoted.has(child)) continue;
          if (subtreeHasActive(child)) walk(child, [...ancestors, node], depth + 1);
        }
      };
      walk(root, [], 1);
      const nodes = flat.map(({ node, ancestors, depth, skeleton }) =>
        toNodeOutput(node, ancestors, depth, skeleton));
      treeList.push({ root: nodes[0], nodes });
    }
    sections.push({ project, trees: treeList });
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
 * 内容没变（签名一致）时不动 DOM，避免 SSE 高频推送下反复重建。
 * 票 #705：头像条变化后重摆「头像条 | 竖线 | 信箱」组合（须在代理路由区
 * 摆放之前，其贴条定位依赖组合右缘实测）。 */
export function renderActiveAgentStrip() {
  renderActiveAgentStripDom();
  layoutAwaitingInboxEntry();
}

function renderActiveAgentStripDom() {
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

// ─── 顶栏「头像条 | 竖线 | 信箱」组合（票 #705 AC-1/AC-2） ────────────────
// 信箱入口默认整行居中（CSS 兜底）；有活跃 Agent 条时三者拼成一个居中整体：
// 组合额外宽 = 双间距 + 竖线 + 入口实测宽，头像条左移其一半即整体居中，
// 竖线与信箱按头像条实测右缘绝对定位（同 layoutProxyRoutesStrip 口径）。

/** 纯函数（票 #705 AC-2）：由入口实测宽派生组合布局参数。
 *  attachPx = 组合相对头像条多占的宽度；shiftPx = 头像条需左移的量
 *  （= attachPx / 2，整体才居中）。头像条隐藏时信箱单独居中（AC-1），
 *  竖线不显示（attachPx/shiftPx 归零）。 */
export function deriveAwaitingInboxLayout(stripVisible, entryWidthPx) {
  if (!stripVisible) return { attached: false, attachPx: 0, shiftPx: 0 };
  const attachPx = AWAITING_STRIP_GAP_PX * 2 + AWAITING_STRIP_DIVIDER_PX + entryWidthPx;
  return { attached: true, attachPx, shiftPx: attachPx / 2 };
}

/** 信箱入口与竖线的摆放（票 #705 AC-1/AC-2）：有活跃 Agent 条时
 *  头像条左移半个组合额外宽（整体居中），竖线与信箱贴其右缘；
 *  无活跃 Agent 条时复位：信箱回整行居中（CSS 兜底口径），竖线 hidden。
 *  已知边界（非本票范围）：头像条隐藏但仍有活跃代理路由时，路由区与
 *  信箱各自回退整行居中可能短暂重叠（至租约到期，与 #611 兜底同口径）。 */
function layoutAwaitingInboxEntry() {
  const entry = document.getElementById("awaiting-inbox-entry");
  const divider = document.getElementById("awaiting-inbox-divider");
  const strip = document.getElementById("active-agent-strip");
  const header = entry?.parentElement; // header 是 position:relative 的定位锚点
  if (!entry || !divider || !strip || !header) return;
  const stripVisible = !strip.classList.contains("hidden");
  const layout = deriveAwaitingInboxLayout(stripVisible, entry.getBoundingClientRect().width);
  if (!layout.attached) {
    divider.classList.add("hidden");
    strip.style.left = ""; // 复位到 CSS 的整行居中（left:50%，票 #518 口径）
    entry.style.left = "50%";
    entry.style.transform = "translate(-50%, -50%)";
    return;
  }
  strip.style.left = `calc(50% - ${layout.shiftPx}px)`;
  // 先移位再实测（getBoundingClientRect 强制同步布局，读到的是移位后的右缘）。
  const stripRightPx = strip.getBoundingClientRect().right - header.getBoundingClientRect().left;
  const dividerLeftPx = stripRightPx + AWAITING_STRIP_GAP_PX;
  divider.classList.remove("hidden");
  divider.style.left = `${dividerLeftPx}px`;
  entry.style.left = `${dividerLeftPx + AWAITING_STRIP_DIVIDER_PX + AWAITING_STRIP_GAP_PX}px`;
  entry.style.transform = "translateY(-50%)";
}

// ─── 顶栏代理路由区（票 #611）：活跃 Agent 条右侧，竖线分隔 ──────────────
// 数据走 ensureProxyRoutes 的 TTL 拉取（AC-6，不新增高频轮询）；
// 没有活跃路由时整区与竖线都不渲染（AC-3）；入口计数 = 当前活跃路由数（AC-4），
// 点击打开与活跃会话同一个弹窗（只展示路由列表）。

/** 代理路由区的摆放（AC-3；票 #705 改锚点）：有活跃 Agent 条时贴
 *  活跃组合（头像条 | 竖线 | 信箱）的右缘——信箱已占住头像条右缘
 *  第一个间距位，路由区继续排在其后；没有时回退整行居中。
 *  绝对定位不挤压 header 流内元素。 */
function layoutProxyRoutesStrip(zone, placeRightOfStrip) {
  const strip = document.getElementById("active-agent-strip");
  const entry = document.getElementById("awaiting-inbox-entry");
  const header = zone.parentElement; // header 是 position:relative 的定位锚点
  if (placeRightOfStrip && strip && entry && header) {
    zone.style.left = `${entry.getBoundingClientRect().right - header.getBoundingClientRect().left + 10}px`;
    zone.style.transform = "translateY(-50%)";
  } else {
    zone.style.left = "50%";
    zone.style.transform = "translate(-50%, -50%)";
  }
}

/** 纯函数（票 #659 AC-7/AC-8）：头像条两侧预留量 = 2 × (max(左侧占用, 右侧占用) + 余量)。
 *  头像条整行居中（left:50%）、限宽 calc(100% − reserve)：半宽 ≤ (100% − reserve)/2，
 *  故头像条任一侧到 header 边缘的距离 ≥ reserve/2 = max(占用) + 余量，
 *  左右都不会盖住 h1 或设置按钮；不依赖写死的像素值。
 *  票 #705：右侧占用从 ⚙ 设置按钮左缘起算（信箱已脱离文档流），
 *  组合额外宽另由 syncActiveStripSideReserve 加进预留量。 */
function deriveActiveStripSideReserve(leftUsedPx, rightUsedPx, slackPx) {
  return 2 * (Math.max(leftUsedPx, rightUsedPx) + slackPx);
}

/** 实测写入 header 的 --active-strip-side-reserve（票 #659 AC-7；票 #705 改口径）：
 *  CSS 里的 200px/150px 只是 JS 跑起来前的兜底；右侧占用按 ⚙ 设置按钮实测，
 *  另加「头像条 | 竖线 | 信箱」的组合额外宽（竖线 + 双间距 + 信箱实测宽），
 *  否则头像条限宽到上限时组合会挤到 h1 / 设置；断点/宽度变化随 resize 重算。 */
function syncActiveStripSideReserve() {
  const header = document.querySelector("header");
  const h1 = header?.querySelector("h1");
  const settings = document.getElementById("open-settings");
  const entry = document.getElementById("awaiting-inbox-entry");
  if (!header || !h1 || !settings || !entry) return;
  const headerRect = header.getBoundingClientRect();
  const leftUsedPx = h1.getBoundingClientRect().right - headerRect.left;
  const rightUsedPx = headerRect.right - settings.getBoundingClientRect().left;
  const attachPx = deriveAwaitingInboxLayout(true, entry.getBoundingClientRect().width).attachPx;
  const reservePx = deriveActiveStripSideReserve(leftUsedPx, rightUsedPx, ACTIVE_STRIP_SIDE_SLACK_PX) + attachPx;
  header.style.setProperty("--active-strip-side-reserve", `${reservePx}px`);
}

/** 重绘顶栏代理路由区（票 #611 AC-3/AC-4）：无活跃路由时整区与竖线都不渲染；
 *  内容签名未变不动 DOM（同头像条口径）。 */
export function renderProxyRoutesStrip() {
  const zone = document.getElementById("proxy-routes-strip");
  if (!zone) return;
  // TTL 门控的后台拉取：拉到新数据后重绘（TTL 内立即返回 false，不成环）。
  void ensureProxyRoutes().then((refreshed) => { if (refreshed) renderProxyRoutesStrip(); });
  const strip = document.getElementById("active-agent-strip");
  const stripVisible = !!strip && !strip.classList.contains("hidden");
  const derived = deriveProxyRoutesStrip(proxyRoutesList(), { stripVisible });
  layoutProxyRoutesStrip(zone, stripVisible && derived.visible);
  if (!derived.visible) {
    zone.classList.add("hidden");
    zone.dataset.signature = "";
    while (zone.firstChild) zone.removeChild(zone.firstChild);
    return;
  }
  zone.classList.remove("hidden");
  const signature = `${derived.count}#${derived.showDivider ? 1 : 0}`;
  if (zone.dataset.signature === signature) return;
  zone.dataset.signature = signature;
  while (zone.firstChild) zone.removeChild(zone.firstChild);
  if (derived.showDivider) {
    zone.appendChild(el("span", "proxy-routes-divider"));
  }
  const entry = el("button", "proxy-routes-entry", `🔗 代理路由 ${derived.count}`);
  entry.type = "button";
  entry.title = `当前有 ${derived.count} 条活跃代理路由，点击查看`;
  entry.onclick = () => openActiveSessionsModal(null, "routes");
  zone.appendChild(entry);
}

// ─── 活跃会话弹窗（票 #96 / #277 / #340）：会话树 + 状态圆点 + 气泡详情 ──
/** 当前打开气泡的会话 id（字符串归一）；再点同一节点、点空白或关弹窗时复位（票 #340 AC-6）。 */
let activeSessionsBubbleConvId = null;
/** 弹窗当前展示模式（票 #611）："sessions" = 会话树（既有），
 *  "routes" = 代理路由列表（顶栏代理路由区入口打开时）。 */
let activeSessionsMode = "sessions";

function openActiveSessionsModal(focus, mode = "sessions") {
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
  activeSessionsMode = mode === "routes" ? "routes" : "sessions";
  const title = document.getElementById("active-sessions-title");
  if (title) title.textContent = activeSessionsMode === "routes" ? "代理路由" : "活跃会话";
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
 * 不被高频推送冲掉。票 #340：节点 = 会话，非骨架节点点击弹气泡。
 * 票 #611：routes 模式（顶栏代理路由区入口）只渲染路由列表，不碰会话树分支。 */
export function renderActiveSessionsModal() {
  const modal = document.getElementById("active-sessions-modal");
  if (!modal || modal.classList.contains("hidden")) return;
  if (activeSessionsMode === "routes") {
    renderProxyRoutesInModal();
    return;
  }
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
    // 票 #629 AC-5：分区下逐棵独立树渲染，引导线在树内收口（一棵树的
    // 末行不贯穿到下一棵树），树间插分隔线。
    section.trees.forEach((tree, treeIdx) => {
      const treeEl = el("div", "active-sessions-tree");
      for (let p = 0; p < tree.nodes.length; p += 1) {
        const node = tree.nodes[p];
        const nodeEl = el("div", `active-agent-node${node.skeleton ? " active-agent-node-skeleton" : " active-agent-node-live"}`);
        // 票 #491 AC-1/AC-5：项目行是分区树根（depth 0），会话行缩进与引导线列位
        // 都走与左栏两棵树共用的 treeRowPadding / appendTreeGuides：竖线列位与缩进对齐，
        // 根会话行在项目分支列补竖段连回项目行，骨架祖先的段淡化。
        nodeEl.style.paddingLeft = `${treeRowPadding(node.depth)}px`;
        // 票 #500 / #629：节点序列是本棵树的 DFS 扁平序 —— nextDepth 只在树内取，
        // 子树末行 / 末位节点的竖段在横线处 └ 收口，不再通高成「卜」。
        const nextDepth = p + 1 < tree.nodes.length ? tree.nodes[p + 1].depth : null;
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
        treeEl.appendChild(nodeEl);
      }
      sectionEl.appendChild(treeEl);
      // 票 #629 AC-5：树间分隔（最后一棵树后不画）。
      if (treeIdx < section.trees.length - 1) {
        sectionEl.appendChild(el("div", "active-sessions-tree-sep"));
      }
    });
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

/** 路由列表模式下的弹窗内容（票 #611 AC-5/AC-7）：TTL 拉取 + 签名未变不动 DOM；
 *  剩余租约由 1s ticker 从注入 now 的纯派生现算；空态有明确文案。 */
function renderProxyRoutesInModal() {
  const body = document.getElementById("active-sessions-body");
  const scroll = body?.parentElement; // .modal-body 是滚动容器
  if (!body || !scroll) return;
  void ensureProxyRoutes().then((refreshed) => { if (refreshed) renderProxyRoutesInModal(); });
  const derived = deriveProxyRouteList(proxyRoutesList(), Date.now());
  const signature = JSON.stringify(derived);
  if (body.dataset.signature === signature) return;
  const prevScroll = scroll.scrollTop;
  body.dataset.signature = signature;
  while (body.firstChild) body.removeChild(body.firstChild);
  if (derived.length === 0) {
    body.className = "active-sessions-placeholder";
    body.textContent = "当前没有活跃的代理路由";
    scroll.scrollTop = 0;
    return;
  }
  body.className = "";
  for (const route of derived) {
    const item = el("div", "proxy-route-item");
    // 完整可访问 URL（AC-5）：PI_BOX_PUBLIC_URL 未配置时 url 为空，退回展示 path。
    if (route.url) {
      const link = el("a", "proxy-route-url", route.url);
      link.href = route.url;
      link.target = "_blank";
      link.rel = "noopener";
      item.appendChild(link);
    } else {
      item.appendChild(el("span", "proxy-route-url", route.path || "（URL 未知）"));
    }
    // Agent 名与所属项目 + 剩余租约（1s ticker 驱动现算）。
    item.appendChild(el("div", "proxy-route-meta",
      `${route.agentName || "未知 Agent"} · ${route.project || "未知项目"} · ${route.remainingLabel}`));
    body.appendChild(item);
  }
  scroll.scrollTop = prevScroll;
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
  // 票 #611：关闭后复位展示模式与标题（下次打开默认会话树）。
  activeSessionsMode = "sessions";
  const title = document.getElementById("active-sessions-title");
  if (title) title.textContent = "活跃会话";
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
// 移动端断点来回切换时重算可见头像数（＋N 折叠）；两侧预留量随实测宽度
// 重算（票 #659，须先于代理路由区重摆）；代理路由区的摆放依赖头像条实测
// 宽度，同步重摆（票 #611 AC-8）。
if (typeof window !== "undefined") {
  window.addEventListener("resize", () => {
    syncActiveStripSideReserve();
    renderActiveAgentStrip();
    renderProxyRoutesStrip();
  });
}
// 首帧实测（module 脚本在 DOM 解析后执行，按钮已存在）。
syncActiveStripSideReserve();
