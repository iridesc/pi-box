// #327 拆分：项目树与实体图标——第一栏项目树渲染 + emoji 实体图标的读取 / 保存 / 选择器。

import { assistantDisplayNameFor, expandedProjects, render, saveExpandedProjects, selected, setMobilePanel, setSelected } from "../app.js";
import { appendTreeGuides, fileBrowser, fileTreeCollapsed, fileTreeRootOps, renderFileTreeInline, setFileTreeCollapsed, setTreeExpandHook as setFileTreeExpandHook, toggleInlineFileTree, treeRowPadding } from "./files.js";
import { reportBrowser, renderReportTreeInline, reportTreeCollapsed, setReportTreeCollapsed, setTreeExpandHook as setReportTreeExpandHook, toggleInlineReportTree } from "./reports.js";
import { openAgentEditor } from "./agent-editor.js";
import { openAssistantEditor } from "./assistant-editor.js";
import { openProjectSettings } from "./project-form.js";
import { actorStatusFromTree, conversationTreeIndex, ensureConversationTree } from "./conversation-tree.js";
import { actorStatusDotPresentation, unreadConversations } from "./unread.js";
import { claimModal, releaseModal } from "./modal-guard.js";
import { uiAlert } from "./ui-dialog.js";
import { t } from "./i18n.js";
import { agentsCache, el, state } from "./snapshot.js";

// 票 #444 返工（F-5）：左栏两棵内联树互斥 —— 展开其中一棵就收起另一棵。
// 本模块是唯一同时 import files.js 与 reports.js 的地方，互斥钩子在这里注册。
setFileTreeExpandHook(() => {
  if (!reportTreeCollapsed) setReportTreeCollapsed(true);
});
setReportTreeExpandHook(() => {
  if (!fileTreeCollapsed) setFileTreeCollapsed(true);
});

/** actor 行单个状态点元素（票 #329 单点 → 票 #742 多点并列）：
 *  按 { kind, label } 构造 .session-status-dot，带 title 与 role="img" + aria-label（AC-5）。 */
function makeStatusDot(presentation) {
  const dot = el("span", `session-status-dot session-status-dot-${presentation.kind}`);
  dot.setAttribute("role", "img");
  dot.setAttribute("aria-label", presentation.label);
  dot.title = presentation.label;
  return dot;
}

/** actor 行状态点容器元素（票 #742）：presentations 是
 *  actorStatusDotPresentation 的 { kind, label }[]（最多 4 个，顺序红→绿→黄→蓝）；
 *  空数组返回 null（不渲染容器，AC-4）；否则渲染一个 .tree-actor-dots 容器。 */
function actorStatusDotNode(presentations) {
  // presentations 恒来自 actorStatusDotPresentation：数组（可能为空）。
  if (presentations.length === 0) return null;
  const wrap = el("span", "tree-actor-dots");
  for (const presentation of presentations) wrap.appendChild(makeStatusDot(presentation));
  return wrap;
}

/** 票 #741 AC-5：会话状态变化时只 patch 左栏 actor 行的状态点，
 *  不重建整树（innerHTML 重建会丢左栏滚动与折叠态）：
 *  每行按 dataset 里的 actor 身份重算映射，只增 / 删 / 改行尾
 *  .tree-actor-dots 容器（票 #742 多点：容器内子点整体重建，≤4 个，
 *  行结构 / 滚动 / 折叠态不动）。渲染入口在 renderTree 里给
 *  actor 行写入 data-dot-* 属性，这里按属性找到行。 */
