import { assistantDisplayNameFor, conversationDisplayTitle, selectConversation } from "../app.js";
import { appendTreeGuides, treeRowPadding } from "./files.js";
import { conversationTreeForest, ensureConversationTree } from "./conversation-tree.js";
import { deriveProxyRouteList, deriveProxyRoutesStrip, ensureProxyRoutes, proxyRoutesList } from "./proxy-routes.js";
import { el, isActiveConversationStatus, state } from "./snapshot.js";
import { conversationStatusDotPresentation } from "./unread.js";
import { DEFAULT_ICONS, iconOf } from "./tree.js";
import { t } from "./i18n.js";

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
 *  否则「等待工具结果」；queued / running 的文案见票 #741 统一表
 *  （queued →「排队中（等待并发）」）。
 *  「待启动」档（pending）已删（票 #338）。 */
function activeSessionStatusLabel(status, statusDetail = null) {
  if (status === "waiting-tool") {
    if (statusDetail === "waiting-subagent") return t("actives.waitingForSubConversation");
    if (statusDetail === "waiting-human") return t("actives.waitingForHuman");
  }
  return {
    running: t("common.running"),
    "waiting-tool": t("common.waitingForToolResult"),
    // 票 #741 AC-1：与会话行状态点的 label 统一。
    queued: t("common.queuedWaitingForConcurrency"),
    // 票 #381 AC-3：watchdog 判定工具卡死。
    stuck: t("common.stuckTool"),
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

/** 纯函数（票 #558 AC-1；票 #711 起直接用森林按 project 挂根）：
 *  会话树同源森林 → 活跃会话弹窗的会话树结构。
 *  输入 trees（/api/conversation-tree 的森林，服务端已保证无环：
 *  成环折成根）与 SSE 快照 { conversations, agentsByProject,
 *  assistantByProject }（后者只消费图标与 statusSince/model 增强字段）；输出：
 * - sections：按项目分区（项目名排序），项目分区下直接挂该项目的
 *   { project, nodes }：nodes = 该项目森林根节点各自的 DFS 扁平序按根
 *   id 升序拼接（含根自身）。不做 assistant 提根（票 #711 AC-1：删掉
 *   #629 的 promoteAssistants，森林子树按原样保留）；项目分区头
 *   （项目图标 + 项目名）仍是最外层（渲染层负责）；
 * - 节点 = 会话：{ id, title, name, icon, depth, skeleton, status, statusDetail,
 *   statusSince, sinceLabel, model, guides }。status / statusDetail 取树节点
 *   （与左栏两棵树、会话列表同源）；不活跃祖先以骨架节点入树（skeleton=true）；
 *   同级按会话 id 排序，每棵森林根的子树内 depth 从 1 起；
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
    return node.actorName || node.agentPath?.split("/").pop() || node.agentPath || t("actives.conversationId", { id: node.id });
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
        ? t("actives.waitedWaited", { waited: formatWaitedMs(now - statusSince) })
        : null,
      model: conv?.model ?? null,
      skeleton,
      depth,
      // 骨架祖先的段淡化（票 #371）：祖先的骨架性 = 祖先不活跃；
      // ancestors 只在树内收集，引导线不跨树。
      guides: ancestors.map((anc) => (isActive(anc) ? "live" : "skeleton")),
    };
  };

  const sections = [];
  // 票 #711 AC-2：森林树根节点直接按自身 project 挂到项目分区（不再有
  // section.trees 多树概念）；分区按项目名排序，分区内根按根会话 id 升序
  // （沿用 #629 的确定性口径），每棵根的子树独立 DFS 后拼接成分区的 nodes。
  const rootsByProject = new Map();
  for (const root of rootList) {
    // 整棵子树都没有活跃节点 → 不入弹窗（旧口径：只画活跃会话及其祖先链）。
    if (!subtreeHasActive(root)) continue;
    const project = root.project ?? "";
    if (!rootsByProject.has(project)) rootsByProject.set(project, []);
    rootsByProject.get(project).push(root);
  }
  for (const project of [...rootsByProject.keys()].sort(byName)) {
    const flat = [];
    for (const root of [...rootsByProject.get(project)].sort((a, b) => byId(a.id, b.id))) {
      const walk = (node, ancestors, depth) => {
        flat.push({ node, ancestors, depth, skeleton: !isActive(node) });
        // 只下探含活跃子孙的分支（旧口径：只画活跃会话及其祖先链，
        // idle 子孙不入弹窗）。
        for (const child of [...node.children].sort((a, b) => byId(a.id, b.id))) {
          if (subtreeHasActive(child)) walk(child, [...ancestors, node], depth + 1);
        }
      };
      walk(root, [], 1);
    }
    const nodes = flat.map(({ node, ancestors, depth, skeleton }) =>
      toNodeOutput(node, ancestors, depth, skeleton));
    sections.push({ project, nodes });
  }
  return { sections, empty: sections.length === 0 };
}

/** 弹窗内容签名（票 #107）：派生结构全量 JSON 序列化 + 气泡开关态。
 *  全量序列化让会话标题、节点 name/icon 天然进签名：会话重命名
 *  （只改 title，id/status 不变）必然改变签名并触发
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
    btn.title = t("actives.projectNameCountActiveConversations", { project: item.project, name: item.name, count: item.count });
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
    more.title = t("actives.countMoreActiveAgentsNotShown", { count: derived.overflowCount });
    more.onclick = () => openActiveSessionsModal(null);
    strip.appendChild(more);
  }
}

// ─── 顶栏「头像条 | 竖线 | 信箱」组合（票 #705 AC-1/AC-2） ────────────────
// 信箱入口默认整行居中（CSS 兜底）；有活跃 Agent 条时三者拼成一个居中整体：
// 组合额外宽 = 双间距 + 竖线 + 入口实测宽，头像条左移其一半即整体居中，
// 竖线与信箱按头像条实测右缘绝对定位（同 layoutProxyRoutesStrip 口径）。

/** 纯函数（票 #705 AC-2；票 #721 AC-2 增加 entryVisible 判据）：由入口实测宽派生组合布局参数。
 *  attachPx = 组合相对头像条多占的宽度；shiftPx = 头像条需左移的量
 *  （= attachPx / 2，整体才居中）。头像条隐藏时信箱单独居中（AC-1），
 *  竖线不显示（attachPx/shiftPx 归零）；信箱入口隐藏时组合同样不成形
 *  （票 #721：竖线只在「有活跃 Agent 且有信箱」时出现）。 */
export function deriveAwaitingInboxLayout(stripVisible, entryVisible, entryWidthPx) {
  if (!stripVisible || !entryVisible) return { attached: false, attachPx: 0, shiftPx: 0 };
  const attachPx = AWAITING_STRIP_GAP_PX * 2 + AWAITING_STRIP_DIVIDER_PX + entryWidthPx;
  return { attached: true, attachPx, shiftPx: attachPx / 2 };
}

/** 信箱入口与竖线的摆放（票 #705 AC-1/AC-2）：有活跃 Agent 条时
 *  头像条左移半个组合额外宽（整体居中），竖线与信箱贴其右缘；
 *  无活跃 Agent 条时复位：信箱回整行居中（CSS 兜底口径），竖线 hidden。
 *  票 #721 AC-2/AC-3：信箱入口 hidden 时组合同样不成形——竖线 hidden、
 *  头像条复位整行居中（照 no-attached 分支口径）。
 *  已知边界（非本票范围）：头像条隐藏但仍有活跃代理路由时，路由区与
 *  信箱各自回退整行居中可能短暂重叠（至租约到期，与 #611 兜底同口径）。 */
export function layoutAwaitingInboxEntry() {
  const entry = document.getElementById("awaiting-inbox-entry");
  const divider = document.getElementById("awaiting-inbox-divider");
  const strip = document.getElementById("active-agent-strip");
  const header = entry?.parentElement; // header 是 position:relative 的定位锚点
  if (!entry || !divider || !strip || !header) return;
  const stripVisible = !strip.classList.contains("hidden");
  const entryVisible = !entry.classList.contains("hidden"); // 票 #721 AC-1：入口整体显隐
  const layout = deriveAwaitingInboxLayout(stripVisible, entryVisible, entry.getBoundingClientRect().width);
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

/** 代理路由区的摆放（AC-3；票 #705 改锚点；票 #721 AC-3 回落口径）：
 *  有活跃 Agent 条时贴活跃组合右缘——组合右缘最后一个元素是锚点：
 *  信箱可见时 = 信箱入口（占住右缘第一个间距位），信箱隐藏时正确回落到
 *  头像条（票 #721，不再误以为信箱占位）；没有活跃 Agent 条时回退整行居中。
 *  绝对定位不挤压 header 流内元素。 */
function layoutProxyRoutesStrip(zone, placeRightOfStrip) {
  const strip = document.getElementById("active-agent-strip");
  const entry = document.getElementById("awaiting-inbox-entry");
  const header = zone.parentElement; // header 是 position:relative 的定位锚点
  const entryVisible = !!entry && !entry.classList.contains("hidden");
  const anchor = entryVisible ? entry : strip; // 票 #721 AC-3：信箱隐藏时锚点回落到头像条
  if (placeRightOfStrip && anchor && header) {
    zone.style.left = `${anchor.getBoundingClientRect().right - header.getBoundingClientRect().left + AWAITING_STRIP_GAP_PX}px`;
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
 *  票 #705：右侧占用从右缘按钮组左缘起算（信箱已脱离文档流）；
 *  票 #785：该起点改为「工件库」按钮左缘（唯一靠右推手，⚙ 设置 在其右侧），
 *  组合额外宽另由 syncActiveStripSideReserve 加进预留量。 */
function deriveActiveStripSideReserve(leftUsedPx, rightUsedPx, slackPx) {
  return 2 * (Math.max(leftUsedPx, rightUsedPx) + slackPx);
}

/** 实测写入 header 的 --active-strip-side-reserve（票 #659 AC-7；票 #705 改口径；
 *  票 #785 起点改为「工件库」按钮）：
 *  CSS 里的 200px/150px 只是 JS 跑起来前的兜底；右侧占用按「工件库」按钮
 *  （header 内唯一 margin-left:auto 推手、右缘按钮组的最左元素）实测，
 *  另加「头像条 | 竖线 | 信箱」的组合额外宽（竖线 + 双间距 + 信箱实测宽），
 *  否则头像条限宽到上限时组合会挤到 h1 / 设置 / 工件库；断点/宽度变化随 resize 重算。 */
function syncActiveStripSideReserve() {
  const header = document.querySelector("header");
  const h1 = header?.querySelector("h1");
  const blobs = document.getElementById("open-blobs");
  const entry = document.getElementById("awaiting-inbox-entry");
  if (!header || !h1 || !blobs || !entry) return;
  const headerRect = header.getBoundingClientRect();
  const leftUsedPx = h1.getBoundingClientRect().right - headerRect.left;
  const rightUsedPx = headerRect.right - blobs.getBoundingClientRect().left;
  // 票 #721 AC-2：入口隐藏时组合不成形，组合额外宽归零（预留量不虚增）。
  const entryVisible = !entry.classList.contains("hidden");
  const attachPx = deriveAwaitingInboxLayout(true, entryVisible, entry.getBoundingClientRect().width).attachPx;
  const reservePx = deriveActiveStripSideReserve(leftUsedPx, rightUsedPx, ACTIVE_STRIP_SIDE_SLACK_PX) + attachPx;
  header.style.setProperty("--active-strip-side-reserve", `${reservePx}px`);
}

/** 票 #721 AC-2/AC-3：信箱入口显隐翻转后重摆顶栏组合。信箱显隐同时影响
 *  竖线 + 头像条组合（layoutAwaitingInboxEntry）、代理路由区锚点
 *  （layoutProxyRoutesStrip）与两侧预留（syncActiveStripSideReserve），
 *  顺序与 resize 监听一致：先预留、再组合、最后路由区。
 *  由 awaiting-inbox.js 在翻转 hidden 后调用（未翻转不做多余实测）。 */
export function relayoutHeaderAfterInboxVisibilityChange() {
  syncActiveStripSideReserve();
  layoutAwaitingInboxEntry();
  renderProxyRoutesStrip();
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
  const entry = el("button", "proxy-routes-entry", t("actives.proxyRoutesCount", { count: derived.count }));
  entry.type = "button";
  entry.title = t("actives.countActiveProxyRoutesRightNow", { count: derived.count });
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
  if (title) title.textContent = activeSessionsMode === "routes" ? t("actives.proxyRoutes") : t("actives.activeConversations");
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
    body.textContent = t("actives.noConversationsAreRunningRightNow");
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
    head.appendChild(el("span", "active-sessions-project-name", section.project || t("common.unknownProject")));
    sectionEl.appendChild(head);
    // 票 #711 AC-3：分区下直接挂森林树根节点（不再有树间分隔线）；引导线
    // 沿用 appendTreeGuides：nextDepth 取扁平序下一行深度，子树末行自动 └ 收口。
    for (let p = 0; p < section.nodes.length; p += 1) {
      const node = section.nodes[p];
      const nodeEl = el("div", `active-agent-node${node.skeleton ? " active-agent-node-skeleton" : " active-agent-node-live"}`);
      // 票 #491 AC-1/AC-5：项目行是分区树根（depth 0），会话行缩进与引导线列位
      // 都走与左栏两棵树共用的 treeRowPadding / appendTreeGuides：竖线列位与缩进对齐，
      // 根会话行在项目分支列补竖段连回项目行，骨架祖先的段淡化。
      nodeEl.style.paddingLeft = `${treeRowPadding(node.depth)}px`;
      // 票 #500：节点序列是分区内各森林根 DFS 扁平序的拼接 —— nextDepth 取
      // 下一行深度，子树末行 / 末位节点的竖段在横线处 └ 收口，不再通高成「卜」。
      const nextDepth = p + 1 < section.nodes.length ? section.nodes[p + 1].depth : null;
      appendTreeGuides(nodeEl, node.depth, node.guides, nextDepth);
      nodeEl.appendChild(el("span", "active-agent-node-icon", node.icon));
      nodeEl.appendChild(el("span", "active-agent-node-name", node.name));
      if (!node.skeleton) {
        // 票 #741 AC-3/AC-6：画不画点走与会话行同一个映射函数
        // （conversationStatusDotPresentation，色板同一张表），不再按
        // status 拼类名裸画（stuck 曾因此没有 CSS 规则）；类名仍按
        // status 分档，保住 waiting-tool 的细分文案（见 label）。
        const presentation = conversationStatusDotPresentation({ status: node.status });
        if (presentation) {
          const label = activeSessionStatusLabel(node.status, node.statusDetail);
          const dot = el("span", `active-session-dot active-session-dot-${node.status}`);
          dot.setAttribute("role", "img");
          dot.setAttribute("aria-label", label);
          dot.title = label;
          nodeEl.appendChild(dot);
        }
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
    body.textContent = t("actives.noActiveProxyRoutesRightNow");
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
      item.appendChild(el("span", "proxy-route-url", route.path || t("actives.urlUnknown")));
    }
    // Agent 名与所属项目 + 剩余租约（1s ticker 驱动现算）。
    item.appendChild(el("div", "proxy-route-meta",
      `${route.agentName || t("actives.unknownAgent")} · ${route.project || t("common.unknownProject")} · ${route.remainingLabel}`));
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
  idBtn.title = t("actives.goToConversationId", { id: node.id });
  // AC-5：会话 id 走既有跳转路径（切 selected、必要时切移动端面板、关弹窗并重绘）。
  idBtn.onclick = (ev) => {
    ev.stopPropagation();
    jumpToActiveSessionRow(node.id, project);
  };
  bubble.appendChild(idBtn);
  bubble.appendChild(el("div", "active-session-bubble-title", node.title));
  bubble.appendChild(el("div", "active-session-bubble-row", activeSessionStatusLabel(node.status, node.statusDetail)));
  bubble.appendChild(el("div", "active-session-bubble-row", node.sinceLabel ?? t("actives.durationUnknown")));
  bubble.appendChild(el("div", "active-session-bubble-row", node.model || t("actives.unknownModel")));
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
  if (title) title.textContent = t("actives.activeConversations");
  stopActiveSessionsTicker();
}

/** 活跃会话弹窗气泡里的会话 id → 跳转到对应会话（票 #340 AC-5，
 *  沿用票 #277 的既有跳转路径；会话已不在快照里的情况不报错）；
 *  选中走统一入口，项目展开由 selectConversation 强制（票 #709 AC-3）。 */
function jumpToActiveSessionRow(conversationId, project) {
  if (conversationId == null) return;
  const conv = (state?.conversations ?? []).find((c) => String(c.id) === String(conversationId));
  if (!conv) return;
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