export function patchTreeStatusDots() {
  const root = document.getElementById("tree");
  if (!root) return;
  for (const row of root.querySelectorAll("[data-dot-actor]")) {
    const { dotProject, dotActor, dotPath } = row.dataset;
    const actorState = dotActor === "assistant"
      ? actorStatusFromTree(conversationTreeIndex(), dotProject, "assistant")
      : actorStatusFromTree(conversationTreeIndex(), dotProject, "agent", dotPath);
    const presentations = actorStatusDotPresentation(actorState, unreadConversations);
    const existing = row.querySelector(":scope > .tree-actor-dots");
    if (presentations.length === 0) {
      existing?.remove();
      continue;
    }
    if (!existing) {
      const dots = actorStatusDotNode(presentations);
      const settings = row.querySelector(":scope > .tree-settings");
      if (settings) row.insertBefore(dots, settings);
      else row.appendChild(dots);
      continue;
    }
    // 已有容器：子点整体重建（顺序 / 去重由映射层保证，逐一对比不如重建确定）。
    for (const child of [...existing.children]) child.remove();
    for (const presentation of presentations) existing.appendChild(makeStatusDot(presentation));
  }
}

// ─── Agent 层级折叠状态（票 #738 AC-5） ─────────────────────────────────────
// 与 expandedProjects 并列的新 key，存 `project/path` 集合；
// 默认空集 = 全部展开（与 #738 之前的行为一致）。
const COLLAPSED_AGENTS_STORAGE_KEY = "pi-box.collapsed-agents.v1";

// 票 #796 AC-5：助理（Agent 树根）的折叠键沿用「project/path」结构，
// 路径位用保留标识 @assistant（Agent 名不允许 @ 开头，不会撞键）。
const ASSISTANT_COLLAPSED_PATH = "@assistant";

function loadCollapsedAgents() {
  try {
    const saved = JSON.parse(localStorage.getItem(COLLAPSED_AGENTS_STORAGE_KEY) || "[]");
    return new Set(Array.isArray(saved) ? saved.filter((key) => typeof key === "string") : []);
  } catch {
    return new Set();
  }
}

const collapsedAgents = loadCollapsedAgents();

function saveCollapsedAgents() {
  try {
    localStorage.setItem(COLLAPSED_AGENTS_STORAGE_KEY, JSON.stringify([...collapsedAgents]));
  } catch {
    // localStorage 可能被浏览器策略禁用；此时仍保留当前页面内的折叠状态。
  }
}

/** 折叠身份键：project/path（与 expandedProjects 的 key 并列，不混用）。 */
function collapsedAgentKey(project, agentPath) {
  return `${project}/${agentPath}`;
}

/** 票 #796 AC-6：助理编辑弹窗里新建直属 Agent 保存成功后自动展开该助理
 *  （清掉折叠键并持久化）；键本来就不在（默认展开）时不写存储。
 *  删除 Agent 不调用本函数 —— 保持用户当前折叠选择。 */
export function expandAssistantTree(project) {
  const key = collapsedAgentKey(project, ASSISTANT_COLLAPSED_PATH);
  if (!collapsedAgents.delete(key)) return;
  saveCollapsedAgents();
}

/** 票 #738 AC-6：Agent 树按 DFS 展平成**可见行**序列。折叠行（isCollapsed）
 *  不再展开子级 —— 序列与依赖它的「下一行深度」（agentNextDepth）都按可见行
 *  重算，被隐藏的子树不占引导线列位、不留竖线段。 */
function agentTreeVisibleFlat(agents, byPath, isCollapsed) {
  const flat = [];
  const walk = (a, rowDepth) => {
    flat.push({ path: a.path, depth: rowDepth });
    if (isCollapsed(a)) return;
    for (const childPath of a.children ?? []) {
      const child = byPath.get(childPath);
      if (child) walk(child, rowDepth + 1);
    }
  };
  for (const a of agents) {
    if (a.parentPath === null) walk(a, 2);
  }
  return flat;
}

// ─── 左：项目树 ─────────────────────────────────────────────────────────────
export function renderTree() {
  // 票 #558：树数据陈旧时后台拉取，拉到新数据后重绘本树（TTL 门控，
  // 重绘→ensure 在 TTL 内立即返回 false，不会成环）。
  void ensureConversationTree().then((refreshed) => { if (refreshed) renderTree(); });
  const root = document.getElementById("tree");
  root.innerHTML = "";
  const projects = state?.projects ?? [];
  if (projects.length === 0) {
    root.appendChild(el("div", "tree-empty", t("tree.noProjects")));
    return;
  }
  for (const proj of projects) {
    const open = expandedProjects.has(proj);
    const isMeta = proj === state.metaProject;
    // 项目行
    const row = el("div", isMeta ? "tree-project tree-project-meta" : "tree-project");
    // 票 #738 AC-2/AC-3：箭头纯视觉指示（不绑 click），折叠 › / 展开 ⌄。
    const arrow = el("span", "tree-arrow", open ? "⌄" : "›");
    row.appendChild(arrow);
    // 票 #737：左栏图标纯展示；改图标入口搬进项目设置弹窗（app.js buildProjectNameForm）。
    // 元项目「固定」语义仍由 entity-icon-fixed class + title 表达。
    const projIcon = el("span", "entity-icon", iconOf("project", proj));
    if (isMeta) {
      projIcon.classList.add("entity-icon-fixed");
      projIcon.title = t("tree.metaProjectIconIsFixed");
    }
    row.appendChild(projIcon);
    // 票 #704：元项目行的标签只显示项目名本身（元项目身份由
    // tree-project-meta class 与固定图标区分），不再拼接元项目后缀。
    row.appendChild(el("span", "tree-label", proj));
    // 票 #782（AC-1）：元项目行同样提供 ⚙ —— 项目设置弹窗是唯一入口；
    // 元项目的改名/删除在弹窗内置禁（project-form.js openProjectSettings）。
    const projectSettings = el("button", "tree-settings", "⚙");
    projectSettings.type = "button";
    projectSettings.title = t("tree.projectSettingsNameSchedules");
    projectSettings.setAttribute("aria-label", t("tree.configureProjectName", { name: proj }));
    projectSettings.onclick = (ev) => {
      ev.stopPropagation();
      openProjectSettings(proj);
    };
    row.appendChild(projectSettings);
    if (selected?.type === "project" && selected.project === proj) row.classList.add("selected");
    // 票 #738 AC-1：项目行整行可点切换展开/收起；行内交互元素不触发。
    row.onclick = (event) => {
      if (event?.target?.closest?.("button, a, input, .file-op")) return;
      if (open) expandedProjects.delete(proj);
      else expandedProjects.add(proj);
      saveExpandedProjects();
      render();
    };
    root.appendChild(row);
    if (!open) continue;

    // 项目文件树（票 #444）：`🗄️ 文件` 行自身是树根，点击 → 左栏内联展开 / 再点收起。
    // 不用 📄（那是一个文档，而这里是浏览整个项目的文件集合），
    // 也不用 🗂️/📂（黄色文件夹系，和项目行的 📁 撞色，看着像又一个子文件夹）。
    // 🗄️ 是灰色文件柜：语义是“存放文件的地方”，且视觉重量弱于父项，层级更清楚。
    const filesFb = fileBrowser?.project === proj ? fileBrowser : null;
    const fileIsOpen = filesFb !== null && !fileTreeCollapsed;
    const filesNode = el("div", "tree-item tree-files");
    filesNode.classList.add("tree-level-1");
    // 票 #491 AC-3：文件子树的根 —— 用引导线（项目分支列竖段 + 横线）连回项目行。
    // 票 #500：下面还有同层行（报告行 / 助理行，depth=1），竖段通高（├）。
    appendTreeGuides(filesNode, 1, null, 1);
    filesNode.appendChild(el("span", "tree-arrow", fileIsOpen ? "⌄" : "›"));
    filesNode.appendChild(el("span", "tree-label", t("tree.files")));
    if (selected?.type === "files" && selected.project === proj) filesNode.classList.add("selected");
    // 原「项目根目录」行的 ⬆ 上传 / ＋ 新建文件夹入口挂到 `🗄️ 文件` 行上（AC-1）。
    filesNode.appendChild(fileTreeRootOps(filesFb, proj));
    filesNode.onclick = (event) => {
      if (event?.target?.closest?.("button, a, input, .file-op")) return;
      toggleInlineFileTree(proj);
    };
    root.appendChild(filesNode);
    if (fileIsOpen) {
      const host = el("div", "file-tree file-tree-inline");
      renderFileTreeInline(host, filesFb, proj);
      root.appendChild(host);
    }

    // 报告树（票 #444）：`📊 报告` 行是树根，点击 → 左栏内联展开报告组列表，再点收起。
    // 票 #452：仅当项目启用了报告功能才渲染（默认关，无空占位）。
    if (state?.projectReportsEnabled?.[proj] === true) {
      const reportIsOpen = reportBrowser.project === proj && !reportTreeCollapsed;
      const reportsNode = el("div", "tree-item tree-reports");
      reportsNode.classList.add("tree-level-1");
      reportsNode.appendChild(el("span", "tree-arrow", reportIsOpen ? "⌄" : "›"));
      reportsNode.appendChild(el("span", "tree-label", t("tree.reports")));
      if (selected?.type === "reports" && selected.project === proj) reportsNode.classList.add("selected");
      reportsNode.onclick = (event) => {
        if (event?.target?.closest?.("button, a, input")) return;
        toggleInlineReportTree(proj);
      };
      root.appendChild(reportsNode);
      if (reportIsOpen) {
        const host = el("div", "report-tree report-tree-inline");
        renderReportTreeInline(host, proj);
        root.appendChild(host);
      }
    }

    // divider 之下是一棵 Agent 树（票 #442）：助理是根，直属 / 更深层级
    // Agent 逐级往下挂。身份用 path（相对助理根的路径）：根层 path === name，
    // 所以存量行为不变；嵌套的同名 Agent 靠 path 区分，不会互相覆盖。
    const agents = agentsCache[proj] ?? [];
    root.appendChild(el("div", "tree-divider"));

    // 助理（Agent 树的根，tree-level-1 = 28px 缩进）
    const aNode = el("div", "tree-item tree-assistant");
    aNode.classList.add("tree-level-1");
    const selectedConversation = selected?.type === "conversation" ? (state?.conversations ?? []).find((item) => item.id === selected.id) : null;
    const aSel = (selected?.type === "actor" && selected.project === proj && selected.actorType === "assistant")
      || (selectedConversation?.project === proj && selectedConversation.actorType === "assistant");
    if (aSel) aNode.classList.add("selected");
    // 票 #491 AC-3/AC-7：助理行是 Agent 树的根 —— 引导线连回项目行。
    // 票 #500 AC-1：助理是项目分支列（12px）的末行（下方 Agent 树画在
    // 28px 列、不画 12px 列），竖段在横线处 └ 收口，不再向下穿出成「卜」。
    appendTreeGuides(aNode, 1, null, null);
    // 票 #796 AC-1/AC-3：项目下有 Agent 时助理行渲染折叠箭头（折叠 › /
    // 展开 ⌄）；无 Agent 不渲染箭头、不留占位。点箭头 = 只切换折叠
    // （stopPropagation，不选中助理、不切会话栏）；行其余区域保持原有
    // 选中行为。票 #796 AC-8：左栏只有这一处箭头绑 click，其余箭头仍是
    // 纯视觉指示（#738 规则）。
    const assistantTreeKey = collapsedAgentKey(proj, ASSISTANT_COLLAPSED_PATH);
    const assistantHasAgents = agents.length > 0;
    const assistantTreeCollapsed = assistantHasAgents && collapsedAgents.has(assistantTreeKey);
    if (assistantHasAgents) {
      const assistantArrow = el("span", "tree-arrow", assistantTreeCollapsed ? "›" : "⌄");
      assistantArrow.title = t("tree.collapseOrExpandTheAgentTreeOfName", { name: proj });
      assistantArrow.setAttribute("aria-label", t("tree.collapseOrExpandTheAgentTreeOfName", { name: proj }));
      assistantArrow.onclick = (ev) => {
        ev.stopPropagation();
        if (collapsedAgents.has(assistantTreeKey)) collapsedAgents.delete(assistantTreeKey);
        else collapsedAgents.add(assistantTreeKey);
        saveCollapsedAgents();
        render();
      };
      aNode.appendChild(assistantArrow);
    }
    // 票 #737：左栏图标纯展示；改图标入口搬进助理编辑弹窗（assistant-editor.js）。
    const asstIcon = el("span", "entity-icon", iconOf("assistant", proj));
    aNode.appendChild(asstIcon);
    aNode.appendChild(el("span", "tree-label", assistantDisplayNameFor(proj)));
    // 票 #329：状态用行尾圆点表达（与会话行同一套三色），⚙ 回归纯配置入口。
    // 票 #558 AC-1：状态从会话树同源索引聚合，不再读快照 assistantStatus。
    const assistantState = actorStatusFromTree(conversationTreeIndex(), proj, "assistant");
    const assistantDot = actorStatusDotNode(actorStatusDotPresentation(assistantState, unreadConversations));
    // 票 #741 AC-5：登记 actor 身份，供 patchTreeStatusDots 只 patch 状态点。
    aNode.dataset.dotProject = proj;
    aNode.dataset.dotActor = "assistant";
    if (assistantDot) aNode.appendChild(assistantDot);
    const assistantSettings = el("button", "tree-settings", "⚙");
    assistantSettings.type = "button";
    assistantSettings.title = t("tree.assistantSettings");
    assistantSettings.setAttribute("aria-label", t("tree.configureTheAssistantOfName", { name: proj }));
    assistantSettings.onclick = (ev) => {
      ev.stopPropagation();
      openAssistantEditor(proj);
    };
    aNode.appendChild(assistantSettings);
    aNode.onclick = () => {
      setSelected({ type: "actor", project: proj, actorType: "assistant", actorName: t("common.assistant") });
      setMobilePanel("sessions");
      render();
    };
    root.appendChild(aNode);

    if (agents.length === 0) {
      // 票 #158：元项目与业务项目同一套管理入口，都在助理配置弹窗里新建直属 Agent。
      // 票 #796：无 Agent 时助理行没有箭头、不存在折叠态，提示行照常渲染。
      const hint = el("div", "tree-agent-empty tree-level-1", t("tree.createADirectSubAgentIn"));
      hint.style.cursor = "pointer";
      hint.onclick = (event) => {
        event.stopPropagation();
        openAssistantEditor(proj);
      };
      root.appendChild(hint);
    }
    // 票 #796 AC-2/AC-4：助理折叠 = 隐藏整棵 Agent 树（全部层级的 Agent 行）；
    // 纯左栏收纳 —— 助理行本身、状态点、⚙ 与第二栏会话列表不受影响。
    if (assistantTreeCollapsed) continue;
    const agentsByPath = new Map(agents.map((a) => [a.path, a]));
    // 票 #500：Agent 树按 DFS 展平成行序列（与活跃会话弹窗的节点序列同构），
    // 记录每行「之后一行的深度」：appendTreeGuides 据此判定各列竖段
    // 是通高（├，还有后续行）还是在横线处收口（└，子树末行）。
    // 票 #738 AC-6：折叠后后代不参与 DFS —— 「下一行深度」按可见行重算，
    // appendTreeGuides 不给被隐藏的子树留竖线段。
    const isAgentCollapsed = (a) => collapsedAgents.has(collapsedAgentKey(proj, a.path));
    const agentNextDepth = new Map();
    {
      const flat = agentTreeVisibleFlat(agents, agentsByPath, isAgentCollapsed);
      for (let i = 0; i < flat.length; i += 1) {
        agentNextDepth.set(flat[i].path, i + 1 < flat.length ? flat[i + 1].depth : null);
      }
    }
    const renderAgentNode = (a, depth) => {
      const n = el("div", "tree-item tree-agent-node");
      // 缩进：助理根 28px，直属 Agent（depth=2）44px，逐级 +16px。
      n.style.paddingLeft = `${treeRowPadding(depth)}px`;
      // 竖向层级引导线（票 #442 / #444）：每个祖先一段 1px 竖线，复用 #371 的
      // .active-agent-guide 线样式；列位对齐本树缩进（根列 28px、逐级 +16px），
      // 绝对定位不占布局（行内锚点见 style.css .tree-agent-node）。
      // 与文件树 / 报告树共用同一个 appendTreeGuides，不各做一套。
      // 票 #500：传入 DFS 序里下一行的深度，末行 / 子树末行竖段 └ 收口。
      appendTreeGuides(n, depth, null, agentNextDepth.get(a.path) ?? null);
      const isSel = (selected?.type === "actor" && selected.project === proj && selected.actorType === "agent"
        && (selected.actorName === a.path || selected.agentPath === a.path))
        || (selectedConversation?.project === proj && selectedConversation.actorType === "agent"
          && (selectedConversation.agentPath ?? selectedConversation.actorName) === a.path);
      if (isSel) n.classList.add("selected");
      // 票 #738 AC-4/AC-7：有（可渲染）子节点的 agent 行渲染箭头并可折叠；
      // 叶子行不渲染箭头、不留占位。
      const childPaths = (a.children ?? []).filter((childPath) => agentsByPath.has(childPath));
      const collapsible = childPaths.length > 0;
      if (collapsible) n.appendChild(el("span", "tree-arrow", isAgentCollapsed(a) ? "›" : "⌄"));
      const avatarText = a.icon || DEFAULT_ICONS.agent;
      const pathHint = a.parentPath
        ? (a.parentMissing ? t("tree.parentParentMissing", { parent: a.parentPath }) : t("tree.parentParent", { parent: a.parentPath }))
        : t("tree.directProjectAssistant");
      // 票 #330：头像只展示，改图标入口搬进 agent 设置弹窗（openAgentEditor）。
      const avatar = el("span", "agent-avatar", avatarText);
      n.appendChild(avatar);
      const label = el("span", "tree-label", a.name);
      label.title = `${a.path}（${pathHint}）`;
      n.appendChild(label);
      if (a.parentMissing) {
        // 上级定义不在了 —— 明确提示，不静默当作项目根。
        const orphan = el("span", "tree-tag tree-tag-warn", t("common.parentMissing"));
        orphan.title = t("tree.theDefinitionOfTheParentAgent", { parent: a.parentPath });
        n.appendChild(orphan);
      }

      // 票 #329：状态用行尾圆点表达（与会话行同一套三色）；行内顺序
      // [箭头][头像][label][warn 标签][状态点][⚙]，圆点与 ⚙ 都在行尾区。
      // 票 #558 AC-1：状态从会话树同源索引聚合，不再读快照 agentsStatus
      // （身份仍是 path；后端聚合口径 agentPath ?? actorName 在索引侧同口径匹配）。
      const agentState = actorStatusFromTree(conversationTreeIndex(), proj, "agent", a.path);
      const agentDot = actorStatusDotNode(actorStatusDotPresentation(agentState, unreadConversations));
      // 票 #741 AC-5：登记 actor 身份，供 patchTreeStatusDots 只 patch 状态点。
      n.dataset.dotProject = proj;
      n.dataset.dotActor = "agent";
      n.dataset.dotPath = a.path;
      if (agentDot) n.appendChild(agentDot);
      // 配置入口：行尾 ⚙ 小按钮，纯配置入口不承载状态，仅行悬停 / 选中时显现（见 style.css）。
      const agentSettings = el("button", "tree-settings", a.locked ? "🔒" : "⚙");
      agentSettings.type = "button";
      agentSettings.title = a.locked
        ? t("tree.theAgentIsLockedLockedTrue")
        : t("tree.agentConfiguration");
      agentSettings.setAttribute("aria-label", t("tree.configureAgentName", { name: a.path }));
      if (!a.locked) {
        agentSettings.onclick = (ev) => {
          ev.stopPropagation();
          openAgentEditor({ scope: a.scope, project: proj, existing: a });
        };
      } else {
        // #567：不内联设 cursor；禁用态（not-allowed + token 压暗）统一由 CSS :disabled 规则承担。
        agentSettings.disabled = true;
      }
      n.appendChild(agentSettings);

      // 单击角色：第二栏展示该 Agent 的全部会话。
      // 票 #738 AC-7（方案 X）：带子节点的行 = 选中 + 切换折叠；叶子行 = 仅选中。
      // 行尾 ⚙ 已 stopPropagation，不会触发这里的选中/折叠。
      n.onclick = () => {
        setSelected({ type: "actor", project: proj, actorType: "agent", actorName: a.path, agentPath: a.path, agentDepth: a.depth });
        if (collapsible) {
          const key = collapsedAgentKey(proj, a.path);
          if (collapsedAgents.has(key)) collapsedAgents.delete(key);
          else collapsedAgents.add(key);
          saveCollapsedAgents();
        }
        setMobilePanel("sessions");
        render();
      };
      root.appendChild(n);
      // 票 #738 AC-6：折叠行不递归渲染后代 —— 被隐藏的子树不出现在 DOM 里，
      // 引导线已由 agentNextDepth（可见行序列）重算，不留竖线段。
      if (!isAgentCollapsed(a)) {
        for (const childPath of childPaths) {
          renderAgentNode(agentsByPath.get(childPath), depth + 1);
        }
      }
    };
    // depth 从 2 起：depth=1 是助理根（上方 aNode），Agent 树从根的下一层开始。
    for (const a of agents.filter((agent) => agent.parentPath === null)) {
      renderAgentNode(a, 2);
    }

  }
}

// ─── 实体图标（emoji，可自定义） ───────────────────────────────────────────
// 项目 / 助理 / Agent 的图标都是 emoji，默认值分别为 📁 / 🤖 / 🤖。
// 自定义不落库、不写全局配置：项目存 <project>/.pi/project.json，助理与 Agent
// 存各自 .md 的 frontmatter，所以换机器、git 备份都能带走。
export const DEFAULT_ICONS = { project: "📁", meta: "🔧", assistant: "🤖", agent: "🤖" };

// 票 #733：只存 key，渲染时 t()（AC-7）。
const ICON_EMOJI_GROUPS = [
  ["tree.frequent", ["📁", "📂", "🗂️", "📦", "🗃️", "🎯", "🚀", "🔧", "⚙️", "💡", "🔥", "⭐", "✨", "🧩", "🛠️", "📌", "🔖", "🏷️"]],
  ["tree.roles", ["🤖", "🧑‍💻", "🧑‍🔬", "🕵️", "🎓", "👷", "🧙", "🧑‍🍳", "👨‍💼", "🐱", "🦊", "🐧", "🐳", "🦀", "🐍", "🐹"]],
  ["tree.objects", ["📄", "📝", "📊", "📈", "📜", "🗒️", "🔒", "🔑", "🧪", "🧰", "📡", "🖥️", "⌨️", "🗄️", "🧭", "🔬"]],
  ["tree.symbols", ["✅", "❌", "⚠️", "❓", "💠", "🔷", "🔶", "🟢", "🟡", "🔴", "🟣", "⚡", "♻️", "🔁", "⏱️", "🎨"]],
];

const ICON_MAX_POINTS = 8;

/** 读取实体图标：自定义值优先，否则回落到默认 emoji。 */
export function iconOf(kind, key) {
  if (kind === "project") {
    if (key === state?.metaProject) return DEFAULT_ICONS.meta;
    return state?.projectIcons?.[key] || DEFAULT_ICONS.project;
  }
  if (kind === "assistant") return state?.assistantByProject?.[key]?.icon || DEFAULT_ICONS.assistant;
  return DEFAULT_ICONS.agent;
}

/** 保存实体图标（icon=null → 恢复默认）。成功后静默刷新快照。 */
export async function saveEntityIcon({ kind, project, name, scope, icon }) {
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
  if (!res.ok) throw new Error(data.error || t("tree.failedToSaveTheIcon"));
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

/** emoji 选择器弹层。onPick(emoji|null) 由调用方决定保存到哪个实体。
 *  票 #473（AC-1）：同一标题的 picker 已打开时忽略重复点击。 */
export function openIconPicker({ title, current, onPick }) {
  const key = `icon-picker:${title || t("tree.chooseAnIcon")}`;
  if (!claimModal(key)) return;
  const overlay = el("div", "drawer-submodal-backdrop icon-picker-backdrop");
  const modal = el("div", "drawer-submodal icon-picker-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.appendChild(el("h3", "", title || t("tree.chooseAnIcon")));

  // 自由输入：可直接粘贴任意 emoji（不限于下方网格）。
  const input = document.createElement("input");
  input.type = "text";
  input.className = "icon-picker-input";
  input.placeholder = t("tree.typeOrPasteAnEmojiPress");
  input.maxLength = ICON_MAX_POINTS;
  input.value = current ?? "";
  modal.appendChild(input);

  const gridWrap = el("div", "icon-picker-groups");
  for (const [labelKey, list] of ICON_EMOJI_GROUPS) {
    gridWrap.appendChild(el("div", "icon-picker-group-label", t(labelKey)));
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
  // 所有关闭路径（关闭按钮 / 提交 / Esc / 遮罩）统一走 close，确保释放防重入口。
  const close = () => { releaseModal(key); overlay.remove(); };
  const reset = el("button", "btn-secondary", t("tree.restoreDefault"));
  reset.type = "button";
  reset.onclick = () => commit(null);
  const closeBtn = el("button", "btn-secondary", t("common.close"));
  closeBtn.type = "button";
  closeBtn.onclick = close;
  actions.append(reset, closeBtn);
  modal.appendChild(actions);

  const commit = async (emoji) => {
    const value = emoji === null ? null : Array.from(String(emoji).trim()).slice(0, ICON_MAX_POINTS).join("") || null;
    close();
    try {
      await onPick(value);
      render();
    } catch (error) {
      // 票 #751 AC-3：图标弹窗已关闭，保存失败无就地位置，走 uiAlert。
      await uiAlert({ message: error.message || t("tree.failedToSaveTheIcon") });
    }
  };

  input.onkeydown = (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      const value = input.value.trim();
      if (value) commit(value);
    } else if (event.key === "Escape") {
      close();
    }
  };

  overlay.onclick = (event) => {
    if (event.target === overlay) close();
  };
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  input.focus();
  input.select();
}

/** 取 actor（助理 / Agent）的显示图标，用于会话区标题与列表头像。 */
export function actorIcon(project, actorType, actorName) {
  if (actorType === "assistant") return iconOf("assistant", project);
  const list = agentsCache?.[project] ?? [];
  // 身份是路径；存量会话用 name，根层 path === name，两者都匹配。
  const found = list.find((agent) => (agent.path ?? agent.name) === actorName)
    ?? list.find((agent) => agent.name === actorName);
  return found?.icon || DEFAULT_ICONS.agent;
}
